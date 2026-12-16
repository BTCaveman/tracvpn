// trac-kit 1.0.0 test/price-spend.test.mjs sha256:02a3a619a6f3bf27 (shared code: edit it in trac-kit, then run its sync.mjs)
// Dollar prices from Gator and agent spending limits (shared code; this test is copied into each app that uses it).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsdPrice, usdToTnk, unitsToUsd, usdLabel } from '../src/price.mjs';
import { SpendLedger, spendLimits, cleanAgent } from '../src/spend.mjs';

const TNK = 10n ** 18n;
const temp = t => { const d = mkdtempSync(join(tmpdir(), 'kit-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

/** A stand-in Gator: answers /proof with the HMAC of `proofToken` and the price route with `price`. */
async function fakeGator(t, { token = 'tok', proofToken = token, price = {} } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push({ path: url.pathname, auth: req.headers.authorization ?? null });
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/proof') {
      const proof = createHmac('sha256', proofToken).update(['intercom-gator/server-proof/v1', url.searchParams.get('kind'), String(server.address().port), url.searchParams.get('nonce')].join('\n')).digest('hex');
      return res.end(JSON.stringify({ proof }));
    }
    if (url.pathname === '/api/v1/assets/TNK/price') {
      if (req.headers.authorization !== 'Bearer ' + token) { res.statusCode = 401; return res.end('{"error":"not signed in"}'); }
      return res.end(JSON.stringify({ id: 'trac:native', symbol: 'TNK', price: 0.1, trust: 'green', at: Date.now(), ...price }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const dir = temp(t);
  writeFileSync(join(dir, 'api-token'), token);
  writeFileSync(join(dir, 'daemon.json'), JSON.stringify({ port: server.address().port }));
  return { dir, seen };
}

test('a fresh green Gator price is used; red, stale, testnet and no Gator are not', async t => {
  const g = await fakeGator(t);
  const p = await new UsdPrice({ network: 'mainnet', dir: g.dir }).get();
  assert.equal(p.ok, true);
  assert.equal(p.usd, 0.1);

  const red = await new UsdPrice({ network: 'mainnet', dir: (await fakeGator(t, { price: { trust: 'red' } })).dir }).get();
  assert.equal(red.ok, false);
  assert.match(red.reason, /not confirmed/);
  const stale = await new UsdPrice({ network: 'mainnet', dir: (await fakeGator(t, { price: { at: Date.now() - 3600_000 } })).dir }).get();
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /stale/);
  assert.equal((await new UsdPrice({ network: 'testnet', dir: g.dir }).get()).ok, false);
  assert.match((await new UsdPrice({ network: 'mainnet', dir: temp(t) }).get()).reason, /not installed/);
  assert.match((await new UsdPrice({ network: 'mainnet', dir: g.dir, enabled: false }).get()).reason, /off/);
});

test('the Gator token is never sent to a listener that cannot prove it holds it', async t => {
  const g = await fakeGator(t, { token: 'real', proofToken: 'impostor' });
  const p = await new UsdPrice({ network: 'mainnet', dir: g.dir }).get();
  assert.equal(p.ok, false);
  assert.match(p.reason, /not your Gator/);
  assert.ok(g.seen.every(r => r.auth === null), 'no request carried the token');
});

test('prices are cached for a minute', async t => {
  const g = await fakeGator(t);
  let now = 1_000_000;
  const price = new UsdPrice({ network: 'mainnet', dir: g.dir, now: () => now, maxAgeMs: Infinity });
  await price.get(); await price.get();
  assert.equal(g.seen.filter(r => r.path.endsWith('/price')).length, 1);
  now += 61_000;
  await price.get();
  assert.equal(g.seen.filter(r => r.path.endsWith('/price')).length, 2);
});

test('dollar conversions round to the cent and up to 0.01 TNK', () => {
  const price = { ok: true, usd: 0.0942 };
  assert.equal(usdToTnk('5', price), '53.08'); // 53.0785… rounded up: the seller never gets less than asked
  assert.equal(usdToTnk('0.94', price), '9.98');
  assert.equal(unitsToUsd(10n * TNK, price), '0.94');
  assert.equal(usdLabel(1n, price), '<$0.01');
  assert.equal(unitsToUsd(10n * TNK, { ok: false, usd: 0.0942 }), null, 'an unconfirmed price is never shown');
  assert.throws(() => usdToTnk('5', { ok: false, reason: 'red' }), /No confirmed dollar price/);
  assert.throws(() => usdToTnk('5e3', price), /not an amount/);
});

test('agent spending limits: daily, weekly, per agent and in dollars', async t => {
  const dir = temp(t);
  let now = Date.UTC(2026, 11, 1);
  let limits = spendLimits({ dailyTnk: '10', weeklyTnk: '15', agents: { 'claude-code': { dailyTnk: '4' } } }, 'mainnet');
  const ledger = new SpendLedger({ file: join(dir, 'spend.json'), limits: () => limits, now: () => now, price: async () => ({ ok: true, usd: 0.5 }) });
  const send = amount => ledger.run({ agent: 'claude-code', amountTnk: amount, kind: 'tip' }, async () => 'sent');
  assert.equal(await send('3'), 'sent');
  await assert.rejects(send('2'), /claude-code's limit is 4 TNK a day/);
  assert.equal(await ledger.run({ agent: 'cli', amountTnk: '6', kind: 'tip' }, async () => 'ok'), 'ok');
  await assert.rejects(ledger.run({ agent: 'cli', amountTnk: '2', kind: 'tip' }, async () => 'ok'), /agents' limit is 10 TNK a day/);
  now += 25 * 3600_000; // a day later the daily limit is free again, the weekly one is not
  assert.equal(await ledger.run({ agent: 'cli', amountTnk: '5', kind: 'tip' }, async () => 'ok'), 'ok');
  await assert.rejects(ledger.run({ agent: 'cli', amountTnk: '2', kind: 'tip' }, async () => 'ok'), /15 TNK a week/);
  const s = await ledger.summary('cli');
  assert.equal(s.all.spent7dTnk, '14');
  assert.equal(s.all.spent7dUsd, '7.00');

  // A failed send is not counted.
  await assert.rejects(ledger.run({ agent: 'x', amountTnk: '1', kind: 'tip' }, async () => { throw new Error('boom'); }), /boom/);
  assert.equal((await ledger.summary()).all.spent7dTnk, '14');

  // A dollar limit with no confirmed price blocks rather than guesses.
  limits = spendLimits({ dailyTnk: null, weeklyTnk: null, dailyUsd: '100' }, 'mainnet');
  const blind = new SpendLedger({ file: join(dir, 'spend2.json'), limits: () => limits, price: async () => ({ ok: false, reason: 'Gator is not running.' }) });
  await assert.rejects(blind.run({ agent: 'a', amountTnk: '1', kind: 'tip' }, async () => 'ok'), /no confirmed dollar price.*Gator is not running/);
});

test('limits run one at a time, so two agents cannot overspend together', async t => {
  const dir = temp(t);
  const ledger = new SpendLedger({ file: join(dir, 'spend.json'), limits: () => spendLimits({ dailyTnk: '5' }, 'mainnet') });
  const slow = () => new Promise(r => setTimeout(() => r('ok'), 20));
  const results = await Promise.allSettled([1, 2].map(i => ledger.run({ agent: 'a' + i, amountTnk: '3', kind: 'tip' }, slow)));
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
});

test('defaults: mainnet is capped, testnet is not; bad names fall back to "agent"', () => {
  assert.equal(spendLimits({}, 'mainnet').dailyTnk, '10');
  assert.equal(spendLimits({}, 'testnet').dailyTnk, null);
  assert.equal(spendLimits({ dailyTnk: 'lots' }, 'mainnet').dailyTnk, '10');
  assert.equal(cleanAgent('claude-code'), 'claude-code');
  assert.equal(cleanAgent('<script>'), 'agent');
});
