// The Everything mode UDP bridge under a busy computer (found on the first macOS run against a remote exit: ~100 P2P
// sockets, an exit limit of 64 associations; refused apps were re-opened on every datagram and their traffic went on
// the session's reliable stream until the session choked, and name lookups failed).
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { UdpBridge, noAddressAnswer } from '../src/fullvpn.mjs';
import { encodeAddr, decodeAddr } from '../src/mux.mjs';
import net from 'node:net';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));

class FakeAssoc extends EventEmitter {
  constructor({ answer = 'accept', delayMs = 0 } = {}) {
    super();
    this.sent = [];
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      if (answer === 'never') return;
      setTimeout(() => answer === 'accept' ? resolve() : reject(Object.assign(new Error('refused'), { code: answer })), delayMs);
    });
    this.ready.catch(() => {});
  }
  send(host, port, data) { this.sent.push({ host, port, data: Buffer.from(data) }); return true; }
  close() { if (!this.closed) { this.closed = true; this.emit('close'); } }
}

async function rig(t, { answer = () => 'accept', delayMs = 0, associate = null, ...opts } = {}) {
  const made = [];
  const bridge = new UdpBridge({
    associate: associate ?? (async () => { const a = new FakeAssoc({ answer: answer(made.length), delayMs }); made.push(a); return a; }),
    ...opts,
  });
  const port = await bridge.start();
  const helper = dgram.createSocket('udp4');
  const got = [];
  helper.on('message', msg => {
    const app = decodeAddr(msg, 1); const remote = decodeAddr(msg, app.end);
    got.push({ app: app.port, remote: `${remote.host}:${remote.port}`, data: msg.subarray(remote.end) });
  });
  await new Promise(r => helper.bind(0, '127.0.0.1', r));
  bridge.setHelperPort(helper.address().port);
  t.after(() => { bridge.stop(); helper.close(); });
  const send = (appPort, host, remotePort, data) => helper.send(Buffer.concat([Buffer.from([1]), encodeAddr('10.88.0.2', appPort), encodeAddr(host, remotePort), Buffer.from(data)]), port, '127.0.0.1');
  return { bridge, made, send, got };
}

const dnsQuery = (id, name) => {
  const q = Buffer.alloc(12); q.writeUInt16BE(id, 0); q[2] = 1; q.writeUInt16BE(1, 4);
  return Buffer.concat([q, Buffer.from(name.split('.').map(l => String.fromCharCode(l.length) + l).join('') + '\0', 'latin1'), Buffer.from([0, 1, 0, 1])]);
};

// What real resolvers see and send: a query with an EDNS record after the question, and an answer that echoes the question
// (here in another letter case, as with 0x20 randomising) followed by an address record and its own EDNS record.
const ednsQuery = (id, name) => {
  const q = dnsQuery(id, name); q.writeUInt16BE(1, 10);
  return Buffer.concat([q, Buffer.from([0, 0, 41, 4, 208, 0, 0, 0, 0, 0, 0])]);
};
const realAnswer = (query, ip, { upper = false } = {}) => {
  let end = 12; while (query[end] !== 0) end += 1 + query[end]; end += 5;
  const head = Buffer.from(query.subarray(0, 12)); head[2] = 0x81; head[3] = 0x80; head.writeUInt16BE(1, 6); head.writeUInt16BE(1, 10);
  const question = Buffer.from(query.subarray(12, end));
  if (upper) for (let i = 0; i < question.length - 4; i++) if (question[i] >= 97 && question[i] <= 122) question[i] -= 32;
  const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip.split('.').map(Number)]);
  return Buffer.concat([head, question, record, Buffer.from([0, 0, 41, 4, 208, 0, 0, 0, 0, 0, 0])]);
};

test('real DNS answers (records after the question, EDNS, another letter case) reach the app that asked', async t => {
  const { made, send, got } = await rig(t);
  const q1 = ednsQuery(0x1234, 'www.example.com');
  const q2 = ednsQuery(0x1234, 'www.example.org');
  send(5101, '1.1.1.1', 53, q1);
  send(5102, '1.1.1.1', 53, q2);
  await wait(50);
  assert.equal(made[0].sent.length, 2);
  made[0].emit('datagram', { host: '1.1.1.1', port: 53, data: realAnswer(q2, '93.184.215.14') });
  made[0].emit('datagram', { host: '1.1.1.1', port: 53, data: realAnswer(q1, '93.184.215.15', { upper: true }) });
  await wait(50);
  assert.deepEqual(got.map(g => [g.app, g.data.subarray(-15, -11).join('.')]), [[5102, '93.184.215.14'], [5101, '93.184.215.15']]);
});

test('a refused app is not re-opened on every datagram', async t => {
  const { bridge, made, send } = await rig(t, { answer: () => 'busy' });
  for (let i = 0; i < 50; i++) send(4000, '9.9.9.9', 7000, `p${i}`);
  await wait(200);
  assert.equal(made.length, 1, 'one request to the exit, then the app waits');
  assert.equal(bridge.stats.refused, 1);
  assert.ok(bridge.stats.dropped >= 49);
  assert.equal(made[0].sent.length, 0, 'nothing was sent on an association the exit never accepted');
});

test('nothing is sent before the exit accepts; queued datagrams follow the acceptance', async t => {
  const { made, send } = await rig(t, { delayMs: 150 });
  send(4001, '9.9.9.9', 7000, 'one');
  send(4001, '9.9.9.9', 7001, 'two');
  await wait(60);
  assert.equal(made.length, 1);
  assert.equal(made[0].sent.length, 0, 'held locally while the exit decides');
  await wait(200);
  assert.deepEqual(made[0].sent.map(s => s.data.toString()), ['one', 'two']);
});

test('an exit that never answers costs one request, not one per datagram', async t => {
  const { made, send } = await rig(t, { answer: () => 'never', openTimeoutMs: 100 });
  for (let i = 0; i < 20; i++) { send(4002, '9.9.9.9', 7000, 'x'); await wait(10); }
  await wait(150);
  for (let i = 0; i < 20; i++) send(4002, '9.9.9.9', 7000, 'y');
  await wait(50);
  assert.equal(made.length, 1);
  assert.equal(made[0].closed, true, 'the unanswered association is closed');
});

test('DNS from every app shares one association and answers go back to the app that asked', async t => {
  const { made, send, got, bridge } = await rig(t);
  send(5001, '1.1.1.1', 53, dnsQuery(0x1111, 'example.com'));
  send(5002, '1.1.1.1', 53, dnsQuery(0x2222, 'example.org'));
  send(5003, '8.8.8.8', 53, dnsQuery(0x1111, 'example.com'));
  await wait(100);
  assert.equal(made.length, 1, 'one shared association for all name lookups');
  assert.equal(made[0].sent.length, 3);
  const answer = (host, q) => { const a = Buffer.from(q); a[2] |= 0x80; made[0].emit('datagram', { host, port: 53, data: a }); };
  answer('1.1.1.1', dnsQuery(0x2222, 'example.org'));
  answer('8.8.8.8', dnsQuery(0x1111, 'example.com'));
  answer('1.1.1.1', dnsQuery(0x1111, 'example.com'));
  answer('1.1.1.1', dnsQuery(0x1111, 'example.com')); // a duplicate answer goes nowhere
  await wait(100);
  assert.deepEqual(got.map(g => [g.app, g.remote]), [[5002, '1.1.1.1:53'], [5003, '8.8.8.8:53'], [5001, '1.1.1.1:53']]);
  assert.equal(bridge.size, 1, 'the DNS association is the only one');
});

test('DNS still works when every other slot is taken', async t => {
  const { made, send, got } = await rig(t, { getLimit: () => 3, evictIdleMs: 60_000 });
  for (const p of [6001, 6002, 6003, 6004]) send(p, '9.9.9.9', 7000, 'p2p');
  await wait(50);
  assert.equal(made.length, 2, 'limit 3 = one slot kept for DNS + two apps; the others wait');
  send(6100, '1.1.1.1', 53, dnsQuery(0x3333, 'trac.network'));
  await wait(50);
  assert.equal(made.length, 3, 'name lookups get their own association');
  const a = Buffer.from(dnsQuery(0x3333, 'trac.network')); a[2] |= 0x80;
  made[2].emit('datagram', { host: '1.1.1.1', port: 53, data: a });
  await wait(50);
  assert.deepEqual(got.map(g => g.app), [6100]);
});

test('at the limit, a new app takes the slot of the one quiet the longest', async t => {
  const { made, send, bridge } = await rig(t, { getLimit: () => 3, evictIdleMs: 100 });
  send(7001, '9.9.9.9', 7000, 'a');
  send(7002, '9.9.9.9', 7000, 'b');
  await wait(150);
  send(7002, '9.9.9.9', 7000, 'b again'); // 7001 is now the quietest
  send(7003, '9.9.9.9', 7000, 'c');
  await wait(50);
  assert.equal(made.length, 3);
  assert.equal(made[0].closed, true, '7001 gave up its slot');
  assert.equal(made[1].closed, false);
  assert.equal(bridge.entries.size, 2);
});

test('a "busy" answer teaches the bridge the exit\'s limit', async t => {
  const { made, send, bridge } = await rig(t, { answer: n => n < 2 ? 'accept' : 'busy', evictIdleMs: 60_000 });
  send(8001, '9.9.9.9', 7000, 'a');
  send(8002, '9.9.9.9', 7000, 'b');
  await wait(50);
  send(8003, '9.9.9.9', 7000, 'c');
  await wait(50);
  assert.equal(bridge.limit(), 2);
  for (let i = 0; i < 10; i++) send(8100 + i, '9.9.9.9', 7000, 'more');
  await wait(50);
  assert.equal(made.length, 3, 'no further requests while the exit is full');
});

// ---- with a real exit (local test DHT) ----

const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';

test('a busy computer (40 UDP apps, exit limit 8) stays within the limit and TCP through the same session stays fast', async t => {
  const echo = dgram.createSocket('udp4');
  echo.on('message', (m, r) => echo.send(m, r.port, r.address));
  await new Promise(r => echo.bind(0, '127.0.0.1', r));
  t.after(() => echo.close());
  const web = net.createServer(s => s.end('HTTP/1.0 200 OK\r\n\r\nok'));
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  t.after(() => web.close());
  const allowed = new Set([echo.address().port, web.address().port]);
  const policy = { block() {}, setSelf() { return 0; }, async check(h, p) { return allowed.has(p) ? { ok: true, address: '127.0.0.1', family: 4 } : { ok: false, code: 'not_allowed' }; } };
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, udp: 'all', policy, options: { shareLocalAddress: true, maxUdpPerDevice: 8 } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });
  const client = new Client({ dht: testnet.createNode(), keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  await client.joinFree();
  assert.equal(await client.udpAvailable(), true);
  assert.equal(client.udpLimit(), 8, 'the exit announces its limit');

  let asked = 0;
  const { bridge, send, got } = await rig(t, { associate: () => { asked++; return client.udpAssociate(); }, getLimit: () => client.udpLimit(), evictIdleMs: 60_000 });
  for (let round = 0; round < 20; round++) {
    for (let app = 0; app < 40; app++) send(20000 + app, '127.0.0.1', echo.address().port, `r${round}`);
    await wait(10);
  }
  const t0 = Date.now();
  const { socket } = await client.open('127.0.0.1', web.address().port);
  const reply = await new Promise((resolve, reject) => { let b = ''; socket.on('data', d => { b += d; }); socket.on('end', () => resolve(b)); socket.on('error', reject); });
  const tcpMs = Date.now() - t0;
  assert.match(reply, /200 OK/);
  assert.ok(tcpMs < 3_000, `TCP through the session took ${tcpMs} ms`);
  await wait(300);
  assert.ok(asked <= 8, `asked the exit ${asked} times (limit 8 incl. none for DNS here), not once per datagram (800)`);
  assert.ok(exit.udpTotal <= 8);
  assert.ok(got.length > 0, 'the apps that got a slot get answers');
});

const query = (id, name, qtype) => {
  const q = Buffer.alloc(12); q.writeUInt16BE(id, 0); q[2] = 1; q.writeUInt16BE(1, 4);
  const t = Buffer.alloc(4); t.writeUInt16BE(qtype, 0); t.writeUInt16BE(1, 2);
  return Buffer.concat([q, Buffer.from(name.split('.').map(l => String.fromCharCode(l.length) + l).join('') + '\0', 'latin1'), t]);
};

test('with IPv6 blocked, AAAA lookups get "no IPv6 address" at once; A lookups go to the exit', async t => {
  const { made, send, got, bridge } = await rig(t, { blockAaaa: true });
  send(9001, '1.1.1.1', 53, query(0x4444, 'example.com', 28));
  await wait(80);
  assert.equal(made.length, 0, 'no association needed for an AAAA lookup');
  assert.equal(got.length, 1);
  const a = got[0].data;
  assert.equal(a.readUInt16BE(0), 0x4444);
  assert.equal(a[2] & 0x80, 0x80, 'a response');
  assert.equal(a[3] & 0x0f, 0, 'NOERROR');
  assert.deepEqual([a.readUInt16BE(4), a.readUInt16BE(6)], [1, 0], 'the question, no answers');
  assert.deepEqual(a.subarray(12), query(0x4444, 'example.com', 28).subarray(12), 'the question is echoed');
  assert.equal(bridge.stats.noIpv6Answers, 1);
  send(9001, '1.1.1.1', 53, query(0x5555, 'example.com', 1));
  await wait(80);
  assert.equal(made.length, 1, 'A lookups go through the exit');
  assert.equal(noAddressAnswer(Buffer.from([1, 2, 3]), 28), null);
  assert.equal(noAddressAnswer(query(1, 'example.com', 1), 28), null);
  const two = query(1, 'a.b', 28); two.writeUInt16BE(2, 4);
  assert.equal(noAddressAnswer(two, 28), null, 'only single-question queries');
});

test('with IPv6 through the exit, AAAA lookups go to the exit as usual', async t => {
  const { made, got } = await rig(t, { blockAaaa: false }).then(r => { r.send(9002, '1.1.1.1', 53, query(0x6666, 'example.com', 28)); return r; });
  await wait(80);
  assert.equal(made.length, 1);
  assert.equal(got.length, 0);
});

test('Everything mode associations drop datagrams too big for one message, both ways; DNS may still use the stream', async t => {
  const { Mux } = await import('../src/mux.mjs');
  const { duplexPair } = await import('node:stream');
  const [a] = duplexPair();
  const written = [];
  a.trySend = () => {};
  const origWrite = a.write.bind(a);
  a.write = (chunk, ...rest) => { written.push(chunk.length); return origWrite(chunk, ...rest); };
  const mux = new Mux(a, { role: 'client' });
  t.after(() => mux.destroy());
  assert.equal(mux.sendDatagram(1, '9.9.9.9', 443, Buffer.alloc(1400), { dropBig: true }), false, 'a 1400-byte QUIC packet is dropped');
  assert.equal(mux.oversized, 1);
  assert.equal(written.length, 0, 'nothing went on the stream');
  assert.equal(mux.sendDatagram(1, '1.1.1.1', 53, Buffer.alloc(1400), { dropBig: true }), true, 'a big DNS answer may use the stream');
  assert.equal(written.length, 1);
  assert.equal(mux.sendDatagram(1, '9.9.9.9', 443, Buffer.alloc(1400)), true, 'SOCKS UDP keeps big datagrams on the stream');
  assert.equal(written.length, 2);

  // With a real exit: the server answers small and big; only what fits one message arrives.
  const server = dgram.createSocket('udp4');
  const heard = [];
  server.on('message', (m, r) => { heard.push(m.length); server.send(m.toString() === 'big please' ? Buffer.alloc(1400, 7) : Buffer.from('small'), r.port, r.address); });
  await new Promise(r => server.bind(0, '127.0.0.1', r));
  t.after(() => server.close());
  const policy = { block() {}, setSelf() { return 0; }, async check(h, p) { return p === server.address().port ? { ok: true, address: '127.0.0.1', family: 4 } : { ok: false, code: 'not_allowed' }; } };
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, udp: 'all', policy, options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });
  const client = new Client({ dht: testnet.createNode(), keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  await client.joinFree();
  const assoc = await client.udpAssociate();
  await assoc.ready;
  const got = [];
  assoc.on('datagram', d => got.push(d.data.length));
  assoc.send('127.0.0.1', server.address().port, Buffer.from('small please'));
  assoc.send('127.0.0.1', server.address().port, Buffer.from('big please'));
  assoc.send('127.0.0.1', server.address().port, Buffer.alloc(1400)); // too big upstream
  await wait(500);
  assert.deepEqual(heard.sort((x, y) => x - y), [10, 12], 'the 1400-byte request never left the client');
  assert.deepEqual(got, [5], 'the small answer arrived; the 1400-byte answer was dropped at the exit');
});

test('new associations are paced: many apps at once fill slots in order, not all at once', async t => {
  const { made, send, bridge } = await rig(t, { newPerSec: 20, newBurst: 10 });
  for (let p = 0; p < 60; p++) send(30000 + p, '9.9.9.9', 7000, 'hi');
  await wait(100);
  assert.ok(made.length <= 12, `${made.length} opened in the first 100 ms (burst 10)`);
  assert.ok(bridge.stats.paced >= 45);
  await wait(1100);
  for (let p = 0; p < 60; p++) send(30000 + p, '9.9.9.9', 7000, 'again');
  await wait(100);
  assert.ok(made.length > 12 && made.length <= 40, `${made.length} after a second`);
});

test('dnsStuck: lookups that get no answer are noticed; one answer clears it', async t => {
  const { made, send, bridge } = await rig(t);
  assert.equal(bridge.dnsStuck(50), false, 'quiet is not stuck');
  for (let i = 0; i < 3; i++) send(31000 + i, '1.1.1.1', 53, dnsQuery(0x7000 + i, `x${i}.example.com`));
  await wait(20);
  assert.equal(bridge.dnsStuck(50), false, 'not yet: give them time');
  await wait(100);
  assert.equal(bridge.dnsStuck(50), true);
  const a = Buffer.from(dnsQuery(0x7000, 'x0.example.com')); a[2] |= 0x80;
  made[0].emit('datagram', { host: '1.1.1.1', port: 53, data: a });
  assert.equal(bridge.dnsStuck(50), false, 'an answer arrived');
});

test('dnsStuck: an odd answer does not hide that most lookups are lost', async t => {
  const { made, send, bridge } = await rig(t);
  for (let i = 0; i < 10; i++) send(32000 + i, '1.1.1.1', 53, ednsQuery(0x7100 + i, `y${i}.example.com`));
  await wait(120);
  made[0].emit('datagram', { host: '1.1.1.1', port: 53, data: realAnswer(ednsQuery(0x7100, 'y0.example.com'), '10.0.0.1') });
  assert.equal(bridge.dnsStuck(50), true, '1 of 10 answered');
  for (let i = 1; i < 4; i++) made[0].emit('datagram', { host: '1.1.1.1', port: 53, data: realAnswer(ednsQuery(0x7100 + i, `y${i}.example.com`), '10.0.0.1') });
  assert.equal(bridge.dnsStuck(50), false, '4 of 10 answered: slow, not stuck');
});

test('the session paces Everything-mode UDP on both sides; DNS is never paced', async t => {
  const sink = dgram.createSocket('udp4');
  let sunk = 0;
  sink.on('message', m => { sunk += m.length; });
  await new Promise(r => sink.bind(0, '127.0.0.1', r));
  t.after(() => sink.close());
  const policy = { block() {}, setSelf() { return 0; }, async check(h, p) { return p === sink.address().port ? { ok: true, address: '127.0.0.1', family: 4 } : { ok: false, code: 'not_allowed' }; } };
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, udp: 'all', policy, options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });
  const client = new Client({ dht: testnet.createNode(), keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  await client.joinFree();
  const assoc = await client.udpAssociate();
  await assoc.ready;
  const mux = client.current;
  assert.ok(mux.shaper, 'the client side paces');
  // Offer 2 MB at once: far above the starting rate (256 kB/s).
  let sent = 0;
  for (let i = 0; i < 1700; i++) if (assoc.send('127.0.0.1', sink.address().port, Buffer.alloc(1200))) sent++;
  assert.ok(sent < 400, `${sent} of 1700 datagrams left at once`);
  assert.ok(mux.shaper.stats.shaped > 1000);
  for (let i = 0; i < 20; i++) assert.equal(mux.sendDatagram(assoc.id, '1.1.1.1', 53, Buffer.alloc(100), { dropBig: true }), true, 'DNS passes');
  await wait(600);
  const view = client.linkView();
  assert.ok(view.udpPacing.rateKBs > 0 && view.rttMs !== null, JSON.stringify(view));
});
