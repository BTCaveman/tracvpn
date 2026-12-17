// Everything mode through the daemon (0.7): the setting, connect with the system helper (a stand-in here), UDP from the
// "tunnel" through the exit and back, the views, disconnect, and a missing helper. Nothing touches this computer's
// network settings.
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
import { App } from '../src/app.mjs';
import { VpnDaemon } from '../src/daemon.mjs';
import { HelperClient } from '../src/fullvpn.mjs';
import { setConfig } from '../src/store.mjs';
import { encodeAddr, decodeAddr } from '../src/mux.mjs';

const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function fakeHelper(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tvh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\tracvpn-helper-test-${process.pid}-${Date.now()}` : join(dir, 'h.sock');
  const udp = dgram.createSocket('udp4');
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  const state = { requests: [], bridge: null, frames: [] };
  udp.on('message', msg => { const app = decodeAddr(msg, 1); const remote = decodeAddr(msg, app.end); state.frames.push({ app, remote, data: msg.subarray(remote.end).toString() }); });
  const server = net.createServer(s => {
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', d => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i === -1) return;
      const req = JSON.parse(buf.slice(0, i));
      state.requests.push(req);
      if (req.op === 'up') state.bridge = Number(req.udpRelay.split(':')[1]);
      const ans = req.op === 'up' ? { ok: true, udpPort: udp.address().port } : req.op === 'status' ? { ok: true, version: '0.1.0', tunnelUp: state.bridge !== null } : { ok: true };
      s.end(JSON.stringify(ans) + '\n');
    });
  });
  await new Promise(r => server.listen(path, r));
  t.after(() => { server.close(); udp.close(); });
  const send = (appPort, host, port, text) => udp.send(Buffer.concat([Buffer.from([1]), encodeAddr('10.88.0.2', appPort), encodeAddr(host, port), Buffer.from(text)]), state.bridge, '127.0.0.1');
  return { path, state, send };
}

async function world(t, { udp = 'all' } = {}) {
  const echo = dgram.createSocket('udp4');
  echo.on('message', (m, r) => echo.send(m, r.port, r.address));
  await new Promise(r => echo.bind(0, '127.0.0.1', r));
  t.after(() => echo.close());
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const exitDht = testnet.createNode();
  const policy = { block() {}, setSelf() { return 0; }, async check(h, p) { return p === echo.address().port ? { ok: true, address: '127.0.0.1', family: 4 } : { ok: false, code: 'not_allowed' }; } };
  const exit = new Exit({ dht: exitDht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, udp, policy, options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-every-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setConfig('network', 'mainnet', home, { confirmMainnet: true });
  process.env.TRACVPN_WALLET_PASSWORD = '';
  const app = new App({ home, makeDht: () => testnet.createNode() });
  await app.init();
  return { exit, app, echoPort: echo.address().port, exitKey: Buffer.from(exit.publicKey).toString('hex') };
}

test('daemon: Everything mode on, connect brings the tunnel up, UDP goes through the exit, disconnect takes it down', async t => {
  const { exit, app, echoPort, exitKey } = await world(t);
  const helper = await fakeHelper(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }) });
  t.after(() => daemon.disconnect());
  assert.deepEqual(await daemon.setEverything({ on: true }), { everything: true, applies: 'at the next connection' });
  const port = await freePort();
  const r = await daemon.connect({ exit: exitKey, port });
  assert.equal(r.everything.active, true, JSON.stringify(r.everything));
  assert.match(r.scope, /all of this computer's traffic/);
  const up = helper.state.requests.find(q => q.op === 'up');
  assert.equal(up.socks, `127.0.0.1:${port}`);
  assert.ok(net.isIPv4(up.bypassSource) || up.bypassSource === null);

  helper.send(4444, '127.0.0.1', echoPort, 'dns-like');
  for (let i = 0; i < 60 && !helper.state.frames.length; i++) await wait(50);
  assert.equal(helper.state.frames[0]?.data, 'dns-like');
  assert.equal(exit.udpTotal, 1);

  const ov = await daemon.overview();
  assert.equal(ov.vpn.everything, true);
  assert.equal(ov.vpn.active, true);
  assert.equal(ov.vpn.helper.running, true);
  await daemon.disconnect();
  assert.equal(helper.state.requests.at(-1).op, 'down');
  assert.equal((await daemon.status()).vpn.active, false);
});

test('daemon: the local network and IPv6 options reach the helper, and changing them while connected re-establishes the tunnel', async t => {
  const { app, exitKey } = await world(t);
  const helper = await fakeHelper(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }) });
  t.after(() => daemon.disconnect());
  await daemon.configure({ key: 'vpn.everything', value: 'true' });
  const r = await daemon.connect({ exit: exitKey, port: await freePort() });
  assert.equal(r.everything.active, true, JSON.stringify(r.everything));
  let up = helper.state.requests.filter(q => q.op === 'up').at(-1);
  assert.equal(up.lan, 'direct');
  assert.equal(up.ipv6, 'block');
  assert.match(r.scope, /local network stays direct[\s\S]*IPv6 is blocked/);
  const ch = await daemon.configure({ key: 'vpn.lan', value: 'tunnel' });
  assert.equal(ch.reconnected.everything.active, true, 'the tunnel came back with the new option');
  await daemon.configure({ key: 'vpn.ipv6', value: 'tunnel' });
  up = helper.state.requests.filter(q => q.op === 'up').at(-1);
  assert.equal(up.lan, 'tunnel');
  assert.equal(up.ipv6, 'tunnel');
  assert.match((await daemon.status()).proxy.url, /^socks5h:/);
  assert.match(daemon.settings().vpn.lan, /tunnel/);
});

test('daemon: without the system helper, connect still gives the proxy and says how to fix Everything mode', async t => {
  const { app, exitKey } = await world(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: process.platform === 'win32' ? '\\\\.\\pipe\\tracvpn-helper-none' : '/nonexistent/tvh.sock', timeoutMs: 500 }) });
  t.after(() => daemon.disconnect());
  await daemon.setEverything({ on: true });
  const r = await daemon.connect({ exit: exitKey, port: await freePort() });
  assert.equal(r.connected, true);
  assert.equal(r.everything.active, false);
  assert.match(r.everything.error, /system helper/);
  assert.match(r.scope, /Only apps set to use/);
  const ov = await daemon.overview();
  assert.equal(ov.vpn.helper.installed, false);
  assert.ok(ov.alerts.some(a => /system helper/.test(a.text)));
});

test('daemon: an exit without UDP for this device keeps the proxy and explains why Everything mode is off', async t => {
  const { app, exitKey } = await world(t, { udp: 'paid' });
  const helper = await fakeHelper(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }) });
  t.after(() => daemon.disconnect());
  await daemon.setEverything({ on: true });
  const r = await daemon.connect({ exit: exitKey, port: await freePort() });
  assert.equal(r.connected, true);
  assert.equal(r.everything.code, 'udp_off');
  assert.equal(helper.state.requests.some(q => q.op === 'up'), false, 'the tunnel was not brought up');
});
