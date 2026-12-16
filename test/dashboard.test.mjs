// The owner dashboard: its API keeps the money rule (the exact total typed back), changes only the settings it
// lists, caches the slow directory search, and the page server needs the one-time sign-in link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dashboardApi } from '../src/dashboard-api.mjs';
import { serveDashboard } from '../src/dashboard.mjs';
import { loadConfig } from '../src/store.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tracvpn-dash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeDaemon(home) {
  const calls = [];
  const app = { home, config: () => loadConfig(home), address: async () => ({ deviceKey: 'd'.repeat(64) }), tipper: () => ({ balance: async () => 5n * 10n ** 18n }), wallet: async () => ({}) };
  let dirCalls = 0;
  const daemon = {
    app, features: new Set(), calls,
    status: async () => ({ address: 'trac1x', real: false, rpc: { ok: false }, proxy: { listening: false } }),
    plans: async () => ({ plans: [] }), usd: async () => ({ ok: false }), agentSpend: async () => null,
    doctor: async () => ({ ok: true, checks: [] }),
    directory: async () => { dirCalls++; return { network: 'testnet', exits: [{ exitKey: 'e'.repeat(64) }] }; },
    tipQuote: async () => ({ totalTnk: '1.03' }), quote: async () => ({ totalTnk: '2.06' }), refundQuote: async () => ({ refundTnk: '1' }),
    tip: async args => { calls.push(['tip', args]); return { tx: 't', confirmed: true }; },
    buy: async args => { calls.push(['buy', args]); return { paid: true }; },
    // agentMoney must never be used by the dashboard: the owner's own payments are not agent spending
    agentMoney: () => { throw new Error('the dashboard went through agentMoney'); },
    get dirCalls() { return dirCalls; },
  };
  return daemon;
}

test('dashboard money calls need the exact total and do not count as agent spending', async t => {
  const daemon = fakeDaemon(temp(t));
  const api = dashboardApi(daemon);
  await assert.rejects(api.tip({ to: 'platform', amount: '1' }), /confirmTnk/);
  await assert.rejects(api.tip({ to: 'platform', amount: '1', confirmTnk: '1' }), /does not match the 1.03/);
  await api.tip({ to: 'platform', amount: '1', confirmTnk: '1.03' });
  await assert.rejects(api.buy({ exit: 'e'.repeat(64), plan: 'day', confirmTnk: '2' }), /does not match/);
  await api.buy({ exit: 'e'.repeat(64), plan: 'day', confirmTnk: '2.06' });
  assert.deepEqual(daemon.calls.map(c => c[0]), ['tip', 'buy']);
});

test('dashboard changes only its own settings', async t => {
  const home = temp(t);
  const api = dashboardApi(fakeDaemon(home));
  assert.throws(() => api.setSetting({ key: 'network', value: 'mainnet' }), /command line/);
  assert.throws(() => api.setSetting({ key: 'agentSpend.dailyTnk', value: '1000' }), /command line/);
  assert.equal(api.setSetting({ key: 'minBondTnk', value: '100' }).directory.minBondTnk, '100');
  assert.equal(api.setSetting({ key: 'minBondTnk', value: null }).directory.minBondTnk, null);
  assert.equal(api.setSetting({ key: 'usdSource', value: 'off' }).usd.source, 'off');
  assert.throws(() => api.setSetting({ key: 'usdSource', value: 'exchange' }), /gator or off/);
});

test('directory searches are cached until asked again, and the overview has what the home page needs', async t => {
  const daemon = fakeDaemon(temp(t));
  const api = dashboardApi(daemon);
  await api.directory();
  await api.directory();
  assert.equal(daemon.dirCalls, 1);
  await api.directory({ fresh: true });
  assert.equal(daemon.dirCalls, 2);
  const o = await api.overview();
  assert.equal(o.status.balance, '5', 'balance from the public RPC when there is no chain node');
  assert.equal(o.deviceKey, 'd'.repeat(64));
  assert.deepEqual(Object.keys(o).sort(), ['deviceKey', 'doctor', 'features', 'plans', 'saved', 'spend', 'status', 'usd']);
});

test('the dashboard page serves files without data and needs the one-time link for any call', async t => {
  const data = temp(t);
  const d = await serveDashboard({ data, port: 0, uiDir: fileURLToPath(new URL('../ui', import.meta.url)), api: dashboardApi(fakeDaemon(data)), info: { name: 'TracVPN' }, embedder: null });
  t.after(() => d.close());
  const base = `http://127.0.0.1:${d.port}`;
  for (const f of ['/', '/app.js', '/app.css', '/core.js', '/core.css', '/icon.svg']) assert.equal((await fetch(base + f)).status, 200, f);
  assert.equal((await fetch(base + '/api/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  const r = await fetch(d.ticket().url, { redirect: 'manual' });
  const token = /#s=(.+)$/.exec(r.headers.get('location'))[1];
  const call = (name, body = {}) => fetch(`${base}/api/${name}`, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await (await call('settings')).json()).result.network, 'testnet');
  assert.equal((await call('shutdown')).status, 404, 'only the listed calls');
  assert.equal((await call('agentMoney')).status, 404);
});

test('the AgentHub panel counts listed exits without announcing this computer', async t => {
  const { VpnDaemon } = await import('../src/daemon.mjs');
  let lookups = 0;
  const app = {
    config: () => ({ network: 'testnet', exit: {} }),
    status: async () => ({ network: 'testnet', real: false, rpc: { ok: false } }),
    countListedExits: async () => { lookups++; return 3; },
  };
  const d = new VpnDaemon({ app });
  assert.equal((await d.status()).exitsOnline, null, 'unknown before the first lookup');
  assert.match((await d.panel({ name: 'exits' })).panel.caption, /Counting/);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await d.start();
  t.after(() => d.stop());
  t.mock.timers.tick(5_000);
  await new Promise(r => setImmediate(r));
  assert.equal(lookups, 1);
  const p = await d.panel({ name: 'exits' });
  assert.deepEqual(p.panel, { value: 3, caption: 'Listed exits on testnet' });
  assert.equal((await d.status()).exitsOnline, 3);
});
