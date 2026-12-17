// Free exits: no payment, no chain. Open to anyone, or to invited device keys only, with a per-device daily cap.
// Local only: a private HyperDHT testnet on 127.0.0.1 and a loopback echo server; no RPC at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';
import { App } from '../src/app.mjs';
import { setConfig, loadConfig } from '../src/store.mjs';
import { OnlyPort, echoServer, socksConnect, sendAndCollect } from './net-helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newWallet } from './mock-msb.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');

async function setup(t, free) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const operator = await newWallet();
  const echo = await echoServer();
  t.after(() => echo.close());
  const exitKp = DHT.keyPair();
  const dht = testnet.createNode();
  // No rail and no prices: a free-only exit never touches a Trac RPC.
  const exit = new Exit({ dht, keyPair: exitKp, operator: operator.address, policy: new OnlyPort(echo.port), options: { shareLocalAddress: true }, free });
  await exit.start();
  t.after(async () => { await exit.close(); await dht.destroy(); });
  const newDevice = (kp = DHT.keyPair()) => {
    const node = testnet.createNode();
    const c = new Client({ dht: node, keyPair: kp, exitKey: exitKp.publicKey });
    t.after(async () => { await c.close(); await node.destroy(); });
    return c;
  };
  return { testnet, exit, exitKp, echo, operator, newDevice };
}

test('open free exit: info without a chain, join, tunnel 1 MB intact, no plan, no payment', async t => {
  const { exit, echo, operator, newDevice } = await setup(t, { access: 'open' });
  const laptop = newDevice();
  const info = await laptop.info();
  assert.equal(info.ok, true, info.error);
  assert.equal(info.operator, operator.address);
  assert.deepEqual(info.prices, {});
  assert.equal(info.free.access, 'open');
  assert.equal(info.free.dailyBytes, 1e9);

  await assert.rejects(laptop.open('127.0.0.1', echo.port), err => err.code === 'not_subscribed');
  const joined = await laptop.joinFree();
  assert.equal(joined.ok, true, joined.error);
  assert.ok(joined.untilMs > Date.now());

  const proxy = await laptop.listenSocks({ port: 0 });
  const { socket, rep, rest } = await socksConnect(proxy.address().port, '127.0.0.1', echo.port);
  assert.equal(rep, 0);
  const payload = randomBytes(1024 * 1024);
  const back = await sendAndCollect(socket, payload, rest);
  assert.equal(sha(back), sha(payload));
  const s = exit.stats();
  assert.equal(s.freeDevices, 1);
  assert.equal(s.freeAccess, 'open');
  assert.equal(s.claimedHere, 0);

  const paid = await laptop.subscribe({ lockId: 'a'.repeat(64), devices: [laptop.deviceKey], salt: 'b'.repeat(64) });
  assert.equal(paid.code, 'not_paid', 'a free-only exit sells nothing');
});

test('invite-only free exit: invited device gets in, others are told to send their key; full exit refuses', async t => {
  const invited = DHT.keyPair();
  const { echo, newDevice } = await setup(t, { access: 'invite', invites: [Buffer.from(invited.publicKey).toString('hex')], maxDevices: 1 });
  const friend = newDevice(invited);
  const stranger = newDevice();
  assert.equal((await stranger.info()).free.access, 'invite');
  const no = await stranger.joinFree();
  assert.equal(no.ok, false);
  assert.equal(no.code, 'not_invited');
  assert.equal((await friend.joinFree()).ok, true);
  const { socket } = await friend.open('127.0.0.1', echo.port);
  socket.destroy();
  await assert.rejects(stranger.open('127.0.0.1', echo.port), err => err.code === 'not_subscribed');
});

test('free cap: a device that used its daily bytes is refused until the next UTC day; maxDevices bounds open exits', async t => {
  const { echo, newDevice } = await setup(t, { access: 'open', maxBytesPerDevicePerDay: 1000, maxDevices: 1 });
  const a = newDevice();
  const b = newDevice();
  assert.equal((await a.joinFree()).ok, true);
  const full = await b.joinFree();
  assert.equal(full.code, 'full');
  const proxy = await a.listenSocks({ port: 0 });
  const first = await socksConnect(proxy.address().port, '127.0.0.1', echo.port);
  assert.equal(first.rep, 0);
  await sendAndCollect(first.socket, randomBytes(5000), first.rest);
  await new Promise(r => setTimeout(r, 200));
  await assert.rejects(a.open('127.0.0.1', echo.port), err => err.code === 'quota');
});

test('a free admission expires and the client re-joins on its own; turning free access off cuts it', async t => {
  const { exit, echo, newDevice } = await setup(t, { access: 'open', sessionMinutes: 1 });
  const c = newDevice();
  assert.equal((await c.joinFree()).ok, true);
  // Expire the admission as if the minute had passed: the next flow re-joins once and goes through.
  for (const f of exit.freeDevices.values()) f.until = Date.now() - 1;
  exit.sweep();
  assert.equal(exit.stats().freeDevices, 0);
  const { socket } = await c.open('127.0.0.1', echo.port);
  socket.destroy();
  assert.equal(exit.stats().freeDevices, 1);
  // The operator turns free access off: the device is cut at the next sweep and cannot re-join.
  exit.free.access = 'off';
  exit.sweep();
  const off = await c.joinFree();
  assert.equal(off.code, 'not_free');
});

test('exit needs prices or free access; prices need a rail', async () => {
  const kp = DHT.keyPair();
  const operator = (await newWallet()).address;
  assert.throws(() => new Exit({ dht: {}, keyPair: kp, operator }), /prices, or free access/);
  assert.throws(() => new Exit({ dht: {}, keyPair: kp, operator, prices: { day: '1' } }), /need a rail/);
  assert.throws(() => new Exit({ dht: {}, keyPair: kp, operator, free: { access: 'maybe' } }), /free.access/);
});

test('app: config keys, a free exit starts on mainnet with no RPC, and a client connects through FreeSession', async t => {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-free-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const bootstrap = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',');
  setConfig('dhtBootstrap', bootstrap, home);
  setConfig('network', 'mainnet', home, { confirmMainnet: true });
  setConfig('rpcUrl', 'http://127.0.0.1:1', home); // nothing listens: there is no mainnet HTLC RPC
  setConfig('exit.enabled', 'true', home);
  setConfig('exit.lanClients', 'true', home);
  assert.throws(() => setConfig('exit.free', 'yes', home), /off, invite/);
  assert.throws(() => setConfig('exit.invites', 'xyz', home), /device keys/);
  assert.throws(() => setConfig('exit.free', 'open', home), /ANYONE[\s\S]*--confirm-open/);
  setConfig('exit.free', 'open', home, { confirmOpen: true });
  setConfig('exit.freeDailyGbCap', '2', home);
  assert.equal(loadConfig(home).exit.freeDailyGbCap, 2);

  process.env.TRACVPN_WALLET_PASSWORD = '';
  const app = new App({ home });
  await app.init();
  const r = await app.startExit();
  t.after(async () => { await r.exit.close(); await r.dht.destroy({ force: true }); });
  assert.equal(r.free, 'open');
  assert.deepEqual(r.prices, {});
  assert.equal(r.exit.rail, null, 'no chain on a free-only exit');
  const doctor = await app.doctor();
  // Only the chain is missing (and this test wallet has no password): free use is ready, paid plans are not.
  const failed = doctor.checks.filter(c => !c.ok).map(c => c.check);
  assert.deepEqual(failed.filter(c => !/password/.test(c)), ['Trac RPC with native HTLC (MSB 0.3) (paid plans only)', 'Spending limit (paid plans only)']);
  assert.equal(doctor.paidReady, false);

  // A second "device" (its own data folder) on the same network connects for free.
  const home2 = mkdtempSync(join(tmpdir(), 'tracvpn-free-c-'));
  t.after(() => rmSync(home2, { recursive: true, force: true }));
  setConfig('dhtBootstrap', bootstrap, home2);
  setConfig('network', 'mainnet', home2, { confirmMainnet: true });
  const client = new App({ home: home2 });
  await client.init();
  const info = await client.exitInfo(r.exitKey);
  assert.equal(info.free.access, 'open');
  assert.equal(info.free.dailyGb, 2);
  const { session } = await client.freeSession({ exitKey: r.exitKey, port: 0 });
  t.after(() => session.stop());
  assert.ok(session.until > Date.now());
  assert.equal(r.exit.stats().freeDevices, 1);
});
