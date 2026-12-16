import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import DHT from 'hyperdht';
import api from 'trac-crypto-api';
import { units, tnk, parseUnits } from '../src/units.mjs';
import { feeUnits, feeRecipientFor, FEE_RECIPIENTS, isAddress } from '../src/fee.mjs';
import { PLANS, quote, quoteText, trancheWindow, trancheShare, trancheEpochs, MAX_DEVICES, epochsToText } from '../src/plans.mjs';
import { encodeMetadata, decodeMetadata, buildPlanLocks, verifyLock, secretMatches, sha256Hex, acceptQuote, deviceCommitment, devicesMatch } from '../src/subscription.mjs';
import { signQuote, verifyQuote } from '../src/quote.mjs';

const dev = () => randomBytes(32).toString('hex');
const OP = 'testtrac1operator';     // only the prefix matters to these pure checks
const CLIENT = 'testtrac1client';
const FEE_TO = FEE_RECIPIENTS.testtrac;
const exitKp = DHT.keyPair();
const keys = [exitKp.publicKey];

/** A signed quote as an exit would send it. */
function signed(plan, price, over = {}, kp = exitKp) {
  const pl = PLANS[plan];
  const terms = { net: 'testtrac', ca: OP, plan, price: units(price).toString(), bps: 500, fr: FEE_TO, n: pl.tranches, p: pl.epochs / pl.tranches, exp: '1010', ...over };
  return { ...terms, sig: signQuote(terms, kp.secretKey) };
}

// An escrow as the RPC would report it for one tranche lock.
function escrowFor(lock, { status = 'PENDING', ...over } = {}) {
  return {
    lockId: 'ab'.repeat(32), status, lockerAddress: CLIENT,
    claimRecipientAddress: lock.claimAddress, refundRecipientAddress: CLIENT,
    amount: lock.amount.toString(), additionalFeeAmount: lock.fee.toString(), additionalFeeRecipientAddress: lock.feeRecipient,
    hashLock: lock.hashLock, refundEpoch: lock.refundEpoch.toString(), metadata: lock.metadata.toString('hex'), preimage: null,
    ...over,
  };
}

const buildAt = (plan, price, start, devices = [dev()], over = {}) => buildPlanLocks({ quote: { ...acceptQuote(signed(plan, price, over), { plan, client: CLIENT }) }, client: CLIENT, devices, currentEpoch: start });

test('units round-trip and reject non-amounts', () => {
  assert.equal(units('1.5'), 1_500_000_000_000_000_000n);
  assert.equal(tnk(30_000_000_000_000_000n), '0.03');
  assert.equal(tnk(units('20')), '20');
  for (const bad of ['', '-1', '1e3', '0.0000000000000000001', 1.5]) assert.throws(() => units(bad));
  assert.equal(parseUnits('12'), 12n);
  assert.equal(parseUnits('-1'), null);
});

test('plans: a day is one 480-epoch part, a month four parts of 3,600 epochs', () => {
  assert.deepEqual([PLANS.day.epochs, PLANS.day.tranches, trancheEpochs('day')], [480, 1, 480]);
  assert.deepEqual([PLANS.month.epochs, PLANS.month.tranches, trancheEpochs('month')], [14_400, 4, 3600]);
  assert.deepEqual(trancheWindow(1000n, 480, 0), { start: 1000n, end: 1480n, cutoff: 1483n, refundEpoch: 1020n });
  // Later parts: start where the previous one ends, and may be activated up to ~1 day after they start.
  assert.deepEqual(trancheWindow(1000n, 3600, 1), { start: 4600n, end: 8200n, cutoff: 8203n, refundEpoch: 5080n });
  assert.equal(epochsToText(480), '1 d');
  assert.equal(epochsToText(312), '15 h 36 m');
});

test('quotes: each lock pays 0.03 TNK, and the legacy 5% of its share when an exit charges it; claims are free', () => {
  assert.equal(quote('day', '1.5').fa, 0n, 'this release charges no platform fee');
  const legacy = { bps: 500n };
  const day = quoteText(quote('day', '1.5', legacy));
  assert.deepEqual([day.am, day.fa, day.networkFee, day.outlay], ['1.5', '0.075', '0.03', '1.605']);
  const month = quoteText(quote('month', '20', legacy));
  assert.deepEqual([month.am, month.fa, month.networkFee, month.outlay], ['20', '1', '0.12', '21.12']);
  assert.deepEqual(month.tranches.map(t => t.am), ['5', '5', '5', '5']);
  assert.deepEqual([0, 1, 2, 3].map(k => trancheShare(10n, 4, k)), [2n, 2n, 2n, 4n]); // remainder on the last part
  assert.equal(quote('day', '1.5', { feeEnabled: false }).fa, 0n);
  assert.equal(feeUnits(1n, 500n), 1n);
  assert.equal(feeUnits(1n), 0n);
  assert.equal(feeUnits(0n), 0n);
  assert.throws(() => quote('week', '1'), /Unknown plan/);
  assert.throws(() => quote('day', '0'), /above zero/);
});

test('fee recipients: one key, its trac1 address on mainnet and testtrac1 on testnet; addresses are checksummed', () => {
  assert.equal(FEE_RECIPIENTS.trac, 'trac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gs5h25m7');
  assert.equal(FEE_RECIPIENTS.testtrac, 'testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt');
  const m = api.address.decodeSafe(FEE_RECIPIENTS.trac);
  const t = api.address.decodeSafe(FEE_RECIPIENTS.testtrac);
  assert.ok(m && t && Buffer.compare(m, t) === 0, 'same public key on both networks');
  assert.equal(feeRecipientFor('trac1anyone'), FEE_RECIPIENTS.trac);
  assert.equal(feeRecipientFor(CLIENT), FEE_RECIPIENTS.testtrac);
  assert.equal(feeRecipientFor('other1x'), null);
  assert.ok(isAddress(FEE_RECIPIENTS.trac, 'trac'));
  assert.ok(!isAddress(FEE_RECIPIENTS.trac, 'testtrac'));
  assert.ok(!isAddress(FEE_RECIPIENTS.trac.slice(0, -1) + '8')); // checksum
  assert.ok(!isAddress('trac1short'));
});

test('signed quotes bind every term and only verify under the exit key', () => {
  const q = signed('day', '1.5');
  const { sig, ...terms } = q;
  assert.ok(verifyQuote(terms, sig, keys));
  for (const [k, v] of Object.entries({ net: 'trac', ca: 'testtrac1other', plan: 'month', price: '1', bps: 0, fr: null, n: 2, p: 1, exp: '9999' })) {
    assert.ok(!verifyQuote({ ...terms, [k]: v }, sig, keys), `changing ${k} must break the signature`);
  }
  assert.ok(!verifyQuote(terms, sig, [DHT.keyPair().publicKey]));
  assert.ok(!verifyQuote(terms, 'zz', keys));
});

test('metadata round-trips, stays under 1 KiB, and refuses anything else', () => {
  const b = buildAt('month', '20', 1000n);
  for (const t of b.tranches) {
    assert.ok(t.lock.metadata.length < 1024);
    const m = decodeMetadata(t.lock.metadata.toString('hex'));
    assert.deepEqual([m.plan, m.start, m.k, m.n, m.p, m.dc], ['month', 1000n, t.k, 4, 3600, b.dc]);
    assert.ok(!t.lock.metadata.toString().includes(b.devices[0]), 'device keys are not on chain');
  }
  const enc = obj => Buffer.from(JSON.stringify(obj)).toString('hex');
  const good = JSON.parse(b.tranches[0].lock.metadata.toString());
  assert.ok(decodeMetadata(enc(good)));
  assert.equal(decodeMetadata(enc({ ...good, x: 1 })), null);
  assert.equal(decodeMetadata(enc({ ...good, v: 1 })), null);
  assert.equal(decodeMetadata(enc({ ...good, k: 4 })), null);
  assert.equal(decodeMetadata(enc({ ...good, s: -5 })), null);
  assert.equal(decodeMetadata(enc({ ...good, price: '0' })), null);
  assert.equal(decodeMetadata(enc({ ...good, dc: 'zz' })), null);
  assert.equal(decodeMetadata('zz'), null);
  assert.equal(decodeMetadata(''), null);
});

test('device commitment: members prove it with the salt; others, or a wrong salt, cannot', () => {
  const a = dev(), b = dev(), salt = dev();
  const dc = deviceCommitment(salt, [a, b]);
  assert.equal(dc, deviceCommitment(salt, [b, a.toUpperCase()])); // canonical
  assert.ok(devicesMatch(dc, { devices: [a, b], salt }, a));
  assert.ok(!devicesMatch(dc, { devices: [a, b], salt }, dev()));
  assert.ok(!devicesMatch(dc, { devices: [a, b], salt: dev() }, a));
  assert.ok(!devicesMatch(dc, { devices: [a], salt }, a));
  assert.ok(!devicesMatch(dc, null, a));
  assert.throws(() => deviceCommitment(salt, Array.from({ length: MAX_DEVICES + 1 }, dev)), /1 to 3/);
});

test('the client buys standard plans with no fee, or the published legacy fee from older exits', () => {
  const ok = acceptQuote(signed('month', '20', { bps: 0, fr: null }), { plan: 'month', client: CLIENT });
  assert.equal(ok.priceUnits, units('20'));
  assert.ok(acceptQuote(signed('month', '20'), { plan: 'month', client: CLIENT }), 'a 0.3 exit\'s 5% to the published recipient');
  assert.throws(() => acceptQuote(signed('month', '20', { bps: 900 }), { plan: 'month', client: CLIENT }), /standard platform fee/);
  assert.throws(() => acceptQuote(signed('month', '20', { bps: 0, fr: FEE_TO }), { plan: 'month', client: CLIENT }), /standard platform fee/);
  assert.throws(() => acceptQuote(signed('month', '20', { fr: 'testtrac1someoneelse' }), { plan: 'month', client: CLIENT }), /standard platform fee/);
  assert.throws(() => acceptQuote(signed('month', '20', { p: 100 }), { plan: 'month', client: CLIENT }), /standard length/);
  assert.throws(() => acceptQuote(signed('day', '1.5', { ca: 'trac1op', net: 'trac' }), { plan: 'day', client: CLIENT }), /another Trac network|standard platform fee/);
  assert.throws(() => acceptQuote(undefined, { plan: 'day', client: CLIENT }), /does not sell/);
});

test('verifyLock accepts a correct tranche and checks it against its signed quote, not current prices', () => {
  const devices = [dev()];
  const b = buildAt('day', '1.5', 1000n, devices);
  const [t] = b.tranches;
  assert.equal(t.lock.fee, units('0.075'));
  assert.equal(t.lock.refundEpoch, 1020n);
  assert.ok(secretMatches({ hashLock: t.lock.hashLock }, t.secret));
  assert.ok(!secretMatches({ hashLock: t.lock.hashLock }, dev()));
  const r = verifyLock(escrowFor(t.lock), { mode: 'activate', quoteKeys: keys, currentEpoch: 1001n });
  assert.deepEqual(r.problems, []);
  assert.equal(r.window.cutoff, 1483n);
  assert.equal(r.dc, b.dc);
  // H1: there is no "current price" input at all. Another exit of the operator that knows the first exit's key
  // honours it; an exit with an unrelated key does not.
  const other = DHT.keyPair();
  assert.ok(verifyLock(escrowFor(t.lock, { status: 'CLAIMED' }), { mode: 'admit', quoteKeys: [other.publicKey, exitKp.publicKey], currentEpoch: 1400n }).ok);
  assert.match(verifyLock(escrowFor(t.lock, { status: 'CLAIMED' }), { mode: 'admit', quoteKeys: [other.publicKey], currentEpoch: 1400n }).problems[0], /quote from this operator/);
});

test('verifyLock refuses underpayment, short or missing fee, forged quotes, late purchases', () => {
  const { lock } = buildAt('day', '1.5', 1000n).tranches[0];
  const ctx = { mode: 'activate', quoteKeys: keys, currentEpoch: 1000n };
  const problems = over => verifyLock(escrowFor(lock, over), ctx).problems.join(' | ');
  assert.match(problems({ amount: units('1.4').toString() }), /less than the quoted price/);
  assert.match(problems({ additionalFeeAmount: units('0.07').toString() }), /fee is short/);
  assert.match(problems({ additionalFeeRecipientAddress: null, additionalFeeAmount: '0' }), /quote from this operator/); // fr is signed
  assert.match(problems({ claimRecipientAddress: 'testtrac1someoneelse' }), /quote from this operator/);
  assert.match(problems({ lockerAddress: 'trac1mainnetclient' }), /another network/);
  // A client cannot make up its own cheaper quote.
  const forged = buildPlanLocks({ quote: { ...acceptQuote(signed('day', '0.6', {}, DHT.keyPair()), { plan: 'day', client: CLIENT }) }, client: CLIENT, devices: [dev()], currentEpoch: 1000n });
  assert.match(verifyLock(escrowFor(forged.tranches[0].lock), ctx).problems[0], /quote from this operator/);
  // A quote is good only until its expiry epoch.
  assert.throws(() => buildAt('day', '1.5', 1011n), /quote has expired/);
});

test('verifyLock timing: start skew, claim margin, a stretched claim window (L3), per-part end', () => {
  const at = (start, over) => buildAt('day', '1.5', start, [dev()], over).tranches[0].lock;
  const ctx = now => ({ mode: 'activate', quoteKeys: keys, currentEpoch: now });
  assert.ok(verifyLock(escrowFor(at(1001n)), ctx(1000n)).ok);
  assert.match(verifyLock(escrowFor(at(1002n)), ctx(1000n)).problems.join(), /starts in the future/);
  assert.ok(verifyLock(escrowFor(at(1000n)), ctx(1018n)).ok);
  assert.match(verifyLock(escrowFor(at(1000n)), ctx(1019n)).problems.join(), /Too little time left to claim/);
  // MSB signs re, but a non-standard client could set it far ahead; the exit refuses to claim such a lock.
  const lock = at(1000n);
  assert.match(verifyLock(escrowFor(lock, { refundEpoch: '1400' }), ctx(1300n)).problems.join(), /claim window is longer/);
  const claimed = escrowFor(lock, { status: 'CLAIMED' });
  const admit = now => verifyLock(claimed, { ...ctx(now), mode: 'admit' });
  assert.ok(admit(1482n).ok);
  assert.match(admit(1483n).problems.join(), /has ended/);
  assert.match(verifyLock(claimed, ctx(1001n)).problems.join(), /CLAIMED, not PENDING/);
  assert.throws(() => verifyLock(claimed, { ...ctx(1n), mode: 'x' }), /mode must be/);

  // Month: part 3 can be activated from (just before) its start until its own refund epoch.
  const m = buildAt('month', '20', 1000n);
  const t2 = m.tranches[2];
  assert.equal(t2.lock.refundEpoch, 1000n + 7200n + 480n);
  const w = verifyLock(escrowFor(t2.lock), ctx(8195n));
  assert.ok(w.ok, w.problems.join());
  assert.equal(w.k, 2);
  assert.equal(w.window.cutoff, 1000n + 3n * 3600n + 3n);
  assert.match(verifyLock(escrowFor(t2.lock), ctx(8679n)).problems.join(), /Too little time/);
  assert.equal(new Set(m.tranches.map(t => t.secret)).size, 4, 'every part has its own secret');
});

test('sha256Hex matches MSB hash lock convention', () => {
  assert.equal(sha256Hex('00'.repeat(32)), '66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925');
});
