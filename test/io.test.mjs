import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Duplex } from 'node:stream';
import { mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ByteReader, encodeFrame } from '../src/io.mjs';
import { socksHandshake, REP, repFor } from '../src/socks.mjs';
import { loadOrCreateKeyPair, readKeyPair } from '../src/keys.mjs';

// A duplex whose readable side we feed and whose writes we capture.
function fake() {
  const input = new PassThrough();
  const written = [];
  const d = new Duplex({
    read() {},
    write(chunk, _enc, cb) { written.push(Buffer.from(chunk)); cb(); },
  });
  input.on('data', c => d.push(c));
  input.on('end', () => d.push(null));
  d.feed = buf => input.write(buf);
  d.finish = () => input.end();
  d.written = () => Buffer.concat(written);
  return d;
}

test('ByteReader reads frames split across chunks and returns the bytes read past them', async () => {
  const s = fake();
  const r = new ByteReader(s);
  const frame = encodeFrame({ op: 'connect', host: 'example.com', port: 443 });
  s.feed(frame.subarray(0, 1));
  setTimeout(() => s.feed(Buffer.concat([frame.subarray(1), Buffer.from('EXTRA')])), 5);
  assert.deepEqual(await r.readFrame(), { op: 'connect', host: 'example.com', port: 443 });
  assert.equal(r.release().toString(), 'EXTRA');
});

test('ByteReader refuses oversize, malformed, non-object frames, timeouts and early end', async () => {
  const big = fake(); const rb = new ByteReader(big, { maxBytes: 16 });
  big.feed(Buffer.from([0x00, 0x20])); await assert.rejects(rb.readFrame(), /Bad frame length/);
  const zero = fake(); const rz = new ByteReader(zero);
  zero.feed(Buffer.from([0, 0])); await assert.rejects(rz.readFrame(), /Bad frame length/);
  const bad = fake(); const rj = new ByteReader(bad);
  bad.feed(Buffer.from([0, 3, 0x7b, 0x7b, 0x7b])); await assert.rejects(rj.readFrame(), /Bad frame/);
  const arr = fake(); const ra = new ByteReader(arr);
  arr.feed(encodeFrame([1, 2])); await assert.rejects(ra.readFrame(), /Bad frame/);
  const slow = fake(); const rs = new ByteReader(slow, { timeoutMs: 20 });
  await assert.rejects(rs.read(1), /timed out/);
  const ended = fake(); const re = new ByteReader(ended);
  const p = re.read(4); ended.feed(Buffer.from([1])); ended.finish();
  await assert.rejects(p, /ended/);
  assert.throws(() => encodeFrame({ x: 'y'.repeat(5000) }), /too large/);
});

test('SOCKS5 handshake: domain, IPv4, IPv6, and the proper refusals', async () => {
  const run = async bytes => { const s = fake(); const r = new ByteReader(s); s.feed(Buffer.from(bytes)); try { return { ok: await socksHandshake(s, r), out: s.written() }; } catch (e) { return { err: e.message, out: s.written() }; } };
  const domain = [...Buffer.from('example.com')];
  let res = await run([5, 1, 0, 5, 1, 0, 3, domain.length, ...domain, 0x01, 0xbb]);
  assert.deepEqual(res.ok, { host: 'example.com', port: 443 });
  assert.deepEqual([...res.out], [5, 0]);
  res = await run([5, 2, 2, 0, 5, 1, 0, 1, 1, 1, 1, 1, 0, 80]);
  assert.deepEqual(res.ok, { host: '1.1.1.1', port: 80 });
  res = await run([5, 1, 0, 5, 1, 0, 4, 0x26, 0x06, 0x47, 0, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11, 0, 53]);
  assert.deepEqual(res.ok, { host: '2606:4700:4700:0:0:0:0:1111', port: 53 });
  res = await run([5, 1, 2]);                                         // only user/pass offered
  assert.match(res.err, /No acceptable auth/); assert.deepEqual([...res.out], [5, 0xff]);
  res = await run([5, 1, 0, 5, 2, 0, 1, 1, 1, 1, 1, 0, 80]);          // BIND
  assert.match(res.err, /Only CONNECT/); assert.equal(res.out[3], REP.cmdUnsupported);
  res = await run([5, 1, 0, 5, 1, 0, 9]);                             // unknown ATYP
  assert.match(res.err, /address type/); assert.equal(res.out[3], REP.atypUnsupported);
  res = await run([4, 1, 0, 80]);
  assert.match(res.err, /Not SOCKS5/);
  assert.equal(repFor('not_allowed'), REP.notAllowed);
  assert.equal(repFor('port_blocked'), REP.notAllowed);
  assert.equal(repFor('refused'), REP.refused);
  assert.equal(repFor('whatever'), REP.failure);
});

test('key files are owner-only, stable across loads, and refused when others can read them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracvpn-keys-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested', 'device.json');
  const a = loadOrCreateKeyPair(file);
  assert.equal(a.publicKey.length, 32);
  assert.equal(a.secretKey.length, 64);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'nested')).mode & 0o777, 0o700);
  const b = loadOrCreateKeyPair(file);
  assert.ok(a.publicKey.equals(b.publicKey) && a.secretKey.equals(b.secretKey));
  chmodSync(file, 0o644);
  assert.throws(() => readKeyPair(file), /readable by other users/);
  chmodSync(file, 0o600);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...data, publicKey: '00'.repeat(32) }), { mode: 0o600 });
  assert.throws(() => readKeyPair(file), /does not match/);
  writeFileSync(file, 'garbage', { mode: 0o600 });
  assert.throws(() => readKeyPair(file), /unreadable/);
});
