// The public exit directory: opt-in listing on a DHT topic; clients see only listed exits, with the exits' own terms.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { App } from '../src/app.mjs';
import { setConfig, loadConfig } from '../src/store.mjs';
import { TOOLS } from '../src/mcp.mjs';

test('directory: only exits that opted in are listed, with their label and free terms', async t => {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const bootstrap = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',');
  process.env.TRACVPN_WALLET_PASSWORD = '';

  const exitApp = async (listed, label) => {
    const home = mkdtempSync(join(tmpdir(), 'tracvpn-dir-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    setConfig('network', 'testnet', home); // Trac testnet (the default network is Ethereum)
    setConfig('dhtBootstrap', bootstrap, home);
    setConfig('exit.enabled', 'true', home);
    setConfig('exit.lanClients', 'true', home);
    setConfig('exit.free', 'invite', home);
    setConfig('rpcUrl', 'http://127.0.0.1:1', home);
    if (listed) setConfig('exit.listed', 'true', home);
    if (label) setConfig('exit.label', label, home);
    const app = new App({ home });
    await app.init();
    const r = await app.startExit();
    t.after(async () => { await r.exit.close(); await r.dht.destroy({ force: true }); });
    return r;
  };
  assert.equal(loadConfig(mkdtempSync(join(tmpdir(), 'tracvpn-dir-'))).exit.listed, false, 'not listed by default');
  assert.throws(() => setConfig('exit.label', 'x'.repeat(41), mkdtempSync(join(tmpdir(), 'tracvpn-dir-'))), /40 characters/);
  const listed = await exitApp(true, 'Berlin home fiber');
  const hidden = await exitApp(false, 'Secret');
  assert.equal(listed.listed, true);
  await new Promise(r => setTimeout(r, 500)); // let the announce land

  const home = mkdtempSync(join(tmpdir(), 'tracvpn-dirc-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setConfig('network', 'testnet', home);
  setConfig('dhtBootstrap', bootstrap, home);
  const client = new App({ home });
  await client.init();
  const d = await client.directory({ timeoutMs: 5000 });
  const keys = d.exits.map(x => x.exitKey);
  assert.ok(keys.includes(listed.exitKey), 'the listed exit is found');
  assert.ok(!keys.includes(hidden.exitKey), 'an unlisted exit is not');
  const x = d.exits.find(e => e.exitKey === listed.exitKey);
  assert.equal(x.label, 'Berlin home fiber');
  assert.equal(x.free.access, 'invite');
  assert.equal(x.feeBps, 0);
  assert.equal(x.load, 'low');
  assert.equal(x.serviceTest, true);
  assert.ok((await client.exitInfo(x.exitKey)).features.includes('trial'));
  assert.deepEqual(x.full, { paid: false, free: false });
  assert.ok(Number.isInteger(x.rttMs) && x.rttMs >= 0);
  assert.ok(TOOLS.some(t => t[0] === 'vpn_directory'));
});

test('config: opening an exit to anyone needs explicit confirmation', t => {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-open-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.throws(() => setConfig('exit.free', 'open', home), /ANYONE[\s\S]*--confirm-open/);
  setConfig('exit.free', 'invite', home);
  setConfig('exit.free', 'open', home, { confirmOpen: true });
  setConfig('exit.free', 'open', home); // already open: no second confirmation
  assert.equal(loadConfig(home).exit.free, 'open');
});
