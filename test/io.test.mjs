import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Duplex } from 'node:stream';
import { mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ByteReader, encodeFrame, pipeBoth } from '../src/io.mjs';
import { socksHandshake, REP, repFor } from '../src/socks.mjs';
import { loadOrCreateKeyPair, readKeyPair, keyPairFromHex, newKeyPairHex } from '../src/keys.mjs';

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
  const { rest, ended } = r.release();
  assert.equal(rest.toString(), 'EXTRA');
  assert.equal(ended, false);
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
  // The deadline covers the whole handshake, not each read: trickling one byte at a time does not extend it.
  const drip = fake(); const rd = new ByteReader(drip, { timeoutMs: 60 });
  const tick = setInterval(() => drip.feed(Buffer.from([0])), 10);
  await assert.rejects((async () => { for (;;) await rd.read(1); })(), /timed out/);
  clearInterval(tick);
  const ended = fake(); const re = new ByteReader(ended);
  const p = re.read(4); ended.feed(Buffer.from([1])); ended.finish();
  await assert.rejects(p, /ended/);
  assert.throws(() => encodeFrame({ x: 'y'.repeat(5000) }), /too large/);
});

test('SOCKS5 handshake: domain, IPv4, IPv6, and the proper refusals', async () => {
  const run = async bytes => { const s = fake(); const r = new ByteReader(s); s.feed(Buffer.from(bytes)); try { return { ok: await socksHandshake(s, r), out: s.written() }; } catch (e) { return { err: e.message, out: s.written() }; } };
  const domain = [...Buffer.from('example.com')];
  let res = await run([5, 1, 0, 5, 1, 0, 3, domain.length, ...domain, 0x01, 0xbb]);
  assert.deepEqual(res.ok, { host: 'example.com', port: 443, cmd: 'connect' });
  assert.deepEqual([...res.out], [5, 0]);
  res = await run([5, 2, 2, 0, 5, 1, 0, 1, 1, 1, 1, 1, 0, 80]);
  assert.deepEqual(res.ok, { host: '1.1.1.1', port: 80, cmd: 'connect' });
  res = await run([5, 1, 0, 5, 1, 0, 4, 0x26, 0x06, 0x47, 0, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11, 0, 53]);
  assert.deepEqual(res.ok, { host: '2606:4700:4700:0:0:0:0:1111', port: 53, cmd: 'connect' });
  res = await run([5, 1, 2]);                                         // only user/pass offered
  assert.match(res.err, /No acceptable auth/); assert.deepEqual([...res.out], [5, 0xff]);
  // With credentials required (connect --auth): the right ones pass, wrong or missing ones are refused.
  const auth = { user: 'tracvpn', pass: 'pw-123' };
  const runAuth = async bytes => { const s = fake(); const r = new ByteReader(s); s.feed(Buffer.from(bytes)); try { return { ok: await socksHandshake(s, r, { auth }), out: s.written() }; } catch (e) { return { err: e.message, out: s.written() }; } };
  const cred = (u, p) => [1, u.length, ...Buffer.from(u), p.length, ...Buffer.from(p)];
  res = await runAuth([5, 1, 2, ...cred('tracvpn', 'pw-123'), 5, 1, 0, 1, 1, 1, 1, 1, 0, 80]);
  assert.deepEqual(res.ok, { host: '1.1.1.1', port: 80, cmd: 'connect' });
  assert.deepEqual([...res.out], [5, 2, 1, 0]);
  res = await runAuth([5, 1, 2, ...cred('tracvpn', 'wrong')]);
  assert.match(res.err, /Wrong proxy username/); assert.deepEqual([...res.out], [5, 2, 1, 1]);
  res = await runAuth([5, 1, 0]);
  assert.match(res.err, /No acceptable auth/);
  res = await run([5, 1, 0, 5, 2, 0, 1, 1, 1, 1, 1, 0, 80]);          // BIND
  assert.match(res.err, /not supported/); assert.equal(res.out[3], REP.cmdUnsupported);
  res = await run([5, 1, 0, 5, 3, 0, 1, 0, 0, 0, 0, 0, 0]);          // UDP ASSOCIATE without the udp option
  assert.match(res.err, /not supported/); assert.equal(res.out[3], REP.cmdUnsupported);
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
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'nested')).mode & 0o777, 0o700);
  const b = loadOrCreateKeyPair(file);
  assert.ok(a.publicKey.equals(b.publicKey) && a.secretKey.equals(b.secretKey));
  chmodSync(file, 0o644);
  if (process.platform !== 'win32') assert.throws(() => readKeyPair(file), /readable by other users/); // Windows: ACLs
  chmodSync(file, 0o600);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...data, publicKey: '00'.repeat(32) }), { mode: 0o600 });
  assert.throws(() => readKeyPair(file), /does not match/);
  writeFileSync(file, 'garbage', { mode: 0o600 });
  assert.throws(() => readKeyPair(file), /unreadable/);
});

test('M1: bytes and an early end that arrive while the exit is busy are kept, not dropped', async () => {
  const s = fake();
  const r = new ByteReader(s);
  s.feed(encodeFrame({ op: 'connect', host: 'example.com', port: 443 }));
  await r.readFrame();
  // The exit is now resolving and connecting. The client keeps sending, then closes its side.
  const body = Buffer.alloc(200_000, 7);
  s.feed(body);
  s.finish();
  await new Promise(res => setTimeout(res, 20));
  assert.equal(r.failed, null, 'more data than the handshake buffer must not fail the stream');
  const { rest } = r.release();
  const got = [rest];
  let ended = false;
  s.on('data', c => got.push(c));
  s.on('end', () => { ended = true; });
  s.resume();
  await new Promise(res => setTimeout(res, 20));
  assert.equal(Buffer.concat(got).length, body.length);
  assert.ok(ended, 'the end of stream reaches whoever takes over');
});

test('pipeBoth replays an end seen during the handshake and closes idle flows', async () => {
  const a = fake(), b = fake();
  let bEnded = false;
  b.end = (orig => function (...x) { bEnded = true; return orig.apply(this, x); })(b.end);
  let done = null;
  pipeBoth(a, b, { restA: Buffer.from('hi'), endedA: true, idleMs: 30, onDone: c => { done = c; } });
  assert.ok(bEnded, 'b is ended at once when a had already ended');
  assert.equal(b.written().toString(), 'hi');
  await new Promise(res => setTimeout(res, 60));
  assert.ok(done, 'an idle flow is closed');
  assert.ok(a.destroyed && b.destroyed);
});

test('plan device keys: hex round-trip, and a mismatched pair is refused', () => {
  const kp = newKeyPairHex();
  assert.ok(keyPairFromHex(kp).publicKey.equals(Buffer.from(kp.publicKey, 'hex')));
  assert.throws(() => keyPairFromHex({ ...kp, publicKey: '00'.repeat(32) }), /does not match/);
  assert.throws(() => keyPairFromHex({ publicKey: 'x', secretKey: 'y' }), /Malformed/);
});
