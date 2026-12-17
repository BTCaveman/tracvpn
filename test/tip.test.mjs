// Tips: a plain TNK transfer to an exit's operator or to TracVPN, through a Trac RPC (Trac's public one on mainnet).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { App } from '../src/app.mjs';
import { setConfig, loadConfig } from '../src/store.mjs';
import { FEE_RECIPIENTS } from '../src/fee.mjs';
import { TOOLS, checkConsent } from '../src/mcp.mjs';
import { PUBLIC_RPC, toUnits } from '../src/tip.mjs';

/** A fake Trac RPC: balances, fee, txv, broadcast and confirmed lookups. */
function fakeRpc(balances = {}) {
  const fee = 30_000_000_000_000_000n;
  const rpc = { txs: new Map(), broadcasts: 0, urls: [] };
  rpc.fetch = async (url, opts = {}) => {
    rpc.urls.push(String(url));
    const u = new URL(url);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/v1/fee') return json(200, { fee: fee.toString() });
    if (u.pathname === '/v1/txv') return json(200, { txv: 'ab'.repeat(32) });
    if (u.pathname.startsWith('/v1/balance/')) return json(200, { balance: String(balances[u.pathname.split('/')[3]] ?? 0n) });
    if (u.pathname === '/v1/broadcast-transaction') {
      rpc.broadcasts++;
      const p = JSON.parse(Buffer.from(JSON.parse(opts.body).payload, 'base64').toString());
      const am = BigInt('0x' + p.tro.am);
      rpc.txs.set(p.tro.tx, { txDetails: { type: 13, address: p.address, tro: { tx: p.tro.tx, to: p.tro.to, am: am.toString() } } });
      balances[p.address] = (balances[p.address] ?? 0n) - am - fee;
      return json(200, { result: {} });
    }
    if (u.pathname.startsWith('/v1/tx/')) {
      const t = rpc.txs.get(u.pathname.split('/')[3]);
      return t ? json(200, t) : json(404, { error: 'not found' });
    }
    return json(404, { error: 'Not Found' });
  };
  return rpc;
}

test('tip settings: defaults and validation', t => {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-tipcfg-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(loadConfig(home).tips, { rpcUrl: null, maxTnk: null, maxTap: null });
  setConfig('tips.maxTnk', '2', home);
  assert.equal(loadConfig(home).tips.maxTnk, '2');
  assert.throws(() => setConfig('tips.maxTnk', 'lots', home), /TNK amount/);
  assert.throws(() => setConfig('tips.rpcUrl', 'http://example.com', home), /https/);
  setConfig('tips.rpcUrl', 'default', home);
  assert.equal(loadConfig(home).tips.rpcUrl, null);
  assert.equal(PUBLIC_RPC.mainnet, 'https://tracapi.trac.network');
});

test('tip the operator of a free exit, and TracVPN; the total must be typed back', async t => {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const bootstrap = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',');
  process.env.TRACVPN_WALLET_PASSWORD = '';

  const exitHome = mkdtempSync(join(tmpdir(), 'tracvpn-tipexit-'));
  t.after(() => rmSync(exitHome, { recursive: true, force: true }));
  setConfig('network', 'testnet', exitHome); // Trac testnet (the default network is Ethereum)
  setConfig('dhtBootstrap', bootstrap, exitHome);
  setConfig('exit.enabled', 'true', exitHome);
  setConfig('exit.lanClients', 'true', exitHome);
  setConfig('exit.free', 'open', exitHome, { confirmOpen: true });
  setConfig('rpcUrl', 'http://127.0.0.1:1', exitHome);
  const exitApp = new App({ home: exitHome });
  await exitApp.init();
  const r = await exitApp.startExit();
  t.after(async () => { await r.exit.close(); await r.dht.destroy({ force: true }); });

  const home = mkdtempSync(join(tmpdir(), 'tracvpn-tipper-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setConfig('network', 'testnet', home);
  setConfig('dhtBootstrap', bootstrap, home);
  const balances = {};
  const rpc = fakeRpc(balances);
  const app = new App({ home, fetchImpl: rpc.fetch });
  const { address } = await app.init();
  balances[address] = toUnits('3');

  const q = await app.tipQuote({ exitKey: r.exitKey, amount: '1' });
  assert.equal(q.to, r.payout, 'the operator address comes from the exit');
  assert.equal(q.totalTnk, '1.03');
  assert.equal(q.refundable, false);
  await assert.rejects(app.tip({ exitKey: r.exitKey, amount: '1', confirmTnk: '1' }), /exactly the total, 1.03/);
  assert.equal(rpc.broadcasts, 0);

  const call = async (m, p) => ({ tipQuote: () => app.tipQuote({ exitKey: p.exit, to: p.to, amount: p.amount }) })[m]();
  await assert.rejects(checkConsent(call, 'tip', { exit: r.exitKey, amount: '1', confirmTnk: '1' }), /does not match the 1.03/);
  await checkConsent(call, 'tip', { exit: r.exitKey, amount: '1', confirmTnk: '1.03' });

  const sent = await app.tip({ exitKey: r.exitKey, amount: '1', confirmTnk: '1.03' });
  assert.equal(sent.confirmed, true);
  assert.equal(rpc.txs.get(sent.tx).txDetails.tro.to, r.payout);
  await assert.rejects(app.tip({ exitKey: r.exitKey, amount: '1', confirmTnk: '1.03' }), /again: true/);

  const p = await app.tip({ to: 'platform', amount: '0.5', confirmTnk: '0.53' });
  assert.equal(p.to, FEE_RECIPIENTS.testtrac);
  assert.equal(p.recipient, 'TracVPN');
  await assert.rejects(app.tipQuote({ to: 'platform', amount: '20' }), /at most 10 TNK/);

  const { tips } = await app.tips();
  assert.equal(tips.length, 2);
  assert.ok(tips.every(x => x.status === 'confirmed'));
  assert.ok(['vpn_tip', 'vpn_tip_quote', 'vpn_tips'].every(n => TOOLS.some(x => x[0] === n)));
});

test('on mainnet, tips go through Trac’s public RPC by default', async t => {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-tipmain-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setConfig('network', 'mainnet', home, { confirmMainnet: true });
  process.env.TRACVPN_WALLET_PASSWORD = '';
  const urls = [];
  const app = new App({ home, fetchImpl: async url => { urls.push(String(url)); return new Response(JSON.stringify({ fee: '30000000000000000', balance: '0' }), { status: 200 }); } });
  await app.init();
  const q = await app.tipQuote({ to: 'platform', amount: '1' });
  assert.equal(q.to, FEE_RECIPIENTS.trac);
  assert.equal(q.real, true);
  assert.equal(q.enough, false);
  assert.ok(urls.length && urls.every(u => u.startsWith('https://tracapi.trac.network/v1/')));
  await assert.rejects(app.tipQuote({ to: 'platform', amount: '6' }), /at most 5 TNK/);
});
