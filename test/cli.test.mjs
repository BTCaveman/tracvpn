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
import { serveControl } from '../src/control.mjs';
import { serviceTestServer } from './net-helpers.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tracvpn.mjs');
const SERVICE_FIXTURE = new URL('./fixtures/cli-servicecheck.mjs', import.meta.url).href;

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

const childEnv = homeDir => {
  const env = { ...process.env, TRACVPN_HOME: homeDir, TRACVPN_WALLET_PASSWORD: '' };
  delete env.AGENTHUB_FEATURES; delete env.AGENTHUB_APP_API; delete env.AGENTHUB_APP_TOKEN; delete env.TRACVPN_WALLET_PASSWORD_FILE;
  return env;
};

function spawnCli(homeDir, args, servicePort) {
  const env = childEnv(homeDir);
  if (servicePort) env.TRACVPN_TEST_TLS_PORT = String(servicePort);
  const preload = servicePort ? ['--import', SERVICE_FIXTURE] : [];
  return spawn(process.execPath, [...preload, BIN, ...args], { env });
}

function run(homeDir, args, { timeoutMs = 120_000, servicePort } = {}) {
  return new Promise(resolve => {
    const child = spawnCli(homeDir, args, servicePort);
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// Start a long-running command; resolves once a stdout line matches `ready`.
function start(homeDir, args, ready, { servicePort } = {}) {
  const child = spawnCli(homeDir, args, servicePort);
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

const FEE_TO = 'testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt';

test('IPv6 address check displays the exit note', async t => {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-cli-'));
  const address = '2001:db8::2';
  const result = {
    mode: 'everything', exitAddress: '192.0.2.1', directAddress: '192.0.2.1',
    ipv6Direct: address, protected: true, findings: [],
    notes: [`IPv6 goes out as ${address}. IPv6 is set to go through the exit, so this should be the exit's IPv6 address.`],
  };
  const control = await serveControl({ leakCheck: () => result }, { data: home });
  t.after(async () => {
    await control.close();
    rmSync(home, { recursive: true, force: true });
  });

  const plain = await run(home, ['leak-check']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, /Protected\./);
  assert.ok(plain.stdout.includes(result.notes[0]), plain.stdout);
  const json = await run(home, ['leak-check', '--json']);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), result);
});

async function world(t) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const msb = mockMsb({ epoch: 1000n });
  const rpc = await serveMock(msb);
  t.after(() => new Promise(r => rpc.close(r)));
  const rpcUrl = `http://127.0.0.1:${rpc.address().port}`;
  const boot = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',');
  const root = mkdtempSync(join(tmpdir(), 'tracvpn-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const machine = async name => {
    const h = join(root, name);
    assert.equal((await run(h, ['config', 'network', 'testnet'])).code, 0); // these tests run on Trac testnet (the default is Ethereum)
    const init = await run(h, ['init']);
    assert.equal(init.code, 0, init.stderr);
    for (const [k, v] of [['rpcUrl', rpcUrl], ['dhtBootstrap', boot]]) assert.equal((await run(h, ['config', k, v])).code, 0);
    const addr = JSON.parse((await run(h, ['address', '--json'])).stdout);
    return { home: h, ...addr, init };
  };
  return { msb, machine, rpcUrl };
}

test('tracvpn CLI end to end: setup, exit, quote, guards, pay, plans, connect, refusals', { timeout: 300_000 }, async t => {
  const { options: { port: servicePort } } = await serviceTestServer(t);
  const { msb, machine } = await world(t);
  const op = await machine('operator');
  const cl = await machine('client');

  // init: private files and the next steps a new user needs (H5).
  assert.match(cl.init.stdout, /Created a new wallet/);
  assert.match(cl.init.stdout, /Next steps:[\s\S]*Back up[\s\S]*rpcUrl[\s\S]*TNK to testtrac1[\s\S]*tracvpn doctor/);
  for (const f of ['', 'wallet/keypair.json', 'device-key.json', 'config.json']) {
    if (process.platform !== 'win32') assert.equal(statSync(join(cl.home, f)).mode & 0o777, f ? 0o600 : 0o700, f);
  }
  assert.match((await run(cl.home, ['init'])).stdout, /already exists \(unchanged\)/);
  msb.state.balances.set(cl.address, units('50'));

  // Settings are validated where they are set (M18); mainnet needs an explicit confirmation.
  let r = await run(cl.home, ['config', 'rpcUrl', 'not-a-url']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /http\(s\) address/);
  r = await run(cl.home, ['config', 'network', 'mainnet']);
  assert.match(r.stderr, /real TNK[\s\S]*--confirm-mainnet/);
  assert.equal(JSON.parse((await run(cl.home, ['config', '--json'])).stdout).network, 'testnet');
  assert.match((await run(cl.home, ['config'])).stdout, /plans\.testBeforePaying\s+true/);
  assert.match((await run(cl.home, ['config', 'plans.testBeforePaying', 'maybe'])).stderr, /must be true or false/);
  r = await run(cl.home, ['config', 'bogus', '1']);
  assert.match(r.stderr, /Unknown setting/);

  // The exit stays off until enabled and priced; enabling shows its key at once (L14); tiny prices are refused (L13).
  r = await run(op.home, ['exit']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /attributed to you[\s\S]*exit\.enabled true/);
  r = await run(op.home, ['config', 'exit.enabled', 'true']);
  assert.match(r.stdout, /Exit key: [0-9a-f]{64}/);
  r = await run(op.home, ['exit']);
  assert.match(r.stderr, /Set a price .* or offer free access/);
  r = await run(op.home, ['config', 'exit.prices.day', '0.1']);
  assert.match(r.stderr, /at least 0\.6 TNK/);
  for (const [k, v] of [['exit.prices.day', '1.5'], ['exit.prices.month', '20'], ['exit.lanClients', 'true'], ['exit.maxPaidDevices', '50'], ['exit.capacityMbps', '12.5']]) {
    r = await run(op.home, ['config', k, v]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1, 'one-line confirmation');
  }

  const exit = start(op.home, ['exit'], /Clients:\s+tracvpn buy [0-9a-f]{64} --plan/, { servicePort });
  t.after(() => exit.stop());
  const exitKey = /Exit key:\s+([0-9a-f]{64})/.exec(await exit.up)[1];

  r = await run(cl.home, ['info', exitKey, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const info = JSON.parse(r.stdout);
  assert.equal(info.operator, op.address);
  assert.deepEqual(info.prices, { day: '1.5', month: '20' });
  assert.equal(info.load, 'low');
  assert.deepEqual(info.full, { paid: false, free: false });
  assert.equal(info.fee.recipient, null); assert.equal(info.fee.bps, 0);
  r = await run(cl.home, ['info', exitKey]);
  assert.match(r.stdout, /Load\s+low/);
  assert.match(r.stdout, /Monthly\s+30 d\s+price 20 TNK\s+all-in ≈ 20\.12 TNK \(4 locks\)/);

  // Usage errors: all at once, exit code 2 (M15, L15); --max-price was replaced (M6).
  r = await run(cl.home, ['buy', exitKey, '--max-price', '2']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--max-total[\s\S]*--plan day/);
  r = await run(cl.home, ['buy', exitKey, '--plan', 'day', '--yes']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /also give --max-total/);

  // A quote, no payment: the all-in total, the terms, nothing moved.
  r = await run(cl.home, ['buy', exitKey, '--plan', 'day']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Total now\s+1\.53 TNK/);
  assert.match(r.stdout, /starts when you fund[\s\S]*checks that the exit carries HTTPS traffic[\s\S]*not refundable[\s\S]*never returned/);
  assert.match(r.stdout, /Nothing paid\. To pay: tracvpn buy [0-9a-f]{64} --plan day --max-total 1\.53 --yes/);
  assert.equal(msb.bal(cl.address), units('50'));
  r = await run(cl.home, ['buy', exitKey, '--plan', 'day', '--max-total', '1.5', '--yes']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /above your --max-total 1\.5[\s\S]*Nothing was paid/);
  // The owner's per-plan limit applies to every purchase (M6/H7).
  assert.equal((await run(cl.home, ['config', 'limits.maxPlanTnk', '1'])).code, 0);
  r = await run(cl.home, ['buy', exitKey, '--plan', 'day', '--max-total', '5', '--yes']);
  assert.match(r.stderr, /above your limit of 1 TNK/);
  assert.equal((await run(cl.home, ['config', 'limits.maxPlanTnk', '50'])).code, 0);
  assert.equal(msb.bal(cl.address), units('50'));

  // Pay a day pass: progress on stderr (M5), active at once.
  r = await run(cl.home, ['buy', exitKey, '--plan', 'day', '--max-total', '2', '--yes'], { servicePort });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /Signing the payment[\s\S]*Sent to the network[\s\S]*Confirmed on chain[\s\S]*Checking service/);
  assert.match(r.stdout, /Activated\. Plan ID: [0-9a-f]{64}[\s\S]*Active until ≈/);
  const dayPlan = /Plan ID: ([0-9a-f]{64})/.exec(r.stdout)[1];
  assert.equal(msb.bal(cl.address), units('50') - units('1.53'));
  assert.equal(msb.bal(op.address), units('1.5'));
  assert.equal(msb.bal(FEE_TO), 0n);

  // The plan store is owner-only and never holds a secret in plain text.
  const planFile = join(cl.home, 'plans.json');
  if (process.platform !== 'win32') assert.equal(statSync(planFile).mode & 0o777, 0o600);
  const secret = msb.state.escrows.get(dayPlan).preimage;
  assert.ok(secret && !readFileSync(planFile, 'utf8').includes(secret));

  // A month: four locks, only part 1 released now (H4).
  r = await run(cl.home, ['buy', exitKey, '--plan', 'month', '--max-total', '20.12', '--yes', '--json'], { servicePort });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const month = JSON.parse(r.stdout);
  assert.equal(month.activated, true);
  assert.equal(month.complete, true);
  assert.equal(msb.bal(cl.address), units('50') - units('1.53') - units('20.12'));
  assert.equal(msb.bal(op.address), units('1.5') + units('5'));

  r = await run(cl.home, ['plans', '--json']);
  const plans = JSON.parse(r.stdout).plans;
  assert.deepEqual(plans.map(p => [p.plan, p.state]).sort(), [['day', 'active'], ['month', 'active']]);
  assert.deepEqual(plans.find(p => p.plan === 'month').detail.map(d => d.state), ['active', 'waiting', 'waiting', 'waiting']);
  r = await run(cl.home, ['plans']);
  assert.match(r.stdout, /Monthly from exit [0-9a-f]{64}\n  active, 30 d \d* ?h? ?left \(ends ≈ .*est\.\)|Monthly from exit [0-9a-f]{64}\n  active, /);
  r = await run(cl.home, ['refund']);
  assert.match(r.stdout, /Nothing is refundable right now/);

  // connect never guesses between plans (M3), and validates flags before anything else.
  r = await run(cl.home, ['connect']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Several plans can be used; choose one with --plan-id/);
  r = await run(cl.home, ['connect', '--port', 'x']);
  assert.equal(r.code, 2);

  const port = await freePort();
  const conn = start(cl.home, ['connect', '--plan-id', dayPlan, '--port', String(port)], /Check what websites see/);
  t.after(() => conn.stop());
  const banner = await conn.up;
  assert.match(banner, /Only apps you point at this proxy go through TracVPN/); // M17
  assert.equal(await socksRep(port, '127.0.0.1', 22), 0x02);   // the exit's own machine: refused
  assert.equal(await socksRep(port, '192.168.1.1', 80), 0x02); // its LAN: refused
  assert.equal(await socksRep(port, '8.8.8.8', 25), 0x02);     // mail: refused
  const stopped = await conn.stop();
  // Windows has no SIGINT for child processes: kill() ends it at once (exit code null), so no clean shutdown to check.
  if (process.platform !== 'win32') assert.equal(stopped.code, 0, stopped.stderr);

  r = await run(cl.home, ['status', '--json']);
  const st = JSON.parse(r.stdout);
  assert.equal(st.running, false);
  assert.equal(st.rpc.ok, true);
  assert.equal(st.plans.length, 2);
  r = await run(cl.home, ['doctor']);
  assert.match(r.stdout, /✓ Trac RPC with native HTLC \(MSB 0\.3\) \(paid plans only\): epoch 1000/);
  assert.match(r.stdout, /✗ Wallet has a password/);
  assert.equal(r.code, 1);

  const exitStopped = await exit.stop();
  if (process.platform !== 'win32') assert.equal(exitStopped.code, 0, exitStopped.stderr); // see above: no SIGINT on Windows
});

test('CLI basics: version, per-command help, suggestions, JSON errors, refunds without a local record', { timeout: 120_000 }, async t => {
  const { msb, machine } = await world(t);
  const cl = await machine('solo');
  let r = await run(cl.home, ['--version']);
  assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/);
  r = await run(cl.home, ['help', 'connect']);
  assert.match(r.stdout, /--auth/);
  r = await run(cl.home, ['plnas']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Did you mean "plans"\?/);
  r = await run(cl.home, ['balance', '--json']);
  assert.equal(JSON.parse(r.stdout).balance, '0');
  assert.match(r.stderr, /To fund it, send testnet TNK/);
  r = await run(cl.home, ['refund', 'zz', '--json']);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).code, 'usage');

  // M7: a lock refunds to this wallet even if this machine lost its plan record.
  const lockId = 'ef'.repeat(32);
  msb.state.escrows.set(lockId, { lockId, status: 'PENDING', lockerAddress: cl.address, claimRecipientAddress: FEE_TO, refundRecipientAddress: cl.address, amount: units('2').toString(), additionalFeeAmount: units('0.1').toString(), additionalFeeRecipientAddress: FEE_TO, hashLock: '00'.repeat(32), refundEpoch: '990', metadata: null, preimage: null });
  r = await run(cl.home, ['refund', lockId, '--yes']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Refundable now: 2\.1 TNK[\s\S]*Refunded 2\.1 TNK[\s\S]*not returned/);
  assert.equal(msb.bal(cl.address), units('2.1'));
});

test('service and MCP: start, status, tools, consent check, stop', { timeout: 120_000 }, async t => {
  const { machine } = await world(t);
  const cl = await machine('agent');
  const svc = start(cl.home, ['start'], /TracVPN .* running on testnet/);
  t.after(() => svc.stop());
  await svc.up;
  let r = await run(cl.home, ['health']);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), { running: true });
  r = await run(cl.home, ['status', '--json']);
  const st = JSON.parse(r.stdout);
  assert.equal(st.running, true);
  assert.equal(st.proxy.listening, false);
  if (process.platform !== 'win32') assert.equal(statSync(join(cl.home, 'control.json')).mode & 0o777, 0o600);

  // MCP over stdio: list tools, call a read tool, and see a money tool refuse a confirmTnk that matches nothing.
  const mcp = spawn(process.execPath, [BIN, 'mcp'], { env: childEnv(cl.home) });
  t.after(() => mcp.kill());
  let buf = '';
  const waiting = new Map();
  mcp.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const rpcCall = (method, params) => new Promise(resolve => { const n = ++id; waiting.set(n, resolve); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  await rpcCall('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await rpcCall('tools/list', {});
  const names = list.result.tools.map(x => x.name);
  for (const n of ['vpn_status', 'vpn_quote', 'vpn_buy', 'vpn_renew', 'vpn_refund', 'vpn_refund_quote', 'vpn_connect', 'vpn_disconnect']) assert.ok(names.includes(n), n);
  assert.ok(list.result.tools.find(x => x.name === 'vpn_buy').description.startsWith('MONEY.'));
  const status = await rpcCall('tools/call', { name: 'vpn_status', arguments: {} });
  assert.equal(JSON.parse(status.result.content[0].text).running, true);
  const refund = await rpcCall('tools/call', { name: 'vpn_refund', arguments: { confirmTnk: '5' } });
  assert.equal(refund.result.isError, true);
  assert.match(refund.result.content[0].text, /does not match the 0 TNK/);
  const extra = await rpcCall('tools/call', { name: 'vpn_status', arguments: { sneaky: 1 } });
  assert.match(extra.result.content[0].text, /Unknown argument/);

  r = await run(cl.home, ['stop']);
  assert.equal(r.code, 0, r.stderr);
  r = await run(cl.home, ['health']);
  assert.equal(r.code, 1);
});
