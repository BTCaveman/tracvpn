import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import api from 'trac-crypto-api';
import { units, tnk, parseUnits } from '../src/units.mjs';
import { feeUnits, feeRecipientFor, FEE_RECIPIENTS } from '../src/fee.mjs';
import { PLANS, quote, quoteText, windowOf, MAX_DEVICES } from '../src/plans.mjs';
import { encodeMetadata, decodeMetadata, buildPlanLock, verifyLock, secretMatches, sha256Hex } from '../src/subscription.mjs';

const dev = () => randomBytes(32).toString('hex');
const OP = 'testtrac1operator';     // only the prefix matters to these pure checks
const CLIENT = 'testtrac1client';
const FEE_TO = 'testtrac1platformfee';
const recipients = { testtrac: FEE_TO, trac: null };
const prices = { day: '1.5', month: '20' };

test('units round-trip and reject non-amounts', () => {
  assert.equal(units('1.5'), 1_500_000_000_000_000_000n);
  assert.equal(tnk(30_000_000_000_000_000n), '0.03');
  assert.equal(tnk(units('20')), '20');
  for (const bad of ['', '-1', '1e3', '0.0000000000000000001', 1.5]) assert.throws(() => units(bad));
  assert.equal(parseUnits('12'), 12n);
  assert.equal(parseUnits('-1'), null);
});

test('plan lengths: day is 480 epochs, month is 14,400 (3-minute epochs)', () => {
  assert.equal(PLANS.day.epochs, 480);
  assert.equal(PLANS.month.epochs, 14_400);
  const w = windowOf('day', 1000n);
  assert.deepEqual(w, { start: 1000n, end: 1480n, cutoff: 1483n, refundEpoch: 1020n });
});

test('quotes match the Phase 0 table: lock pays 0.03 TNK, claim is free, 5% platform fee', () => {
  assert.deepEqual(quoteText(quote('day', '1.5')), { plan: 'day', am: '1.5', fa: '0.075', networkFee: '0.03', outlay: '1.605', operatorNet: '1.5', platform: '0.075' });
  assert.deepEqual(quoteText(quote('month', '20')), { plan: 'month', am: '20', fa: '1', networkFee: '0.03', outlay: '21.03', operatorNet: '20', platform: '1' });
  assert.equal(quote('day', '1.5', { feeEnabled: false }).fa, 0n);
  assert.equal(feeUnits(1n), 1n);   // floor of 1 base unit
  assert.equal(feeUnits(0n), 0n);
  assert.throws(() => quote('week', '1'), /Unknown plan/);
  assert.throws(() => quote('day', '0'), /above zero/);
});

test('fee recipients: one key, its trac1 address on mainnet and testtrac1 on testnet', () => {
  assert.equal(FEE_RECIPIENTS.trac, 'trac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gs5h25m7');
  assert.equal(FEE_RECIPIENTS.testtrac, 'testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt');
  const m = api.address.decodeSafe(FEE_RECIPIENTS.trac);
  const t = api.address.decodeSafe(FEE_RECIPIENTS.testtrac);
  assert.ok(m && t && Buffer.compare(m, t) === 0, 'same public key on both networks');
  assert.equal(feeRecipientFor('trac1anyone'), FEE_RECIPIENTS.trac);
  assert.equal(feeRecipientFor(CLIENT), FEE_RECIPIENTS.testtrac);
  assert.equal(feeRecipientFor('other1x'), null);
  assert.equal(feeRecipientFor(CLIENT, recipients), FEE_TO);
});

test('metadata round-trips and canonicalizes device keys', () => {
  const d = [dev(), dev()];
  const hex = encodeMetadata({ plan: 'month', start: 77n, devices: d.map(k => k.toUpperCase()) }).toString('hex');
  assert.deepEqual(decodeMetadata(hex), { plan: 'month', start: 77n, devices: [...d].sort() });
});

test('metadata rejects stretched plans, foreign tags, extra fields, bad devices', () => {
  const enc = obj => Buffer.from(JSON.stringify(obj)).toString('hex');
  const d = [dev()];
  const good = { t: 'tracvpn/1', plan: 'day', s: '5', p: 480, d };
  assert.ok(decodeMetadata(enc(good)));
  assert.equal(decodeMetadata(enc({ ...good, p: 14_400 })), null);         // day lock claiming a month
  assert.equal(decodeMetadata(enc({ ...good, t: 'gig/1' })), null);
  assert.equal(decodeMetadata(enc({ ...good, x: 1 })), null);
  assert.equal(decodeMetadata(enc({ ...good, s: -5 })), null);
  assert.equal(decodeMetadata(enc({ ...good, d: [] })), null);
  assert.equal(decodeMetadata(enc({ ...good, d: [d[0], d[0]] })), null);
  const two = [dev(), dev()].sort();
  assert.equal(decodeMetadata(enc({ ...good, d: [two[1], two[0]] })), null); // not canonical order
  assert.equal(decodeMetadata(enc({ ...good, d: [d[0].toUpperCase()] })), null);
  assert.throws(() => encodeMetadata({ plan: 'day', start: 1n, devices: Array.from({ length: MAX_DEVICES + 1 }, dev) }), /1 to 3/);
  assert.equal(decodeMetadata('zz'), null);
  assert.equal(decodeMetadata(''), null);
});

// An escrow as the RPC would report it for a lock built by buildPlanLock.
function escrowFor(built, { status = 'PENDING', ...over } = {}) {
  const { lock } = built;
  return {
    lockId: 'ab'.repeat(32), status, lockerAddress: CLIENT,
    claimRecipientAddress: lock.claimAddress, refundRecipientAddress: CLIENT,
    amount: lock.amount.toString(), additionalFeeAmount: lock.fee.toString(), additionalFeeRecipientAddress: lock.feeRecipient,
    hashLock: lock.hashLock, refundEpoch: lock.refundEpoch.toString(), metadata: lock.metadata.toString('hex'), preimage: null,
    ...over,
  };
}

test('verifyLock accepts a correct plan lock and returns its window and devices', () => {
  const devices = [dev()];
  const built = buildPlanLock({ plan: 'day', price: '1.5', operator: OP, client: CLIENT, devices, currentEpoch: 1000n, recipients });
  assert.equal(built.lock.fee, units('0.075'));
  assert.equal(built.lock.feeRecipient, FEE_TO);
  assert.equal(built.lock.refundEpoch, 1020n);
  assert.ok(secretMatches({ hashLock: built.lock.hashLock }, built.secret));
  assert.ok(!secretMatches({ hashLock: built.lock.hashLock }, dev()));
  const r = verifyLock(escrowFor(built), { mode: 'activate', operator: OP, prices, currentEpoch: 1001n, recipients });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.devices, devices);
  assert.equal(r.window.cutoff, 1483n);
});

test('verifyLock refuses wrong payee, underpayment, missing or short fee, unsold plans', () => {
  const built = buildPlanLock({ plan: 'day', price: '1.5', operator: OP, client: CLIENT, devices: [dev()], currentEpoch: 1000n, recipients });
  const ctx = { mode: 'activate', operator: OP, prices, currentEpoch: 1000n, recipients };
  const problems = over => verifyLock(escrowFor(built, over), ctx).problems.join(' | ');
  assert.match(problems({ claimRecipientAddress: 'testtrac1someoneelse' }), /does not pay this operator/);
  assert.match(problems({ amount: units('1.4').toString() }), /less than the day price/);
  assert.match(problems({ additionalFeeAmount: '0', additionalFeeRecipientAddress: null }), /platform fee recipient/);
  assert.match(problems({ additionalFeeAmount: units('0.07').toString() }), /fee is short/);
  assert.match(problems({ lockerAddress: 'trac1mainnetclient' }), /another network/);
  assert.match(verifyLock(escrowFor(built), { ...ctx, prices: { month: '20' } }).problems[0], /does not sell the day plan/);
  // With no fee recipient configured, a fee-free lock is fine.
  const free = buildPlanLock({ plan: 'day', price: '1.5', operator: OP, client: CLIENT, devices: [dev()], currentEpoch: 1000n, recipients: { testtrac: null } });
  assert.equal(free.lock.fee, 0n);
  assert.ok(verifyLock(escrowFor(free), { ...ctx, recipients: { testtrac: null } }).ok);
});

test('verifyLock enforces timing: future starts, claim margin, end of plan', () => {
  const at = start => buildPlanLock({ plan: 'day', price: '1.5', operator: OP, client: CLIENT, devices: [dev()], currentEpoch: start, recipients });
  const ctx = now => ({ mode: 'activate', operator: OP, prices, currentEpoch: now, recipients });
  assert.ok(verifyLock(escrowFor(at(1001n)), ctx(1000n)).ok);                         // one epoch of skew is allowed
  assert.match(verifyLock(escrowFor(at(1002n)), ctx(1000n)).problems.join(), /starts in the future/);
  assert.ok(verifyLock(escrowFor(at(1000n)), ctx(1018n)).ok);                         // re 1020, 2 epochs left
  assert.match(verifyLock(escrowFor(at(1000n)), ctx(1019n)).problems.join(), /Too little time left to claim/);
  // Admitting an already-claimed plan: valid until end + grace, claim margin irrelevant.
  const claimed = escrowFor(at(1000n), { status: 'CLAIMED' });
  const admit = now => verifyLock(claimed, { ...ctx(now), mode: 'admit' });
  assert.ok(admit(1400n).ok);
  assert.ok(admit(1482n).ok);
  assert.match(admit(1483n).problems.join(), /has ended/);
  assert.match(verifyLock(claimed, ctx(1001n)).problems.join(), /CLAIMED, not PENDING/);
  assert.match(verifyLock(escrowFor(at(1000n)), { ...ctx(1001n), mode: 'admit' }).problems.join(), /PENDING, not CLAIMED/);
  assert.throws(() => verifyLock(claimed, { ...ctx(1n), mode: 'x' }), /mode must be/);
});

test('sha256Hex matches MSB hash lock convention', () => {
  assert.equal(sha256Hex('00'.repeat(32)), '66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925');
});
