// Everything mode when the exit stops answering (owner decision 12-17): by default TracVPN brings the computer's normal
// internet back and turns Everything mode on again when the exit answers; with vpn.linkLoss block it keeps blocking
// (kill switch). The system helper is a stand-in; nothing touches this computer's network settings.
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
import { LinkWatch } from '../src/linkwatch.mjs';
import { setConfig } from '../src/store.mjs';

const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 15_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await wait(100); } return false; };
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const FAST = { intervalMs: 200, probeTimeoutMs: 1_000, failAfter: 2, retryMs: 300 };

test('LinkWatch: lost after the set number of failed probes, back on the first answer, quiet when stopped', async () => {
  let answer = true;
  const events = [];
  const w = new LinkWatch({ probe: async () => answer, intervalMs: 20, probeTimeoutMs: 50, failAfter: 3, retryMs: 20 });
  w.on('lost', () => events.push('lost'));
  w.on('back', () => events.push('back'));
  w.start();
  await wait(100);
  assert.deepEqual(events, []);
  answer = false;
  await wait(150);
  assert.deepEqual(events, ['lost'], 'one report, not one per probe');
  answer = true;
  await wait(80);
  assert.deepEqual(events, ['lost', 'back']);
  const hang = new LinkWatch({ probe: () => new Promise(() => {}), intervalMs: 10, probeTimeoutMs: 30, failAfter: 2, retryMs: 10 });
  let lost = 0;
  hang.on('lost', () => lost++);
  hang.start();
  await wait(150);
  assert.equal(lost, 1, 'a probe that never answers counts as a failure');
  hang.stop(); w.stop();
  const n = events.length;
  answer = false;
  await wait(100);
  assert.equal(events.length, n);
});

async function fakeHelper(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tvh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\tracvpn-helper-ll-${process.pid}-${Date.now()}` : join(dir, 'h.sock');
  const udp = dgram.createSocket('udp4');
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  const state = { requests: [], up: false, sources: [] };
  const server = net.createServer(s => {
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', d => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i === -1) return;
      const req = JSON.parse(buf.slice(0, i));
      state.requests.push(req.op);
      if (req.op === 'up') state.up = true;
      if (req.op === 'down') state.up = false;
      s.end(JSON.stringify(req.op === 'up' ? { ok: true, udpPort: udp.address().port } : req.op === 'status' ? { ok: true, version: '0.1.0', tunnelUp: state.up, physicalSources: state.sources } : { ok: true }) + '\n');
    });
  });
  await new Promise(r => server.listen(path, r));
  t.after(() => { server.close(); udp.close(); });
  return { path, state };
}

async function world(t) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const keyPair = DHT.keyPair();
  const policy = { block() {}, setSelf() { return 0; }, async check() { return { ok: false, code: 'not_allowed' }; } };
  let exitDht = null, exit = null;
  const startExit = async () => {
    exitDht = testnet.createNode();
    exit = new Exit({ dht: exitDht, keyPair, operator: OPERATOR, free: { access: 'open' }, udp: 'all', policy, options: { shareLocalAddress: true } });
    await exit.start();
  };
  const stopExit = async () => { await exit.close(); await exitDht.destroy(); exit = null; };
  await startExit();
  t.after(async () => { if (exit) await stopExit(); });
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-ll-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setConfig('network', 'mainnet', home, { confirmMainnet: true });
  process.env.TRACVPN_WALLET_PASSWORD = '';
  const app = new App({ home, makeDht: () => testnet.createNode() });
  await app.init();
  return { app, startExit, stopExit, exitKey: Buffer.from(keyPair.publicKey).toString('hex') };
}

test('daemon: the exit stops answering -> normal internet back (default), then Everything mode returns with the exit', async t => {
  const { app, startExit, stopExit, exitKey } = await world(t);
  const helper = await fakeHelper(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }), linkWatch: FAST });
  t.after(() => daemon.disconnect());
  await daemon.configure({ key: 'vpn.everything', value: 'true' });
  const r = await daemon.connect({ exit: exitKey, port: await freePort() });
  assert.equal(r.everything.active, true, JSON.stringify(r.everything));
  assert.equal(daemon.settings().vpn.linkLoss, 'restore', 'bringing the internet back is the default');

  await stopExit();
  assert.ok(await until(() => !helper.state.up), 'the tunnel came down: normal internet');
  let vpn = (await daemon.status()).vpn;
  assert.equal(vpn.active, false);
  assert.equal(vpn.paused, true);
  assert.match(vpn.error, /normal internet back/);

  await startExit();
  assert.ok(await until(() => helper.state.up, 30_000), 'Everything mode came back with the exit');
  assert.ok(await until(async () => (await daemon.status()).vpn.active === true));
  vpn = (await daemon.status()).vpn;
  assert.equal(vpn.paused, undefined);
  assert.equal(vpn.error, undefined);
});

test('daemon: with the kill switch setting the tunnel stays up (traffic blocked) when the exit stops answering', async t => {
  const { app, stopExit, exitKey } = await world(t);
  const helper = await fakeHelper(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }), linkWatch: FAST });
  t.after(() => daemon.disconnect());
  await daemon.configure({ key: 'vpn.everything', value: 'true' });
  await daemon.configure({ key: 'vpn.linkLoss', value: 'block' });
  const r = await daemon.connect({ exit: exitKey, port: await freePort() });
  assert.equal(r.everything.active, true, JSON.stringify(r.everything));
  await stopExit();
  assert.ok(await until(async () => /kill switch/.test((await daemon.status()).vpn.error ?? '')), 'the user is told');
  assert.equal(helper.state.up, true, 'the tunnel stays up: nothing leaves outside TracVPN');
  assert.equal(helper.state.requests.includes('down'), false);
});

test('daemon: the network changes (Wi-Fi to Ethernet) -> reconnects on the new address, retries until the exit answers', async t => {
  const { app, startExit, stopExit, exitKey } = await world(t);
  const helper = await fakeHelper(t);
  const logs = [];
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }), linkWatch: { ...FAST, failAfter: 50 }, network: { watchMs: 150, retryMs: 200 }, log: m => logs.push(m) });
  t.after(() => daemon.disconnect());
  await daemon.configure({ key: 'vpn.everything', value: 'true' });
  const port = await freePort();
  const r = await daemon.connect({ exit: exitKey, port });
  assert.equal(r.everything.active, true, JSON.stringify(r.everything));
  const source = app.bindHost;
  helper.state.sources = [source, '203.0.113.9'];
  await wait(400);
  assert.equal(helper.state.requests.filter(x => x === 'up').length, 1, 'same address still there: nothing to do');

  // The address TracVPN's link uses is gone, and the exit cannot be reached yet: retried, the user is told.
  await stopExit();
  helper.state.sources = ['203.0.113.9'];
  assert.ok(await until(() => logs.some(m => /reconnect failed/.test(m))), logs.join('\n'));
  assert.match((await daemon.status()).vpn.error ?? '', /network changed.*Trying again/);
  helper.state.sources = [source]; // the computer's new address (the test machine keeps its own)
  await startExit();
  assert.ok(await until(async () => (await daemon.status()).vpn.active === true, 30_000), 'Everything mode is back on the new network');
  assert.ok(await until(() => logs.some(m => /network changed: reconnected/.test(m))), logs.join('\n'));
  assert.equal(daemon.session.port, port, 'the same local proxy port');

  // A user disconnect stops any retry.
  await stopExit();
  helper.state.sources = ['203.0.113.10'];
  assert.ok(await until(() => logs.filter(m => /reconnect failed/.test(m)).length >= 2));
  await daemon.disconnect();
  const ups = helper.state.requests.filter(x => x === 'up').length;
  await wait(1_000);
  assert.equal(helper.state.requests.filter(x => x === 'up').length, ups, 'no reconnect after the user disconnected');
  assert.equal(daemon.session, null);
  await startExit();
});

test('daemon: a session that goes silent without closing is replaced, and Everything mode comes back', async t => {
  const { app, exitKey } = await world(t);
  const helper = await fakeHelper(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }), linkWatch: FAST });
  t.after(() => daemon.disconnect());
  await daemon.configure({ key: 'vpn.everything', value: 'true' });
  const r = await daemon.connect({ exit: exitKey, port: await freePort() });
  assert.equal(r.everything.active, true, JSON.stringify(r.everything));
  const client = daemon.session.session.client;
  assert.ok(await until(() => client.current && !client.current.closed));
  const stuck = client.current;
  // The exit's answers stop reaching this session, but its connection stays open: it never closes by itself.
  const emit = stuck.emit.bind(stuck);
  stuck.emit = (event, ...args) => event === 'pong' ? false : emit(event, ...args);
  assert.ok(await until(() => !helper.state.up), 'normal internet back while the session is silent');
  assert.ok(await until(() => helper.state.up, 30_000), 'Everything mode came back on a new session');
  assert.equal(stuck.closed, true, 'the silent session was closed');
  assert.notEqual(client.current, stuck);
  assert.ok(await until(async () => (await daemon.status()).vpn.active === true));
  assert.equal((await daemon.status()).vpn.error, undefined);
});

test('daemon: turning TracVPN off clears what was said about the lost link', async t => {
  const { app, stopExit, exitKey } = await world(t);
  const helper = await fakeHelper(t);
  const daemon = new VpnDaemon({ app, helper: new HelperClient({ path: helper.path }), linkWatch: FAST });
  t.after(() => daemon.disconnect());
  await daemon.configure({ key: 'vpn.everything', value: 'true' });
  const r = await daemon.connect({ exit: exitKey, port: await freePort() });
  assert.equal(r.everything.active, true, JSON.stringify(r.everything));
  await stopExit();
  assert.ok(await until(async () => /stopped answering/.test((await daemon.status()).vpn.error ?? '')));
  await daemon.disconnect();
  const vpn = (await daemon.status()).vpn;
  assert.equal(vpn.error, undefined, 'no "the exit stopped answering" after the user turned TracVPN off');
  assert.equal(vpn.paused, undefined);
  const alerts = (await daemon.overview()).alerts ?? [];
  assert.equal(alerts.some(a => /stopped answering/.test(a.text)), false, JSON.stringify(alerts));
});
