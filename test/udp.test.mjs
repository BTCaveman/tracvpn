// UDP through the exit (0.7): SOCKS5 UDP ASSOCIATE on the client, one UDP socket per association on the exit,
// answers only from addresses the association sent to, big datagrams on the reliable path, and the exit.udp setting.
// Local only: a private HyperDHT testnet and loopback UDP servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';
import { decodeAddr, encodeAddr } from '../src/mux.mjs';
import { socksUdpAssociate, socksUdpPacket } from './net-helpers.mjs';

const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';
const wait = ms => new Promise(r => setTimeout(r, ms));

class Ports {
  constructor(ports) { this.ports = new Set(ports); }
  block() {}
  setSelf() { return 0; }
  async check(host, port) { return host === '127.0.0.1' && this.ports.has(port) ? { ok: true, address: host, family: 4 } : { ok: false, code: 'not_allowed' }; }
}

async function udpServer(t, onMessage) {
  const s = dgram.createSocket('udp4');
  s.on('message', (msg, rinfo) => onMessage(s, msg, rinfo));
  await new Promise(r => s.bind(0, '127.0.0.1', r));
  t.after(() => s.close());
  return s;
}

async function world(t, { udp = 'all', ports = [] } = {}) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, udp, policy: new Ports(ports), options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });
  const client = new Client({ dht: testnet.createNode(), keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  assert.equal((await client.joinFree()).ok, true);
  const proxy = await client.listenSocks({ host: '127.0.0.1', port: 0 });
  return { exit, client, proxyPort: proxy.address().port };
}

// The app side: a UDP socket that talks SOCKS5 UDP to the relay. Collects answers as { host, port, data }.
async function app(t, relay) {
  const s = dgram.createSocket('udp4');
  const got = [];
  s.on('message', msg => { const a = decodeAddr(msg, 3); if (a) got.push({ host: a.host, port: a.port, data: msg.subarray(a.end) }); });
  await new Promise(r => s.bind(0, '127.0.0.1', r));
  t.after(() => s.close());
  return { got, send: (host, port, data) => s.send(socksUdpPacket(host, port, data), relay.port, relay.address) };
}

test('UDP ASSOCIATE: datagrams reach a UDP server through the exit and answers come back, small and big', async t => {
  const echo = await udpServer(t, (s, msg, r) => s.send(msg, r.port, r.address));
  const { exit, proxyPort } = await world(t, { ports: [echo.address().port] });
  assert.ok(exit.info().features.includes('udp-free'));
  const { control, rep, relay } = await socksUdpAssociate(proxyPort);
  t.after(() => control.destroy());
  assert.equal(rep, 0);
  const a = await app(t, relay);
  const small = Buffer.from('ping over udp');
  const big = randomBytes(4000); // over the unreliable size: goes on the reliable stream
  a.send('127.0.0.1', echo.address().port, small);
  a.send('127.0.0.1', echo.address().port, big);
  for (let i = 0; i < 50 && a.got.length < 2; i++) await wait(50);
  const datas = a.got.map(g => g.data.toString('hex'));
  assert.ok(datas.includes(small.toString('hex')), 'small datagram echoed');
  assert.ok(datas.includes(big.toString('hex')), 'big datagram echoed intact');
  assert.equal(a.got[0].host, '127.0.0.1');
  assert.equal(a.got[0].port, echo.address().port, 'answers carry the sender address');
  assert.equal(exit.udpTotal, 1);
  control.destroy();
  for (let i = 0; i < 40 && exit.udpTotal > 0; i++) await wait(50);
  assert.equal(exit.udpTotal, 0, 'closing the control connection ends the association at the exit');
});

test('answers only from addresses the association sent to; blocked destinations are dropped', async t => {
  let exitPort = null;
  const echo = await udpServer(t, (s, msg, r) => { exitPort = r.port; s.send(msg, r.port, r.address); });
  const blocked = await udpServer(t, () => assert.fail('a blocked destination got a datagram'));
  const { proxyPort } = await world(t, { ports: [echo.address().port] });
  const { control, relay } = await socksUdpAssociate(proxyPort);
  t.after(() => control.destroy());
  const a = await app(t, relay);
  a.send('127.0.0.1', blocked.address().port, Buffer.from('nope'));
  a.send('127.0.0.1', echo.address().port, Buffer.from('hello'));
  for (let i = 0; i < 40 && !a.got.length; i++) await wait(50);
  assert.equal(a.got.length, 1);
  // Another port of an address the association already sent to may answer (filtering is by address, not by port,
  // which keeps hole punching working). A never-contacted address is covered by the next test.
  const stranger = dgram.createSocket('udp4');
  await new Promise(r => stranger.bind(0, '127.0.0.1', r));
  stranger.send(Buffer.from('from the same host'), exitPort, '127.0.0.1');
  await wait(300);
  stranger.close();
  assert.equal(a.got.length, 2, 'same address, other port: allowed (address-dependent filtering keeps P2P working)');
});

test('the exit filters answers by address: a datagram from an address never contacted is dropped', async () => {
  const { ExitUdp } = await import('../src/udp.mjs');
  const { EventEmitter } = await import('node:events');
  const sent = [];
  const assoc = Object.assign(new EventEmitter(), { send: (h, p, d) => sent.push(h), close() {} });
  const relay = new ExitUdp({ assoc, policy: { check: async () => ({ ok: true, address: '127.0.0.1', family: 4 }) } });
  await relay.start();
  relay.peers.set('127.0.0.1', true);
  // Simulate inbound datagrams through the private handler by emitting on the socket.
  relay.sockets[4].emit('message', Buffer.from('ok'), { address: '127.0.0.1', port: 9 });
  relay.sockets[4].emit('message', Buffer.from('x'), { address: '203.0.113.9', port: 9 });
  relay.close();
  assert.deepEqual(sent, ['127.0.0.1']);
});

test('exit.udp: paid-only exits refuse UDP for free devices; the client reports "command not supported"', async t => {
  const { exit, client, proxyPort } = await world(t, { udp: 'paid' });
  assert.deepEqual(exit.info().features, ['session', 'trial', 'udp']);
  assert.equal(await client.udpAvailable(), false);
  const { rep } = await socksUdpAssociate(proxyPort);
  assert.equal(rep, 7);
});

test('address encoding round-trips IPv4, IPv6 and names', () => {
  for (const [h, p] of [['1.2.3.4', 53], ['2001:db8::1', 443], ['::ffff:1.2.3.4', 80], ['example.com', 3478]]) {
    const a = decodeAddr(encodeAddr(h, p), 0);
    assert.equal(a.port, p);
    if (h.includes(':')) assert.equal(new URL(`http://[${a.host}]`).hostname, new URL(`http://[${h}]`).hostname);
    else assert.equal(a.host, h);
  }
});
