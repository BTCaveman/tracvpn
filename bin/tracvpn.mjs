#!/usr/bin/env node
// tracvpn: peer-to-peer VPN on Trac. Plans are paid in TNK through native HTLC escrow; traffic runs over HyperDHT.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// --data must be applied before anything reads the data folder.
{
  const argv = process.argv.slice(2);
  const i = argv.findIndex(a => a === '--data' || a.startsWith('--data='));
  if (i !== -1) {
    const v = argv[i].includes('=') ? argv[i].slice(7) : argv[i + 1];
    if (v && !v.startsWith('-')) process.env.TRACVPN_HOME = resolve(v);
  }
}

const { App, AppError, VERSION } = await import('../src/app.mjs');
const { PlanSession } = await import('../src/session.mjs');
const { dataDir, setConfig, loadConfig, saveExit, setWalletPassword, hasPasswordSource, walletFile, SETTERS, OPEN_EXIT_WARNING } = await import('../src/store.mjs');
const { readKeyPair, loadOrCreateKeyPair } = await import('../src/keys.mjs');
const { PLANS, quote: priceQuote, DEFAULT_NETWORK_FEE, epochsToText, epochsFromNowText } = await import('../src/plans.mjs');
const { units, tnk } = await import('../src/units.mjs');
const { clean } = await import('../src/text.mjs');
const { interactive, confirm, secret } = await import('../src/prompt.mjs');
const { isRunning, callControl, readControl, serveControl } = await import('../src/control.mjs');
const { existsSync } = await import('node:fs');
const { join } = await import('node:path');

const EXIT = Object.freeze({ ok: 0, error: 1, usage: 2, notActive: 10, partial: 11 });

const COMMANDS = {
  init: { usage: 'tracvpn init', about: 'create this machine\'s wallet and device key (asks for an optional password)' },
  address: { usage: 'tracvpn address', about: 'show the wallet address, device key and exit key' },
  balance: { usage: 'tracvpn balance', about: 'TNK balance of the wallet' },
  status: { usage: 'tracvpn status', about: 'network, wallet, chain connection, plans, proxy and exit at a glance' },
  doctor: { usage: 'tracvpn doctor', about: 'check the setup and say how to fix what is missing' },
  config: { usage: 'tracvpn config [<key> <value>]', about: 'show settings, or set one', opts: ['confirm-mainnet', 'confirm-open'] },
  exits: { usage: 'tracvpn exits [add <name> <exitKey> | remove <name>]', about: 'exits you saved by name' },
  directory: { usage: 'tracvpn directory', about: 'exits whose operators chose to be listed, with their prices and free access' },
  info: { usage: 'tracvpn info <exit>', about: 'an exit\'s operator, prices and full cost of each plan' },
  buy: { usage: 'tracvpn buy <exit> --plan day|month [--max-total <TNK>] [--device <key>]... [--yes]', about: 'buy a plan (shows the full cost first; asks before paying)', opts: ['plan', 'max-total', 'max-price', 'device', 'yes'] },
  connect: { usage: 'tracvpn connect [--plan-id <id> | --exit <exit>] [--port 1080] [--auth]', about: 'start the local SOCKS5 proxy (127.0.0.1) for your plan, or through a free exit', opts: ['plan-id', 'exit', 'port', 'auth'] },
  check: { usage: 'tracvpn check [--port 1080] [--auth <user:pass>]', about: 'show the IP address websites see through the running proxy', opts: ['port', 'auth'] },
  plans: { usage: 'tracvpn plans [--recover | --complete <planId> | share <planId> | add <token>]', about: 'your plans, their state and time left', opts: ['recover', 'complete'] },
  tip: { usage: 'tracvpn tip <exit> <TNK> | tracvpn tip --platform <TNK> [--yes]', about: 'tip an exit\'s operator, or TracVPN itself (shows the total first; asks before sending)', opts: ['platform', 'yes'] },
  tips: { usage: 'tracvpn tips', about: 'tips you sent and whether they confirmed' },
  spend: { usage: 'tracvpn spend', about: 'agent spending limits and what agents sent in the last day and week' },
  refund: { usage: 'tracvpn refund [<planId|lockId|all>] [--yes]', about: 'take back locks no exit activated (shows the amount first)', opts: ['yes'] },
  exit: { usage: 'tracvpn exit', about: 'run an exit node (needs exit.enabled true, and a price or free access)' },
  start: { usage: 'tracvpn start [--data <dir>]', about: 'run TracVPN as a background service for AgentHub (control API, proxy, exit)' },
  stop: { usage: 'tracvpn stop', about: 'stop the running service' },
  health: { usage: 'tracvpn health', about: 'exit 0 when the service is running' },
  mcp: { usage: 'tracvpn mcp', about: 'MCP server over stdio for agents (needs the service running)' },
  key: { usage: 'tracvpn key info [--file <keypair.json>]', about: 'the wallet\'s public address (for AgentHub key checks)', opts: ['file'] },
  version: { usage: 'tracvpn version', about: 'print the version' },
  help: { usage: 'tracvpn help [<command>]', about: 'this help, or help for one command' },
};

const OPTIONS = {
  plan: { type: 'string' }, 'max-total': { type: 'string' }, 'max-price': { type: 'string' }, device: { type: 'string', multiple: true },
  yes: { type: 'boolean', short: 'y' }, platform: { type: 'boolean' }, 'plan-id': { type: 'string' }, exit: { type: 'string' }, port: { type: 'string' }, auth: { type: 'string' },
  recover: { type: 'boolean' }, complete: { type: 'string' }, file: { type: 'string' }, 'confirm-mainnet': { type: 'boolean' }, 'confirm-open': { type: 'boolean' },
  json: { type: 'boolean' }, data: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
};
const GLOBAL_OPTS = new Set(['json', 'data', 'help', 'version']);

function helpText() {
  const w = 52;
  const lines = Object.values(COMMANDS).map(c => (c.usage.length < w - 2 ? `  ${c.usage.padEnd(w)}${c.about}` : `  ${c.usage}\n  ${''.padEnd(w)}${c.about}`));
  return `tracvpn ${VERSION} — peer-to-peer VPN on Trac Network (community app, not made by Trac Systems)

${lines.join('\n')}

  <exit> is an exit key (64 hex characters) or a name saved with "tracvpn exits add".
  Every command takes --json (machine output), --data <dir> and --help.

Exit codes: 0 ok, 1 error, 2 usage, 10 paid but not active yet, 11 paid only in part.
Data: ${dataDir()}   Wallet password: TRACVPN_WALLET_PASSWORD_FILE (a 0600 file) or TRACVPN_WALLET_PASSWORD,
or type it when asked. New here? Run: tracvpn init, then tracvpn doctor.`;
}

const commandHelp = name => `${COMMANDS[name].usage}\n  ${COMMANDS[name].about}\n\n${DETAIL[name] ?? ''}`.trimEnd();

const DETAIL = {
  buy: `Options:
  --plan day|month     a day pass (24 h) or a month (30 days, paid as 4 weekly parts)
  --max-total <TNK>    the most you will pay in all (price + network fees, + platform fee if the exit charges one)
  --device <key>       also allow another of your devices (its "tracvpn address" device key); up to 2
  --yes                pay without asking (scripts must also give --max-total)

Shows the full cost and the refund rules first. On a terminal it asks before paying.`,
  connect: `Options:
  --plan-id <id>  which plan (default: the one in force, if there is just one)
  --exit <exit>   connect through a free exit instead (no plan, no payment, no Trac RPC needed)
  --port <n>      local port (default 1080)
  --auth          require a random username and password on the proxy (printed), so other
                  programs on this computer cannot use your plan

Only apps you set to use this SOCKS5 proxy go through TracVPN.`,
  config: `Settings: ${Object.keys(SETTERS).join(', ')}
Switching to mainnet (real TNK) needs --confirm-mainnet (or a yes on a terminal).`,
  plans: `  --recover            check purchases that were interrupted and record what reached the chain
  --complete <planId>  lock parts of a month plan that a purchase did not finish
  share <planId>       print a token for another of your devices that is on the plan
  add <token>          import a plan shared from another device`,
  refund: 'Without an argument, refunds every lock of yours that can be refunded now. The 0.03 TNK network fee per lock is not returned.',
};

// ---- output helpers ----

let JSON_OUT = false;
let RUNNING = null; // the command being run
const out = (...a) => { if (!JSON_OUT) console.log(...a); };
const note = (...a) => console.error(...a); // progress and hints go to stderr, so stdout stays clean for scripts
const emit = (human, data) => { if (JSON_OUT) process.stdout.write(JSON.stringify(data, null, 2) + '\n'); else human(); };

function usageError(message) { return Object.assign(new Error(message), { usage: true }); }

function waitForSignal() {
  return new Promise(res => {
    const done = () => { process.off('SIGINT', done); process.off('SIGTERM', done); res(); };
    process.on('SIGINT', done);
    process.on('SIGTERM', done);
  });
}

const est = 'est.';
const app = new App();

// ---- commands ----

const commands = {
  async init() {
    const fresh = !existsSync(walletFile(dataDir()));
    if (fresh && interactive() && !hasPasswordSource()) {
      note('A wallet password encrypts the wallet file, so a copy of it alone cannot spend your TNK.');
      if (await confirm('Protect the new wallet with a password? (recommended)')) {
        const a = await secret('Password: ');
        const b = await secret('Repeat:   ');
        if (a !== b) throw new Error('The passwords differ. Nothing was created.');
        if (a.length < 8) throw new Error('Use at least 8 characters. Nothing was created.');
        setWalletPassword(a);
        note('Remember it: there is no way to recover it. To avoid typing it each time, put it in a 0600 file and set TRACVPN_WALLET_PASSWORD_FILE.');
      }
    }
    const r = await app.init();
    emit(() => {
      out(r.created ? 'Created a new wallet.' : 'Wallet already exists (unchanged).');
      out(`Network:    ${r.network}${r.network === 'mainnet' ? ' (real TNK)' : ' (test TNK, no value)'}`);
      out(`Address:    ${r.address}`);
      out(`Device key: ${r.deviceKey}`);
      out(`Data:       ${r.data}`);
      out('');
      out('Next steps:');
      out(`  1. Back up ${r.walletFile} now, and ${r.plansFile} after you buy a plan. Losing them loses the money and plans in them.`);
      out('  2. Point TracVPN at a Trac node with native HTLC escrow (MSB 0.3): tracvpn config rpcUrl https://<node>');
      out(`  3. Send ${r.network} TNK to ${r.address}`);
      out('  4. Check the setup: tracvpn doctor');
      out('  5. Look at an exit, then buy: tracvpn info <exit key>   tracvpn buy <exit key> --plan day');
    }, r);
  },

  async address() {
    const r = await app.address();
    emit(() => {
      out(`Network:    ${r.network}`);
      out(`Address:    ${r.address}`);
      if (r.deviceKey) out(`Device key: ${r.deviceKey}   (give this to "tracvpn buy --device" on another machine)`);
      if (r.exitKey) out(`Exit key:   ${r.exitKey}   (clients buy from this key)`);
    }, r);
  },

  async balance() {
    const r = await app.balance();
    emit(() => out(`${r.balance} TNK${r.real ? '' : ' (testnet, no value)'}  ${r.address}`), r);
    if (r.balanceUnits === '0') note(`To fund it, send ${r.network} TNK to ${r.address}. See README "Get test TNK".`);
  },

  async status() {
    const data = dataDir();
    const r = (await isRunning(data)) ? await callControl(data, 'status') : { running: false, ...(await app.status()) };
    emit(() => {
      out(`TracVPN ${r.version}  ${r.network}${r.real ? ' (REAL TNK)' : ' (test TNK)'}  service ${r.running ? 'running' : 'not running'}`);
      out(`Wallet:  ${r.address ?? clean(r.wallet?.error)}`);
      out(`Chain:   ${r.rpc.ok ? `connected, epoch ${r.rpc.epoch}` : `not connected: ${r.rpc.error} (needed for paid plans only)`}`);
      if (r.balance !== undefined) out(`Balance: ${r.balance} TNK   (limit per plan: ${r.limitTnk} TNK)`);
      if (r.plans) out(`Plans:   ${r.plans.length} (details: tracvpn plans)`);
      if (r.proxy) out(`Proxy:   ${r.proxy.listening ? `socks5h://127.0.0.1:${r.proxy.port}${r.proxy.free ? ' (free exit)' : ''}` : 'off'}`);
      if (r.exit) out(`Exit:    ${r.exit.running ? `running, ${r.exit.subscribedDevices} paid + ${r.exit.freeDevices ?? 0} free devices, ${r.exit.flows} connections${r.exit.paidOff ? ` (${r.exit.paidOff})` : ''}` : r.exit.error ? `not running: ${r.exit.error}` : 'off'}`);
      if (r.wallet) note('Run "tracvpn doctor" for what to fix.');
    }, r);
  },

  async doctor() {
    const r = await app.doctor();
    emit(() => {
      for (const c of r.checks) {
        out(`${c.ok ? '✓' : '✗'} ${c.check}: ${c.detail}`);
        if (c.fix) out(`    fix: ${c.fix}`);
      }
      out(r.ok ? (r.paidReady ? 'All good.' : 'Ready for free exits. Paid plans need the checks marked "paid plans only".') : 'Some checks failed; see the fixes above.');
    }, r);
    if (!r.ok) process.exitCode = EXIT.error;
  },

  async config(args, opts) {
    if (args.length === 0) {
      const c = loadConfig();
      emit(() => {
        out(`network            ${c.network}${c.network === 'mainnet' ? '  (REAL TNK)' : ''}`);
        out(`rpcUrl             ${c.rpcUrl}`);
        out(`checkRpcUrl        ${c.checkRpcUrl ?? 'off'}`);
        out(`dhtBootstrap       ${c.dhtBootstrap ? c.dhtBootstrap.join(',') : 'default'}`);
        out(`exit.enabled       ${c.exit.enabled}`);
        for (const p of Object.keys(PLANS)) out(`exit.prices.${p.padEnd(6)} ${c.exit.prices[p] ?? 'off'}`);
        out(`exit.payoutAddress ${c.exit.payoutAddress ?? 'off (the wallet)'}`);
        out(`exit.free          ${c.exit.free ?? 'off'}${c.exit.free === 'invite' ? `  (${(c.exit.invites ?? []).length} invited device${(c.exit.invites ?? []).length === 1 ? '' : 's'}: exit.invites)` : ''}`);
        out(`exit.freeDailyGbCap ${c.exit.freeDailyGbCap === 0 ? 'off' : `${c.exit.freeDailyGbCap ?? 1} GB per free device per day`}`);
        out(`exit.listed        ${c.exit.listed === true}${c.exit.label ? `   exit.label ${c.exit.label}` : ''}`);
        out(`exit.ipv6          ${c.exit.ipv6}`);
        out(`exit.lanClients    ${c.exit.lanClients}`);
        out(`exit.quoteKeys     ${c.exit.quoteKeys?.length ? c.exit.quoteKeys.join(',') : 'off'}`);
        out(`exit.dailyGbCap    ${c.exit.dailyGbCap ?? 'off'}`);
        out(`limits.maxPlanTnk  ${c.limits.maxPlanTnk}   limits.mainnetMaxPlanTnk ${c.limits.mainnetMaxPlanTnk}`);
      }, c);
      return;
    }
    if (args.length !== 2) throw usageError('Usage: tracvpn config <key> <value>');
    const [key, value] = args;
    let confirmMainnet = opts['confirm-mainnet'] === true;
    if (key === 'network' && value === 'mainnet' && loadConfig().network !== 'mainnet' && !confirmMainnet && interactive()) {
      note('Mainnet uses REAL TNK. Plans you buy there cost real money. (The public mainnet RPC has no native HTLC escrow yet.)');
      confirmMainnet = await confirm('Switch to mainnet?');
      if (!confirmMainnet) { out('Unchanged.'); return; }
    }
    let confirmOpen = opts['confirm-open'] === true;
    if (key === 'exit.free' && value === 'open' && loadConfig().exit.free !== 'open' && !confirmOpen && interactive()) {
      note(OPEN_EXIT_WARNING);
      confirmOpen = await confirm('Open this exit to anyone with its key?');
      if (!confirmOpen) { out('Unchanged.'); return; }
    }
    const r = setConfig(key, value, dataDir(), { confirmMainnet, confirmOpen });
    const extra = {};
    if (key === 'network') {
      try { extra.address = (await new App().address()).address; } catch {}
    }
    if (key === 'exit.enabled' && r.value === true) extra.exitKey = loadOrCreateKeyPair(app.exitKeyFile()).publicKey.toString('hex');
    emit(() => {
      out(`Set ${key} = ${Array.isArray(r.value) ? r.value.join(',') || 'off' : r.value ?? 'off'}`);
      if (extra.address) out(`Your address on ${value}: ${extra.address}`);
      if (extra.exitKey) {
        out(`Exit key: ${extra.exitKey}  (share it with clients; start the exit with: tracvpn exit)`);
        note('Running an exit sends other people\'s traffic out from this machine\'s internet connection. Only do this where you are allowed to.');
      }
    }, { key, value: r.value, ...extra });
  },

  async exits(args) {
    const [sub, name, key] = args;
    if (!sub) {
      const saved = loadConfig().saved;
      emit(() => {
        if (!Object.keys(saved).length) out('No saved exits. Save one with: tracvpn exits add <name> <exit key>');
        for (const [n, k] of Object.entries(saved)) out(`${n.padEnd(16)} ${k}`);
      }, { saved });
      return;
    }
    if (sub === 'add' && name && key) { const saved = saveExit(name, String(key).toLowerCase()); emit(() => out(`Saved ${name}.`), { saved }); return; }
    if (sub === 'remove' && name) { const saved = saveExit(name, null); emit(() => out(`Removed ${name}.`), { saved }); return; }
    throw usageError(`Usage: ${COMMANDS.exits.usage}`);
  },

  async directory() {
    note('Looking up listed exits on the peer-to-peer network (about 10 seconds)...');
    const r = await app.directory();
    emit(() => {
      if (!r.exits.length) return out(`No listed exits answered on ${r.network}${r.found ? ` (${r.found} listed, none reachable)` : ''}. Operators list theirs with: tracvpn config exit.listed true`);
      out(`${r.exits.length} listed exit${r.exits.length === 1 ? '' : 's'} on ${r.network}. Labels are the operators' own words, not checked.`);
      for (const x of r.exits) {
        const terms = [x.free ? (x.free.access === 'open' ? 'free for anyone' : 'free by invitation') : null,
          ...Object.entries(x.prices).map(([p, v]) => `${p} ${v} TNK`)].filter(Boolean).join(', ') || 'no plans right now';
        out(`  ${(x.label ?? '(no label)').padEnd(22)} ${terms}${x.pricesShownUsd ? `  (≈ ${Object.entries(x.pricesShownUsd).map(([p, v]) => `${p} ${v}`).join(', ')})` : ''}`);
        out(`  ${''.padEnd(22)} ${x.exitKey}${x.bondTnk !== null && x.bondTnk !== undefined ? `  · holds ${x.bondTnk} TNK` : ''}`);
      }
      if (r.hiddenBelowBond) out(`${r.hiddenBelowBond} more hidden: they hold less than directory.minBondTnk (${r.minBondTnk} TNK).`);
      out('Details: tracvpn info <exit key>. Save one: tracvpn exits add <name> <exit key>');
    }, r);
  },

  async info(args) {
    if (!args[0]) throw usageError(`Usage: ${COMMANDS.info.usage}`);
    note('Asking the exit over the peer-to-peer network...');
    const r = await app.exitInfo(args[0]);
    const rows = Object.entries(r.prices).map(([p, price]) => {
      const q = priceQuote(p, price, { networkFee: DEFAULT_NETWORK_FEE, feeEnabled: !!r.fee.recipient, bps: BigInt(r.fee.bps) });
      return { plan: p, label: PLANS[p].label, length: epochsToText(PLANS[p].epochs), priceTnk: price, totalTnk: tnk(q.outlay), locks: PLANS[p].tranches };
    });
    emit(() => {
      out(`Exit      ${r.exitKey}`);
      out(`Operator  ${r.operator}`);
      out(r.fee.bps ? `Fee       ${r.fee.bps / 100}% platform fee to ${r.fee.recipient} (an older exit)` : 'Fee       none (TracVPN is supported by tips: tracvpn tip --platform <TNK>)');
      if (r.free) {
        out(`Free      ${r.free.access === 'open' ? 'yes, for anyone' : 'by invitation (only device keys the operator added)'}${r.free.dailyGb ? `, up to ${r.free.dailyGb} GB a day` : ''}. No payment, no Trac RPC needed.`);
        out(`          ${r.free.howTo}`);
      }
      if (!rows.length) out('This exit sells no plans right now.');
      for (const x of rows) out(`  ${x.label.padEnd(9)} ${x.length.padEnd(7)} price ${x.priceTnk} TNK   all-in ≈ ${x.totalTnk} TNK (${x.locks} lock${x.locks > 1 ? 's' : ''})`);
      if (rows.length) out(`Buy with: tracvpn buy ${r.exitKey} --plan ${rows[0].plan}`);
    }, { ...r, plans: rows, quotes: undefined });
  },

  async buy(args, opts) {
    const problems = [];
    if (!args[0]) problems.push('Name the exit: tracvpn buy <exit key or saved name> ...');
    if (opts['max-price'] !== undefined) problems.push('--max-price was replaced by --max-total, which also covers the platform and network fees.');
    if (!opts.plan) problems.push('Choose --plan day or --plan month (see prices with: tracvpn info <exit>).');
    else if (!Object.hasOwn(PLANS, opts.plan)) problems.push(`Unknown plan "${clean(opts.plan, 20)}". Plans: day, month.`);
    if (opts['max-total'] !== undefined && !/^\d{1,21}(\.\d{1,18})?$/.test(opts['max-total'])) problems.push('--max-total is a TNK amount like 2.5.');
    for (const d of opts.device ?? []) if (!/^[0-9a-f]{64}$/i.test(d)) problems.push(`--device ${clean(d, 20)} is not a device key (64 hex characters).`);
    if (opts.yes && !interactive() && opts['max-total'] === undefined) problems.push('With --yes outside a terminal, also give --max-total, the most you will pay in all.');
    if (problems.length) throw usageError(problems.join('\n'));

    const base = { exitKey: args[0], plan: opts.plan, maxTotal: opts['max-total'] ?? null, devices: opts.device ?? [] };
    note('Asking the exit for a quote...');
    const dry = await app.buy(base);
    const q = dry.quote;
    if (!JSON_OUT) printQuote(q);
    if (dry.problems.length) {
      if (JSON_OUT) { emit(() => {}, { paid: false, quote: q, problems: dry.problems }); process.exitCode = EXIT.error; return; }
      throw new AppError('cannot_pay', dry.problems.join('\n') + '\nNothing was paid.');
    }
    let go = opts.yes === true;
    if (!go && interactive() && !JSON_OUT) go = await confirm(`Pay ${q.totalTnk} TNK${q.real ? ' (REAL TNK)' : ''} now?`);
    if (!go) {
      emit(() => out(`Nothing paid. To pay: tracvpn buy ${q.exitKey} --plan ${q.plan} --max-total ${q.totalTnk} --yes`), { paid: false, quote: q, problems: [] });
      return;
    }
    const r = await unattended('buy', q.totalTnk, q.exitKey, () => app.buy({ ...base, confirmTotal: q.totalTnk, onProgress: progress }));
    emit(() => {
      out(`Paid. Plan ID: ${r.planId}`);
      if (r.activated) out(`Active until ≈ ${r.activation.endsAt} (${est}). Start the proxy with: tracvpn connect`);
      else {
        out(`Not active yet: ${clean(r.activation.error)}`);
        out('Your TNK is safe in escrow. Retry with "tracvpn connect"; if the exit never activates it, "tracvpn refund" returns it after the refund time.');
      }
      if (!r.complete) out(`Only some parts were locked (missing: ${r.missingTranches.map(k => k + 1).join(', ')}). Finish with: tracvpn plans --complete ${r.planId}`);
    }, r);
    if (!r.activated) process.exitCode = EXIT.notActive;
    else if (!r.complete) process.exitCode = EXIT.partial;
  },

  async connect(_args, opts) {
    const port = portArg(opts.port);
    const auth = opts.auth === undefined ? null : { user: 'tracvpn', pass: randomBytes(12).toString('base64url') };
    if (opts.exit !== undefined) {
      if (opts['plan-id'] !== undefined) throw usageError('Give --plan-id or --exit, not both.');
      note('Connecting to the free exit...');
      const { session, info } = await app.freeSession({ exitKey: opts.exit, port, auth, onEvent: e => e.type !== 'renewed' && note(e.error ? `[free exit] ${e.type}: ${e.error}` : `[free exit] ${e.type}`) });
      const url = auth ? `socks5h://${auth.user}:${auth.pass}@127.0.0.1:${port}` : `socks5h://127.0.0.1:${port}`;
      emit(() => {
        out(`Proxy ready: ${url}`);
        out(`Free exit ${info.exitKey.slice(0, 16)}… (${info.free.access === 'open' ? 'open to anyone' : 'by invitation'}${info.free.dailyGb ? `, up to ${info.free.dailyGb} GB a day` : ''}). No payment. Ctrl+C to stop.`);
        out('');
        out('Only apps you point at this proxy go through TracVPN; everything else uses your normal connection.');
        out(`  curl:    curl --proxy ${url} https://example.com`);
        out(`  Firefox: Settings > Network > Manual proxy: SOCKS Host 127.0.0.1, Port ${port}, SOCKS v5, and tick "Proxy DNS when using SOCKS v5"`);
        out(`Check what websites see: tracvpn check --port ${port}${auth ? ` --auth ${auth.user}:${auth.pass}` : ''}`);
      }, { proxy: url, free: true, exitKey: info.exitKey, until: new Date(session.until).toISOString() });
      await waitForSignal();
      note('Stopping...');
      await session.stop();
      return;
    }
    const plan = await app.selectPlan(opts['plan-id'] ?? null);
    note(`Connecting to the exit for plan ${plan.planId.slice(0, 16)}… (${plan.label})`);
    const session = new PlanSession({ app, planId: plan.planId, port, auth, onEvent: e => note(sessionLine(e)) });
    const r = await session.start();
    const url = auth ? `socks5h://${auth.user}:${auth.pass}@127.0.0.1:${port}` : `socks5h://127.0.0.1:${port}`;
    emit(() => {
      out(`Proxy ready: ${url}`);
      out(`Plan ${plan.label}, ${plan.left ?? '?'} left (ends ≈ ${plan.endsAt ?? '?'}, ${est}). Ctrl+C to stop.`);
      out('');
      out('Only apps you point at this proxy go through TracVPN; everything else uses your normal connection.');
      out(`  curl:    curl --proxy ${url} https://example.com`);
      out(`  env:     export ALL_PROXY=${url}   (for tools that honour it)`);
      out(`  Firefox: Settings > Network > Manual proxy: SOCKS Host 127.0.0.1, Port ${port}, SOCKS v5, and tick "Proxy DNS when using SOCKS v5"`);
      out(`  Chrome:  start it with --proxy-server="socks5://127.0.0.1:${port}" (Chrome then resolves names through the proxy)`);
      if (auth) out(`  Username ${auth.user}, password ${auth.pass} (Firefox and Chrome cannot send these; use --auth for curl and tools only)`);
      out(`Check what websites see: tracvpn check --port ${port}${auth ? ` --auth ${auth.user}:${auth.pass}` : ''}`);
    }, { proxy: url, planId: plan.planId, cutoffEpoch: r.cutoffEpoch });
    await waitForSignal();
    note('Stopping...');
    await session.stop();
  },

  async check(_args, opts) {
    const port = portArg(opts.port);
    let auth = null;
    if (opts.auth !== undefined) {
      const i = opts.auth.indexOf(':');
      if (i < 1) throw usageError('--auth is user:password as printed by "tracvpn connect --auth".');
      auth = { user: opts.auth.slice(0, i), pass: opts.auth.slice(i + 1) };
    }
    note('Asking api.ipify.org (through the proxy) which address it sees...');
    const ip = await exitIp(port, auth);
    emit(() => out(`Websites see you as ${ip}`), { ip });
  },

  async plans(args, opts) {
    if (opts.recover) {
      const r = await app.recover();
      emit(() => {
        if (!r.report.length) out('No interrupted purchases.');
        for (const x of r.report) out(`${x.planId.slice(0, 16)}… part ${x.k + 1}: ${x.result === 'on_chain' ? `on chain (${x.status})` : x.result === 'cleared' ? 'never reached the chain; cleared' : x.note ?? x.error}`);
      }, r);
      return;
    }
    if (opts.complete) {
      const r = await app.completePlan(lockArg(opts.complete), { onProgress: progress });
      emit(() => { for (const x of r.results) out(`part ${x.k + 1}: ${x.ok ? 'locked' : `not locked (${x.error})`}`); if (!r.results.length) out('Nothing missing.'); }, r);
      return;
    }
    if (args[0] === 'share') {
      const r = await app.sharePlan(lockArg(args[1]));
      emit(() => { out('On the other device (its key must be on the plan), run:'); out(`  tracvpn plans add ${r.token}`); }, r);
      return;
    }
    if (args[0] === 'add') {
      if (!args[1]) throw usageError('Usage: tracvpn plans add <token>');
      const r = await app.addSharedPlan(args[1]);
      emit(() => out(`Added plan ${r.planId}. Connect with: tracvpn connect --plan-id ${r.planId}`), r);
      return;
    }
    if (args.length) throw usageError(`Usage: ${COMMANDS.plans.usage}`);
    const r = await app.plans();
    emit(() => {
      if (!r.plans.length) { out('No plans. Buy one with: tracvpn buy <exit> --plan day'); return; }
      if (r.epoch === null) note('The chain is not reachable: states below are unknown.');
      for (const p of r.plans) {
        out(`${p.planId}  ${p.label} from exit ${p.exitKey}`);
        const left = p.leftEpochs ? `, ${p.left} left (ends ≈ ${p.endsAt}, ${est})` : '';
        out(`  ${p.state}${left}${p.tranchesBought < p.tranches ? `  — only ${p.tranchesBought} of ${p.tranches} parts locked: tracvpn plans --complete ${p.planId}` : ''}`);
        if (p.tranches > 1 || p.state !== 'active') {
          for (const t of p.detail) out(`    part ${t.k + 1}  ${t.state.padEnd(11)} ${t.note ?? ''}`.trimEnd());
        }
      }
    }, r);
  },

  async tip(args, opts) {
    const platform = opts.platform === true;
    const [exitArg, amountArg] = platform ? [null, args[0]] : args;
    const problems = [];
    if (!platform && !exitArg) problems.push('Name the exit whose operator you want to tip: tracvpn tip <exit> <TNK>, or tip TracVPN: tracvpn tip --platform <TNK>');
    if (!amountArg || !/^\d{1,12}(\.\d{1,18})?$/.test(amountArg)) problems.push('Give the tip in TNK, like 1 or 0.5.');
    if (problems.length) throw usageError(problems.join('\n'));
    const base = { exitKey: exitArg, to: platform ? 'platform' : 'operator', amount: amountArg };
    if (!platform) note('Asking the exit for its operator address...');
    const q = await app.tipQuote(base);
    if (!JSON_OUT) {
      out(`Tip ${q.recipient}${platform ? '' : ` (${q.to})`}`);
      out(`  Tip          ${q.amountTnk} TNK${q.amountUsd ? ` (≈ ${q.amountUsd})` : ''}${q.real ? '  (REAL TNK)' : ''}`);
      out(`  Network fee  ${q.networkFeeTnk} TNK`);
      out(`  Total        ${q.totalTnk} TNK${q.totalUsd ? ` (≈ ${q.totalUsd})` : ''}   (balance ${q.balanceTnk} TNK, sent through ${q.rpc})`);
      out('  A tip is sent at once and cannot be refunded.');
    }
    if (!q.enough) throw new AppError('cannot_pay', `Not enough TNK: the tip needs ${q.totalTnk} and the balance is ${q.balanceTnk}. Nothing was sent.`);
    let go = opts.yes === true;
    if (!go && interactive() && !JSON_OUT) go = await confirm(`Send ${q.totalTnk} TNK${q.real ? ' (REAL TNK)' : ''} now?`);
    if (!go) { emit(() => out('Nothing sent. Add --yes to send.'), { sent: false, quote: q }); return; }
    const r = await unattended('tip', q.totalTnk, base.exitKey ?? 'platform', () => app.tip({ ...base, confirmTnk: q.totalTnk }));
    emit(() => out(r.confirmed ? `Thank you! Sent ${r.amountTnk} TNK to ${r.recipient}. Transaction ${r.tx}` : `Sent to the network, not confirmed yet. Transaction ${r.tx}. Check with: tracvpn tips`), { sent: true, ...r });
  },

  async spend() {
    const r = await app.agentSpend();
    emit(() => {
      const lim = l => [l.dailyTnk && `${l.dailyTnk} TNK a day`, l.weeklyTnk && `${l.weeklyTnk} TNK a week`, l.dailyUsd && `$${l.dailyUsd} a day`, l.weeklyUsd && `$${l.weeklyUsd} a week`].filter(Boolean).join(', ') || 'no limit';
      out(`Agent spending on ${r.network}: ${lim(r.all)}`);
      out(`  sent in the last 24 hours: ${r.all.spent24hTnk} TNK${r.all.spent24hUsd ? ` (≈ $${r.all.spent24hUsd})` : ''}; last 7 days: ${r.all.spent7dTnk} TNK`);
      for (const [name, a] of Object.entries(r.agents)) out(`  ${name.padEnd(20)} ${a.spent24hTnk} TNK today, ${a.spent7dTnk} TNK this week; limit ${lim(a)}`);
      out('Agents are the MCP tools, and this CLI when it runs outside a terminal. Change limits with: tracvpn config agentSpend.dailyTnk 10');
    }, r);
  },

  async tips() {
    const r = await app.tips();
    emit(() => {
      if (!r.tips.length) return out('No tips sent yet. Tip an exit\'s operator with: tracvpn tip <exit> <TNK>');
      for (const t of r.tips) out(`${new Date(t.at).toISOString().slice(0, 16).replace('T', ' ')}  ${t.amountTnk.padStart(8)} TNK  to ${t.platform ? 'TracVPN' : t.to.slice(0, 20) + '…'}  ${t.status}  ${t.tx.slice(0, 16)}…`);
    }, r);
  },

  async refund(args, opts) {
    const target = args[0] ? (args[0] === 'all' ? 'all' : lockArg(args[0])) : 'all';
    const q = await app.refundQuote(target);
    if (!q.refundable.length) {
      emit(() => {
        out('Nothing is refundable right now.');
        for (const l of q.later) out(`  ${l.lockId.slice(0, 16)}… ${l.amountTnk} TNK refundable from epoch ${l.refundableFromEpoch} (≈ ${l.refundableAt}, ${est})`);
        for (const n of q.notRefundable) if (target !== 'all') out(`  ${n.lockId.slice(0, 16)}… ${n.reason}`);
      }, { refunded: false, quote: q });
      return;
    }
    if (!JSON_OUT) {
      out(`Refundable now: ${q.refundTnk} TNK from ${q.refundable.length} lock(s). ${q.note}`);
    }
    let go = opts.yes === true;
    if (!go && interactive() && !JSON_OUT) go = await confirm(`Refund ${q.refundTnk} TNK to your wallet?`);
    if (!go) { emit(() => out('Nothing done. Add --yes to refund.'), { refunded: false, quote: q }); return; }
    const r = await app.refund({ target, confirmTnk: q.refundTnk });
    emit(() => {
      out(`Refunded ${r.refundedTnk} TNK to ${r.to}. ${r.note}`);
      for (const f of r.failed) out(`  ${f.lockId.slice(0, 16)}… failed: ${f.error}`);
    }, r);
    if (r.failed.length) process.exitCode = EXIT.error;
  },

  async exit() {
    const r = await app.startExit({ log: m => note(`[exit] ${m}`) });
    const plan = Object.keys(r.prices)[0];
    emit(() => {
      out(`Exit running on ${r.network}.`);
      out(`Exit key:  ${r.exitKey}`);
      if (plan) {
        out(`Paid to:   ${r.payout}${r.payout === r.claimer ? '  (this machine\'s wallet; consider exit.payoutAddress)' : ''}`);
        out(`Prices:    ${Object.entries(r.prices).map(([p, v]) => `${p} ${v} TNK`).join(', ')}  (you get the full price; TracVPN takes no fee)`);
      } else out(`Prices:    none${r.paidOff ? ` (${r.paidOff})` : ''}`);
      if (r.free !== 'off') out(`Free:      ${r.free === 'open' ? 'open to anyone with the exit key' : `by invitation (${r.invites} device${r.invites === 1 ? '' : 's'} in exit.invites)`}. No payment, no chain.`);
      out(`Listed:    ${r.listed ? 'yes, in the public directory (tracvpn directory)' : 'no (to be found by others: tracvpn config exit.listed true)'}`);
      out(`Blocked:   this machine's addresses and networks, private ranges, ${r.ipv6 ? '' : 'all IPv6, '}mail, Windows file sharing and common P2P ports.`);
      if (plan) out(`Clients:   tracvpn buy ${r.exitKey} --plan ${plan}`);
      if (r.free !== 'off') out(`Clients:   tracvpn connect --exit ${r.exitKey}`);
      out('Ctrl+C to stop.');
    }, { exitKey: r.exitKey, payout: r.payout, prices: r.prices, network: r.network, free: r.free, ...(r.paidOff && { paidOff: r.paidOff }) });
    const summary = setInterval(() => {
      const s = r.exit.stats();
      note(`[exit] epoch ${s.epoch ?? '-'}: ${s.subscribedDevices} devices on ${s.activePlans} plans, ${s.freeDevices} free devices, ${s.flows} connections, earned ${tnk(BigInt(s.earnedUnits))} TNK from ${s.claimedHere} activations`);
    }, 10 * 60_000);
    summary.unref();
    await waitForSignal();
    clearInterval(summary);
    note('Stopping...');
    await r.exit.close();
    await r.dht.destroy({ force: true });
  },

  async start() {
    const data = dataDir();
    if (await isRunning(data)) throw new Error('TracVPN is already running for this data folder.');
    const { VpnDaemon } = await import('../src/daemon.mjs');
    const features = String(process.env.AGENTHUB_FEATURES ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const appApi = process.env.AGENTHUB_APP_API && process.env.AGENTHUB_APP_TOKEN ? { url: process.env.AGENTHUB_APP_API, token: process.env.AGENTHUB_APP_TOKEN } : null;
    delete process.env.AGENTHUB_APP_TOKEN;
    await app.init(); // wallet and device key on first start
    const daemon = new VpnDaemon({ app, features, appApi, log: m => console.log(m) });
    await daemon.start();
    let stopping = false;
    let control;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      console.log('Stopping TracVPN…');
      setTimeout(() => process.exit(0), 8000).unref();
      await control?.close().catch(() => {});
      await daemon.stop().catch(() => {});
      process.exit(0);
    };
    control = await serveControl(daemon, { data, onShutdown: shutdown });
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    const s = await app.status();
    console.log(`TracVPN ${VERSION} running on ${s.network}${s.real ? ' (REAL TNK)' : ''}. Address ${s.address}. Chain ${s.rpc.ok ? `epoch ${s.rpc.epoch}` : 'not connected (run tracvpn doctor)'}.`);
    await new Promise(() => {}); // run until shutdown
  },

  async stop() {
    const data = dataDir();
    if (!(await isRunning(data))) { emit(() => out('Not running.'), { stopped: true, wasRunning: false }); return; }
    const { pid } = readControl(data);
    await callControl(data, 'shutdown').catch(() => {});
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 60 && alive(); i++) await delay(200);
    const stopped = !alive();
    emit(() => out(stopped ? 'Stopped.' : 'Still running.'), { stopped });
    if (!stopped) process.exitCode = EXIT.error;
  },

  async health() {
    const running = await isRunning(dataDir());
    process.stdout.write(JSON.stringify({ running }) + '\n');
    if (!running) process.exitCode = EXIT.error;
  },

  async mcp() {
    const { runMcp } = await import('../src/mcp.mjs');
    await runMcp({ data: dataDir(), version: VERSION });
  },

  async key(args, opts) {
    if (args[0] !== 'info') throw usageError(`Usage: ${COMMANDS.key.usage}`);
    const { importFromFile } = await import('trac-wallet');
    const { walletPassword } = await import('../src/store.mjs');
    const { tracConfig } = await import('../src/rails/htlc.mjs');
    const network = loadConfig().network;
    let file = opts.file ? resolve(opts.file) : walletFile(dataDir());
    if (existsSync(join(file, 'keypair.json'))) file = join(file, 'keypair.json');
    let address;
    try { address = (await importFromFile(file, walletPassword(), tracConfig(network).addressPrefix)).address; } catch { throw new Error('Could not open that wallet file (wrong file or password).'); }
    process.stdout.write(JSON.stringify({ address, network, note: `Trac ${network} wallet: pays for plans, receives refunds, and (on an exit) submits claims.` }, null, 2) + '\n');
  },

  async version() { emit(() => out(VERSION), { version: VERSION }); },
};

// ---- helpers ----

function portArg(v) {
  const port = v === undefined ? 1080 : Number(v);
  if (!/^\d{1,5}$/.test(String(v ?? 1080)) || !Number.isInteger(port) || port < 1 || port > 65535) throw usageError('--port must be 1-65535.');
  return port;
}

function lockArg(v) {
  const k = String(v ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(k)) throw usageError('A plan or lock ID is 64 hex characters (see: tracvpn plans).');
  return k;
}

/**
 * Money sent without a person at the terminal (an agent or a script with --yes) runs within the agent spending
 * limits, as "cli". A person who confirms at the terminal is not limited.
 */
function unattended(kind, amountTnk, ref, send) {
  return interactive() ? send() : app.agentMoney({ agent: 'cli', amountTnk, kind, ref }, send);
}

function printQuote(q) {
  const row = (label, value) => out(`  ${label.padEnd(24)}${value}`);
  out(`${q.label} (${q.length}) from ${q.operator}${q.real ? '   ** MAINNET: REAL TNK **' : ''}`);
  row('Price to operator', `${q.priceTnk} TNK${q.priceUsd ? ` (≈ ${q.priceUsd})` : ''}${q.exitPriceUsd ? `, the exit's price is $${q.exitPriceUsd}` : ''}`);
  if (q.platformFeeTnk !== '0') row('Platform fee (older exit)', `${q.platformFeeTnk} TNK`);
  row(`Network fee (${q.tranches} lock${q.tranches > 1 ? 's' : ''})`, `${q.networkFeeTnk} TNK`);
  row('Total now', `${q.totalTnk} TNK${q.totalUsd ? ` (≈ ${q.totalUsd})` : ''}   (balance ${q.balanceTnk} TNK, your limit ${q.limitTnk} TNK)`);
  row('Runs', `from now until ≈ ${q.endsAt} (${est})`);
  if (q.tranches > 1) {
    out(`  Paid as ${q.tranches} parts of ${q.trancheLength}; each is released to the operator only as it begins:`);
    for (const s of q.schedule) out(`    part ${s.k + 1}: ${s.amount}${s.fee !== '0' ? ` + ${s.fee} fee` : ''} TNK, from ≈ ${s.startsAt}`);
  }
  for (const t of q.terms) out(`  • ${t}`);
}

function progress(e) {
  const part = e.k !== undefined ? ` (part ${e.k + 1})` : '';
  const text = {
    quote: 'Getting a fresh quote...', lock: `Signing the payment${part}...`, signed: `Signed${part}. Lock ID ${e.lockId}`,
    broadcast: `Sent to the network${part}. Waiting for it to confirm (can take a few minutes; do not close this)...`,
    confirmed: `Confirmed on chain${part}.`, activate: 'Asking the exit to activate the plan (it claims the first part on chain; up to a few minutes)...',
  }[e.step];
  if (text) note(text);
}

function sessionLine(e) {
  if (e.type === 'activated') return `Part ${e.k + 1} activated; admitted until epoch ${e.cutoffEpoch}.`;
  if (e.type === 'joined') return `Joined part ${e.k + 1}; admitted until epoch ${e.cutoffEpoch}.`;
  if (e.type === 'refused') return `The exit refused part ${e.k + 1}: ${e.error}`;
  return `Note: ${e.error ?? e.type}`;
}

// The address websites see: an HTTPS request to api.ipify.org through the local SOCKS proxy.
function exitIp(port, auth) {
  return new Promise((resolveIp, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const fail = err => { s.destroy(); reject(new Error(`Could not check through the proxy on port ${port}: ${err.message ?? err}. Is "tracvpn connect" running?`)); };
    s.setTimeout(30_000, () => fail(new Error('timed out')));
    s.on('error', fail);
    let buf = Buffer.alloc(0);
    let stage = 0;
    const host = Buffer.from('api.ipify.org');
    s.on('connect', () => s.write(Buffer.from(auth ? [5, 1, 2] : [5, 1, 0])));
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        if (buf[0] !== 5 || buf[1] === 0xff) return fail(new Error('the proxy refused (try --auth)'));
        buf = buf.subarray(2);
        if (buf.length === 0 && auth) {
          const u = Buffer.from(auth.user), p = Buffer.from(auth.pass);
          s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
          stage = 1;
          return;
        }
        stage = 2;
        sendConnect();
      } else if (stage === 1 && buf.length >= 2) {
        if (buf[1] !== 0) return fail(new Error('wrong proxy username or password'));
        buf = buf.subarray(2);
        stage = 2;
        sendConnect();
      } else if (stage === 3 && buf.length >= 10) {
        if (buf[1] !== 0) return fail(new Error(`the exit could not connect (SOCKS code ${buf[1]})`));
        s.removeListener('data', onData);
        s.setTimeout(0);
        const t = tls.connect({ socket: s, servername: 'api.ipify.org' }, () => t.write('GET / HTTP/1.1\r\nHost: api.ipify.org\r\nConnection: close\r\nUser-Agent: tracvpn-check\r\n\r\n'));
        let body = '';
        t.setEncoding('utf8');
        t.on('data', d => { body += d; if (body.length > 65536) t.destroy(); });
        t.on('error', fail);
        t.on('end', () => {
          const ip = (body.split('\r\n\r\n')[1] ?? '').split(/\s+/).find(x => net.isIP(x));
          if (ip) resolveIp(ip); else fail(new Error('unexpected answer'));
        });
      }
    };
    const sendConnect = () => {
      stage = 3;
      s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([1, 187])]));
    };
    s.on('data', onData);
  });
}

function suggest(word, list) {
  const dist = (a, b) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
  };
  const best = list.map(x => [x, dist(word, x)]).sort((a, b) => a[1] - b[1])[0];
  return best && best[1] <= 2 ? best[0] : null;
}

async function main(argv) {
  JSON_OUT = argv.includes('--json');
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: OPTIONS });
  } catch (err) {
    const m = /'(-{1,2}[^']+)'/.exec(err.message);
    if (err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && m) {
      const flag = m[1].replace(/^-+/, '');
      const s = suggest(flag, Object.keys(OPTIONS));
      throw usageError(`Unknown option ${m[1]}.${s ? ` Did you mean --${s}?` : ''} See: tracvpn help`);
    }
    if (err.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && m) throw usageError(`Option ${m[1]} needs a value.`);
    throw usageError(clean(err.message));
  }
  const { values, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  RUNNING = cmd;
  if (values.version) return commands.version();
  if (!cmd || cmd === 'help') {
    if (rest[0] && Object.hasOwn(COMMANDS, rest[0])) return out(commandHelp(rest[0]));
    return out(helpText());
  }
  if (!Object.hasOwn(commands, cmd)) {
    const s = suggest(cmd, Object.keys(COMMANDS));
    throw usageError(`Unknown command "${clean(cmd, 30)}".${s ? ` Did you mean "${s}"?` : ''} See: tracvpn help`);
  }
  if (values.help) return out(commandHelp(cmd));
  const allowed = new Set([...(COMMANDS[cmd].opts ?? []), ...GLOBAL_OPTS]);
  for (const k of Object.keys(values)) if (!allowed.has(k)) throw usageError(`"tracvpn ${cmd}" does not take --${k}. See: tracvpn help ${cmd}`);
  try {
    await commands[cmd](rest, values);
  } catch (err) {
    // A locked wallet on a terminal: ask for the password once, then run the command again.
    if (err?.code === 'bad_password' && interactive() && !JSON_OUT) {
      setWalletPassword(await secret('Wallet password: '));
      return commands[cmd](rest, values);
    }
    throw err;
  }
}

process.on('unhandledRejection', err => console.error(`[tracvpn] unexpected: ${clean(String(err?.message ?? err))}`));

main(process.argv.slice(2)).then(
  () => { if (RUNNING !== 'start' && RUNNING !== 'mcp') process.exit(process.exitCode ?? EXIT.ok); },
  err => {
    const code = err?.usage ? EXIT.usage : EXIT.error;
    if (JSON_OUT) process.stdout.write(JSON.stringify({ ok: false, code: err?.usage ? 'usage' : (err?.code ?? 'error'), error: err?.message ?? String(err) }, null, 2) + '\n');
    else console.error(`Error: ${err?.message ?? err}`);
    process.exit(code);
  },
);
