import test from 'node:test';
import assert from 'node:assert/strict';
import { ExitPolicy, DEFAULT_BLOCKED_PORTS, makeLookup } from '../src/policy.mjs';

const BLOCKED = [
  '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.8.8.8',
  '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1',
  '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1',
  '255.255.255.255',
  '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::7f00:1',
  '64:ff9b::a00:1', '64:ff9b:1::1', '100::1', '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:db8::1',
  '2002:7f00:1::1', '2002:c0a8:101::1', '3fff::1', '5f00::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1',
  'ff02::1', 'fe80::1%en0', '::ffff:0:a00:1' /* IPv4-translated */, '2001:1ff::1' /* IETF special */,
];
const ALLOWED = ['1.1.1.1', '8.8.8.8', '93.184.215.14', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e'];

test('blocks every private, loopback, link-local, reserved and embedded-private address', () => {
  const p = new ExitPolicy({ ipv6: true });
  for (const a of BLOCKED) assert.equal(p.isBlockedAddress(a), true, `${a} must be blocked`);
  for (const a of ALLOWED) assert.equal(p.isBlockedAddress(a), false, `${a} must be allowed`);
  for (const junk of ['', 'abc', '1.2.3', '999.1.1.1', null, undefined]) assert.equal(p.isBlockedAddress(junk), true);
});

test('check(): literals, ports, malformed requests', async () => {
  const p = new ExitPolicy({ ipv6: true, lookup: async () => { throw new Error('no DNS in this test'); } });
  assert.deepEqual(await p.check('1.1.1.1', 443), { ok: true, address: '1.1.1.1', family: 4 });
  assert.deepEqual(await p.check('[2606:4700:4700::1111]', 443), { ok: true, address: '2606:4700:4700::1111', family: 6 });
  assert.equal((await p.check('127.0.0.1', 80)).code, 'not_allowed');
  assert.equal((await p.check('[::1]', 80)).code, 'not_allowed');
  assert.equal((await p.check('169.254.169.254', 80)).code, 'not_allowed'); // cloud metadata service
  for (const port of [25, 465, 587, 119, 135, 139, 445, 6881, 6999]) assert.ok(DEFAULT_BLOCKED_PORTS.includes(port), String(port));
  for (const port of DEFAULT_BLOCKED_PORTS) assert.equal((await p.check('1.1.1.1', port)).code, 'port_blocked');
  for (const port of [22, 53, 80, 443, 993, 8080]) assert.equal((await p.check('1.1.1.1', port)).ok, true, String(port));
  for (const port of [0, -1, 65536, 1.5, '80', NaN]) assert.equal((await p.check('1.1.1.1', port)).code, 'bad_request');
  for (const host of ['', 'a'.repeat(254), 'bad host', 'x_y.com', 'evil.com/path', '-a.com', 42, null]) {
    assert.equal((await p.check(host, 80)).code, 'bad_request', String(host));
  }
  assert.equal((await p.check('localhost', 80)).code, 'not_allowed');
  assert.equal((await p.check('foo.localhost', 80)).code, 'not_allowed');
  assert.equal((await p.check('example.com', 80)).code, 'unresolved');
  // Only fully qualified public names: bare names and private-network suffixes could reach the exit's own network.
  for (const host of ['intranet', 'nas', 'printer.local', 'git.corp', 'db.internal', 'router.lan', 'x.home.arpa', 'box.localdomain']) {
    assert.ok(['bad_request', 'not_allowed'].includes((await p.check(host, 80)).code), host);
  }
});

test('check(): a name is refused if ANY of its addresses is blocked (DNS rebinding / split answers)', async () => {
  const answers = {
    'public.example.net': [{ address: '93.184.215.14', family: 4 }, { address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 }],
    'internal.example.net': [{ address: '10.1.2.3', family: 4 }],
    'mixed.example.net': [{ address: '93.184.215.14', family: 4 }, { address: '127.0.0.1', family: 4 }],
    'mapped.example.net': [{ address: '::ffff:192.168.0.1', family: 6 }],
    'v6only.example.net': [{ address: '2606:4700:4700::1111', family: 6 }],
    'empty.example.net': [],
  };
  const p = new ExitPolicy({ ipv6: true, lookup: async h => { if (!(h in answers)) throw new Error('NXDOMAIN'); return answers[h]; } });
  assert.deepEqual(await p.check('public.example.net', 443), { ok: true, address: '93.184.215.14', family: 4 });
  assert.deepEqual(await p.check('v6only.example.net', 443), { ok: true, address: '2606:4700:4700::1111', family: 6 });
  assert.equal((await p.check('internal.example.net', 443)).code, 'not_allowed');
  assert.equal((await p.check('mixed.example.net', 443)).code, 'not_allowed');
  assert.equal((await p.check('mapped.example.net', 443)).code, 'not_allowed');
  assert.equal((await p.check('empty.example.net', 443)).code, 'unresolved');
  assert.equal((await p.check('missing.example.net', 443)).code, 'unresolved');
});

test('the exit can block its own public address and extra ranges', async () => {
  const p = new ExitPolicy({ ipv6: true, extraBlocked: ['93.184.215.0/24'] });
  assert.equal((await p.check('93.184.215.14', 443)).code, 'not_allowed');
  p.block('8.8.8.8');
  assert.equal((await p.check('8.8.8.8', 443)).code, 'not_allowed');
  assert.equal((await p.check('8.8.4.4', 443)).ok, true);
  p.block('2606:4700::/32');
  assert.equal((await p.check('2606:4700:4700::1111', 443)).code, 'not_allowed');
  assert.throws(() => p.block('nope'), /Not an IP/);
  assert.throws(() => p.block('1.2.3.4/33'), /Bad prefix/);
});

test('IPv4 only by default: IPv6 destinations are refused, IPv4-mapped ones follow the IPv4 rules', async () => {
  const p = new ExitPolicy({ lookup: async () => [{ address: '2606:4700:4700::1111' }] });
  assert.equal(p.isBlockedAddress('2606:4700:4700::1111'), true);
  assert.equal(p.isBlockedAddress('::ffff:8.8.8.8'), false);
  assert.equal(p.isBlockedAddress('::ffff:10.0.0.1'), true);
  assert.equal((await p.check('[2606:4700:4700::1111]', 443)).code, 'not_allowed');
  assert.equal((await p.check('v6.example.net', 443)).code, 'not_allowed');
});

test('H2: every address of the exit machine and its networks is blocked, without blocking the internet', () => {
  const p = new ExitPolicy({ ipv6: true });
  const ifaces = {
    lo0: [{ address: '127.0.0.1', cidr: '127.0.0.1/8' }, { address: '::1', cidr: '::1/128' }, { address: 'fe80::1%lo0', cidr: 'fe80::1/64' }],
    en0: [{ address: '192.168.1.20', cidr: '192.168.1.20/24' }, { address: '2a02:1210:abcd:1:1c2:3:4:5', cidr: '2a02:1210:abcd:1:1c2:3:4:5/64' }],
    eth1: [{ address: '198.51.7.9', cidr: '198.51.7.9/28' }],
  };
  p.setSelf(['81.2.3.4'], ifaces);
  for (const a of ['81.2.3.4', '198.51.7.1', '198.51.7.14', '2a02:1210:abcd:1::99', '2a02:1210:abcd:1:ffff::1']) assert.equal(p.isBlockedAddress(a), true, a);
  // Regression: loopback's ::1 must not add ::1/64, which covers the IPv4-mapped range and would block all IPv4.
  for (const a of ['8.8.8.8', '1.1.1.1', '198.51.7.20', '2a02:1210:abcd:2::1', '2606:4700::1111']) assert.equal(p.isBlockedAddress(a), false, a);
  // Refreshing replaces the old set (a changed public IP is unblocked, the new one blocked).
  p.setSelf(['81.2.3.5'], {});
  assert.equal(p.isBlockedAddress('81.2.3.4'), false);
  assert.equal(p.isBlockedAddress('81.2.3.5'), true);
  // The real interfaces of this machine never block ordinary public addresses.
  const real = new ExitPolicy();
  real.setSelf([]);
  assert.equal(real.isBlockedAddress('8.8.8.8'), false);
});

test('DNS lookups in flight are capped', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const p = new ExitPolicy({ maxLookups: 2, lookup: async () => { await gate; return [{ address: '8.8.8.8' }]; } });
  const a = p.check('a.example.net', 443);
  const b = p.check('b.example.net', 443);
  assert.equal((await p.check('c.example.net', 443)).code, 'busy');
  release();
  assert.equal((await a).ok, true);
  assert.equal((await b).ok, true);
  assert.equal(p.lookups, 0);
});

// A DNS client whose first instance talks to a server that is gone (the network changed), like a real Resolver that
// keeps the servers it read when it was created. Later instances reach a working server.
function fakeDns() {
  const made = [];
  const createResolver = () => {
    const n = made.length;
    const r = {
      n, calls: 0,
      async resolve4(name) {
        r.calls++;
        if (n === 0) throw Object.assign(new Error('queryA ETIMEOUT'), { code: 'ETIMEOUT' });
        if (name === 'nosuch.example.net') throw Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' });
        return ['8.8.8.8'];
      },
      async resolve6() { return []; },
    };
    made.push(r);
    return r;
  };
  return { made, createResolver };
}

test('DNS: after lookups stop being answered, the system DNS servers are read again', async () => {
  const dns = fakeDns();
  let clock = 0;
  const lookup = makeLookup(4000, { createResolver: dns.createResolver, renewAfter: 3, renewEveryMs: 30_000, now: () => clock });
  const p = new ExitPolicy({ lookup });
  for (let i = 0; i < 3; i++) assert.equal((await p.check('a.example.net', 443)).code, 'unresolved');
  assert.equal(dns.made.length, 1, 'three unanswered lookups used the first client');
  assert.deepEqual(await p.check('a.example.net', 443), { ok: true, address: '8.8.8.8', family: 4 });
  assert.equal(dns.made.length, 2, 'the fourth lookup used a new client');
});

test('DNS: a new client is made at most once per interval, and "no such name" does not count', async () => {
  const dead = () => ({ async resolve4() { throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); }, async resolve6() { return []; } });
  let made = 0, clock = 0;
  const lookup = makeLookup(4000, { createResolver: () => { made++; return dead(); }, renewAfter: 2, renewEveryMs: 30_000, now: () => clock });
  for (let i = 0; i < 2; i++) await assert.rejects(lookup('a.example.net', {}));
  await assert.rejects(lookup('a.example.net', {}));
  assert.equal(made, 2, 'renewed once after two unanswered lookups');
  for (let i = 0; i < 6; i++) await assert.rejects(lookup('a.example.net', {}));
  assert.equal(made, 2, 'not again within the interval, however many lookups fail');
  clock = 30_000;
  await assert.rejects(lookup('a.example.net', {}));
  await assert.rejects(lookup('a.example.net', {}));
  assert.equal(made, 3, 'again once the interval has passed');

  const dns = fakeDns();
  dns.createResolver(); // skip the dead first instance
  const working = makeLookup(4000, { createResolver: dns.createResolver, renewAfter: 2, now: () => clock });
  for (let i = 0; i < 5; i++) await assert.rejects(working('nosuch.example.net', {}));
  assert.equal(dns.made.length, 2, 'a server that answers "no such name" is not replaced');
});

test('DNS: a change of this machine\'s addresses makes the next lookup read the DNS servers again', async () => {
  const dns = fakeDns();
  const lookup = makeLookup(4000, { createResolver: dns.createResolver, renewAfter: 99 });
  const p = new ExitPolicy({ lookup });
  const home = { en0: [{ address: '203.0.113.20', cidr: '203.0.113.20/24' }, { address: '8.8.4.4', cidr: '8.8.4.4/24' }] };
  const away = { en0: [{ address: '9.9.9.9', cidr: '9.9.9.9/24' }] };
  p.setSelf([], home);
  assert.equal((await p.check('a.example.net', 443)).code, 'unresolved');
  p.setSelf([], home);
  assert.equal((await p.check('a.example.net', 443)).code, 'unresolved');
  assert.equal(dns.made.length, 1, 'the same addresses keep the same client');
  p.setSelf([], away);
  assert.equal((await p.check('a.example.net', 443)).ok, true);
  assert.equal(dns.made.length, 2, 'new addresses made a new client');
});

test('a lookup passed to ExitPolicy needs no renew()', () => {
  const p = new ExitPolicy({ lookup: async () => [{ address: '8.8.8.8' }] });
  assert.equal(p.setSelf([], { en0: [{ address: '9.9.9.9', cidr: '9.9.9.9/24' }] }) > 0, true);
});
