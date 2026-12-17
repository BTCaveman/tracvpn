// Sessions (0.7): many TCP flows over one encrypted connection, with per-flow flow control, and the fallback to one
// connection per flow for exits older than 0.6. Local only: a private HyperDHT testnet and loopback servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { duplexPair } from 'node:stream';
import { randomBytes } from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';
import { Mux, T, encode } from '../src/mux.mjs';
import { encodeFrame, ByteReader } from '../src/io.mjs';
import { OnlyPort, echoServer, socksConnect } from './net-helpers.mjs';

const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';

class Ports {
  constructor(ports) { this.ports = new Set(ports); }
  block() {}
  setSelf() { return 0; }
  async check(host, port) { return host === '127.0.0.1' && this.ports.has(port) ? { ok: true, address: host, family: 4 } : { ok: false, code: 'not_allowed' }; }
}

async function world(t, { ports, exitOptions = {} }) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, policy: new Ports(ports), options: { shareLocalAddress: true, ...exitOptions } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });
  const clientDht = testnet.createNode();
  t.after(() => clientDht.destroy());
  return { testnet, exit, clientDht };
}

// A DHT wrapper that counts connections the client opens.
const counting = dht => {
  const c = { n: 0, connect: (k, o) => { c.n++; return dht.connect(k, o); } };
  return c;
};

test('one session carries many concurrent flows: one DHT connection for the join and one for all flows', async t => {
  const echo = await echoServer();
  t.after(() => echo.close());
  const { exit, clientDht } = await world(t, { ports: [echo.port] });
  const dht = counting(clientDht);
  const client = new Client({ dht, keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  assert.equal((await client.joinFree()).ok, true);
  const server = await client.listenSocks({ host: '127.0.0.1', port: 0 });
  const port = server.address().port;
  const flows = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const { socket, rep } = await socksConnect(port, '127.0.0.1', echo.port);
    assert.equal(rep, 0);
    const payload = randomBytes(20_000 + i * 997);
    const got = await new Promise(resolve => {
      const parts = []; let n = 0;
      socket.on('data', d => { parts.push(d); n += d.length; if (n >= payload.length) resolve(Buffer.concat(parts)); });
      socket.write(payload);
    });
    assert.ok(got.equals(payload), `flow ${i} echoed intact`);
    socket.destroy();
  }));
  assert.equal(flows.length, 40);
  assert.equal(dht.n, 2, 'join + one session');
  assert.equal(client.transport, 'session');
  assert.ok((await client.rtt()) >= 0);
});

test('a destination that does not read holds up only its own flow; memory stays within the window', async t => {
  // A sink that accepts the connection and never reads: its flow must stall at the window, the other keeps going.
  const stuck = new Set();
  const sink = net.createServer(s => { stuck.add(s); s.pause(); s.on('error', () => {}); });
  await new Promise(r => sink.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of stuck) s.destroy(); sink.close(); });
  const echo = await echoServer();
  t.after(() => echo.close());
  const { exit, clientDht } = await world(t, { ports: [echo.port, sink.address().port], exitOptions: { sessionWindow: 64 * 1024 } });
  const client = new Client({ dht: clientDht, keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  await client.joinFree();
  const blocked = await client.open('127.0.0.1', sink.address().port);
  // Push 8 MB at the sink. The exit takes at most its window plus what the kernel buffers for the sink socket.
  let written = 0;
  const big = randomBytes(64 * 1024);
  const pump = () => { while (written < 8e6 && blocked.socket.write(big)) written += big.length; };
  blocked.socket.on('drain', () => { written += big.length; pump(); });
  pump();
  await new Promise(r => setTimeout(r, 1500));
  const sentOnFlow = written;
  assert.ok(sentOnFlow < 8e6, `the stuck flow stalled (${sentOnFlow} bytes accepted locally)`);

  // Meanwhile a second flow on the same session works normally.
  const ok = await client.open('127.0.0.1', echo.port);
  const payload = randomBytes(300_000);
  const got = await new Promise(resolve => {
    const parts = []; let n = 0;
    ok.socket.on('data', d => { parts.push(d); n += d.length; if (n >= payload.length) resolve(Buffer.concat(parts)); });
    ok.socket.write(payload);
  });
  assert.ok(got.equals(payload));
  ok.socket.destroy();
  blocked.socket.destroy();
});

test('half-close: the client ends its writes and still receives the answer', async t => {
  // A server that answers only after the request ended (like HTTP/1.0 with Connection: close).
  const server = net.createServer({ allowHalfOpen: true }, s => {
    const parts = [];
    s.on('data', d => parts.push(d));
    s.on('end', () => { s.end(Buffer.concat(parts).reverse()); });
    s.on('error', () => {});
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { exit, clientDht } = await world(t, { ports: [server.address().port] });
  const client = new Client({ dht: clientDht, keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  await client.joinFree();
  const proxy = await client.listenSocks({ host: '127.0.0.1', port: 0 });
  const { socket, rep } = await socksConnect(proxy.address().port, '127.0.0.1', server.address().port);
  assert.equal(rep, 0);
  const answer = new Promise(resolve => { const parts = []; socket.on('data', d => parts.push(d)); socket.on('end', () => resolve(Buffer.concat(parts).toString())); });
  socket.end('abc');
  assert.equal(await answer, 'cba');
});

test('refusals arrive per flow; an exit older than 0.6 is used one connection per flow', async t => {
  const echo = await echoServer();
  t.after(() => echo.close());
  const { exit, clientDht } = await world(t, { ports: [echo.port] });
  const client = new Client({ dht: clientDht, keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  await client.joinFree();
  await assert.rejects(client.open('127.0.0.1', 1), err => err.code === 'not_allowed');
  const { socket } = await client.open('127.0.0.1', echo.port);
  socket.destroy();

  // An old exit: it answers "session" with bad_request, like 0.5 does for any unknown op.
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const oldDht = testnet.createNode();
  t.after(() => oldDht.destroy());
  const kp = DHT.keyPair();
  const ops = [];
  const server = oldDht.createServer({ shareLocalAddress: true }, async s => {
    s.on('error', () => {});
    const reader = new ByteReader(s, { maxBytes: 4096, timeoutMs: 5000 });
    const msg = await reader.readFrame().catch(() => null);
    ops.push(msg?.op);
    if (msg?.op === 'free') { s.write(encodeFrame({ ok: true, free: true, untilMs: Date.now() + 60_000 })); return s.end(); }
    if (msg?.op !== 'connect') { s.write(encodeFrame({ ok: false, code: 'bad_request', error: 'Unknown request.' })); return s.end(); }
    s.write(encodeFrame({ ok: true }));
    const target = net.connect(echo.port, '127.0.0.1');
    target.on('error', () => {});
    const { rest } = reader.release();
    if (rest.length) target.write(rest);
    s.pipe(target).pipe(s);
  });
  await server.listen(kp);
  t.after(() => server.close());
  const dht = testnet.createNode();
  t.after(() => dht.destroy());
  const old = new Client({ dht, keyPair: DHT.keyPair(), exitKey: kp.publicKey });
  t.after(() => old.close());
  await old.joinFree();
  for (let i = 0; i < 3; i++) {
    const f = await old.open('127.0.0.1', echo.port);
    f.reader.release();
    const got = new Promise(r => f.socket.once('data', d => r(d.toString())));
    f.socket.write(`hi ${i}`);
    assert.equal(await got, `hi ${i}`);
    f.socket.destroy();
  }
  assert.equal(old.transport, 'per-connection');
  assert.deepEqual(ops, ['free', 'session', 'connect', 'connect', 'connect'], 'asked for a session once, then per flow');
});

test('mux: a peer that sends past its window ends the session; unknown frame types are ignored', async () => {
  const [a, b] = duplexPair();
  const exitSide = new Mux(a, { role: 'exit', options: { recvWindow: 16 * 1024, sendWindow: 16 * 1024 }, onOpen: flow => flow.accept() });
  b.write(encode(T.OPEN, 1, Buffer.from(JSON.stringify({ host: 'x', port: 1 }))));
  b.write(encode(99, 0, Buffer.from('later version')));
  await new Promise(r => setImmediate(r));
  assert.equal(exitSide.closed, false, 'unknown frame ignored');
  assert.equal(exitSide.size, 1);
  const closed = new Promise(r => exitSide.once('close', r));
  // Nobody reads the flow: the first 8 KiB is credited back (the reader's buffer had room), the rest is not.
  for (let i = 0; i < 5; i++) b.write(encode(T.DATA, 1, Buffer.alloc(8 * 1024)));
  const err = await closed;
  assert.equal(err.code, 'protocol');
});

test('mux: frames split at any byte boundary are reassembled', async () => {
  const [a, b] = duplexPair();
  const got = [];
  const exitSide = new Mux(a, {
    role: 'exit', options: { recvWindow: 64 * 1024, sendWindow: 64 * 1024 },
    onOpen: (flow, req) => { got.push(req); flow.accept(); flow.on('data', d => got.push(d.toString())); },
  });
  const wire = Buffer.concat([encode(T.OPEN, 1, Buffer.from(JSON.stringify({ host: 'h', port: 80 }))), encode(T.DATA, 1, Buffer.from('hello')), encode(T.DATA, 1, Buffer.from(' world'))]);
  for (const byte of wire) b.write(Buffer.from([byte]));
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(got[0], { host: 'h', port: 80 });
  assert.equal(got.slice(1).join(''), 'hello world');
  exitSide.destroy();
});

test('mux: an unanswered ping resolves null and leaves no listener behind', async () => {
  const [a, b] = duplexPair();
  b.resume(); // the other side reads but never answers
  const m = new Mux(a, { role: 'client', options: { recvWindow: 16 * 1024, sendWindow: 16 * 1024 } });
  const keep = setInterval(() => {}, 1_000); // ping timers do not hold the process open
  const results = await Promise.all(Array.from({ length: 80 }, () => m.ping(30)));
  clearInterval(keep);
  assert.deepEqual([...new Set(results)], [null]);
  assert.equal(m.listenerCount('pong'), 0, 'a link that stopped answering must not pile up listeners');
  m.destroy();
});

test('sessions: a silent session is closed on both ends; an idle one with keep-alives stays open', async t => {
  const { exit, clientDht } = await world(t, { ports: [], exitOptions: { sessionIdleMs: 1_000, keepAliveMs: 200 } });
  const live = new Client({ dht: clientDht, keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { keepAliveMs: 200, sessionIdleMs: 1_000 } });
  const silent = new Client({ dht: clientDht, keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { keepAliveMs: 200, sessionIdleMs: 1_000 } });
  t.after(() => live.close());
  t.after(() => silent.close());
  for (const c of [live, silent]) {
    assert.equal((await c.joinFree()).ok, true);
    await c.udpAvailable(); // opens the session
    assert.equal(typeof (await c.rtt()), 'number', 'session open');
  }
  assert.equal(exit.stats().sessions, 2);
  // The silent client's connection stays open but stops sending anything (no keep-alives, no frames, no ACKs of
  // data it would read): what a link that went dead without closing looks like to the exit.
  const s = silent.current.stream;
  s.setKeepAlive(0);
  s.setTimeout(0);
  s.write = () => true;
  s.rawStream.write = () => true;
  const closedAtExit = await new Promise(resolve => {
    const end = Date.now() + 6_000;
    const tick = () => { if (exit.stats().sessions === 1) return resolve(true); if (Date.now() > end) return resolve(false); setTimeout(tick, 100); };
    tick();
  });
  assert.ok(closedAtExit, 'the exit closed the silent session and freed its slot');
  await new Promise(r => setTimeout(r, 1_500));
  assert.equal(live.current.closed, false, 'an idle session with keep-alives stays open');
  assert.equal(typeof (await live.rtt()), 'number');
});
