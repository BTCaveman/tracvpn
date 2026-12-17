// The full agent surface (0.7): every CLI command and setting has an MCP path (or a stated reason it stays with the
// user), the tools reach real daemon methods, and an agent can set up, change and turn off an exit and a blind relay
// on a running service without a restart. Local HyperDHT testnet only; no chain, nothing on this computer's network.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import createTestnet from 'hyperdht/testnet.js';
import { App } from '../src/app.mjs';
import { VpnDaemon } from '../src/daemon.mjs';
import { METHODS } from '../src/control.mjs';
import { DASHBOARD_METHODS } from '../src/dashboard.mjs';
import { TOOLS, MCP_INSTRUCTIONS, checkArgs } from '../src/mcp.mjs';
import { setConfig, setConfigMany, loadConfig, price, SETTERS, AGENT_SETTINGS, AGENT_REFUSED } from '../src/store.mjs';
import { NETWORKS } from '../src/networks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const tool = name => TOOLS.find(t => t[0] === name);

// Every CLI command, and how an agent does the same. "user:" = stays with the user on purpose (secrets, lifecycle).
const CLI_TO_AGENT = {
  init: 'user: AgentHub creates the wallet when the app starts; the wallet password is a secret (agent-hub secret set)',
  address: 'vpn_status', balance: 'vpn_status', status: 'vpn_status', doctor: 'vpn_doctor',
  config: 'vpn_settings vpn_setting_set vpn_spending_limit', exits: 'vpn_exits vpn_exit_save vpn_exit_remove',
  directory: 'vpn_directory', info: 'vpn_exit_info', buy: 'vpn_quote vpn_buy', connect: 'vpn_connect', check: 'vpn_leak_check',
  disconnect: 'vpn_disconnect', everything: 'vpn_everything', helper: 'vpn_helper_status vpn_helper_install vpn_helper_uninstall',
  'leak-check': 'vpn_leak_check', plans: 'vpn_plans vpn_recover vpn_plan_share vpn_plan_add', tip: 'vpn_tip_quote vpn_tip', tips: 'vpn_tips',
  refund: 'vpn_refund_quote vpn_refund', exit: 'vpn_exit_setup vpn_exit_status vpn_exit_invites vpn_exit_invite',
  relay: 'vpn_relay_setup vpn_relay_status', relays: 'vpn_relays', dashboard: 'vpn_dashboard_link',
  start: 'user: AgentHub runs the service', stop: 'user: AgentHub runs the service', health: 'user: AgentHub runs the service',
  mcp: 'user: this is the MCP server itself', version: 'vpn_status', help: 'user: the MCP instructions and SKILL.md',
  key: 'user: private keys never pass through MCP (AgentHub Keys page)',
};

test('every CLI command has an agent path, and every tool reaches a daemon method through the control API', () => {
  const cli = readFileSync(join(here, '..', 'bin', 'tracvpn.mjs'), 'utf8');
  const commands = [...cli.slice(cli.indexOf('const COMMANDS = {'), cli.indexOf('\n};', cli.indexOf('const COMMANDS = {'))).matchAll(/^  '?([a-z-]+)'?: \{ usage:/gm)].map(m => m[1]);
  assert.ok(commands.length >= 30, 'read the command table');
  for (const c of commands) {
    assert.ok(Object.hasOwn(CLI_TO_AGENT, c), `CLI command "${c}" has no agent path`);
    if (!CLI_TO_AGENT[c].startsWith('user:')) for (const n of CLI_TO_AGENT[c].split(' ')) assert.ok(tool(n), `${c}: tool ${n} exists`);
  }
  const allowed = new Set(Object.values(METHODS).flat());
  for (const [name, method, , props, required, annotations] of TOOLS) {
    assert.ok(allowed.has(method), `${name}: control API allows ${method}`);
    assert.equal(typeof VpnDaemon.prototype[method], 'function', `${name}: daemon has ${method}`);
    for (const r of required) assert.ok(Object.hasOwn(props, r), `${name}: required ${r} is a property`);
    if (METHODS.money.includes(method)) assert.equal(annotations?.destructiveHint, true, `${name} is marked as moving money`);
  }
  for (const m of ['exitStatus', 'exitInvites', 'exitInvite', 'relayStatus', 'sharePlan', 'addSharedPlan', 'removeExit']) assert.ok(DASHBOARD_METHODS.includes(m), `dashboard reaches ${m}`);
  for (const n of ['vpn_exit_setup', 'vpn_exit_status', 'vpn_exit_invite', 'vpn_relay_setup', 'vpn_relay_status', 'vpn_settings', 'vpn_setting_set',
    'vpn_spending_limit', 'vpn_plan_share', 'vpn_plan_add', 'vpn_helper_install', 'vpn_everything', 'vpn_dashboard_link', 'vpn_leak_check']) {
    assert.match(MCP_INSTRUCTIONS, new RegExp(n), `the MCP instructions explain ${n}`);
  }
});

test('every setting is either settable by agents or refused with the way the user does it', () => {
  assert.deepEqual([...AGENT_SETTINGS, ...Object.keys(AGENT_REFUSED)].sort(), Object.keys(SETTERS).sort());
  for (const [key, why] of Object.entries(AGENT_REFUSED)) assert.match(why, /vpn_spending_limit|agent-hub secret set|tracvpn config/, `${key} says how`);
  assert.deepEqual(tool('vpn_setting_set')[3].key.enum, AGENT_SETTINGS);
  assert.throws(() => checkArgs(tool('vpn_setting_set')[3], ['key', 'value'], { key: 'ethRpcUrl', value: 'https://x' }), /one of/);
  for (const k of ['vpn.lan', 'vpn.ipv6', 'exit.enabled', 'exit.free', 'relay.enabled', 'proxy.auth', 'network']) assert.ok(AGENT_SETTINGS.includes(k), k);
  const setup = tool('vpn_exit_setup')[3];
  checkArgs(setup, [], { maxPaidDevices: 20, capacityMbps: 125.5 });
  assert.throws(() => checkArgs(setup, [], { maxPaidDevices: 1.5 }), /integer/);
  assert.throws(() => checkArgs(setup, [], { capacityMbps: -1 }), /at least 0/);
});

test('prices are TAP on Ethereum and TNK on Trac; several settings are written all or nothing', () => {
  assert.equal(price('0.5', NETWORKS.ethereum), '0.5');
  assert.throws(() => price('0', NETWORKS.ethereum), /TAP amount/);
  assert.throws(() => price('0.5', NETWORKS.mainnet), /at least 0.6 TNK/);
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-agent-cfg-'));
  try {
    setConfig('exit.prices.day', '2.5', home); // default network: Ethereum
    assert.equal(loadConfig(home).exit.prices.day, '2.5');
    assert.throws(() => setConfigMany([['exit.listed', 'true'], ['exit.label', 'x'.repeat(41)]], home), /up to 40/);
    assert.equal(loadConfig(home).exit.listed, false, 'nothing written when one value is wrong');
    assert.throws(() => setConfigMany([['exit.free', 'open']], home), /confirmation/);
    const c = setConfigMany([['vpn.lan', 'tunnel'], ['vpn.ipv6', 'tunnel'], ['exit.free', 'open']], home, { confirmOpen: true });
    assert.equal(c.vpn.lan, 'tunnel'); assert.equal(c.vpn.ipv6, 'tunnel'); assert.equal(c.exit.free, 'open');
    assert.throws(() => setConfig('vpn.lan', 'maybe', home), /direct .* or tunnel/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

async function world(t) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const bootstrap = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',');
  process.env.TRACVPN_WALLET_PASSWORD = '';
  const make = async name => {
    const home = mkdtempSync(join(tmpdir(), `tracvpn-agent-${name}-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    setConfig('dhtBootstrap', bootstrap, home);
    setConfig('network', 'mainnet', home, { confirmMainnet: true });
    setConfig('rpcUrl', 'http://127.0.0.1:1', home); // no chain: free exits and relays need none
    const app = new App({ home });
    await app.init();
    const daemon = new VpnDaemon({ app });
    t.after(() => daemon.stop());
    return { app, daemon, home };
  };
  return { operator: await make('op'), guest: await make('guest'), other: await make('other') };
}

test('agent sets up a free invite-only exit on a running service, invites and removes a guest, opens it, turns it off', async t => {
  const { operator, guest, other } = await world(t);
  const op = operator.daemon;
  const guestKey = (await guest.daemon.status()).keys.device;
  assert.match(guestKey, /^[0-9a-f]{64}$/, 'vpn_status shows the device key a guest sends to the operator');

  await assert.rejects(op.exitSetup({ enabled: true, free: 'invite', invites: [guestKey] }), e => e.code === 'confirm_needed' && /IP address/.test(e.message));
  assert.equal(loadConfig(operator.home).exit.enabled, false, 'nothing written without the user\'s yes');
  await assert.rejects(op.exitSetup({ enabled: true, label: 'x'.repeat(41), confirm: true }), /up to 40/);

  const s = await op.exitSetup({ enabled: true, free: 'invite', invites: [guestKey], listed: true, label: 'Agent test exit', udp: 'all', freeDailyGbCap: '2', freeMaxDevices: 1, maxPaidDevices: 20, capacityMbps: 125.5, lanClients: true, confirm: true });
  assert.equal(s.running, true, s.error);
  assert.match(s.exitKey, /^[0-9a-f]{64}$/);
  assert.equal(s.settings.free, 'invite');
  assert.equal(s.settings.invites, 1);
  assert.equal(s.settings.listed, true);
  assert.equal(s.settings.maxPaidDevices, 20);
  assert.equal(s.settings.capacityMbps, 125.5);
  assert.equal(op.settings().exit.capacityMbps, 125.5);
  assert.equal(s.load, 'low');
  assert.match(s.share, new RegExp(s.exitKey));

  const info = await guest.app.exitInfo(s.exitKey);
  assert.equal(info.free.access, 'invite');
  assert.equal(info.label, 'Agent test exit');
  const c1 = await guest.daemon.connect({ exit: s.exitKey, port: await freePort() });
  assert.equal(c1.connected, true);
  assert.equal(c1.free, true);
  assert.equal((await op.exitStatus()).devices.free, 1);
  const status = (await op.status()).exit;
  assert.equal(status.load, 'full');
  assert.deepEqual(status.full, { paid: false, free: true });
  assert.equal(status.maxPaidDevices, 20);
  assert.equal(status.capacityMbps, 125.5);
  assert.deepEqual((await guest.daemon.exitInfo({ exit: s.exitKey })).full, status.full);
  await assert.rejects(other.daemon.connect({ exit: s.exitKey, port: await freePort() }), e => e.code === 'not_invited');

  // invites change on the running service: the guest is taken off, then the exit is opened to anyone (needs a yes)
  await guest.daemon.disconnect();
  const inv = await op.exitInvite({ remove: [guestKey] });
  assert.equal(inv.total, 0);
  assert.equal(inv.exit.running, true);
  await assert.rejects(guest.daemon.connect({ exit: s.exitKey, port: await freePort() }), e => e.code === 'not_invited');
  await assert.rejects(op.exitSetup({ free: 'open' }), e => e.code === 'confirm_needed' && /ANYONE/.test(e.message));
  const open = await op.exitSetup({ free: 'open', confirm: true });
  assert.equal(open.settings.free, 'open');
  assert.equal(open.exitKey, s.exitKey, 'the exit key stays the same across changes');
  const c2 = await other.daemon.connect({ exit: s.exitKey, port: await freePort() });
  assert.equal(c2.connected, true);
  await other.daemon.disconnect();

  const off = await op.exitSetup({ enabled: false });
  assert.equal(off.running, false);
  assert.equal(off.enabled, false);
  assert.equal((await op.status()).exit.running, false);
});

test('agent runs and stops a blind relay; limits and secrets stay out of vpn_setting_set; vpn_spending_limit needs the named value', async t => {
  const { operator } = await world(t);
  const d = operator.daemon;
  const r = await d.relaySetup({ enabled: true, maxSessions: 64 });
  assert.equal(r.running, true, r.error);
  assert.match(r.relayKey, /^[0-9a-f]{64}$/);
  assert.equal((await d.relayStatus()).maxSessions, 64);
  const r2 = await d.relaySetup({ enabled: false });
  assert.equal(r2.running, false);

  await assert.rejects(d.configure({ key: 'ethRpcUrl', value: 'https://rpc.example/key' }), e => e.code === 'not_here' && /agent-hub secret set tracvpn TRACVPN_ETH_RPC_URL/.test(e.message));
  await assert.rejects(d.configure({ key: 'limits.mainnetMaxPlanTnk', value: '100' }), e => e.code === 'not_here' && /vpn_spending_limit/.test(e.message));
  await assert.rejects(d.configure({ key: 'nope', value: '1' }), /Unknown setting/);
  await assert.rejects(d.configure({ key: 'network', value: 'ethereum' }), e => e.code === 'confirm_needed');
  const lan = await d.configure({ key: 'vpn.lan', value: 'tunnel' });
  assert.deepEqual(lan.changed, ['vpn.lan']);
  assert.equal(d.settings().vpn.lan, 'tunnel');
  assert.equal(d.settings().all['vpn.lan'], 'tunnel');
  assert.equal(d.settings().all.rpcUrl, '127.0.0.1:1', 'RPC URLs show only their host');

  await assert.rejects(d.setLimit({ maxPlan: '5' }), e => e.code === 'confirm_needed');
  await assert.rejects(d.setLimit({ maxPlan: '5', confirmLimit: '50' }), e => e.code === 'confirm_needed');
  assert.equal((await d.setLimit({ maxPlan: '5', confirmLimit: '5' })).maxPlan, '5');
  assert.equal(loadConfig(operator.home).limits.mainnetMaxPlanTnk, '5');
});

test('AgentHub\'s "Run an exit" switch runs the exit although its setting is off, and the status says how to stop it', async t => {
  const { operator } = await world(t);
  setConfig('exit.free', 'invite', operator.home);
  setConfig('exit.lanClients', 'true', operator.home);
  const d = new VpnDaemon({ app: operator.app, features: ['exit'] });
  t.after(() => d.stop());
  await d.start();
  const s = await d.exitStatus();
  assert.equal(s.running, true, s.error);
  assert.equal(s.enabled, false);
  assert.equal(s.agentHubSwitch, 'on');
  assert.match(s.note, /switch off in AgentHub/);
  const changed = await d.exitSetup({ label: 'Switch test' });
  assert.equal(changed.running, true, 'a change restarts it with the switch still on');
  assert.equal(changed.settings.label, 'Switch test');
});
