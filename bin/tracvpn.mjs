#!/usr/bin/env node
// tracvpn: peer-to-peer VPN on Trac. Plans are paid in TNK through native HTLC escrow; traffic runs over HyperDHT.
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import DHT from 'hyperdht';
import { dataDir, privateDir, loadConfig, setConfig, ensureWallet, loadWallet, PlanStore } from '../src/store.mjs';
import { loadOrCreateKeyPair, readKeyPair } from '../src/keys.mjs';
import { HtlcRail, tracConfig } from '../src/rails/htlc.mjs';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';
import { ExitPolicy } from '../src/policy.mjs';
import { buildPlanLock, decodeMetadata } from '../src/subscription.mjs';
import { PLANS, quote, windowOf } from '../src/plans.mjs';
import { units, tnk, parseUnits } from '../src/units.mjs';
import { FEE_BPS, feePercent, prefixOf } from '../src/fee.mjs';

const HELP = `tracvpn — peer-to-peer VPN on Trac Network

  tracvpn init                                   create this machine's wallet and device key
  tracvpn address                                show the wallet address, device key and exit key
  tracvpn balance                                TNK balance of the wallet
  tracvpn config [<key> <value>]                 show settings, or set one
  tracvpn exit                                   run an exit node (needs exit.enabled true and a price)
  tracvpn info <exitKey>                         an exit's operator, prices and fee
  tracvpn buy <exitKey> --plan day|month --max-price <TNK> [--yes]
                                                 pay for a plan (shows the cost; pays only with --yes)
  tracvpn connect [--lock <lockId>] [--port 1080]
                                                 start the local SOCKS5 proxy (127.0.0.1) through your plan's exit
  tracvpn plans                                  your plans and their state on chain
  tracvpn refund <lockId>                        take back a plan the exit never activated (after ~1 hour)

Settings: network (testnet|mainnet), rpcUrl, exit.enabled, exit.prices.day, exit.prices.month, dhtBootstrap
Data: ${dataDir()}  (set TRACVPN_HOME to change; TRACVPN_WALLET_PASSWORD if the wallet has a password)`;

const HEX32 = /^[0-9a-f]{64}$/;
const out = (...a) => console.log(...a);

function exitKeyArg(v) {
  const k = String(v ?? '').toLowerCase();
  if (!HEX32.test(k)) throw new Error('Give the exit key as 64 hex characters (from "tracvpn exit" on the exit machine).');
  return k;
}

function lockIdArg(v) {
  const k = String(v ?? '').toLowerCase();
  if (!HEX32.test(k)) throw new Error('A lock ID is 64 hex characters.');
  return k;
}

const home = () => dataDir();
const deviceKeyFile = () => join(home(), 'device-key.json');
const exitKeyFile = () => join(home(), 'exit-key.json');

function makeDht(config) {
  return new DHT(config.dhtBootstrap ? { bootstrap: config.dhtBootstrap } : {});
}

function railFor(config, wallet) {
  return new HtlcRail({ rpcUrl: config.rpcUrl, wallet, config: tracConfig(config.network) });
}

async function withDht(config, fn) {
  const dht = makeDht(config);
  try { return await fn(dht); } finally { await dht.destroy({ force: true }); }
}

function waitForSignal() {
  return new Promise(resolve => {
    const done = () => { process.off('SIGINT', done); process.off('SIGTERM', done); resolve(); };
    process.on('SIGINT', done);
    process.on('SIGTERM', done);
  });
}

const commands = {
  async init() {
    const config = loadConfig();
    privateDir(home());
    const { wallet, created } = await ensureWallet(config.network);
    const device = loadOrCreateKeyPair(deviceKeyFile());
    out(created ? 'Created a new wallet.' : 'Wallet already exists (unchanged).');
    out(`Network:    ${config.network}`);
    out(`Address:    ${wallet.address}`);
    out(`Device key: ${device.publicKey.toString('hex')}`);
    out(`Data:       ${home()}  (back up ${join(home(), 'wallet', 'keypair.json')})`);
  },

  async address() {
    const config = loadConfig();
    const wallet = await loadWallet(config.network);
    out(`Network:    ${config.network}`);
    out(`Address:    ${wallet.address}`);
    try { out(`Device key: ${readKeyPair(deviceKeyFile()).publicKey.toString('hex')}`); } catch {}
    try { out(`Exit key:   ${readKeyPair(exitKeyFile()).publicKey.toString('hex')}`); } catch {}
  },

  async balance() {
    const config = loadConfig();
    const wallet = await loadWallet(config.network);
    out(`${tnk(await railFor(config, wallet).balance())} TNK  (${wallet.address})`);
  },

  async config(args) {
    if (args.length === 0) { out(JSON.stringify(loadConfig(), null, 2)); return; }
    if (args.length !== 2) throw new Error('Usage: tracvpn config <key> <value>');
    out(JSON.stringify(setConfig(args[0], args[1]), null, 2));
  },

  async exit() {
    const config = loadConfig();
    if (config.exit.enabled !== true) {
      throw new Error('Running an exit sends other people\'s traffic out from this machine\'s internet connection. '
        + 'Only do this where you are allowed to. To turn it on: tracvpn config exit.enabled true');
    }
    const prices = Object.fromEntries(Object.entries(config.exit.prices).filter(([p]) => Object.hasOwn(PLANS, p)));
    if (Object.keys(prices).length === 0) throw new Error('Set at least one price first, e.g. tracvpn config exit.prices.day 1.5');
    const wallet = await loadWallet(config.network);
    const rail = railFor(config, wallet);
    try { await rail.currentEpoch(); } catch (err) {
      throw new Error(`The Trac RPC (${config.network}) cannot serve plans: ${err.message}`);
    }
    const keyPair = loadOrCreateKeyPair(exitKeyFile());
    const dht = makeDht(config);
    const exit = new Exit({ dht, keyPair, rail, operator: wallet.address, prices, policy: new ExitPolicy() });
    await exit.start();
    out(`Exit running on ${config.network}.`);
    out(`Exit key: ${keyPair.publicKey.toString('hex')}   (clients: tracvpn buy <exit key> ...)`);
    out(`Paid to:  ${wallet.address}`);
    out(`Prices:   ${Object.entries(prices).map(([p, v]) => `${p} ${v} TNK`).join(', ')}  (+${feePercent()} platform fee paid by the client)`);
    out('Blocked:  private and local networks, this machine\'s public address, mail ports 25/465/587. Ctrl+C to stop.');
    await waitForSignal();
    out('Stopping...');
    await exit.close();
    await dht.destroy({ force: true });
  },

  async info(args) {
    const exitKey = exitKeyArg(args[0]);
    const config = loadConfig();
    const device = loadOrCreateKeyPair(deviceKeyFile());
    const res = await withDht(config, dht => new Client({ dht, keyPair: device, exitKey }).info());
    if (res?.ok !== true) throw new Error(res?.error || 'The exit did not answer.');
    out(JSON.stringify(res, null, 2));
  },

  async buy(args, opts) {
    const exitKey = exitKeyArg(args[0]);
    const plan = opts.plan;
    if (!plan || !Object.hasOwn(PLANS, plan)) throw new Error('Choose --plan day or --plan month.');
    if (!opts['max-price']) throw new Error('Give --max-price <TNK>: the most you will pay the operator for this plan.');
    const maxPrice = units(String(opts['max-price']));
    const config = loadConfig();
    const wallet = await loadWallet(config.network);
    const device = loadOrCreateKeyPair(deviceKeyFile());
    const rail = railFor(config, wallet);
    const store = new PlanStore(wallet);

    await withDht(config, async dht => {
      const client = new Client({ dht, keyPair: device, exitKey });
      const info = await client.info();
      if (info?.ok !== true) throw new Error(info?.error || 'The exit did not answer.');
      if (typeof info.operator !== 'string' || prefixOf(info.operator) !== tracConfig(config.network).addressPrefix) {
        throw new Error(`This exit is not on ${config.network}.`);
      }
      const price = info.prices?.[plan];
      if (typeof price !== 'string' || !/^\d{1,21}(\.\d{1,18})?$/.test(price)) throw new Error(`This exit does not sell the ${plan} plan.`);
      if (units(price) > maxPrice) throw new Error(`The exit asks ${price} TNK, above your --max-price ${tnk(maxPrice)}.`);

      const networkFee = await rail.networkFee();
      const q = quote(plan, price, { networkFee });
      const epoch = await rail.currentEpoch();
      const built = buildPlanLock({ plan, price, operator: info.operator, client: wallet.address, devices: [device.publicKey.toString('hex')], currentEpoch: epoch });
      const total = built.lock.amount + built.lock.fee + networkFee;
      const balance = await rail.balance();

      out(`${PLANS[plan].label} from ${info.operator}`);
      out(`  Price to operator:  ${tnk(built.lock.amount)} TNK`);
      out(`  Platform fee (${Number(FEE_BPS) / 100}%): ${tnk(built.lock.fee)} TNK`);
      out(`  Network fee:        ${tnk(networkFee)} TNK`);
      out(`  Total:              ${tnk(total)} TNK   (balance ${tnk(balance)} TNK)`);
      out(`  Length:             ${PLANS[plan].epochs} epochs (~${plan === 'day' ? '24 hours' : '30 days'}) from activation epoch ${epoch}`);
      if (q.am !== built.lock.amount) throw new Error('Internal price mismatch; nothing was paid.');
      if (balance < total) throw new Error('Not enough TNK for this plan. Nothing was paid.');
      if (!opts.yes) { out('Nothing paid. Run again with --yes to pay.'); return; }

      const record = { network: config.network, exitKey, operator: info.operator, plan, secret: built.secret, devices: [device.publicKey.toString('hex')], startEpoch: epoch.toString(), state: 'locking' };
      const { lockId } = await rail.lock(built.lock, { onPrepared: id => store.put(id, record) });
      store.put(lockId, { ...record, state: 'locked' });
      out(`Paid into escrow. Lock ID: ${lockId}`);
      const res = await client.subscribe({ lockId, secret: built.secret });
      if (res.ok) {
        store.put(lockId, { ...record, state: 'active' });
        out(`Active until epoch ${res.cutoffEpoch}. Start the proxy with: tracvpn connect`);
      } else {
        out(`Not activated yet: ${res.error}`);
        out('Your TNK is safe in escrow: retry with "tracvpn connect", or after the claim window run "tracvpn refund ' + lockId + '".');
      }
    });
  },

  async connect(_args, opts) {
    const config = loadConfig();
    const wallet = await loadWallet(config.network);
    const device = loadOrCreateKeyPair(deviceKeyFile());
    const all = new PlanStore(wallet).all();
    let lockId = opts.lock ? lockIdArg(opts.lock) : null;
    if (!lockId) {
      const mine = Object.entries(all).filter(([, r]) => r.network === config.network && r.state !== 'refunded');
      if (mine.length === 0) throw new Error('No plan found. Buy one with: tracvpn buy <exit key> --plan day --max-price <TNK>');
      lockId = mine[mine.length - 1][0];
    }
    const record = all[lockId];
    if (!record) throw new Error('That lock is not one of your plans.');
    const port = opts.port === undefined ? 1080 : Number(opts.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be 1-65535.');

    const dht = makeDht(config);
    const client = new Client({ dht, keyPair: device, exitKey: record.exitKey });
    try {
      const res = await client.subscribe({ lockId, secret: record.secret });
      if (!res.ok) throw new Error(`The exit did not accept the plan: ${res.error}`);
      await client.listenSocks({ host: '127.0.0.1', port });
      out(`SOCKS5 proxy on 127.0.0.1:${port}  (plan ${record.plan}, active until epoch ${res.cutoffEpoch}). Ctrl+C to stop.`);
      out(`Try: curl --socks5-hostname 127.0.0.1:${port} https://example.com`);
      await waitForSignal();
    } finally {
      await client.close();
      await dht.destroy({ force: true });
    }
  },

  async plans() {
    const config = loadConfig();
    const wallet = await loadWallet(config.network);
    const rail = railFor(config, wallet);
    const all = Object.entries(new PlanStore(wallet).all()).filter(([, r]) => r.network === config.network);
    if (all.length === 0) { out('No plans.'); return; }
    let now = null;
    try { now = await rail.currentEpoch(); } catch {}
    for (const [lockId, r] of all) {
      let status = 'unknown (RPC unreachable)';
      try {
        const e = await rail.get(lockId);
        status = e ? e.status : 'not on chain (never broadcast)';
        const meta = e && decodeMetadata(e.metadata);
        if (meta && e.status === 'CLAIMED' && now !== null) {
          const w = windowOf(meta.plan, meta.start);
          status += now < w.cutoff ? ` — active, ${w.cutoff - now} epochs left` : ' — ended';
        }
        if (e?.status === 'PENDING' && now !== null) {
          status += now >= BigInt(e.refundEpoch) ? ' — refundable now' : ` — refundable from epoch ${e.refundEpoch}`;
        }
      } catch {}
      out(`${lockId}  ${r.plan}  exit ${r.exitKey.slice(0, 12)}…  ${status}`);
    }
  },

  async refund(args) {
    const lockId = lockIdArg(args[0]);
    const config = loadConfig();
    const wallet = await loadWallet(config.network);
    const rail = railFor(config, wallet);
    const store = new PlanStore(wallet);
    const record = store.get(lockId);
    if (!record) throw new Error('That lock is not one of your plans.');
    const e = await rail.get(lockId);
    if (!e) throw new Error('That lock is not on chain.');
    if (e.status !== 'PENDING') throw new Error(`The lock is ${e.status}; only a lock the exit never activated can be refunded.`);
    const now = await rail.currentEpoch();
    if (now < BigInt(e.refundEpoch)) throw new Error(`Refund opens at epoch ${e.refundEpoch} (now ${now}).`);
    await rail.refund({ lockId });
    store.put(lockId, { ...record, state: 'refunded' });
    out(`Refunded ${tnk(parseUnits(e.amount) + parseUnits(e.additionalFeeAmount))} TNK to ${wallet.address}.`);
  },
};

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      plan: { type: 'string' }, 'max-price': { type: 'string' }, yes: { type: 'boolean' },
      lock: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help || cmd === 'help') { out(HELP); return; }
  if (!Object.hasOwn(commands, cmd)) throw new Error(`Unknown command "${cmd}". Run: tracvpn help`);
  await commands[cmd](rest, values);
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  err => { console.error(`Error: ${err.message}`); process.exit(1); },
);
