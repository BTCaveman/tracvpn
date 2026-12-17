// Everything mode on a busy computer (Mac run 2, 12-17: the owner's P2P apps moved into the tunnel at once, 256
// associations and 8.5 MB in 5 s; DNS and TCP queued behind them while the exit still answered pings).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DelayShaper } from '../src/shaper.mjs';
import { LinkWatch } from '../src/linkwatch.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));

test('shaper: grows while the round trip stays at its baseline, cuts at once when a queue builds, halves on no answer', () => {
  let t = 0;
  const s = new DelayShaper({ now: () => t, startRate: 100_000, minRate: 10_000 });
  for (const r of [20, 21]) { for (let i = 0; i < 100; i++) { t += 1; s.take(1200); } t += 1; s.sample(r); }
  assert.ok(s.rate > 200_000, `fast growth while clear and busy (${s.rate})`);
  const before = s.rate;
  s.sample(20 + 80);                      // 80 ms of queue
  assert.equal(s.rate, Math.floor(before * 0.75));
  s.sample(20 + 500);                     // a long queue: halve
  assert.equal(s.rate, Math.floor(Math.floor(before * 0.75) * 0.5));
  const r = s.rate;
  s.sample(null);
  assert.equal(s.rate, Math.floor(r * 0.5));
  for (let i = 0; i < 50; i++) s.sample(null);
  assert.equal(s.rate, 10_000, 'never below the floor');
  const slow = s.rate;
  for (let i = 0; i < 100; i++) { t += 1; s.take(1200); }
  t += 1; s.sample(22);
  assert.equal(s.rate, slow + 32 * 1024, 'after congestion it grows by a fixed step, not by half');
});

test('shaper: an unused allowance does not grow; a late probe slows down before its answer arrives', () => {
  let t = 0;
  const s = new DelayShaper({ now: () => t, startRate: 100_000 });
  s.sample(20); t += 250; s.sample(20);
  assert.equal(s.rate, 100_000, 'idle: no growth');
  for (let i = 0; i < 5; i++) { t += 5; s.take(1200); } // a little traffic, far below the allowance
  t += 250; s.sample(20);
  assert.equal(s.rate, 100_000, 'mostly idle: still no growth');
  for (let i = 0; i < 200; i++) { t += 1; s.take(1200); }
  t += 1; s.sample(20);
  assert.equal(s.rate, 150_000, 'held back while the path is clear: grow');
  s.waiting(40);
  assert.equal(s.rate, 150_000, 'a probe waiting 40 ms on a 20 ms path is fine');
  t += 300; s.waiting(120);
  assert.equal(s.rate, 112_500, 'waiting 100 ms over the baseline: cut now');
  t += 50; s.waiting(170);
  assert.equal(s.rate, 112_500, 'at most one cut per 200 ms');
  t += 250; s.waiting(400);
  assert.equal(s.rate, 56_250, 'a long wait halves');
});

test('shaper: the token bucket lets about `rate` bytes a second through, in small bursts', () => {
  let t = 0;
  const s = new DelayShaper({ now: () => t, startRate: 200_000 });
  let passed = 0;
  for (let ms = 0; ms < 1000; ms += 5) { t = ms; for (let i = 0; i < 10; i++) if (s.take(1200)) passed += 1200; }
  assert.ok(passed > 150_000 && passed < 260_000, `${passed} bytes in one second at 200 kB/s`);
  assert.ok(s.stats.shaped > 0);
});

test('LinkWatch: a link that fails again soon after coming back waits longer before it counts as back', async () => {
  let answer = true;
  const events = [];
  const until = async (f, ms = 3_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await wait(5); return f(); };
  const w = new LinkWatch({ probe: async () => answer, intervalMs: 10, probeTimeoutMs: 50, failAfter: 2, retryMs: 50, flapMs: 10_000, maxHoldMs: 2_000 });
  w.on('lost', () => events.push(['lost', Date.now()]));
  w.on('back', () => events.push(['back', Date.now()]));
  w.start();
  answer = false; assert.ok(await until(() => events.length === 1));
  answer = true; assert.ok(await until(() => events.length === 2));
  assert.equal(w.hold, 0, 'the first loss: no hold');
  answer = false; assert.ok(await until(() => events.length === 3));
  assert.equal(w.hold, 150, 'lost again soon after coming back: hold 3x retryMs');
  answer = true;
  await wait(80);
  assert.equal(events.length, 3, 'answers within the hold do not count');
  assert.ok(await until(() => events.length === 4));
  assert.ok(events[3][1] - events[2][1] >= 150, 'back only after the hold');
  answer = false; assert.ok(await until(() => events.length === 5));
  assert.equal(w.hold, 300, 'and it doubles');
  w.stop();
});
