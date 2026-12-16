// End to end on this machine only: a private HyperDHT testnet bound to 127.0.0.1 (no public bootstrap nodes), a mock
// MSB 0.3 RPC, a loopback echo server as the destination. Nothing here touches the internet.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';
import { ExitPolicy } from '../src/policy.mjs';
import { HtlcRail } from '../src/rails/htlc.mjs';
import { buildPlanLocks, acceptQuote } from '../src/subscription.mjs';
import { encodeFrame, ByteReader } from '../src/io.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { units } from '../src/units.mjs';
import { FEE_RECIPIENTS } from '../src/fee.mjs';
import { mockMsb, newWallet } from './mock-msb.mjs';

const hex = b => Buffer.from(b).toString('hex');
const sha = b => createHash('sha256').update(b).digest('hex');
const prices = { day: '1.5', month: '20' };

// Test-only policy: allows exactly one loopback port (the echo server). The real ExitPolicy is tested separately
// and below, where it refuses the same loopback destination.
class OnlyPort {
  constructor(port) { this.port = port; }
  block() {}
  setSelf() { return 0; }
  async check(host, port) { return host === '127.0.0.1' && port === this.port ? { ok: true, address: host, family: 4 } : { ok: false, code: 'not_allowed' }; }
}

function echoServer() {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, s => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); s.pipe(s); });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => { for (const s of sockets) s.destroy(); return new Promise(r => server.close(r)); } })));
}

// Speak SOCKS5 to the client's proxy, CONNECT to 127.0.0.1:port. Resolves { socket, rep }.
function socksConnect(proxyPort, host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let stage = 0;
    s.on('error', reject);
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        buf = buf.subarray(2);
        stage = 1;
        const ip = host.split('.').map(Number);
        const p = Buffer.alloc(2); p.writeUInt16BE(port);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 1, ...ip]), p]));
      }
      if (stage === 1 && buf.length >= 10) {
        s.removeListener('data', onData);
        const rep = buf[1];
        const rest = buf.subarray(10);
        resolve({ socket: s, rep, rest });
      }
    };
    s.on('data', onData);
    s.on('close', () => { if (stage < 2) resolve({ socket: s, rep: stage === 1 && buf.length >= 2 ? buf[1] : -1, rest: Buffer.alloc(0) }); });
  });
}

function sendAndCollect(socket, payload, rest = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    const chunks = [rest];
    let got = rest.length;
    socket.on('data', c => { chunks.push(c); got += c.length; if (got >= payload.length) { resolve(Buffer.concat(chunks)); socket.destroy(); } });
    socket.on('error', reject);
    socket.on('close', () => resolve(Buffer.concat(chunks)));
    socket.write(payload);
  });
}

async function setup(t, { exitOptions = { shareLocalAddress: true }, policy, epoch = 1000n } = {}) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  for (const node of testnet.nodes) assert.equal(node.address().host, '127.0.0.1');

  const client = await newWallet();
  const operator = await newWallet();
  const msb = mockMsb({ epoch, balances: { [client.address]: units('100').toString() } });
  const railOpts = { rpcUrl: 'http://127.0.0.1:1', fetchImpl: msb.fetchImpl, pollMs: 1, confirmTimeoutMs: 2000 };
  const clientRail = new HtlcRail({ ...railOpts, wallet: client });
  const exitRail = new HtlcRail({ ...railOpts, wallet: operator });
  const dir = mkdtempSync(join(tmpdir(), 'tracvpn-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, 'exit-ledger.json');

  const echo = await echoServer();
  t.after(() => echo.close());

  const exitKp = DHT.keyPair();
  const ctx = { testnet, msb, echo, client, operator, exitKp, exitRail, ledgerFile };
  ctx.startExit = async ({ prices: p = prices, options = exitOptions, pol = policy } = {}) => {
    const dht = testnet.createNode();
    const exit = new Exit({ dht, keyPair: exitKp, rail: exitRail, operator: operator.address, prices: p, policy: pol ?? new OnlyPort(echo.port), ledgerFile, options });
    await exit.start();
    ctx.exit = exit;
    ctx.stopExit = async () => { await exit.close(); await dht.destroy(); };
    return exit;
  };
  await ctx.startExit();
  t.after(() => ctx.stopExit());

  ctx.newDevice = () => {
    const kp = DHT.keyPair();
    const dht = testnet.createNode();
    const c = new Client({ dht, keyPair: kp, exitKey: exitKp.publicKey });
    t.after(async () => { await c.close(); await dht.destroy(); });
    return c;
  };
  // Buy against the exit's signed quote, the way the app does: lock every part, keep secrets, salt and devices.
  ctx.buy = async (plan, deviceClients, { asker = deviceClients[0] } = {}) => {
    const info = await asker.info();
    assert.equal(info.ok, true, info.error);
    const q = acceptQuote(info.quotes[plan], { plan, client: client.address });
    const built = buildPlanLocks({ quote: q, client: client.address, devices: deviceClients.map(d => d.deviceKey), currentEpoch: msb.state.epoch });
    const locks = [];
    for (const tr of built.tranches) locks.push({ lockId: (await clientRail.lock(tr.lock)).lockId, secret: tr.secret });
    const proof = { devices: built.devices, salt: built.salt };
    return { locks, lockId: locks[0].lockId, secret: locks[0].secret, proof };
  };
  return ctx;
}

const feeTo = FEE_RECIPIENTS.testtrac;

test('pay, activate, tunnel 2 MB through SOCKS intact, money lands exactly', async t => {
  const { msb, exit, echo, newDevice, buy, client, operator } = await setup(t);
  const laptop = newDevice();
  const { lockId, secret, proof } = await buy('day', [laptop]);
  assert.equal(msb.bal(client.address), units('100') - units('1.605'));

  const res = await laptop.subscribe({ lockId, secret, ...proof });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.plan, 'day');
  assert.equal(res.cutoffEpoch, '1483');
  assert.equal(msb.bal(operator.address), units('1.5'));
  assert.equal(msb.bal(feeTo), units('0.075'));

  const proxy = await laptop.listenSocks({ port: 0 });
  const { socket, rep, rest } = await socksConnect(proxy.address().port, '127.0.0.1', echo.port);
  assert.equal(rep, 0);
  const payload = randomBytes(2 * 1024 * 1024);
  const back = await sendAndCollect(socket, payload, rest);
  assert.equal(back.length, payload.length);
  assert.equal(sha(back), sha(payload));
  const s = exit.stats();
  assert.ok(s.bytesUp >= payload.length && s.bytesDown >= payload.length, JSON.stringify(s));
  assert.equal(s.claimedHere, 1);
  assert.equal(s.earnedUnits, units('1.5').toString());
});

test('M1 end to end: data sent right behind the connect request, then an early close, all arrive', async t => {
  const { newDevice, buy, echo, testnet, exitKp } = await setup(t);
  const laptop = newDevice();
  const { lockId, secret, proof } = await buy('day', [laptop]);
  assert.equal((await laptop.subscribe({ lockId, secret, ...proof })).ok, true);
  // Speak the exit protocol directly: request frame and 300 KB at once, then end our side, before any reply.
  const dht = testnet.createNode();
  t.after(() => dht.destroy());
  const sock = dht.connect(exitKp.publicKey, { keyPair: laptop.keyPair });
  sock.on('error', () => {});
  const payload = randomBytes(300_000);
  sock.write(encodeFrame({ op: 'connect', host: '127.0.0.1', port: echo.port }));
  sock.write(payload);
  sock.end();
  const reader = new ByteReader(sock, { timeoutMs: 10_000 });
  const reply = await reader.readFrame();
  assert.equal(reply.ok, true, reply.error);
  const { rest } = reader.release();
  const got = [rest];
  await new Promise(res => { sock.on('data', c => got.push(c)); sock.on('close', res); sock.on('end', res); sock.resume(); });
  assert.equal(sha(Buffer.concat(got)), sha(payload));
});

test('refusals: device not on the plan, wrong secret (lock untouched), forged proof, blocked destination', async t => {
  const { msb, newDevice, buy, echo } = await setup(t);
  const owner = newDevice();
  const stranger = newDevice();
  const { lockId, secret, proof } = await buy('day', [owner]);

  await assert.rejects(stranger.open('127.0.0.1', echo.port), err => err.code === 'not_subscribed');
  const wrong = await owner.subscribe({ lockId, secret: randomBytes(32).toString('hex'), ...proof });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /secret does not open/);
  assert.equal(msb.state.escrows.get(lockId).status, 'PENDING');

  const notOnPlan = await stranger.subscribe({ lockId, secret, ...proof });
  assert.match(notOnPlan.error, /not on the plan/);
  const forged = await stranger.subscribe({ lockId, secret, devices: [stranger.deviceKey], salt: proof.salt });
  assert.match(forged.error, /not on the plan/);
  assert.equal(msb.state.escrows.get(lockId).status, 'PENDING'); // a stranger cannot trigger the claim

  assert.equal((await owner.subscribe({ lockId, secret, ...proof })).ok, true);
  await assert.rejects(owner.open('127.0.0.1', echo.port + 1 === 65536 ? 1 : echo.port + 1), err => err.code === 'not_allowed');
  assert.match((await owner.subscribe({ lockId: 'zz' })).error, /Bad lock ID/);
  assert.match((await owner.subscribe({ lockId: 'cd'.repeat(32), ...proof })).error, /No such plan lock/);
});

test('H1: after a restart with new prices (and the plan no longer sold), paid devices keep working', async t => {
  const ctx = await setup(t);
  const laptop = ctx.newDevice();
  const phone = ctx.newDevice();
  const { lockId, secret, proof } = await ctx.buy('day', [laptop, phone]);
  assert.equal((await laptop.subscribe({ lockId, secret, ...proof })).ok, true);

  await ctx.stopExit();
  const exit = await ctx.startExit({ prices: { month: '99' } }); // day plan dropped, month repriced
  assert.equal(exit.isSubscribed(laptop.deviceKey), true, 'the ledger brings admitted devices back');
  const { socket, reader } = await laptop.open('127.0.0.1', ctx.echo.port);
  reader.release(); socket.destroy();
  // A device that never joined before the restart joins now against the signed quote, not current prices.
  const joined = await phone.subscribe({ lockId, ...proof });
  assert.equal(joined.ok, true, joined.error);
  // And the exit no longer quotes the day plan to new buyers.
  assert.equal((await phone.info()).quotes.day, undefined);
});

test('a month activates part by part: part 2 only when it begins, with its own secret', async t => {
  const { msb, newDevice, buy, exit, operator } = await setup(t);
  const laptop = newDevice();
  const { locks, proof } = await buy('month', [laptop]);
  assert.equal(locks.length, 4);
  assert.equal((await laptop.subscribe({ lockId: locks[0].lockId, secret: locks[0].secret, ...proof })).cutoffEpoch, String(1000 + 3600 + 3));
  assert.equal(msb.bal(operator.address), units('5'));
  // Part 2 cannot be used without its secret, and the exit cannot claim it.
  const early = await laptop.subscribe({ lockId: locks[1].lockId, ...proof });
  assert.equal(early.code, 'needs_secret');
  assert.equal(msb.state.escrows.get(locks[1].lockId).status, 'PENDING');
  msb.state.epoch = 4598n; await exit.refreshEpoch();
  const r2 = await laptop.subscribe({ lockId: locks[1].lockId, secret: locks[1].secret, ...proof });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(r2.tranche, 1);
  assert.equal(r2.cutoffEpoch, String(1000 + 7200 + 3));
  assert.equal(msb.bal(operator.address), units('10'));
  assert.equal(exit.devices.get(laptop.deviceKey).cutoff, 8203n);
});

test('a second device on the plan joins without the secret; the real exit policy refuses loopback', async t => {
  const { newDevice, buy, echo, exit } = await setup(t);
  const laptop = newDevice();
  const phone = newDevice();
  const { lockId, secret, proof } = await buy('day', [laptop, phone]);
  assert.equal((await laptop.subscribe({ lockId, secret, ...proof })).ok, true);
  const joined = await phone.subscribe({ lockId, ...proof });
  assert.equal(joined.ok, true, joined.error);
  const { socket, reader } = await phone.open('127.0.0.1', echo.port);
  reader.release();
  socket.destroy();

  exit.policy = new ExitPolicy(); // the production policy
  exit.refreshSelf();
  await assert.rejects(phone.open('127.0.0.1', echo.port), err => err.code === 'not_allowed');
  await assert.rejects(phone.open('192.168.1.1', 80), err => err.code === 'not_allowed');
  await assert.rejects(phone.open('8.8.8.8', 25), err => err.code === 'port_blocked');
  await assert.rejects(phone.open('8.8.8.8', 445), err => err.code === 'port_blocked');
});

test('expiry: the sweep cuts open flows when the plan ends and later connects are refused', async t => {
  const { msb, newDevice, buy, echo, exit } = await setup(t);
  const laptop = newDevice();
  const { lockId, secret, proof } = await buy('day', [laptop]);
  assert.equal((await laptop.subscribe({ lockId, secret, ...proof })).ok, true);
  const { socket, reader } = await laptop.open('127.0.0.1', echo.port);
  assert.equal(reader.release().rest.length, 0);
  const closed = new Promise(r => socket.once('close', r));
  socket.resume();

  msb.state.epoch = 1482n; await exit.refreshEpoch();
  assert.deepEqual(exit.sweep(), []);
  msb.state.epoch = 1483n; await exit.refreshEpoch();
  assert.deepEqual(exit.sweep(), [laptop.deviceKey]);
  await closed;
  await assert.rejects(laptop.open('127.0.0.1', echo.port), err => err.code === 'not_subscribed' || /ended/.test(err.message));
  const again = await laptop.subscribe({ lockId, ...proof });
  assert.equal(again.ok, false);
  assert.match(again.error, /has ended/);
});

test('M20: the epoch never goes backwards and runs at most one epoch ahead while the RPC is down', async t => {
  const { msb, exit } = await setup(t);
  msb.state.epoch = 1010n; await exit.refreshEpoch();
  msb.state.epoch = 1005n; await exit.refreshEpoch(); // a lagging node
  assert.equal(exit.currentEpoch(), 1010n);
  exit.epoch = { value: 1010n, at: Date.now() - 60 * 60_000 }; // an hour without a fresh read
  assert.equal(exit.currentEpoch(), 1011n);
});

test('H3: fail closed without an epoch; the firewall caps unsubscribed connections per key and in total', async t => {
  const { msb, newDevice, buy, exit } = await setup(t, { exitOptions: { maxUnsubscribed: 0, shareLocalAddress: true } });
  const laptop = newDevice();
  const { lockId, secret, proof } = await buy('day', [laptop]).catch(() => ({}));
  assert.equal(lockId, undefined, 'with no room the exit does not even answer info');

  exit.opts.maxUnsubscribed = 4;
  const bought = await buy('day', [laptop]);
  exit.epoch = null;
  exit.rail = { currentEpoch: async () => { throw new Error('RPC down'); }, get: async () => { throw new Error('unused'); } };
  const res = await laptop.subscribe({ lockId: bought.lockId, secret: bought.secret, ...bought.proof });
  assert.equal(res.ok, false);
  assert.match(res.error, /cannot read the chain epoch/);
  assert.equal(msb.state.escrows.get(bought.lockId).status, 'PENDING');

  // Slots are taken at handshake time, and one key holds at most two.
  const firewall = key => exit.server.firewall(key);
  const k = randomBytes(32);
  const before = exit.unsubTotal;
  assert.equal(firewall(k), false);
  assert.equal(firewall(k), false);
  assert.equal(firewall(k), true, 'a third pending handshake from the same key is refused');
  assert.equal(exit.unsubTotal, before + 2);
  assert.equal(firewall(randomBytes(32)), false);
  assert.equal(firewall(randomBytes(32)), true, 'the total cap holds');
});

test('SOCKS refusals reach the application over a real socket (BIND -> 0x07)', async t => {
  const { newDevice } = await setup(t);
  const c = newDevice();
  const proxy = await c.listenSocks({ port: 0 });
  const bytes = await new Promise((resolve, reject) => {
    const s = net.connect(proxy.address().port, '127.0.0.1');
    const got = [];
    s.on('error', reject);
    s.on('data', d => got.push(d));
    s.on('close', () => resolve(Buffer.concat(got)));
    s.on('connect', () => s.write(Buffer.from([5, 1, 0, 5, 2, 0, 1, 1, 1, 1, 1, 0, 80])));
  });
  assert.deepEqual([...bytes.subarray(0, 2)], [5, 0]);
  assert.equal(bytes[3], 0x07);
});

test('the client proxy only listens on loopback', async () => {
  const c = new Client({ dht: {}, keyPair: DHT.keyPair(), exitKey: randomBytes(32) });
  await assert.rejects(c.listenSocks({ host: '0.0.0.0', port: 0 }), /only listens on this machine/);
  assert.equal(hex(c.keyPair.publicKey).length, 64);
});
