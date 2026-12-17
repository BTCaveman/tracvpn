#!/usr/bin/env node
// tracvpn: peer-to-peer VPN. Plans are paid in TAP on Ethereum (or TNK on Trac) through hash-lock escrow; traffic runs
// over HyperDHT.
import { exitIp } from '../src/check.mjs';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import net from 'node:net';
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
const { NETWORKS } = await import('../src/networks.mjs');
const { limitKey } = await import('../src/store.mjs');
const { clean } = await import('../src/text.mjs');
const { interactive, confirm, secret } = await import('../src/prompt.mjs');
const { isRunning, callControl, readControl, serveControl } = await import('../src/control.mjs');
const { existsSync } = await import('node:fs');
const { join } = await import('node:path');

const EXIT = Object.freeze({ ok: 0, error: 1, usage: 2, notActive: 10, partial: 11 });

const COMMANDS = {
  init: { usage: 'tracvpn init', about: 'create this machine\'s wallet and device key (asks for an optional password)' },
  address: { usage: 'tracvpn address', about: 'show the wallet address, device key and exit key' },
  balance: { usage: 'tracvpn balance', about: 'balance of the wallet (TAP and ETH on Ethereum, TNK on Trac)' },
  status: { usage: 'tracvpn status', about: 'network, wallet, chain connection, plans, proxy and exit at a glance' },
  doctor: { usage: 'tracvpn doctor', about: 'check the setup and say how to fix what is missing' },
  config: { usage: 'tracvpn config [<key> <value>]', about: 'show settings, or set one', opts: ['confirm-mainnet', 'confirm-open'] },
  exits: { usage: 'tracvpn exits [add <name> <exitKey> | remove <name>]', about: 'exits you saved by name' },
  directory: { usage: 'tracvpn directory', about: 'listed exits, with prices, free access, load, response time and escrow history' },
  info: { usage: 'tracvpn info <exit>', about: 'an exit\'s operator, escrow history, prices and full cost of each plan' },
  buy: { usage: 'tracvpn buy <exit> --plan day|month [--max-total <amount>] [--device <key>]... [--yes]', about: 'buy a plan (shows the full cost first; asks before paying)', opts: ['plan', 'max-total', 'max-price', 'device', 'yes'] },
  connect: { usage: 'tracvpn connect [--plan-id <id> | --exit <exit>] [--port 1080] [--auth]', about: 'start the local SOCKS5 proxy (127.0.0.1) for your plan, or through a free exit', opts: ['plan-id', 'exit', 'port', 'auth'] },
  check: { usage: 'tracvpn check [--port 1080] [--auth <user:pass>]', about: 'show the IP address websites see through the running proxy', opts: ['port', 'auth'] },
  disconnect: { usage: 'tracvpn disconnect', about: 'stop the connection the running service holds (and Everything mode\'s tunnel)' },
  everything: { usage: 'tracvpn everything on|off', about: 'Everything mode: all of this computer\'s traffic through TracVPN, not only proxy apps (needs the system helper)' },
  helper: { usage: 'tracvpn helper status|install|uninstall', about: 'the system helper Everything mode needs (install shows an administrator prompt)' },
  'leak-check': { usage: 'tracvpn leak-check', about: 'what the internet sees through TracVPN and outside it, and whether IPv6 gets out' },
  plans: { usage: 'tracvpn plans [--recover | --complete <planId> | share <planId> | add <token>]', about: 'your plans, their state and time left', opts: ['recover', 'complete'] },
  tip: { usage: 'tracvpn tip <exit> <amount> | tracvpn tip --platform <amount> [--yes]', about: 'tip an exit\'s operator, or TracVPN itself (shows the total first; asks before sending)', opts: ['platform', 'yes'] },
  tips: { usage: 'tracvpn tips', about: 'tips you sent and whether they confirmed' },
  refund: { usage: 'tracvpn refund [<planId|lockId|all>] [--yes]', about: 'take back locks no exit activated (shows the amount first)', opts: ['yes'] },
  exit: { usage: 'tracvpn exit', about: 'run an exit node (needs exit.enabled true, and a price or free access)' },
  relay: { usage: 'tracvpn relay', about: 'run a blind relay for others: it forwards encrypted connections it cannot read' },
  relays: { usage: 'tracvpn relays', about: 'the relays this machine falls back to, and relays listed in the public directory' },
  start: { usage: 'tracvpn start [--data <dir>]', about: 'run TracVPN as a background service for AgentHub (control API, proxy, exit)' },
  stop: { usage: 'tracvpn stop', about: 'stop the running service' },
  health: { usage: 'tracvpn health', about: 'exit 0 when the service is running' },
  dashboard: { usage: 'tracvpn dashboard [--print]', about: 'open the local dashboard in your browser (--print: only show the one-time link); needs the service running', opts: ['print'] },
  mcp: { usage: 'tracvpn mcp', about: 'MCP server over stdio for agents (needs the service running)' },
  key: { usage: 'tracvpn key info|reveal [--eth] [--file <file>]', about: 'a wallet\'s public address (for AgentHub key checks); reveal --eth prints the Ethereum private key', opts: ['file', 'eth'] },
  version: { usage: 'tracvpn version', about: 'print the version' },
  help: { usage: 'tracvpn help [<command>]', about: 'this help, or help for one command' },
};

const OPTIONS = {
  plan: { type: 'string' }, 'max-total': { type: 'string' }, 'max-price': { type: 'string' }, device: { type: 'string', multiple: true },
  yes: { type: 'boolean', short: 'y' }, platform: { type: 'boolean' }, 'plan-id': { type: 'string' }, exit: { type: 'string' }, port: { type: 'string' }, auth: { type: 'string' },
  recover: { type: 'boolean' }, complete: { type: 'string' }, file: { type: 'string' }, eth: { type: 'boolean' }, 'confirm-mainnet': { type: 'boolean' }, 'confirm-open': { type: 'boolean' },
  print: { type: 'boolean' }, json: { type: 'boolean' }, data: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
};
const GLOBAL_OPTS = new Set(['json', 'data', 'help', 'version']);

function helpText() {
  const w = 52;
  const lines = Object.values(COMMANDS).map(c => (c.usage.length < w - 2 ? `  ${c.usage.padEnd(w)}${c.about}` : `  ${c.usage}\n  ${''.padEnd(w)}${c.about}`));
  return `tracvpn ${VERSION} — peer-to-peer VPN, paid in TAP on Ethereum (community app, not made by Trac Systems)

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
  --max-total <amount> the most you will pay in all, in the plan's token (TAP on Ethereum: the price; TNK on Trac:
                       price + network fees). On Ethereum the network fees are paid in ETH on top (shown first).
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
Networks: ethereum (TAP, the default), sepolia (test TAP), mainnet and testnet (TNK on Trac).
Switching to a real-money network needs --confirm-mainnet (or a yes on a terminal).`,
  relay: `A blind relay helps a client and an exit that cannot reach each other directly (both behind hard NATs).
It copies encrypted packets between them and cannot read them; it sees which two peers connect, when, and how much.
Its key is in <data>/relay-key.json: share it (others run: tracvpn config relays <key>), or list the relay in the
public relay directory: tracvpn config relay.listed true. Limit: relay.maxSessions (default 2048 connections).
For a server, see docs/RELAY.md (systemd unit).`,
  plans: `  --recover            check purchases that were interrupted and record what reached the chain
  --complete <planId>  lock parts of a month plan that a purchase did not finish
  share <planId>       print a token for another of your devices that is on the plan
  add <token>          import a plan shared from another device`,
  refund: 'Without an argument, refunds every lock of yours that can be refunded now. Network fees are not returned (gas in ETH on Ethereum, 0.03 TNK per lock on Trac).',
};

// ---- output helpers ----

let JSON_OUT = false;
let RUNNING = null; // the command being run
const out = (...a) => { if (!JSON_OUT) console.log(...a); };
const note = (...a) => console.error(...a); // progress and hints go to stderr, so stdout stays clean for scripts
const emit = (human, data) => { if (JSON_OUT) process.stdout.write(JSON.stringify(data, null, 2) + '\n'); else human(); };

/** Open a loopback dashboard link in the default browser. False when there is no way to (no desktop session). */
function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[\w./?=&-]*$/.test(url)) return false;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  try { const child = spawn(cmd, args, { detached: true, stdio: 'ignore' }); child.on('error', () => {}); child.unref(); return true; } catch { return false; }
}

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
      note('A wallet password encrypts the wallet files, so a copy of them alone cannot spend your money.');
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
    const net = NETWORKS[r.network];
    emit(() => {
      out(r.created ? 'Created a new wallet.' : 'Wallet already exists (unchanged).');
      out(`Network:    ${net.label}${r.real ? ` (real ${r.token})` : ` (test ${r.token}, no value)`}`);
      out(`Address:    ${r.address}`);
      out(`Device key: ${r.deviceKey}`);
      out(`Data:       ${r.data}`);
      out('');
      out('Next steps:');
      if (net.kind === 'evm') {
        out(`  1. Back up ${r.ethWalletFile} and ${r.walletFile} now, and ${r.plansFile} after you buy a plan. Losing them loses the money and plans in them.`);
        out(`  2. Send ${r.token} and a little ${net.gasToken} (for network fees) on ${net.label} to ${r.address}`);
        out(`  3. Buying is off until you set a spending limit: tracvpn config ${limitKey(r.network)} 25`);
        out('  4. Check the setup: tracvpn doctor   (free exits need none of this: tracvpn directory)');
        out('  5. Look at an exit, then buy: tracvpn info <exit key>   tracvpn buy <exit key> --plan day');
      } else {
        out(`  1. Back up ${r.walletFile} now, and ${r.plansFile} after you buy a plan. Losing them loses the money and plans in them.`);
        out('  2. Point TracVPN at a Trac node with native HTLC escrow (MSB 0.3): tracvpn config rpcUrl https://<node>');
        out(`  3. Send ${r.network} TNK to ${r.address}`);
        out('  4. Check the setup: tracvpn doctor');
        out('  5. Look at an exit, then buy: tracvpn info <exit key>   tracvpn buy <exit key> --plan day');
      }
    }, r);
  },

  async address() {
    const r = await app.address();
    emit(() => {
      out(`Network:    ${r.network}`);
      out(`Address:    ${r.address}`);
      if (r.ethAddress && r.ethAddress !== r.address) out(`Ethereum:   ${r.ethAddress}`);
      if (r.tracAddress && r.tracAddress !== r.address) out(`Trac:       ${r.tracAddress}`);
      if (r.deviceKey) out(`Device key: ${r.deviceKey}   (give this to "tracvpn buy --device" on another machine)`);
      if (r.exitKey) out(`Exit key:   ${r.exitKey}   (clients buy from this key)`);
    }, r);
  },

  async balance() {
    const r = await app.balance();
    emit(() => out(`${r.balance} ${r.token}${r.gasBalance !== undefined ? ` + ${r.gasBalance} ETH for network fees` : ''}${r.real ? '' : ' (test network, no value)'}  ${r.address}`), r);
    if (r.balanceUnits === '0') note(r.token === 'TNK' ? `To fund it, send ${r.network} TNK to ${r.address}. See README "Get test TNK".` : `To fund it, send ${r.token} and a little ETH (for network fees) on ${NETWORKS[r.network].label} to ${r.address}.`);
  },

  async status() {
    const data = dataDir();
    const r = (await isRunning(data)) ? await callControl(data, 'status') : { running: false, ...(await app.status()) };
    emit(() => {
      out(`TracVPN ${r.version}  ${NETWORKS[r.network]?.label ?? r.network}${r.real ? ` (REAL ${r.token})` : ` (test ${r.token})`}  service ${r.running ? 'running' : 'not running'}`);
      out(`Wallet:  ${r.address ?? clean(r.wallet?.error)}`);
      out(`Chain:   ${r.rpc.ok ? `connected${r.rpc.host ? ` via ${r.rpc.host}${r.rpc.own ? ' (your own RPC)' : ''}` : ''}, epoch ${r.rpc.epoch}` : `not connected: ${r.rpc.error} (needed for paid plans only)`}`);
      if (r.balance !== undefined) out(`Balance: ${r.balance} ${r.token}${r.gasBalance !== undefined ? ` + ${r.gasBalance} ETH for network fees` : ''}   (limit per plan: ${r.limit} ${r.token})`);
      if (r.plans) out(`Plans:   ${r.plans.length} (details: tracvpn plans)`);
      if (r.proxy) out(`Proxy:   ${r.proxy.listening ? `socks5h://127.0.0.1:${r.proxy.port}${r.proxy.free ? ' (free exit)' : ''}` : 'off'}`);
      if (r.exit) out(`Exit:    ${r.exit.running ? `running, load ${loadText(r.exit)}, ${r.exit.subscribedDevices} paid + ${r.exit.freeDevices ?? 0} free devices, ${r.exit.flows} connections${r.exit.paidOff ? ` (${r.exit.paidOff})` : ''}` : r.exit.error ? `not running: ${r.exit.error}` : 'off'}`);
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
        const n = NETWORKS[c.network];
        out(`network            ${c.network}${n?.real ? `  (REAL ${n.token.symbol})` : ''}`);
        out(`ethRpcUrl          ${process.env.TRACVPN_ETH_RPC_URL ? 'set in the environment (TRACVPN_ETH_RPC_URL)' : c.ethRpcUrl ? c.ethRpcUrl.replace(/^(https?:\/\/[^/]+).*/, '$1/…') : 'off (free public RPCs)'}`);
        out(`ethPublicRpcs      ${c.ethPublicRpcs ? c.ethPublicRpcs.join(',') : 'default'}`);
        out(`rpcUrl             ${c.rpcUrl}   (Trac networks)`);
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
        out(`exit.udp           ${c.exit.udp ?? 'paid'}   (paid plans only | all | off)`);
        out(`exit.quoteKeys     ${c.exit.quoteKeys?.length ? c.exit.quoteKeys.join(',') : 'off'}`);
        out(`exit.dailyGbCap    ${c.exit.dailyGbCap ?? 'off'}`);
        out(`limits.ethereumMaxPlanTap ${c.limits.ethereumMaxPlanTap}   limits.sepoliaMaxPlanTap ${c.limits.sepoliaMaxPlanTap}   limits.maxGasEth ${c.limits.maxGasEth}`);
        out(`limits.maxPlanTnk  ${c.limits.maxPlanTnk}   limits.mainnetMaxPlanTnk ${c.limits.mainnetMaxPlanTnk}`);
        out(`plans.testBeforePaying ${c.plans.testBeforePaying}`);
        out(`proxy.port         ${c.proxy.port}   proxy.auth ${c.proxy.auth}`);
        out(`relays             ${c.relays === null ? 'default (the project\'s relays)' : c.relays.length ? c.relays.join(',') : 'off'}`);
        out(`relay.enabled      ${c.relay.enabled}   relay.listed ${c.relay.listed}   relay.maxSessions ${c.relay.maxSessions}`);
      }, c);
      return;
    }
    if (args.length !== 2) throw usageError('Usage: tracvpn config <key> <value>');
    const [key, value] = args;
    let confirmMainnet = opts['confirm-mainnet'] === true;
    if (key === 'network' && NETWORKS[value]?.real && loadConfig().network !== value && !confirmMainnet && interactive()) {
      note(`${NETWORKS[value].label} uses REAL ${NETWORKS[value].token.symbol}. Plans you buy there cost real money.${value === 'mainnet' ? ' (The public Trac mainnet RPC has no native HTLC escrow yet.)' : ''}`);
      confirmMainnet = await confirm(`Switch to ${NETWORKS[value].label}?`);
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
          ...Object.entries(x.prices).map(([p, v]) => `${p} ${v} ${r.token}`)].filter(Boolean).join(', ') || (x.otherNetwork ? `sells on ${x.otherNetwork}` : 'no plans right now');
        out(`  ${(x.label ?? '(no label)').padEnd(22)} ${terms} | load ${loadText(x)} | ${x.rttMs} ms${Object.keys(x.prices).length ? ` | service test ${x.serviceTest ? 'available' : 'unavailable'}` : ''}`);
        out(`  ${''.padEnd(22)} ${x.exitKey}`);
        out(`  ${''.padEnd(22)} Record  ${recordText(x)}`);
      }
      out('Details: tracvpn info <exit key>. Save one: tracvpn exits add <name> <exit key>');
    }, r);
  },

  async info(args) {
    if (!args[0]) throw usageError(`Usage: ${COMMANDS.info.usage}`);
    note('Asking the exit over the peer-to-peer network...');
    const r = await app.exitInfo(args[0]);
    const evm = NETWORKS[loadConfig().network].kind === 'evm';
    const rows = Object.entries(r.prices).map(([p, price]) => {
      const q = priceQuote(p, price, { networkFee: evm ? 0n : DEFAULT_NETWORK_FEE, feeEnabled: !!r.fee.recipient, bps: BigInt(r.fee.bps) });
      return { plan: p, label: PLANS[p].label, length: epochsToText(PLANS[p].epochs), price, total: tnk(q.outlay), token: r.token, locks: PLANS[p].tranches, ...(!evm && { priceTnk: price, totalTnk: tnk(q.outlay) }) };
    });
    emit(() => {
      out(`Exit      ${r.exitKey}`);
      out(`Operator  ${r.operator ?? `paid on another network (${r.otherNetwork})`}`);
      out(`Load      ${loadText(r)}`);
      out(`Record    ${recordText(r)}`);
      out(`Tested    ${r.serviceTest ? 'yes, before each part is paid' : 'no (older exit software)'}`);
      out(r.fee.bps ? `Fee       ${r.fee.bps / 100}% platform fee to ${r.fee.recipient} (an older exit)` : 'Fee       none (TracVPN takes no fee)');
      if (r.free) {
        out(`Free      ${r.free.access === 'open' ? 'yes, for anyone' : 'by invitation (only device keys the operator added)'}${r.free.dailyGb ? `, up to ${r.free.dailyGb} GB a day` : ''}. No payment, no chain needed.`);
        out(`          ${r.free.howTo}`);
      }
      if (!rows.length) out('This exit sells no plans right now.');
      for (const x of rows) out(`  ${x.label.padEnd(9)} ${x.length.padEnd(7)} price ${x.price} ${x.token}   ${evm ? `+ network fees in ETH (${x.locks} lock${x.locks > 1 ? 's' : ''})` : `all-in ≈ ${x.total} ${x.token} (${x.locks} lock${x.locks > 1 ? 's' : ''})`}`);
      if (rows.length && !r.full?.paid) out(`Buy with: tracvpn buy ${r.exitKey} --plan ${rows[0].plan}`);
    }, { ...r, plans: rows, quotes: undefined });
  },

  async buy(args, opts) {
    const problems = [];
    if (!args[0]) problems.push('Name the exit: tracvpn buy <exit key or saved name> ...');
    if (opts['max-price'] !== undefined) problems.push('--max-price was replaced by --max-total, which also covers the platform and network fees.');
    if (!opts.plan) problems.push('Choose --plan day or --plan month (see prices with: tracvpn info <exit>).');
    else if (!Object.hasOwn(PLANS, opts.plan)) problems.push(`Unknown plan "${clean(opts.plan, 20)}". Plans: day, month.`);
    if (opts['max-total'] !== undefined && !/^\d{1,21}(\.\d{1,18})?$/.test(opts['max-total'])) problems.push('--max-total is an amount like 2.5.');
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
    if (!go && interactive() && !JSON_OUT) go = await confirm(`Pay ${q.total} ${q.token}${q.gas ? ` (+ up to ${q.gas.max} ${q.gas.token} network fees)` : ''}${q.real ? ` (REAL ${q.token})` : ''} now?`);
    if (!go) {
      emit(() => out(`Nothing paid. To pay: tracvpn buy ${q.exitKey} --plan ${q.plan} --max-total ${q.total} --yes`), { paid: false, quote: q, problems: [] });
      return;
    }
    const r = await app.buy({ ...base, confirmTotal: q.total, onProgress: progress });
    emit(() => {
      out(`${r.lockedAmount ? `Locked ${r.lockedAmount} ${r.token} in escrow.` : r.activated ? 'Activated.' : 'Funded escrow.'} Plan ID: ${r.planId}`);
      if (r.activated) out(`Active until ≈ ${r.activation.endsAt} (${est}). Start the proxy with: tracvpn connect`);
      else {
        out(`Not active yet: ${clean(r.activation.error)}`);
        if (r.activation.withheld) out(`To retry before the refund time, run: tracvpn connect --plan-id ${r.planId}`);
        else if (r.activation.code !== 'full') out(`Your ${r.token} is safe in escrow. Retry with "tracvpn connect"; if the exit never activates it, "tracvpn refund" returns it after the refund time.`);
      }
      if (!r.complete && !r.lockedAmount) out(`Only some parts were locked (missing: ${r.missingTranches.map(k => k + 1).join(', ')}). Finish with: tracvpn plans --complete ${r.planId}`);
    }, r);
    if (!r.activated) process.exitCode = EXIT.notActive;
    else if (!r.complete) process.exitCode = EXIT.partial;
  },

  async connect(_args, opts) {
    const port = portArg(opts.port);
    // With the service running, it holds the connection (Everything mode works only there; AgentHub's dashboard and
    // agents see it too). Without it, this command runs the proxy itself until Ctrl+C.
    if (await isRunning(dataDir())) {
      if (opts.auth !== undefined) throw usageError('--auth is for a proxy this command runs itself. With the service running, set proxy.auth in its settings.');
      if (opts.exit !== undefined && opts['plan-id'] !== undefined) throw usageError('Give --plan-id or --exit, not both.');
      note('Connecting through the running TracVPN service...');
      const r = await callControl(dataDir(), 'connect', { ...(opts.exit !== undefined && { exit: opts.exit }), ...(opts['plan-id'] !== undefined && { planId: opts['plan-id'] }), ...(opts.port !== undefined && { port }) }, { timeoutMs: 600_000 });
      emit(() => {
        out(r.already ? 'Already connected.' : `Connected${r.free ? ' (free exit)' : ''}. Proxy: ${r.proxy}`);
        if (r.scope) out(r.scope);
        if (r.everything?.error) out(r.everything.error);
        out('Stop with: tracvpn disconnect');
      }, r);
      return;
    }
    if (loadConfig(dataDir()).vpn?.everything === true) note('Everything mode needs the TracVPN service (tracvpn start, or start TracVPN in AgentHub). This command runs only the proxy.');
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
        out(`  Firefox: Settings > Network > Manual proxy: SOCKS Host 127.0.0.1, Port ${port}, SOCKS v5, and tick "Proxy DNS when using SOCKS v5"; in about:config set media.peerconnection.enabled to false (WebRTC skips the proxy)`);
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
      out(`  Firefox: Settings > Network > Manual proxy: SOCKS Host 127.0.0.1, Port ${port}, SOCKS v5, and tick "Proxy DNS when using SOCKS v5"; in about:config set media.peerconnection.enabled to false (WebRTC skips the proxy)`);
      out(`  Chrome:  start it with --proxy-server="socks5://127.0.0.1:${port}" --force-webrtc-ip-handling-policy=disable_non_proxied_udp (names resolve through the proxy; WebRTC cannot skip it)`);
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
        out(`  ${p.state}${left}`);
        if (p.tranchesBought < p.tranches) {
          const firstWithheld = p.detail.some(t => t.k === 0 && t.withheld);
          out(`  ${p.tranchesBought} of ${p.tranches} parts locked.${firstWithheld ? '' : ` Finish with tracvpn plans --complete ${p.planId}`}`);
        }
        if (p.tranches > 1 || p.state !== 'active') {
          for (const t of p.detail) {
            const note = t.withheld ? withheldText(t.withheld) : t.note ?? '';
            out(`    part ${t.k + 1}  ${t.state.padEnd(11)} ${note}`.trimEnd());
          }
        }
      }
    }, r);
  },

  async tip(args, opts) {
    const platform = opts.platform === true;
    const [exitArg, amountArg] = platform ? [null, args[0]] : args;
    const problems = [];
    if (!platform && !exitArg) problems.push('Name the exit whose operator you want to tip: tracvpn tip <exit> <amount>, or tip TracVPN: tracvpn tip --platform <amount>');
    if (!amountArg || !/^\d{1,12}(\.\d{1,18})?$/.test(amountArg)) problems.push('Give the tip as an amount, like 1 or 0.5.');
    if (problems.length) throw usageError(problems.join('\n'));
    const base = { exitKey: exitArg, to: platform ? 'platform' : 'operator', amount: amountArg };
    if (!platform) note('Asking the exit for its operator address...');
    const q = await app.tipQuote(base);
    if (!JSON_OUT) {
      out(`Tip ${q.recipient}${platform ? '' : ` (${q.to})`}`);
      out(`  Tip          ${q.amount} ${q.token}${q.real ? `  (REAL ${q.token})` : ''}`);
      out(q.gas ? `  Network fee  up to ${q.gas.max} ${q.gas.token}` : `  Network fee  ${q.networkFeeTnk} TNK`);
      out(`  Total        ${q.total} ${q.token}   (balance ${q.balance} ${q.token}${q.rpc ? `, sent through ${q.rpc}` : ''})`);
      out('  A tip is sent at once and cannot be refunded.');
    }
    if (!q.enough) throw new AppError('cannot_pay', `Not enough ${q.gas && !q.gas.enough ? `${q.gas.token} for the network fee` : q.token}: the tip needs ${q.total} ${q.token} and the balance is ${q.balance}. Nothing was sent.`);
    let go = opts.yes === true;
    if (!go && interactive() && !JSON_OUT) go = await confirm(`Send ${q.total} ${q.token}${q.real ? ` (REAL ${q.token})` : ''} now?`);
    if (!go) { emit(() => out('Nothing sent. Add --yes to send.'), { sent: false, quote: q }); return; }
    const r = await app.tip({ ...base, confirmTotal: q.total });
    emit(() => out(r.confirmed ? `Thank you! Sent ${r.amount} ${r.token} to ${r.recipient}. Transaction ${r.tx}` : `Sent to the network, not confirmed yet. Transaction ${r.tx}. Check with: tracvpn tips`), { sent: true, ...r });
  },

  async tips() {
    const r = await app.tips();
    emit(() => {
      if (!r.tips.length) return out('No tips sent yet. Tip an exit\'s operator with: tracvpn tip <exit> <amount>');
      for (const t of r.tips) out(`${new Date(t.at).toISOString().slice(0, 16).replace('T', ' ')}  ${String(t.amount).padStart(8)} ${t.token}  to ${t.platform ? 'TracVPN' : t.to.slice(0, 20) + '…'}  ${t.status}  ${String(t.tx ?? '-').slice(0, 18)}…`);
    }, r);
  },

  async refund(args, opts) {
    const target = args[0] ? (args[0] === 'all' ? 'all' : lockArg(args[0])) : 'all';
    const q = await app.refundQuote(target);
    if (!q.refundable.length) {
      emit(() => {
        out('Nothing is refundable right now.');
        for (const l of q.later) out(`  ${l.lockId.slice(0, 16)}… ${l.amount} ${q.token} refundable from epoch ${l.refundableFromEpoch} (≈ ${l.refundableAt}, ${est})`);
        for (const n of q.notRefundable) if (target !== 'all') out(`  ${n.lockId.slice(0, 16)}… ${n.reason}`);
      }, { refunded: false, quote: q });
      return;
    }
    if (!JSON_OUT) {
      out(`Refundable now: ${q.refund} ${q.token} from ${q.refundable.length} lock(s).${q.gas ? ` Network fees up to ${q.gas.max} ${q.gas.token}.` : ''} ${q.note}`);
    }
    let go = opts.yes === true;
    if (!go && interactive() && !JSON_OUT) go = await confirm(`Refund ${q.refund} ${q.token} to your wallet?`);
    if (!go) { emit(() => out('Nothing done. Add --yes to refund.'), { refunded: false, quote: q }); return; }
    const r = await app.refund({ target, confirmTotal: q.refund });
    emit(() => {
      out(`Refunded ${r.refundedTotal} ${r.token} to ${r.to}. ${r.note}`);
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
        out(`Prices:    ${Object.entries(r.prices).map(([p, v]) => `${p} ${v} ${r.token}`).join(', ')}  (you get the full price; TracVPN takes no fee)`);
        if (NETWORKS[r.network].kind === 'evm') out(`Gas:       this machine's Ethereum wallet ${r.claimer} pays the ETH network fee of each activation; keep a little ETH in it.`);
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
      note(`[exit] epoch ${s.epoch ?? '-'}: ${s.subscribedDevices} devices on ${s.activePlans} plans, ${s.freeDevices} free devices, ${s.flows} connections, earned ${tnk(BigInt(s.earnedUnits))} ${r.token} from ${s.claimedHere} activations`);
    }, 10 * 60_000);
    summary.unref();
    await waitForSignal();
    clearInterval(summary);
    note('Stopping...');
    await r.exit.close();
    await r.dht.destroy({ force: true });
  },

  async relay() {
    const r = await app.startRelay({ log: m => note(`[relay] ${m}`) });
    emit(() => {
      out(`Blind relay running. Relay key: ${r.relayKey}`);
      out(`Listed:    ${r.listed ? 'yes, in the public relay directory' : 'no (to list it: tracvpn config relay.listed true)'}`);
      out(`Others use it with: tracvpn config relays ${r.relayKey}`);
      out('It forwards encrypted connections it cannot read, only when a direct connection fails. Ctrl+C to stop.');
    }, { relayKey: r.relayKey, listed: r.listed });
    const summary = setInterval(() => {
      const s = r.relay.stats();
      note(`[relay] ${s.connections} connections, ${s.pairingsActive} relayed pairs active, ${s.pairingsMatched} paired since start, ${s.refused} refused (limit)`);
    }, 10 * 60_000);
    summary.unref();
    await waitForSignal();
    clearInterval(summary);
    note('Stopping...');
    await r.relay.close();
    await r.dht.destroy({ force: true });
  },

  async relays() {
    note('Looking up listed relays on the peer-to-peer network (about 10 seconds)...');
    const r = await app.relays();
    emit(() => {
      out(`Falling back to: ${r.using.length ? r.using.join(', ') : 'no relay'}${r.default ? ' (the project\'s relays)' : ''}`);
      out(r.listed.length ? `${r.listed.length} relay(s) in the public directory:` : 'No relays are listed in the public directory right now.');
      for (const k of r.listed) out(`  ${k}`);
      out(r.note);
      out('Choose relays: tracvpn config relays <key>[,<key>]   (default: the project\'s relays; off: none)');
    }, r);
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
    console.log(`TracVPN ${VERSION} running on ${s.network}${s.real ? ` (REAL ${s.token})` : ''}. Address ${s.address}. Chain ${s.rpc.ok ? `epoch ${s.rpc.epoch}${s.rpc.host ? ` via ${s.rpc.host}` : ''}` : 'not connected (run tracvpn doctor)'}.`);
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

  async disconnect() {
    const r = await callRunning('disconnect', {}, 60_000);
    emit(() => out(r.wasConnected ? 'Disconnected.' : 'Not connected.'), r);
  },

  async everything(args) {
    const on = args[0] === 'on' ? true : args[0] === 'off' ? false : null;
    if (on === null) throw usageError('Use: tracvpn everything on|off');
    const r = await callRunning('setEverything', { on }, 120_000);
    emit(() => {
      out(`Everything mode ${on ? 'on' : 'off'}${r.applies ? ` (${r.applies})` : ''}.`);
      if (r.everything?.active) out('All of this computer\'s traffic now goes through TracVPN.');
      if (r.everything?.error) out(r.everything.error);
    }, r);
  },

  async helper(args) {
    const sub = args[0] ?? 'status';
    if (sub === 'status') {
      const r = await callRunning('helperStatus', {});
      emit(() => out(!r.shipped ? 'This build has no system helper for this computer.' : r.running ? `System helper installed and running${r.version ? ` (${r.version})` : ''}.${r.tunnelUp ? ' Tunnel up.' : ''}` : 'System helper not installed. Install it with: tracvpn helper install'), r);
    } else if (sub === 'install' || sub === 'uninstall') {
      note(`Your system will ask for administrator approval${sub === 'install' ? ' to install the TracVPN system helper (a small service that creates a virtual network adapter for Everything mode)' : ' to remove the TracVPN system helper'}.`);
      const r = await callRunning(sub === 'install' ? 'helperInstall' : 'helperUninstall', {}, 300_000);
      emit(() => {
        if (r.needsTerminal) { out('Run this in a terminal, then check with "tracvpn helper status":'); out(`  ${r.command}`); return; }
        out(sub === 'install' ? `Installed${r.version ? ` (${r.version})` : ''}. Turn it on with: tracvpn everything on` : r.uninstalled ? 'Removed.' : 'Not removed.');
      }, r);
    } else throw usageError('Use: tracvpn helper status|install|uninstall');
  },

  async 'leak-check'() {
    note('Asking api.ipify.org what it sees, through TracVPN and outside it (about 10 seconds)...');
    const r = await callRunning('leakCheck', {}, 60_000);
    emit(() => {
      out(`Mode: ${r.mode === 'everything' ? 'Everything (all traffic)' : 'only apps set to use the proxy'}`);
      out(`Through TracVPN: ${r.exitAddress ?? 'not connected'}`);
      out(`Outside the proxy: ${r.directAddress ?? 'no answer'}${r.mode === 'everything' ? '' : ' (your own address; expected in this mode)'}`);
      out(`IPv6 directly: ${r.ipv6Direct ?? 'blocked or not available'}`);
      out(r.protected ? 'Protected.' : 'Not fully protected.');
      for (const f of r.findings) out(`  ${f}`);
      for (const n of r.notes ?? []) out(`  ${n}`);
    }, r);
  },

  async dashboard(args, opts) {
    const data = dataDir();
    if (!(await isRunning(data))) throw new Error('TracVPN is not running. Start it from AgentHub or run: tracvpn start');
    const r = await callControl(data, 'dashboardTicket', {}, { timeoutMs: 10_000 });
    const opened = !opts.print && !JSON_OUT && openBrowser(r.url);
    emit(() => out(opened ? `Opened the dashboard in your browser. If it did not open, use this link within ${r.expiresIn} s (works once): ${r.url}` : `Open within ${r.expiresIn} s (works once): ${r.url}`), { ...r, opened: !!opened });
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
    if (opts.eth) {
      // The Ethereum wallet (keystore v3): its address, or (reveal) its private key for importing into another wallet.
      const { ethWalletFile, ethWalletInfo, loadEthWallet } = await import('../src/store.mjs');
      let file = opts.file ? resolve(opts.file) : ethWalletFile(dataDir());
      if (existsSync(join(file, 'eth-wallet.json'))) file = join(file, 'eth-wallet.json');
      if (args[0] === 'info') {
        let address;
        try { address = ethWalletInfo(file).address; } catch { throw new Error('Could not open that Ethereum wallet file (wrong file or password).'); }
        const { checksumAddress } = await import('../src/eth/core.mjs');
        process.stdout.write(JSON.stringify({ address: checksumAddress(address), note: 'Ethereum wallet: pays plans in TAP and their network fees in ETH; receives refunds; on an exit, pays the gas of activations. Standard keystore file (MetaMask: Import account > JSON file).' }, null, 2) + '\n');
        return;
      }
      if (args[0] === 'reveal') {
        if (opts.file) throw usageError('reveal reads this machine\'s own Ethereum wallet only.');
        const w = loadEthWallet(dataDir());
        process.stdout.write(JSON.stringify({ value: '0x' + w.privateKey.toString('hex') }) + '\n');
        return;
      }
    }
    if (args[0] !== 'info') throw usageError(`Usage: ${COMMANDS.key.usage}`);
    const { importFromFile } = await import('trac-wallet');
    const { walletPassword } = await import('../src/store.mjs');
    const { tracConfig } = await import('../src/rails/htlc.mjs');
    const { tracNetworkFor } = await import('../src/store.mjs');
    const network = tracNetworkFor(loadConfig().network);
    let file = opts.file ? resolve(opts.file) : walletFile(dataDir());
    if (existsSync(join(file, 'keypair.json'))) file = join(file, 'keypair.json');
    let address;
    try { address = (await importFromFile(file, walletPassword(), tracConfig(network).addressPrefix)).address; } catch { throw new Error('Could not open that wallet file (wrong file or password).'); }
    process.stdout.write(JSON.stringify({ address, network, note: `Trac ${network} wallet: this install's root key (it encrypts the plan store); on Trac networks it pays for plans, receives refunds and (on an exit) submits claims.` }, null, 2) + '\n');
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

function printQuote(q) {
  const row = (label, value) => out(`  ${label.padEnd(24)}${value}`);
  out(`${q.label} (${q.length}) from ${q.operator}${q.real ? `   ** ${q.networkInfo.label.toUpperCase()}: REAL ${q.token} **` : ''}`);
  row('Exit load', loadText(q));
  row('Service test', `${q.serviceTest ? 'available' : 'unavailable'} (${q.testBeforePaying ? 'required' : 'older exits allowed'})`);
  row('Price to operator', `${q.price} ${q.token}`);
  if (q.platformFee !== '0') row('Platform fee (older exit)', `${q.platformFee} ${q.token}`);
  if (q.gas) row(`Network fees (${q.gas.transactions} tx)`, `≈ ${q.gas.estimate} ${q.gas.token}, at most ${q.gas.max} ${q.gas.token}   (you have ${q.gas.balance} ${q.gas.token})`);
  else row(`Network fee (${q.tranches} lock${q.tranches > 1 ? 's' : ''})`, `${q.networkFee} ${q.token}`);
  row('Total now', `${q.total} ${q.token}   (balance ${q.balance} ${q.token}, your limit ${q.limit} ${q.token})`);
  row('Runs', `from now until ≈ ${q.endsAt} (${est})`);
  if (q.tranches > 1) {
    out(`  The ${q.tranches} escrow parts each cover ${q.trancheLength}.`);
    for (const s of q.schedule) out(`    part ${s.k + 1}: ${s.amount}${s.fee !== '0' ? ` + ${s.fee} fee` : ''} ${q.token}, from ≈ ${s.startsAt}`);
  }
  for (const t of q.terms) out(`  • ${t}`);
}

function loadText({ load = 'unknown', full }) {
  const modes = [full?.paid && 'paid', full?.free && 'free'].filter(Boolean);
  return modes.length ? `${load} (${modes.join(' and ')} full)` : load;
}

function recordText({ record, recordReason }) {
  if (!record) return recordReason ?? 'Unavailable';
  if (record.status === 'syncing') return 'Syncing escrow history in the TracVPN service';
  if (record.status === 'none') return 'No observed TAP escrow locks';
  const share = record.refundedShare === null ? '' : ` (${record.refundedShare}% of closed)`;
  return `Since ${record.since.slice(0, 10)} | 90 days: ${record.activated} claimed, ${record.refunded} refunded${share}, ${record.open} open, ${record.buyers} makers (${record.returningBuyers} returning)`;
}

function progress(e) {
  const part = e.k !== undefined ? ` (part ${e.k + 1})` : '';
  const text = {
    quote: 'Getting a fresh quote...', approve: 'Allowing the escrow contract to take this plan\'s TAP...',
    approve_sent: `Approval sent (${e.tx}). Waiting for Ethereum...`, lock: `Signing the payment${part}...`,
    signed: e.tx ? `Signed${part}. Transaction ${e.tx}` : `Signed${part}. Lock ID ${e.lockId}`,
    broadcast: `Sent to the network${part}. Waiting for it to confirm (can take a few minutes; do not close this)...`,
    confirmed: `Confirmed on chain${part}${e.lockId ? `, lock ID ${e.lockId}` : ''}.`, activate: 'Checking service and asking the exit to activate the first part. This can take a few minutes.',
  }[e.step];
  if (text) note(text);
}

function sessionLine(e) {
  if (e.type === 'activated') return `Part ${e.k + 1} activated; admitted until epoch ${e.cutoffEpoch}.`;
  if (e.type === 'joined') return `Joined part ${e.k + 1}; admitted until epoch ${e.cutoffEpoch}.`;
  if (e.withheld) return `Part ${e.k + 1}. ${withheldText(e.withheld)}`;
  if (e.type === 'refused') return `The exit refused part ${e.k + 1}: ${e.error}`;
  return `Note: ${e.error ?? e.type}`;
}

function withheldText(part) {
  const time = `epoch ${part.refundableFromEpoch}${part.refundableAt ? ` (about ${part.refundableAt})` : ''}`;
  return part.priorReleaseUnknown
    ? `${part.reason} This attempt withheld the secret. If the lock stays in escrow, refund it from ${time}.`
    : `Not paid. ${part.reason} Refund from ${time}.`;
}

// The address websites see: an HTTPS request to api.ipify.org through the local SOCKS proxy.
async function callRunning(method, params, timeoutMs = 30_000) {
  const data = dataDir();
  if (!(await isRunning(data))) throw new Error('TracVPN is not running. Start it from AgentHub or run: tracvpn start');
  return callControl(data, method, params, { timeoutMs });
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
