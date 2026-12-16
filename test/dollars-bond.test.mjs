// Dollar prices, the directory deposit ("bond") and agent spending limits (0.5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { App } from '../src/app.mjs';
import { VpnDaemon } from '../src/daemon.mjs';
import { Exit } from '../src/exit.mjs';
import { setConfig, loadConfig, ensureWallet } from '../src/store.mjs';
import { signBond, verifyBond } from '../src/directory.mjs';
import { newKeyPairHex, keyPairFromHex } from '../src/keys.mjs';
import { TOOLS } from '../src/mcp.mjs';
import { toUnits } from '../src/tip.mjs';

const green = (usd = 0.1) => ({ get: async () => ({ ok: true, usd, at: Date.now(), trust: 'green', source: 'gator' }) });
const red = { get: async () => ({ ok: false, usd: 0.1, at: Date.now(), trust: 'red', source: 'gator', reason: 'not confirmed' }) };
const home = t => { const d = mkdtempSync(join(tmpdir(), 'tracvpn-usd-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

function fakeRpc(balances = {}) {
  const rpc = { broadcasts: 0, txs: new Map() };
  rpc.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/v1/fee') return json({ fee: '30000000000000000' });
    if (u.pathname === '/v1/txv') return json({ txv: 'ab'.repeat(32) });
    if (u.pathname.startsWith('/v1/balance/')) return json({ balance: String(balances[u.pathname.split('/')[3]] ?? 0n) });
    if (u.pathname === '/v1/broadcast-transaction') {
      rpc.broadcasts++;
      const p = JSON.parse(Buffer.from(JSON.parse(opts.body).payload, 'base64').toString());
      rpc.txs.set(p.tro.tx, { txDetails: { type: 13, address: p.address, tro: { tx: p.tro.tx, to: p.tro.to, am: BigInt('0x' + p.tro.am).toString() } } });
      return json({ result: {} });
    }
    if (u.pathname.startsWith('/v1/tx/')) { const t = rpc.txs.get(u.pathname.split('/')[3]); return t ? json(t) : new Response('{}', { status: 404 }); }
    return new Response('{}', { status: 404 });
  };
  return rpc;
}

test('an exit priced in dollars quotes TNK at the confirmed price, and stops offering the plan without one', async t => {
  const { wallet } = await ensureWallet('mainnet', home(t));
  const keyPair = keyPairFromHex(newKeyPairHex());
  const make = usd => {
    const exit = new Exit({ dht: {}, keyPair, rail: {}, operator: wallet.address, prices: { day: '5' }, pricesUsd: { month: '3' }, usd, free: {} });
    exit.epoch = { value: 1000n, at: Date.now() };
    return exit;
  };
  const priced = make(green(0.1));
  await priced.refreshUsd();
  const info = priced.info();
  assert.deepEqual(info.prices, { day: '5', month: '30' }); // $3 at $0.10
  assert.equal(info.quotes.month.price, toUnits('30').toString());
  assert.deepEqual(info.pricesUsd, { month: '3' });

  const dark = make(red);
  await dark.refreshUsd();
  assert.deepEqual(dark.info().prices, { day: '5' }, 'no confirmed price: the dollar plan is not offered');
  assert.equal(dark.info().quotes.month, undefined);

  const cheap = make(green(100)); // $3 at $100 is 0.03 TNK, under the 0.6 TNK minimum: not offered
  await cheap.refreshUsd();
  assert.equal(cheap.info().prices.month, undefined);
});

test('the deposit signature binds the payout wallet to one exit key', async t => {
  const { wallet } = await ensureWallet('testnet', home(t));
  const other = (await ensureWallet('testnet', home(t))).wallet;
  const exitKey = 'ab'.repeat(32);
  const bond = signBond(wallet, exitKey);
  assert.equal(verifyBond(bond, exitKey, wallet.address), true);
  assert.equal(verifyBond(bond, 'cd'.repeat(32), wallet.address), false, 'not for another exit');
  assert.equal(verifyBond(bond, exitKey, other.address), false, 'not for another address');
  assert.equal(verifyBond({ ...bond, sig: '00'.repeat(64) }, exitKey, wallet.address), false);
  assert.equal(verifyBond(null, exitKey, wallet.address), false);
});

test('directory: shows the TNK a listed exit holds, and hides exits below directory.minBondTnk', async t => {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const bootstrap = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',');
  process.env.TRACVPN_WALLET_PASSWORD = '';
  const start = async label => {
    const h = home(t);
    for (const [k, v] of [['dhtBootstrap', bootstrap], ['exit.enabled', 'true'], ['exit.lanClients', 'true'], ['exit.free', 'invite'], ['rpcUrl', 'http://127.0.0.1:1'], ['exit.listed', 'true'], ['exit.label', label]]) setConfig(k, v, h);
    const app = new App({ home: h });
    await app.init();
    const r = await app.startExit();
    t.after(async () => { await r.exit.close(); await r.dht.destroy({ force: true }); });
    return r;
  };
  const rich = await start('Rich'), poor = await start('Poor');
  await new Promise(r => setTimeout(r, 500));

  const balances = { [rich.payout]: toUnits('500'), [poor.payout]: toUnits('5') };
  const h = home(t);
  setConfig('dhtBootstrap', bootstrap, h);
  const client = new App({ home: h, fetchImpl: fakeRpc(balances).fetch });
  await client.init();
  const all = await client.directory({ timeoutMs: 5000 });
  const byLabel = Object.fromEntries(all.exits.map(e => [e.label, e]));
  assert.equal(byLabel.Rich.bondTnk, '500');
  assert.equal(byLabel.Poor.bondTnk, '5');

  setConfig('directory.minBondTnk', '100', h);
  const filtered = await client.directory({ timeoutMs: 5000 });
  assert.deepEqual(filtered.exits.map(e => e.label), ['Rich']);
  assert.equal(filtered.hiddenBelowBond, 1);
  assert.equal(filtered.minBondTnk, '100');
});

test('agent payments stop at the spending limit; refunds and the person at the terminal are not limited', async t => {
  const h = home(t);
  const balances = {};
  const rpc = fakeRpc(balances);
  const app = new App({ home: h, fetchImpl: rpc.fetch, usdPrice: green(0.5) });
  const { address } = await app.init();
  balances[address] = toUnits('20');
  setConfig('agentSpend.dailyTnk', '3', h);
  setConfig('agentSpend.agents.claude-code.dailyTnk', '1.5', h);
  assert.equal(loadConfig(h).agentSpend.agents['claude-code'].dailyTnk, '1.5');
  assert.throws(() => setConfig('agentSpend.dailyTnk', 'lots', h), /spending limit/);

  const daemon = new VpnDaemon({ app });
  const tip = (amount, _agent) => daemon.agentMoney('tip', { to: 'platform', amount, confirmTnk: (Number(amount) + 0.03).toFixed(2), again: true, _agent });
  await tip('1.00', 'claude-code');
  await assert.rejects(tip('1.00', 'claude-code'), /claude-code's limit is 1.5 TNK a day/);
  await tip('1.00', 'other');
  await assert.rejects(tip('1.00', 'other'), /agents' limit is 3 TNK a day/);
  assert.equal(rpc.broadcasts, 2);
  const s = await app.agentSpend();
  assert.equal(s.all.spent24hTnk, '2.06');
  assert.equal(s.all.spent24hUsd, '1.03');

  await app.tip({ to: 'platform', amount: '2', confirmTnk: '2.03', again: true }); // the CLI at a terminal, or the owner
  assert.equal(rpc.broadcasts, 3);

  const q = await app.tipQuote({ to: 'platform', amountUsd: '1' });
  assert.equal(q.amountTnk, '2');
  assert.equal(q.totalUsd, '$1.02');
  setConfig('agentSpend.dailyTnk', 'none', h);
  assert.equal(loadConfig(h).agentSpend.dailyTnk, null);
  assert.ok(['vpn_usd', 'vpn_spend'].every(n => TOOLS.some(x => x[0] === n)));
});

test('dollar settings: exit prices in dollars and the price source', t => {
  const h = home(t);
  setConfig('exit.pricesUsd.month', '3.50', h);
  assert.equal(loadConfig(h).exit.pricesUsd.month, '3.50');
  setConfig('exit.pricesUsd.month', 'off', h);
  assert.equal(loadConfig(h).exit.pricesUsd.month, undefined);
  assert.throws(() => setConfig('exit.pricesUsd.day', '1.234', h), /dollar price/);
  setConfig('usd.source', 'off', h);
  assert.equal(loadConfig(h).usd.source, 'off');
  assert.throws(() => setConfig('usd.source', 'coingecko', h), /gator or off/);
});
