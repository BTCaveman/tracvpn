import test from 'node:test';
import assert from 'node:assert/strict';
import { ExitPolicy, DEFAULT_BLOCKED_PORTS } from '../src/policy.mjs';

const BLOCKED = [
  '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.8.8.8',
  '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1',
  '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1',
  '255.255.255.255',
  '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::7f00:1',
  '64:ff9b::a00:1', '64:ff9b:1::1', '100::1', '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:db8::1',
  '2002:7f00:1::1', '2002:c0a8:101::1', '3fff::1', '5f00::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1',
  'ff02::1', 'fe80::1%en0',
];
const ALLOWED = ['1.1.1.1', '8.8.8.8', '93.184.215.14', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e'];

test('blocks every private, loopback, link-local, reserved and embedded-private address', () => {
  const p = new ExitPolicy();
  for (const a of BLOCKED) assert.equal(p.isBlockedAddress(a), true, `${a} must be blocked`);
  for (const a of ALLOWED) assert.equal(p.isBlockedAddress(a), false, `${a} must be allowed`);
  for (const junk of ['', 'abc', '1.2.3', '999.1.1.1', null, undefined]) assert.equal(p.isBlockedAddress(junk), true);
});

test('check(): literals, ports, malformed requests', async () => {
  const p = new ExitPolicy({ lookup: async () => { throw new Error('no DNS in this test'); } });
  assert.deepEqual(await p.check('1.1.1.1', 443), { ok: true, address: '1.1.1.1', family: 4 });
  assert.deepEqual(await p.check('[2606:4700:4700::1111]', 443), { ok: true, address: '2606:4700:4700::1111', family: 6 });
  assert.equal((await p.check('127.0.0.1', 80)).code, 'not_allowed');
  assert.equal((await p.check('[::1]', 80)).code, 'not_allowed');
  assert.equal((await p.check('169.254.169.254', 80)).code, 'not_allowed'); // cloud metadata service
  assert.deepEqual(DEFAULT_BLOCKED_PORTS, [25, 465, 587]);
  for (const port of DEFAULT_BLOCKED_PORTS) assert.equal((await p.check('1.1.1.1', port)).code, 'port_blocked');
  for (const port of [0, -1, 65536, 1.5, '80', NaN]) assert.equal((await p.check('1.1.1.1', port)).code, 'bad_request');
  for (const host of ['', 'a'.repeat(254), 'bad host', 'x_y.com', 'evil.com/path', '-a.com', 42, null]) {
    assert.equal((await p.check(host, 80)).code, 'bad_request', String(host));
  }
  assert.equal((await p.check('localhost', 80)).code, 'not_allowed');
  assert.equal((await p.check('foo.localhost', 80)).code, 'not_allowed');
  assert.equal((await p.check('example.com', 80)).code, 'unresolved');
});

test('check(): a name is refused if ANY of its addresses is blocked (DNS rebinding / split answers)', async () => {
  const answers = {
    'public.test': [{ address: '93.184.215.14', family: 4 }, { address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 }],
    'internal.test': [{ address: '10.1.2.3', family: 4 }],
    'mixed.test': [{ address: '93.184.215.14', family: 4 }, { address: '127.0.0.1', family: 4 }],
    'mapped.test': [{ address: '::ffff:192.168.0.1', family: 6 }],
    'v6only.test': [{ address: '2606:4700:4700::1111', family: 6 }],
    'empty.test': [],
  };
  const p = new ExitPolicy({ lookup: async h => { if (!(h in answers)) throw new Error('NXDOMAIN'); return answers[h]; } });
  assert.deepEqual(await p.check('public.test', 443), { ok: true, address: '93.184.215.14', family: 4 });
  assert.deepEqual(await p.check('v6only.test', 443), { ok: true, address: '2606:4700:4700::1111', family: 6 });
  assert.equal((await p.check('internal.test', 443)).code, 'not_allowed');
  assert.equal((await p.check('mixed.test', 443)).code, 'not_allowed');
  assert.equal((await p.check('mapped.test', 443)).code, 'not_allowed');
  assert.equal((await p.check('empty.test', 443)).code, 'unresolved');
  assert.equal((await p.check('missing.test', 443)).code, 'unresolved');
});

test('the exit can block its own public address and extra ranges', async () => {
  const p = new ExitPolicy({ extraBlocked: ['93.184.215.0/24'] });
  assert.equal((await p.check('93.184.215.14', 443)).code, 'not_allowed');
  p.block('8.8.8.8');
  assert.equal((await p.check('8.8.8.8', 443)).code, 'not_allowed');
  assert.equal((await p.check('8.8.4.4', 443)).ok, true);
  p.block('2606:4700::/32');
  assert.equal((await p.check('2606:4700:4700::1111', 443)).code, 'not_allowed');
  assert.throws(() => p.block('nope'), /Not an IP/);
  assert.throws(() => p.block('1.2.3.4/33'), /Bad prefix/);
});
