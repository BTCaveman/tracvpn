// Blind relays: a client reaches an exit through a relay that only forwards encrypted packets; the client falls back
// to a relay only when the direct connection fails in a way a relay can fix; a relay caps its connections.
// Exit and clients run on "firewalled" DHT nodes, as behind NATs, so relaying really happens on this one machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';
import { Relay, relayable } from '../src/relay.mjs';
import dgram from 'node:dgram';
import { OnlyPort, echoServer, socksConnect, socksUdpAssociate, socksUdpPacket } from './net-helpers.mjs';
import { decodeAddr } from '../src/mux.mjs';

const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';

async function world(t, relayOptions = {}, exitExtra = {}) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const natted = async () => {
    const d = new DHT({ bootstrap: testnet.bootstrap, host: '127.0.0.1', firewalled: true, ephemeral: true });
    await d.ready();
    t.after(() => d.destroy());
    return d;
  };
  const echo = await echoServer();
  t.after(() => echo.close());
  const exitDht = await natted();
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, policy: exitExtra.policy ?? new OnlyPort(echo.port), udp: exitExtra.udp ?? 'paid', options: { shareLocalAddress: true } });
  await exit.start();
  t.after(() => exit.close());
  const relayDht = testnet.createNode();
  const relay = await new Relay({ dht: relayDht, keyPair: DHT.keyPair(), options: { shareLocalAddress: true, ...relayOptions } }).start();
  t.after(async () => { await relay.close(); await relayDht.destroy(); });
  return { natted, echo, exit, relay, relayKey: Buffer.from(relay.publicKey).toString('hex') };
}

async function openFlow(client, echo, text) {
  const server = await client.listenSocks({ host: '127.0.0.1', port: 0 });
  const { socket, rep } = await socksConnect(server.address().port, '127.0.0.1', echo.port);
  assert.equal(rep, 0);
  const got = new Promise(r => socket.once('data', d => r(d.toString())));
  socket.write(text);
  assert.equal(await got, text);
  return socket;
}

test('a client reaches a free exit through a blind relay; the relay only pairs encrypted streams', async t => {
  const { natted, echo, exit, relay, relayKey } = await world(t);
  const client = new Client({ dht: await natted(), keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { relays: [relayKey], forceRelay: true } });
  t.after(() => client.close());
  assert.equal((await client.joinFree()).ok, true);
  (await openFlow(client, echo, 'through the relay')).destroy();
  const s = relay.stats();
  assert.ok(s.pairingsMatched >= 2, `the join and the flow were relayed (${s.pairingsMatched} pairings)`);
  assert.equal(client.relayed, 2);
  assert.equal(s.relayKey, relayKey);
});

test('the client uses a relay only when hole punching fails, then keeps using it for that exit', async t => {
  const { natted, echo, exit, relayKey } = await world(t);
  const real = await natted();
  let direct = 0, relayedAttempts = 0, failWith = 'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS';
  // A DHT whose direct connections fail like two hard NATs do; relayed ones go through.
  const dht = {
    connect(key, opts) {
      if (opts.relayThrough) { relayedAttempts++; return real.connect(key, opts); }
      direct++;
      const s = new Duplex({ read() {}, write(chunk, enc, cb) { cb(); } }); // swallows the request, then fails
      setImmediate(() => s.destroy(Object.assign(new Error('could not punch'), { code: failWith })));
      return s;
    },
  };
  const client = new Client({ dht, keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { relays: [relayKey] } });
  t.after(() => client.close());
  assert.equal((await client.joinFree()).ok, true);
  assert.deepEqual([direct, relayedAttempts], [1, 1], 'one failed direct try, then the relay');
  (await openFlow(client, echo, 'fallback works')).destroy();
  assert.deepEqual([direct, relayedAttempts], [1, 2], 'later connections go straight to the relay');

  // A failure a relay cannot fix (the exit is offline, say) is not retried through a relay.
  failWith = 'PEER_NOT_FOUND';
  const other = new Client({ dht, keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { relays: [relayKey] } });
  await assert.rejects(other.joinFree(), err => err.code === 'PEER_NOT_FOUND');
  assert.equal(relayedAttempts, 2);
  // With no relays configured the error comes back as it is.
  failWith = 'HOLEPUNCH_ABORTED';
  const none = new Client({ dht, keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { relays: [] } });
  await assert.rejects(none.joinFree(), err => err.code === 'HOLEPUNCH_ABORTED');
  assert.ok(relayable('REMOTE_NOT_HOLEPUNCHABLE') && !relayable('PEER_NOT_FOUND'));
});

test('a relay refuses connections beyond its limit', async t => {
  const { natted, relay } = await world(t, { maxSessions: 1 });
  const dht = await natted();
  const first = dht.connect(relay.publicKey);
  first.on('error', () => {});
  await new Promise(r => first.once('open', r));
  const second = dht.connect(relay.publicKey);
  second.on('error', () => {});
  await new Promise(r => second.once('close', r));
  assert.equal(relay.stats().refused, 1, 'the second connection is over the limit');
  assert.equal(relay.stats().connections, 1);
  first.destroy();
});

test('UDP works through a blind relay too (datagrams and the reliable path)', async t => {
  const udpEcho = dgram.createSocket('udp4');
  udpEcho.on('message', (m, r) => udpEcho.send(m, r.port, r.address));
  await new Promise(r => udpEcho.bind(0, '127.0.0.1', r));
  t.after(() => udpEcho.close());
  const policy = { block() {}, setSelf() { return 0; }, async check(h, p) { return p === udpEcho.address().port ? { ok: true, address: '127.0.0.1', family: 4 } : { ok: false, code: 'not_allowed' }; } };
  const { natted, exit, relayKey } = await world(t, {}, { udp: 'all', policy });
  const client = new Client({ dht: await natted(), keyPair: DHT.keyPair(), exitKey: exit.publicKey, options: { relays: [relayKey], forceRelay: true } });
  t.after(() => client.close());
  assert.equal((await client.joinFree()).ok, true);
  const proxy = await client.listenSocks({ host: '127.0.0.1', port: 0 });
  const { control, rep, relay } = await socksUdpAssociate(proxy.address().port);
  t.after(() => control.destroy());
  assert.equal(rep, 0);
  const app = dgram.createSocket('udp4');
  const got = [];
  app.on('message', m => { const a = decodeAddr(m, 3); got.push(m.subarray(a.end).length); });
  await new Promise(r => app.bind(0, '127.0.0.1', r));
  t.after(() => app.close());
  app.send(socksUdpPacket('127.0.0.1', udpEcho.address().port, Buffer.alloc(300, 1)), relay.port, relay.address);
  app.send(socksUdpPacket('127.0.0.1', udpEcho.address().port, Buffer.alloc(3000, 2)), relay.port, relay.address);
  for (let i = 0; i < 80 && got.length < 2; i++) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(got.sort((a, b) => a - b), [300, 3000]);
  assert.ok(client.relayed >= 2, 'the session went through the relay');
});
