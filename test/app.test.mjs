// The operations layer (what the CLI and the AgentHub daemon both call), on this machine only: a private HyperDHT
// testnet on 127.0.0.1, the mock MSB, an in-process exit, and a temporary data folder per "machine".
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { App } from '../src/app.mjs';
import { PlanSession } from '../src/session.mjs';
import { Exit } from '../src/exit.mjs';
import { HtlcRail } from '../src/rails/htlc.mjs';
import { setConfig } from '../src/store.mjs';
import { units } from '../src/units.mjs';
import { mockMsb, newWallet } from './mock-msb.mjs';

import { serviceTestServer } from './net-helpers.mjs';

class OnlyPort {
  constructor(port) { this.port = port; }
  block() {}
  setSelf() { return 0; }
  async check(host, port) { return host === '127.0.0.1' && port === this.port ? { ok: true, address: host, family: 4 } : { ok: false, code: 'not_allowed' }; }
}

async function setup(t) {
  const service = await serviceTestServer(t);
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const msb = mockMsb({ epoch: 1000n });
  const root = mkdtempSync(join(tmpdir(), 'tracvpn-app-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const echo = net.createServer({ allowHalfOpen: true }, s => { s.on('error', () => {}); s.pipe(s); });
  await new Promise(r => echo.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => echo.close(r)));

  const operator = await newWallet();
  const exitKp = DHT.keyPair();
  const exitDht = testnet.createNode();
  const exitRail = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet: operator, fetchImpl: msb.fetchImpl, pollMs: 1, confirmTimeoutMs: 2000 });
  const exit = new Exit({ dht: exitDht, keyPair: exitKp, rail: exitRail, operator: operator.address, prices: { day: '1.5', month: '20' }, policy: service.policy(new OnlyPort(echo.address().port)), options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });

  const machine = async name => {
    const home = join(root, name);
    setConfig('network', 'testnet', home); // Trac testnet with the mock MSB (the default network is Ethereum)
    const app = new App({ home, makeDht: () => testnet.createNode(), fetchImpl: msb.fetchImpl, clientOptions: { serviceCheck: service.options, relays: [] } });
    const info = await app.init();
    return { app, home, address: info.address, deviceKey: info.deviceKey };
  };
  const exitKey = exitKp.publicKey.toString('hex');
  return { msb, exit, exitKey, operator, machine, echo };
}

test('buy a month through the app; the session activates part 2 only when it begins', async t => {
  const { msb, exit, exitKey, operator, machine } = await setup(t);
  const me = await machine('laptop');
  msb.state.balances.set(me.address, units('30'));

  const dry = await me.app.buy({ exitKey, plan: 'month' });
  assert.equal(dry.paid, false);
  assert.equal(dry.quote.totalTnk, '20.12');
  assert.equal(dry.quote.tranches, 4);
  assert.equal(dry.quote._signed, undefined, 'the raw signed quote stays internal');
  await assert.rejects(me.app.buy({ exitKey, plan: 'month', confirmTotal: '21' }), err => err.code === 'changed');
  assert.equal(msb.bal(me.address), units('30'));

  const steps = [];
  const r = await me.app.buy({ exitKey, plan: 'month', confirmTotal: '20.12', onProgress: e => steps.push(e.step) });
  assert.equal(r.activated, true);
  assert.equal(r.complete, true);
  assert.deepEqual(steps.slice(0, 6), ['quote', 'lock', 'signed', 'broadcast', 'confirmed', 'activate']);
  assert.equal(msb.bal(operator.address), units('5'));

  // A fresh device key per plan (M2): the plan's key is not the machine's device key.
  const rec = me.app.store(await me.app.wallet()).get(r.planId);
  assert.notEqual(rec.deviceKey.publicKey, me.deviceKey);
  assert.equal(rec.tranches.length, 4);

  const session = new PlanSession({ app: me.app, planId: r.planId, port: 0, tickMs: 60_000 });
  t.after(() => session.stop());
  await session.start();
  assert.equal(session.cutoff, 1000n + 3600n + 3n);
  // Nothing more is released before part 2 is due.
  await session.tick();
  assert.equal(msb.bal(operator.address), units('5'));
  msb.state.epoch = 4596n; await exit.refreshEpoch();
  const tick = await session.tick();
  assert.equal(tick.admitted, true);
  assert.equal(session.cutoff, 1000n + 7200n + 3n);
  assert.equal(msb.bal(operator.address), units('10'));
  const plans = await me.app.plans();
  assert.deepEqual(plans.plans[0].detail.map(d => d.state), ['active', 'active_next', 'waiting', 'waiting']);
});

test('M4: an unfinished purchase blocks paying again until recovered; recover records what reached the chain', async t => {
  const { msb, exitKey, machine } = await setup(t);
  const me = await machine('laptop');
  msb.state.balances.set(me.address, units('10'));
  const r = await me.app.buy({ exitKey, plan: 'day', confirmTotal: '1.53' });
  // Simulate a crash after broadcast: the record says 'locking' though the lock is on chain.
  const store = me.app.store(await me.app.wallet());
  store.update(all => { all[r.planId].tranches[0].state = 'locking'; });
  await assert.rejects(me.app.buy({ exitKey, plan: 'day', confirmTotal: '1.53' }), err => err.code === 'unfinished');
  const rec = await me.app.recover();
  assert.deepEqual(rec.report.map(x => [x.result, x.status]), [['on_chain', 'CLAIMED']]);
  assert.equal(store.get(r.planId).tranches[0].state, 'locked');
  assert.equal(msb.bal(me.address), units('10') - units('1.53'));
});

test('refunds: only unactivated parts, only after their refund epoch; the quote tells the exact amount', async t => {
  const { msb, exitKey, machine, exit } = await setup(t);
  const me = await machine('laptop');
  msb.state.balances.set(me.address, units('30'));
  const r = await me.app.buy({ exitKey, plan: 'month', confirmTotal: '20.12' });
  let q = await me.app.refundQuote(r.planId);
  assert.equal(q.refundable.length, 0);
  assert.equal(q.later.length, 3);
  assert.equal(q.notRefundable[0].reason, 'activated (not refundable)');
  // The exit stops serving: part 2 is never activated, and becomes refundable after its claim window.
  await exit.close();
  msb.state.epoch = 1000n + 3600n + 480n;
  q = await me.app.refundQuote('all');
  assert.equal(q.refundTnk, '5');
  await assert.rejects(me.app.refund({ target: 'all', confirmTnk: '6' }), err => err.code === 'changed');
  const done = await me.app.refund({ target: 'all', confirmTnk: '5' });
  assert.equal(done.refundedTnk, '5');
  assert.equal(msb.bal(me.address), units('30') - units('20.12') + units('5'));
});

test('multi-device: buy for another device, share the plan, the other device joins (L12)', async t => {
  const { msb, exitKey, machine, echo } = await setup(t);
  const laptop = await machine('laptop');
  const phone = await machine('phone');
  msb.state.balances.set(laptop.address, units('10'));
  const r = await laptop.app.buy({ exitKey, plan: 'day', confirmTotal: '1.53', devices: [phone.deviceKey] });
  assert.equal(r.activated, true);
  const { token } = await laptop.app.sharePlan(r.planId);
  assert.ok(!Buffer.from(token, 'base64url').toString().includes('"secret'), 'a share token carries no secrets');
  await assert.rejects(laptop.app.addSharedPlan(token), err => err.code === 'not_on_plan');
  const added = await phone.app.addSharedPlan(token);
  assert.equal(added.planId, r.planId);
  const session = new PlanSession({ app: phone.app, planId: r.planId, port: 0 });
  t.after(() => session.stop());
  const s = await session.start();
  assert.equal(s.cutoffEpoch, '1483');
  const flow = await session.client.open('127.0.0.1', echo.address().port);
  flow.reader.release();
  flow.socket.destroy();
});

test('selectPlan never guesses; the spending limit is enforced on every purchase', async t => {
  const { msb, exitKey, machine } = await setup(t);
  const me = await machine('laptop');
  await assert.rejects(me.app.selectPlan(), err => err.code === 'no_plan');
  msb.state.balances.set(me.address, units('100'));
  const a = await me.app.buy({ exitKey, plan: 'day', confirmTotal: '1.53' });
  assert.equal((await me.app.selectPlan()).planId, a.planId);
  await me.app.buy({ exitKey, plan: 'day', confirmTotal: '1.53' });
  await assert.rejects(me.app.selectPlan(), err => err.code === 'ambiguous' && err.choices.length === 2);
  setConfig('limits.maxPlanTnk', '1.5', me.home);
  await assert.rejects(me.app.buy({ exitKey, plan: 'day', confirmTotal: '1.53' }), err => err.code === 'over_limit');
  setConfig('limits.maxPlanTnk', '50', me.home);
});
