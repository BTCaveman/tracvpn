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
import { buildPlanLock } from '../src/subscription.mjs';
import { units } from '../src/units.mjs';
import { mockMsb, newWallet } from './mock-msb.mjs';

const hex = b => Buffer.from(b).toString('hex');
const sha = b => createHash('sha256').update(b).digest('hex');
const prices = { day: '1.5', month: '20' };

// Test-only policy: allows exactly one loopback port (the echo server). The real ExitPolicy is tested separately
// and below, where it refuses the same loopback destination.
class OnlyPort {
  constructor(port) { this.port = port; }
  block() {}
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

async function setup(t, { exitOptions = {}, policy, epoch = 1000n } = {}) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  for (const node of testnet.nodes) assert.equal(node.address().host, '127.0.0.1');

  const client = await newWallet();
  const operator = await newWallet();
  const platform = await newWallet();
  const recipients = { testtrac: platform.address, trac: null };
  const msb = mockMsb({ epoch, balances: { [client.address]: units('100').toString() } });
  const railOpts = { rpcUrl: 'http://127.0.0.1:1', fetchImpl: msb.fetchImpl, pollMs: 1, confirmTimeoutMs: 2000 };
  const clientRail = new HtlcRail({ ...railOpts, wallet: client });
  const exitRail = new HtlcRail({ ...railOpts, wallet: operator });

  const echo = await echoServer();
  t.after(() => echo.close());

  const exitKp = DHT.keyPair();
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: exitKp, rail: exitRail, operator: operator.address, prices, recipients, policy: policy ?? new OnlyPort(echo.port), options: exitOptions });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });

  const devices = [];
  const newDevice = () => {
    const kp = DHT.keyPair();
    const dht = testnet.createNode();
    const c = new Client({ dht, keyPair: kp, exitKey: exitKp.publicKey });
    t.after(async () => { await c.close(); await dht.destroy(); });
    devices.push(c);
    return c;
  };
  const buy = async (plan, deviceClients, over = {}) => {
    const built = buildPlanLock({ plan, price: prices[plan], operator: operator.address, client: client.address, devices: deviceClients.map(d => d.deviceKey), currentEpoch: msb.state.epoch, recipients, ...over });
    const { lockId } = await clientRail.lock(built.lock);
    return { lockId, secret: built.secret };
  };
  return { testnet, msb, exit, echo, newDevice, buy, client, operator, platform };
}

test('pay, activate, tunnel 2 MB through SOCKS intact, money lands exactly', async t => {
  const { msb, exit, echo, newDevice, buy, client, operator, platform } = await setup(t);
  const laptop = newDevice();
  const { lockId, secret } = await buy('day', [laptop]);
  assert.equal(msb.bal(client.address), units('100') - units('1.605'));

  const res = await laptop.subscribe({ lockId, secret });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.plan, 'day');
  assert.equal(res.cutoffEpoch, '1483');
  assert.equal(msb.bal(operator.address), units('1.5'));
  assert.equal(msb.bal(platform.address), units('0.075'));
  assert.equal((await new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', fetchImpl: msb.fetchImpl }).get(lockId)).status, 'CLAIMED');

  const proxy = await laptop.listenSocks({ port: 0 });
  const { socket, rep, rest } = await socksConnect(proxy.address().port, '127.0.0.1', echo.port);
  assert.equal(rep, 0);
  const payload = randomBytes(2 * 1024 * 1024);
  const back = await sendAndCollect(socket, payload, rest);
  assert.equal(back.length, payload.length);
  assert.equal(sha(back), sha(payload));

  const meter = exit.stats().bytes[laptop.deviceKey];
  assert.ok(meter.up >= payload.length && meter.down >= payload.length, JSON.stringify(meter));
});

test('refusals: unknown device, device not on the plan, wrong secret (lock untouched), blocked destination', async t => {
  const { msb, newDevice, buy, echo } = await setup(t);
  const owner = newDevice();
  const stranger = newDevice();
  const { lockId, secret } = await buy('day', [owner]);

  await assert.rejects(stranger.open('127.0.0.1', echo.port), err => err.code === 'not_subscribed');
  const wrong = await owner.subscribe({ lockId, secret: randomBytes(32).toString('hex') });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /secret does not open/);
  assert.equal(msb.state.escrows.get(lockId).status, 'PENDING');

  const notOnPlan = await stranger.subscribe({ lockId, secret });
  assert.equal(notOnPlan.ok, false);
  assert.match(notOnPlan.error, /not on the plan/);
  assert.equal(msb.state.escrows.get(lockId).status, 'PENDING'); // a stranger cannot trigger the claim

  assert.equal((await owner.subscribe({ lockId, secret })).ok, true);
  await assert.rejects(owner.open('127.0.0.1', echo.port + 1 === 65536 ? 1 : echo.port + 1), err => err.code === 'not_allowed');
  const bad = await owner.subscribe({ lockId: 'zz' });
  assert.match(bad.error, /Bad lock ID/);
  const missing = await owner.subscribe({ lockId: 'cd'.repeat(32) });
  assert.match(missing.error, /No such plan lock/);
});

test('a second device on the plan joins without the secret; the real exit policy refuses loopback', async t => {
  const { newDevice, buy, echo, exit } = await setup(t);
  const laptop = newDevice();
  const phone = newDevice();
  const { lockId, secret } = await buy('month', [laptop, phone]);
  assert.equal((await laptop.subscribe({ lockId, secret })).ok, true);
  const joined = await phone.subscribe({ lockId });
  assert.equal(joined.ok, true, joined.error);
  assert.equal(joined.cutoffEpoch, String(1000 + 14_400 + 3));
  const { socket, reader } = await phone.open('127.0.0.1', echo.port);
  reader.release();
  socket.destroy();

  exit.policy = new ExitPolicy(); // the production policy
  await assert.rejects(phone.open('127.0.0.1', echo.port), err => err.code === 'not_allowed');
  await assert.rejects(phone.open('192.168.1.1', 80), err => err.code === 'not_allowed');
  await assert.rejects(phone.open('8.8.8.8', 25), err => err.code === 'port_blocked');
});

test('expiry: the sweep cuts open flows when the plan ends and later connects are refused', async t => {
  const { msb, newDevice, buy, echo, exit } = await setup(t);
  const laptop = newDevice();
  const { lockId, secret } = await buy('day', [laptop]);
  assert.equal((await laptop.subscribe({ lockId, secret })).ok, true);
  const { socket, reader } = await laptop.open('127.0.0.1', echo.port);
  const rest = reader.release();
  assert.equal(rest.length, 0);
  const closed = new Promise(r => socket.once('close', r));
  socket.resume();

  msb.state.epoch = 1482n; await exit.refreshEpoch();
  assert.deepEqual(exit.sweep(), []);
  msb.state.epoch = 1483n; await exit.refreshEpoch();
  assert.deepEqual(exit.sweep(), [laptop.deviceKey]);
  await closed;
  await assert.rejects(laptop.open('127.0.0.1', echo.port), err => err.code === 'not_subscribed' || /ended/.test(err.message));
  const again = await laptop.subscribe({ lockId });
  assert.equal(again.ok, false);
  assert.match(again.error, /has ended/);
});

test('fail closed: no chain epoch means no subscriptions; the firewall caps unsubscribed connections', async t => {
  const { msb, newDevice, buy, exit } = await setup(t, { exitOptions: { maxUnsubscribed: 0 } });
  const laptop = newDevice();
  const { lockId, secret } = await buy('day', [laptop]);
  await assert.rejects(laptop.subscribe({ lockId, secret })); // firewall rejects the handshake outright
  assert.equal(msb.state.escrows.get(lockId).status, 'PENDING');

  exit.opts.maxUnsubscribed = 4;
  exit.epoch = null;
  exit.rail = { currentEpoch: async () => { throw new Error('RPC down'); }, get: async () => { throw new Error('unused'); } };
  const res = await laptop.subscribe({ lockId, secret });
  assert.equal(res.ok, false);
  assert.match(res.error, /cannot read the chain epoch/);
  assert.equal(msb.state.escrows.get(lockId).status, 'PENDING');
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
