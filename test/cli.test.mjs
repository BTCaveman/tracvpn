// The real tracvpn CLI as child processes, on this machine only: a private HyperDHT testnet on 127.0.0.1 and the mock
// MSB served over HTTP on 127.0.0.1. Each "machine" gets its own TRACVPN_HOME in a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import createTestnet from 'hyperdht/testnet.js';
import { mockMsb } from './mock-msb.mjs';
import { units } from '../src/units.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tracvpn.mjs');

function serveMock(msb) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
    const r = await msb.fetchImpl('http://x' + req.url, { method: req.method, ...(body !== undefined && { body }) });
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(await r.text());
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function run(homeDir, args, { timeoutMs = 60_000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, TRACVPN_HOME: homeDir, TRACVPN_WALLET_PASSWORD: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// Start a long-running command; resolves once a stdout line matches `ready`.
function start(homeDir, args, ready) {
  const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, TRACVPN_HOME: homeDir, TRACVPN_WALLET_PASSWORD: '' } });
  let stdout = '', stderr = '';
  const exited = new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr })));
  const up = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${ready}; stderr: ${stderr}`)), 60_000);
    child.stdout.on('data', d => { stdout += d; if (ready.test(stdout)) { clearTimeout(timer); resolve(stdout); } });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', () => { clearTimeout(timer); reject(new Error(`exited early: ${stderr || stdout}`)); });
  });
  return { child, up, exited, stop: async () => { child.kill('SIGINT'); return exited; } };
}

function socksRep(port, host, dstPort) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    s.on('error', reject);
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    s.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (buf.length === 2) {
        const p = Buffer.alloc(2); p.writeUInt16BE(dstPort);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 1, ...host.split('.').map(Number)]), p]));
      }
      if (buf.length >= 12) { s.destroy(); resolve(buf[3]); }
    });
    s.on('close', () => resolve(buf.length >= 4 ? buf[3] : -1));
  });
}

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('tracvpn CLI end to end: init, run an exit, info, quote, pay, plans, connect, refusals', { timeout: 240_000 }, async t => {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const msb = mockMsb({ epoch: 1000n });
  const rpc = await serveMock(msb);
  t.after(() => new Promise(r => rpc.close(r)));
  const rpcUrl = `http://127.0.0.1:${rpc.address().port}`;
  const boot = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',');

  const root = mkdtempSync(join(tmpdir(), 'tracvpn-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opHome = join(root, 'operator');
  const clHome = join(root, 'client');

  for (const h of [opHome, clHome]) {
    const init = await run(h, ['init']);
    assert.equal(init.code, 0, init.stderr);
    assert.match(init.stdout, /Created a new wallet/);
    for (const [k, v] of [['rpcUrl', rpcUrl], ['dhtBootstrap', boot]]) assert.equal((await run(h, ['config', k, v])).code, 0);
    assert.equal(statSync(h).mode & 0o777, 0o700);
    assert.equal(statSync(join(h, 'wallet', 'keypair.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(h, 'device-key.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(h, 'config.json')).mode & 0o777, 0o600);
  }
  const again = await run(clHome, ['init']);
  assert.match(again.stdout, /already exists \(unchanged\)/);
  const opAddr = /Address:\s+(\S+)/.exec((await run(opHome, ['address'])).stdout)[1];
  const clAddr = /Address:\s+(\S+)/.exec((await run(clHome, ['address'])).stdout)[1];
  assert.match(opAddr, /^testtrac1/);
  msb.state.balances.set(clAddr, units('10'));

  // An exit refuses to start until explicitly enabled and priced.
  let r = await run(opHome, ['exit']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /exit\.enabled true/);
  assert.equal((await run(opHome, ['config', 'exit.enabled', 'true'])).code, 0);
  r = await run(opHome, ['exit']);
  assert.match(r.stderr, /Set at least one price/);
  assert.equal((await run(opHome, ['config', 'exit.prices.day', '1.5'])).code, 0);
  r = await run(opHome, ['config', 'exit.prices.day', '0']);
  assert.equal(r.code, 1);
  r = await run(opHome, ['config', 'bogus', '1']);
  assert.match(r.stderr, /Unknown setting/);

  const exit = start(opHome, ['exit'], /Exit key: [0-9a-f]{64}/);
  t.after(() => exit.stop());
  const exitKey = /Exit key: ([0-9a-f]{64})/.exec(await exit.up)[1];

  r = await run(clHome, ['info', exitKey]);
  assert.equal(r.code, 0, r.stderr);
  const info = JSON.parse(r.stdout);
  assert.equal(info.operator, opAddr);
  assert.deepEqual(info.prices, { day: '1.5' });
  assert.equal(info.fee.recipient, 'testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt');

  r = await run(clHome, ['buy', exitKey, '--plan', 'day', '--max-price', '1']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /above your --max-price/);
  r = await run(clHome, ['buy', exitKey, '--plan', 'month', '--max-price', '50']);
  assert.match(r.stderr, /does not sell the month plan/);
  r = await run(clHome, ['buy', exitKey, '--plan', 'day', '--max-price', '2']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Total:\s+1\.605 TNK/);
  assert.match(r.stdout, /Nothing paid/);
  assert.equal(msb.bal(clAddr), units('10'));

  r = await run(clHome, ['buy', exitKey, '--plan', 'day', '--max-price', '2', '--yes']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Active until epoch 1483/);
  const lockId = /Lock ID: ([0-9a-f]{64})/.exec(r.stdout)[1];
  assert.equal(msb.bal(clAddr), units('10') - units('1.605'));
  assert.equal(msb.bal(opAddr), units('1.5'));
  assert.equal(msb.bal('testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt'), units('0.075'));

  // The plan store is owner-only and never holds the secret in plain text.
  const planFile = join(clHome, 'plans.json');
  assert.equal(statSync(planFile).mode & 0o777, 0o600);
  const secret = msb.state.escrows.get(lockId).preimage;
  assert.ok(secret && !readFileSync(planFile, 'utf8').includes(secret));

  r = await run(clHome, ['plans']);
  assert.match(r.stdout, new RegExp(`${lockId}  day .*CLAIMED — active, 483 epochs left`));
  r = await run(clHome, ['refund', lockId]);
  assert.match(r.stderr, /CLAIMED; only a lock the exit never activated/);

  const port = await freePort();
  const conn = start(clHome, ['connect', '--port', String(port)], /SOCKS5 proxy on 127\.0\.0\.1/);
  t.after(() => conn.stop());
  await conn.up;
  assert.equal(await socksRep(port, '127.0.0.1', 22), 0x02);   // the exit's own machine: refused
  assert.equal(await socksRep(port, '192.168.1.1', 80), 0x02); // its LAN: refused
  assert.equal(await socksRep(port, '8.8.8.8', 25), 0x02);     // mail: refused
  const stopped = await conn.stop();
  assert.equal(stopped.code, 0, stopped.stderr);
  const exitStopped = await exit.stop();
  assert.equal(exitStopped.code, 0, exitStopped.stderr);
});
