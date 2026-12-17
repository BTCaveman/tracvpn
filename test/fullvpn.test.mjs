// Full-VPN mode, daemon side (0.7): the helper IPC, the loopback UDP bridge with one exit association per app source
// address (so the exit's mapping stays endpoint independent and P2P apps keep working), keep-alives. The system helper
// itself is a stand-in here; nothing touches this computer's network settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { Exit } from '../src/exit.mjs';
import { Client } from '../src/client.mjs';
import { FullVpn, HelperClient, physicalSource } from '../src/fullvpn.mjs';
import { encodeAddr, decodeAddr } from '../src/mux.mjs';

const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';
const wait = ms => new Promise(r => setTimeout(r, ms));

class Ports {
  constructor(ports) { this.ports = new Set(ports); }
  block() {}
  setSelf() { return 0; }
  async check(host, port) { return host === '127.0.0.1' && this.ports.has(port) ? { ok: true, address: host, family: 4 } : { ok: false, code: 'not_allowed' }; }
}

// A stand-in for tracvpn-helper: answers the IPC and plays the TUN side of the UDP bridge.
async function fakeHelper(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tvh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\tracvpn-helper-test-${process.pid}-${Date.now()}` : join(dir, 'h.sock');
  const udp = dgram.createSocket('udp4');
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  const state = { requests: [], bridge: null, answer: true, frames: [], upDelayMs: 0 };
  udp.on('message', (msg, rinfo) => {
    if (rinfo.port !== state.bridge) return;
    const app = decodeAddr(msg, 1);
    const remote = decodeAddr(msg, app.end);
    state.frames.push({ app, remote, data: msg.subarray(remote.end).toString() });
  });
  const server = net.createServer(s => {
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', d => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i === -1) return;
      const req = JSON.parse(buf.slice(0, i));
      state.requests.push(req);
      if (!state.answer) return; // a hung helper
      if (req.op === 'up') state.bridge = Number(req.udpRelay.split(':')[1]);
      const answer = () => s.end(JSON.stringify(req.op === 'up' ? { ok: true, udpPort: udp.address().port } : { ok: true }) + '\n');
      if (req.op === 'up' && state.upDelayMs) setTimeout(answer, state.upDelayMs); else answer();
    });
  });
  await new Promise(r => server.listen(path, r));
  t.after(() => { server.close(); udp.close(); });
  const send = (appPort, host, port, text) => udp.send(Buffer.concat([Buffer.from([1]), encodeAddr('10.88.0.2', appPort), encodeAddr(host, port), Buffer.from(text)]), state.bridge, '127.0.0.1');
  return { path, state, send };
}

async function udpEcho(t, seen) {
  const s = dgram.createSocket('udp4');
  s.on('message', (msg, r) => { seen.push(r.port); s.send(msg, r.port, r.address); });
  await new Promise(r => s.bind(0, '127.0.0.1', r));
  t.after(() => s.close());
  return s.address().port;
}

test('Everything mode: UDP from one app port to two servers uses ONE exit association (endpoint-independent mapping)', async t => {
  const seenA = [], seenB = [];
  const a = await udpEcho(t, seenA);
  const b = await udpEcho(t, seenB);
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, udp: 'all', policy: new Ports([a, b]), options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });
  const client = new Client({ dht: testnet.createNode(), keyPair: DHT.keyPair(), exitKey: exit.publicKey });
  t.after(() => client.close());
  await client.joinFree();
  const proxy = await client.listenSocks({ host: '127.0.0.1', port: 0 });

  const helper = await fakeHelper(t);
  const vpn = new FullVpn({ helper: new HelperClient({ path: helper.path }), keepAliveMs: 100 });
  t.after(() => vpn.down());
  const r = await vpn.up({ associate: () => client.udpAssociate(), socksPort: proxy.address().port, bypassSource: '192.168.1.20' });
  assert.equal(r.ok, true);
  const up = helper.state.requests.find(q => q.op === 'up');
  assert.equal(up.socks, `127.0.0.1:${proxy.address().port}`);
  assert.equal(up.bypassSource, '192.168.1.20');
  assert.equal(up.ipv6, 'block');

  // App port 5555 talks to two servers right away (before the exit answered UOPEN), then again.
  helper.send(5555, '127.0.0.1', a, 'to a');
  helper.send(5555, '127.0.0.1', b, 'to b');
  for (let i = 0; i < 60 && helper.state.frames.length < 2; i++) await wait(50);
  helper.send(5555, '127.0.0.1', a, 'to a again');
  for (let i = 0; i < 60 && helper.state.frames.length < 3; i++) await wait(50);
  assert.deepEqual(helper.state.frames.map(f => f.data).sort(), ['to a', 'to a again', 'to b']);
  for (const f of helper.state.frames) assert.deepEqual([f.app.host, f.app.port], ['10.88.0.2', 5555], 'answers go back to the app address');
  assert.equal(exit.udpTotal, 1, 'one association for the app address');
  assert.equal(seenA[0], seenB[0], 'both servers saw the same exit port');

  // Another app port gets its own association.
  helper.send(6666, '127.0.0.1', a, 'second app');
  for (let i = 0; i < 60 && helper.state.frames.length < 4; i++) await wait(50);
  assert.equal(helper.state.frames.at(-1).app.port, 6666);
  assert.equal(exit.udpTotal, 2);
  assert.equal(vpn.view().udpAssociations, 2);

  await vpn.down();
  assert.equal(helper.state.requests.at(-1).op, 'down');
  for (let i = 0; i < 40 && exit.udpTotal > 0; i++) await wait(50);
  assert.equal(exit.udpTotal, 0, 'associations end with the tunnel');
});

test('Everything mode: a helper that stops answering ends the mode and says so', async t => {
  const helper = await fakeHelper(t);
  const vpn = new FullVpn({ helper: new HelperClient({ path: helper.path, timeoutMs: 200 }), keepAliveMs: 50 });
  t.after(() => vpn.down());
  await vpn.up({ associate: async () => null, socksPort: 1080, bypassSource: '192.168.1.20' });
  const lost = new Promise(r => vpn.once('lost', r));
  helper.state.answer = false;
  const e = await lost;
  assert.match(e.error, /not protected/);
  assert.equal(vpn.view().active, false);
});

test('Everything mode: a missing helper is reported plainly', async () => {
  const vpn = new FullVpn({ helper: new HelperClient({ path: process.platform === 'win32' ? '\\\\.\\pipe\\tracvpn-helper-none' : '/nonexistent/tvh.sock', timeoutMs: 500 }) });
  await assert.rejects(vpn.up({ associate: async () => null, socksPort: 1080, bypassSource: '192.168.1.20' }), err => err.code === 'helper_missing');
});

test('physicalSource names a local IPv4 address (or null without a network)', async () => {
  const a = await physicalSource();
  assert.ok(a === null || net.isIPv4(a));
});

test('Everything mode: bringing the tunnel up may take longer than a status answer (Windows takes seconds)', async t => {
  const helper = await fakeHelper(t);
  helper.state.upDelayMs = 700;
  // The client's default limit is short (status, keep-alive); up has its own, longer one.
  const vpn = new FullVpn({ helper: new HelperClient({ path: helper.path, timeoutMs: 200 }), keepAliveMs: 1000 });
  t.after(() => vpn.down());
  const r = await vpn.up({ associate: async () => null, socksPort: 1080, bypassSource: '192.168.1.20' });
  assert.equal(r.ok, true);
});

test('runHelper: an unanswered administrator prompt is closed after the timeout, child processes included', { skip: process.platform === 'win32' }, async t => {
  const { runHelper } = await import('../src/fullvpn.mjs');
  const { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'tv-elev-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'elevate.sh');
  // stands in for "tracvpn-helper elevate-install": its child waits like the password dialog does
  writeFileSync(script, '#!/bin/sh\nsleep 300 &\necho $! > "$1"\nwait\n');
  chmodSync(script, 0o755);
  const r = await runHelper(script, [join(dir, 'child.pid')], { timeoutMs: 1000 });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, 124);
  const child = Number(readFileSync(join(dir, 'child.pid'), 'utf8'));
  await new Promise(res => setTimeout(res, 200));
  assert.throws(() => process.kill(child, 0), 'the dialog process is gone too');
});
