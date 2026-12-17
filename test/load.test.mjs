import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';
import { App } from '../src/app.mjs';
import { Client } from '../src/client.mjs';
import { compareDirectoryExits } from '../src/directory.mjs';
import { Exit } from '../src/exit.mjs';
import { addressOf } from '../src/eth/core.mjs';
import { newPrivateKey } from '../src/eth/keystore.mjs';
import { BLOCKS_PER_EPOCH, NETWORKS } from '../src/networks.mjs';
import { trancheWindow } from '../src/plans.mjs';
import { EthTapRail } from '../src/rails/eth.mjs';
import { EthRpc } from '../src/eth/rpc.mjs';
import { PlanSession } from '../src/session.mjs';
import { loadConfig, setConfig } from '../src/store.mjs';
import { buildPlanLocks } from '../src/subscription.mjs';
import { units } from '../src/units.mjs';
import { mockEth } from './mock-eth.mjs';
import { echoServer, OnlyPort, sendAndCollect, serviceTestServer } from './net-helpers.mjs';

const network = NETWORKS.ethereum;
const operator = '0x' + '1'.repeat(40);
const deviceKey = () => DHT.keyPair().publicKey.toString('hex');

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-load-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function paidWorld(t) {
  const service = await serviceTestServer(t);
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  const home = tempHome(t);
  const chain = mockEth({ network });
  const privateKey = newPrivateKey();
  const address = addressOf(privateKey);
  chain.fund(address, { eth: units('1') });
  const rpc = new EthRpc({ publicUrls: ['https://load-fixture.test'], chainId: network.chainId, fetchImpl: chain.fetchImpl, minIntervalMs: 0 });
  const rail = new EthTapRail({ rpc, network, wallet: { address, privateKey }, pollMs: 1, confirmTimeoutMs: 3000 });
  const keyPair = DHT.keyPair();
  let exit;
  const startExit = async () => {
    if (exit) { await exit.close(); await exit.dht.destroy({ force: true }); }
    exit = new Exit({ dht: testnet.createNode(), keyPair, rail, network, operator, prices: { day: '5', month: '40' },
      ledgerFile: join(home, 'ledger.json'), policy: service.policy(), options: { maxPaidDevices: 1, shareLocalAddress: true } });
    return exit.start();
  };
  t.after(async () => { await exit?.close(); await testnet.destroy(); });
  await startExit();

  const buyer = async name => {
    const buyerHome = join(home, name);
    setConfig('ethPublicRpcs', 'https://load-fixture.test', buyerHome);
    setConfig('limits.ethereumMaxPlanTap', '100', buyerHome);
    const app = new App({ home: buyerHome, makeDht: () => testnet.createNode(), fetchImpl: chain.fetchImpl,
      clientOptions: { relays: [], serviceCheck: service.options }, railOptions: { pollMs: 1, confirmTimeoutMs: 3000 } });
    const info = await app.init();
    chain.fund(info.address, { eth: units('1'), tap: units('100') });
    return { app, address: info.address };
  };
  process.env.TRACVPN_WALLET_PASSWORD = '';
  return { chain, exit, exitKey: keyPair.publicKey.toString('hex'), buyer, startExit };
}

test('load reflects paid and free device caps independently and preserves the signed quote fields', async () => {
  const rail = { currentEpoch: async () => 1n };
  const exit = new Exit({ dht: {}, keyPair: DHT.keyPair(), rail, network, operator, prices: { day: '5' },
    options: { maxPaidDevices: 10 }, free: { access: 'open', maxDevices: 2 } });
  await exit.refreshEpoch();
  const empty = exit.info();
  assert.equal(empty.load, 'low');
  assert.deepEqual(empty.full, { paid: false, free: false });
  assert.ok(empty.quotes.day.sig);

  const paid = Array.from({ length: 10 }, () => deviceKey());
  for (const key of paid.slice(0, 5)) exit.devices.set(key, { cutoff: 2n });
  assert.equal(exit.info().load, 'medium');
  assert.deepEqual(exit.info().quotes, empty.quotes);
  for (let i = 0; i < 2; i++) assert.equal(exit.joinFree(deviceKey()).ok, true);
  assert.deepEqual(exit.loadStatus(), { load: 'medium', full: { paid: false, free: true } });
  assert.equal(exit.joinFree(deviceKey()).code, 'full');
  for (const key of paid.slice(5, 8)) exit.devices.set(key, { cutoff: 2n });
  assert.equal(exit.info().load, 'high');
  for (const key of paid.slice(8)) exit.devices.set(key, { cutoff: 2n });
  const full = exit.info();
  assert.equal(full.load, 'full');
  assert.deepEqual(full.full, { paid: true, free: true });
  assert.deepEqual(full.prices, empty.prices);
  assert.deepEqual(full.quotes, {});
  assert.equal(full.subscribedDevices, undefined);
  rail.currentEpoch = async () => 2n;
  await exit.refreshEpoch();
  exit.sweep();
  assert.deepEqual(exit.loadStatus(), { load: 'low', full: { paid: false, free: true } });
});

test('traffic load uses a rolling 30-second byte rate and ages out with the clock', async t => {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  const echo = await echoServer();
  t.after(async () => { await echo.close(); await testnet.destroy(); });
  let now = 100_000;
  const exit = new Exit({ dht: testnet.createNode(), keyPair: DHT.keyPair(), network, operator, policy: new OnlyPort(echo.port),
    free: { access: 'open' }, options: { shareLocalAddress: true, capacityMbps: 0.008, trafficClock: () => now } });
  await exit.start();
  t.after(() => exit.close());
  const client = new Client({ dht: testnet.createNode(), keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { session: false } });
  assert.equal((await client.joinFree()).ok, true);
  assert.equal((await client.info()).load, 'low');
  const send = async size => {
    const { socket } = await client.open('127.0.0.1', echo.port);
    const data = Buffer.alloc(size, 65);
    assert.deepEqual(await sendAndCollect(socket, data), data);
  };

  await send(7500); // 15,000 total bytes in both directions, 50% of 8 kbps over 30 s.
  assert.equal((await client.info()).load, 'medium');
  now += 10_000;
  await send(4500); // now 24,000 total bytes, 80%.
  assert.deepEqual(exit.loadStatus(), { load: 'high', full: { paid: false, free: false } });
  now += 20_000;
  assert.equal((await client.info()).load, 'low', 'the first bucket expired while the second is still in the window');
  assert.equal(exit.stats().bytesUp, 12000);
  assert.equal(exit.stats().bytesDown, 12000);
});

test('older exit info has unknown load but still quotes and activates a purchase', async t => {
  const { chain, exit, exitKey, buyer } = await paidWorld(t);
  const { app } = await buyer('old-exit');
  const currentInfo = exit.info.bind(exit);
  t.mock.method(exit, 'info', () => {
    const { load, full, ...oldInfo } = currentInfo();
    return oldInfo;
  });
  const info = await app.exitInfo(exitKey);
  assert.equal(info.load, 'unknown');
  assert.equal(info.full, null);
  const result = await app.buy({ exitKey, plan: 'day', confirmTotal: '5' });
  assert.equal(result.activated, true, JSON.stringify(result.activation));
  assert.equal(chain.tapOf(operator), units('5'));
});

test('paid-full info suppresses quotes and the fresh buy check sends no TAP lock or approval', async t => {
  const { chain, exit, exitKey, buyer } = await paidWorld(t);
  const { app } = await buyer('waiting');
  const occupant = await buyer('occupant');
  const getInfo = app.exitInfo.bind(app);
  let calls = 0;
  t.mock.method(app, 'exitInfo', async key => {
    if (++calls === 2) assert.equal((await occupant.app.buy({ exitKey, plan: 'day', confirmTotal: '5' })).activated, true);
    return getInfo(key);
  });
  await assert.rejects(app.buy({ exitKey, plan: 'day', confirmTotal: '5' }), e => e.code === 'exit_full' && /Nothing was locked/.test(e.message));
  assert.ok(calls >= 2, 'buy checks capacity again after computing the quote');
  assert.equal(chain.swaps().length, 1, 'the mock chain saw only the occupying purchase');
  assert.equal(chain.state.txs.size, 3, 'only the occupying purchase approved, locked and claimed');
  assert.deepEqual(exit.info().quotes, {});
  assert.deepEqual(exit.info().full, { paid: true, free: false });
  await assert.rejects(app.quote({ exitKey, plan: 'day' }), { code: 'exit_full' });
});

test('a paid slot can fill while the buyer waits for approval and still prevent the TAP lock', async t => {
  const { chain, exitKey, buyer } = await paidWorld(t);
  const { app, address } = await buyer('approving');
  const occupant = await buyer('occupant');
  const getInfo = app.exitInfo.bind(app);
  let approved = false;
  t.mock.method(app, 'exitInfo', async key => {
    if (approved) {
      assert.equal(chain.state.txs.size, 1, 'only the buyer approval was sent before the capacity recheck');
      assert.equal((await occupant.app.buy({ exitKey, plan: 'day', confirmTotal: '5' })).activated, true);
    }
    return getInfo(key);
  });
  await assert.rejects(app.buy({ exitKey, plan: 'day', confirmTotal: '5', onProgress: e => { if (e.step === 'approve_sent') approved = true; } }),
    e => e.code === 'exit_full' && /Nothing was locked.*approval used an ETH network fee/.test(e.message));
  assert.equal(chain.swaps().length, 1);
  assert.equal(chain.tapOf(address), units('100'));
});

test('an exit that fills after locking refuses the secretless probe and the first lock refunds on schedule', async t => {
  const { chain, exit, exitKey, buyer } = await paidWorld(t);
  const { app, address } = await buyer('racer');
  const occupant = await buyer('occupant');
  const subscribe = exit.subscribe.bind(exit);
  const frames = [];
  let firstLock;
  t.mock.method(exit, 'subscribe', async (key, msg) => {
    if (msg.lockId !== firstLock) return subscribe(key, msg);
    if (frames.length === 0) {
      assert.equal((await occupant.app.buy({ exitKey, plan: 'day', confirmTotal: '5' })).activated, true);
    }
    const reply = await subscribe(key, msg);
    frames.push({ secret: Object.hasOwn(msg, 'secret'), code: reply.code });
    return reply;
  });
  const claim = t.mock.method(exit.rail, 'claim');
  const result = await app.buy({ exitKey, plan: 'month', confirmTotal: '40', onProgress: e => {
    if (e.step === 'confirmed' && e.k === 0) firstLock = e.lockId;
  } });
  assert.equal(result.activated, false);
  assert.equal(result.activation.code, 'full');
  assert.match(result.activation.error, /refund.*from epoch/);
  assert.equal(result.lockedAmount, '10');
  assert.deepEqual(result.missingTranches, [1, 2, 3]);
  assert.deepEqual(frames, [{ secret: false, code: 'full' }]);
  assert.equal(claim.mock.calls.length, 1, 'only the occupant invoked claim');
  assert.notEqual(claim.mock.calls[0].arguments[0].lockId, firstLock);
  assert.equal(chain.swaps().length, 2, 'no later lock was made for the refused purchase');
  assert.equal(chain.tapOf(address), units('90'));
  assert.equal(chain.tapOf(operator), units('5'));
  const swap = chain.state.swaps.get(`0x${firstLock}`);
  assert.equal(swap.claimed, false);
  // An old client would send the secret immediately. The cap still prevents that request from claiming.
  const record = app.store(await app.wallet()).get(result.planId);
  const key = record.deviceKey.publicKey;
  const [first] = record.tranches;
  assert.equal(result.activation.refundableFromEpoch, first.refundEpoch);
  const legacy = await subscribe(key, { lockId: first.lockId, secret: first.secret, devices: record.devices, salt: record.salt, md: first.md });
  assert.equal(legacy.code, 'full');
  assert.equal(claim.mock.calls.length, 1);
  assert.equal((await app.refundQuote(result.planId)).later.length, 1);
  chain.mine(swap.refundBlock - chain.state.block + BLOCKS_PER_EPOCH);
  assert.equal((await app.refund({ target: result.planId, confirmTotal: '10' })).refundedTotal, '10');
  assert.equal(chain.tapOf(address), units('100'));
});

test('a valid probe reserves the last slot against other locks until its claim finishes', async t => {
  const { chain, exit, exitKey, buyer } = await paidWorld(t);
  const pending = async name => {
    const { app, address } = await buyer(name);
    const { quotes } = await app.exitInfo(exitKey);
    const key = deviceKey();
    const rail = app.rail(await app.payer());
    const { devices, salt, tranches: [first] } = buildPlanLocks({ quote: quotes.day, client: address, devices: [key], currentEpoch: await rail.currentEpoch(), network });
    await rail.approveIfNeeded(first.lock.amount);
    const { lockId } = await rail.lock(first.lock);
    return { key, req: { lockId, devices, salt, md: first.lock.metadata.toString('hex') }, secret: first.secret };
  };
  const first = await pending('reserving');
  const other = await pending('competing');
  assert.equal((await exit.subscribe(first.key, first.req)).code, 'needs_secret');
  assert.equal(exit.info().full.paid, true, 'the reserved slot is unavailable');
  assert.equal((await exit.subscribe(other.key, other.req)).code, 'full');

  const claiming = Promise.withResolvers();
  const release = Promise.withResolvers();
  const claim = exit.rail.claim.bind(exit.rail);
  t.mock.method(exit.rail, 'claim', async args => {
    claiming.resolve();
    await release.promise;
    return claim(args);
  });
  const activation = exit.subscribe(first.key, { ...first.req, secret: first.secret });
  try {
    await Promise.race([claiming.promise, activation.then(() => assert.fail('the reserved request never reached claim'))]);
    assert.equal((await exit.subscribe(other.key, { ...other.req, secret: other.secret })).code, 'full');
  } finally { release.resolve(); }
  assert.equal((await activation).ok, true);
  assert.equal(exit.stats().subscribedDevices, 1);
  assert.equal(chain.state.swaps.get(`0x${other.req.lockId}`).claimed, false);
});

test('a previously admitted device can activate a later tranche on a full exit after expiry and restart', async t => {
  const { chain, exitKey, buyer, startExit } = await paidWorld(t);
  const { app } = await buyer('returning');
  const occupant = await buyer('occupant');
  const month = await app.buy({ exitKey, plan: 'month', confirmTotal: '40' });
  assert.equal(month.activated, true, JSON.stringify(month.activation));
  const record = app.store(await app.wallet()).get(month.planId);
  const first = trancheWindow(record.start, record.p, 0);
  chain.mine(first.cutoff * BLOCKS_PER_EPOCH - chain.state.block);
  const exit = await startExit();
  assert.equal(exit.stats().subscribedDevices, 0);
  assert.equal((await occupant.app.buy({ exitKey, plan: 'day', confirmTotal: '5' })).activated, true);
  assert.equal(exit.info().full.paid, true);
  const session = new PlanSession({ app, planId: month.planId, port: 0 });
  t.after(() => session.stop());
  await session.start();
  assert.equal(chain.tapOf(operator), units('25'), 'part two activated alongside the occupying device');
  assert.equal(exit.stats().subscribedDevices, 2);
});

test('directory ordering prioritizes usable access, load, round-trip time, and then label', () => {
  const closed = { paid: true, free: true };
  const open = { paid: false, free: false };
  const paid = { day: '5' };
  const free = { access: 'open' };
  const exits = [
    { label: 'No usable route', load: 'low', rttMs: 1, prices: {}, free, full: { paid: false, free: true } },
    { label: 'Z', load: 'low', rttMs: 20, prices: paid, full: open },
    { label: 'A', load: 'low', rttMs: 20, prices: paid, full: { paid: false, free: true } },
    { label: 'Fast', load: 'low', rttMs: 10, prices: paid, full: open },
    { label: 'Free still available', load: 'medium', rttMs: 1, prices: paid, free, full: { paid: true, free: false } },
    { label: 'Legacy', load: 'unknown', rttMs: 1, prices: paid, full: null },
    { label: 'Full', load: 'full', rttMs: 1, prices: paid, free, full: closed },
  ];
  assert.deepEqual(exits.sort(compareDirectoryExits).map(x => x.label),
    ['Fast', 'A', 'Z', 'Free still available', 'Legacy', 'No usable route', 'Full']);
});

test('load settings default to zero and validate limits and precision', t => {
  const home = tempHome(t);
  assert.equal(loadConfig(home).exit.maxPaidDevices, 0);
  assert.equal(loadConfig(home).exit.capacityMbps, 0);
  for (const value of ['-1', '1.1', '100001', 'nan', '']) assert.throws(() => setConfig('exit.maxPaidDevices', value, home), /whole number/);
  for (const value of ['-1', '0.0001', '1000001', 'Infinity', '']) assert.throws(() => setConfig('exit.capacityMbps', value, home), /decimal places/);
  setConfig('exit.maxPaidDevices', '100000', home);
  setConfig('exit.capacityMbps', '12.125', home);
  assert.equal(loadConfig(home).exit.maxPaidDevices, 100000);
  assert.equal(loadConfig(home).exit.capacityMbps, 12.125);
});
