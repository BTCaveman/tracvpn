// A subscription is one native Trac HTLC escrow. Its signed terms are the whole record:
//   ca = the operator's address (paid on claim)      am = the plan price       fa/fr = platform fee and recipient
//   ra = the client (refunded if never activated)     hl = SHA-256(client secret)
//   re = start + CLAIM_WINDOW_EPOCHS (the exit must claim before it)
//   md = { t, plan, s (start epoch), p (length in epochs), d (device public keys) }
// MSB signs md into the lock, so nobody can change the plan, window or devices after locking.
//
// Activation: the client connects to an exit with a listed device key and hands over { lockId, secret } on the
// control channel. The exit checks the escrow with verifyLock, claims it with the secret, and from then on admits
// those device keys until the window's cutoff. Any exit of the same operator can admit them later by reading the
// (now CLAIMED) escrow, because everything it needs is on chain.

import { createHash, randomBytes } from 'node:crypto';
import { PLANS, planById, windowOf, MAX_DEVICES, MIN_CLAIM_MARGIN_EPOCHS, MAX_START_SKEW_EPOCHS } from './plans.mjs';
import { feeUnits, feeRecipientFor, FEE_RECIPIENTS, prefixOf } from './fee.mjs';
import { units, parseUnits } from './units.mjs';

export const METADATA_TAG = 'tracvpn/1';
const HEX32 = /^[0-9a-f]{64}$/;
const EPOCH = /^\d{1,19}$/;
const MAX_METADATA_BYTES = 1024; // HTLC_METADATA_MAX_BYTE_LENGTH in trac-msb

export const sha256Hex = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

/** Metadata bytes for a plan lock. Throws on bad input. */
export function encodeMetadata({ plan, start, devices }) {
  const p = planById(plan);
  if (!EPOCH.test(String(start))) throw new Error('start must be an epoch number.');
  const d = normalizeDevices(devices);
  const bytes = Buffer.from(JSON.stringify({ t: METADATA_TAG, plan: p.id, s: String(start), p: p.epochs, d }));
  if (bytes.length > MAX_METADATA_BYTES) throw new Error('Lock metadata is too large.');
  return bytes;
}

/** Parsed metadata from the RPC's hex `metadata`, or null when it is not a valid plan record. */
export function decodeMetadata(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length > MAX_METADATA_BYTES * 2 || !/^([0-9a-f]{2})+$/.test(hex)) return null;
  let m;
  try { m = JSON.parse(Buffer.from(hex, 'hex').toString('utf8')); } catch { return null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const keys = Object.keys(m).sort().join(',');
  if (keys !== 'd,p,plan,s,t') return null;
  if (m.t !== METADATA_TAG || !Object.hasOwn(PLANS, m.plan) || !EPOCH.test(m.s)) return null;
  if (m.p !== PLANS[m.plan].epochs) return null; // a lock cannot stretch its plan
  let devices;
  try { devices = normalizeDevices(m.d); } catch { return null; }
  if (devices.join() !== m.d.join()) return null; // must already be canonical (lowercase, sorted, unique)
  return { plan: m.plan, start: BigInt(m.s), devices };
}

function normalizeDevices(devices) {
  if (!Array.isArray(devices) || devices.length < 1 || devices.length > MAX_DEVICES) throw new Error(`A plan needs 1 to ${MAX_DEVICES} device keys.`);
  const d = devices.map(k => String(k).toLowerCase());
  if (!d.every(k => HEX32.test(k))) throw new Error('Device keys must be 32-byte hex public keys.');
  const sorted = [...new Set(d)].sort();
  if (sorted.length !== d.length) throw new Error('Device keys must be unique.');
  return sorted;
}

/**
 * Client side: the terms of a plan lock, plus the secret to keep until activation.
 * `price` is the operator's listed price (TNK string); `currentEpoch` from /v1/current-epoch.
 */
export function buildPlanLock({ plan, price, operator, client, devices, currentEpoch, recipients = FEE_RECIPIENTS, secret = randomBytes(32).toString('hex') }) {
  if (prefixOf(operator) === null || prefixOf(operator) !== prefixOf(client)) throw new Error('Operator and client must be addresses on the same Trac network.');
  const amount = units(price);
  if (amount <= 0n) throw new Error('A plan price must be above zero.');
  const feeRecipient = feeRecipientFor(client, recipients);
  const fee = feeRecipient ? feeUnits(amount) : 0n;
  const start = BigInt(currentEpoch);
  const { refundEpoch } = windowOf(plan, start);
  return {
    secret,
    lock: {
      amount, fee, feeRecipient,
      claimAddress: operator, hashLock: sha256Hex(secret), refundEpoch,
      metadata: encodeMetadata({ plan, start, devices }),
    },
  };
}

/**
 * Exit side: is this escrow a valid plan for us, now? Pure: give it the RPC's `htlc` object.
 *   mode 'activate' — a PENDING lock about to be claimed (needs claim time left)
 *   mode 'admit'    — a lock we (or another exit of ours) already CLAIMED
 * Returns { ok, problems, plan, devices, window }.
 */
export function verifyLock(escrow, { mode, operator, prices, currentEpoch, recipients = FEE_RECIPIENTS }) {
  const problems = [];
  const fail = msg => { problems.push(msg); return { ok: false, problems }; };
  if (!escrow || typeof escrow !== 'object') return fail('No such escrow.');
  if (mode !== 'activate' && mode !== 'admit') throw new Error('mode must be "activate" or "admit".');
  const now = BigInt(currentEpoch);

  const wantStatus = mode === 'activate' ? 'PENDING' : 'CLAIMED';
  if (escrow.status !== wantStatus) return fail(`The escrow is ${escrow.status ?? 'unknown'}, not ${wantStatus}.`);
  if (escrow.claimRecipientAddress !== operator) return fail('The escrow does not pay this operator.');
  if (prefixOf(escrow.lockerAddress) !== prefixOf(operator)) return fail('The escrow is on another network.');

  const meta = decodeMetadata(escrow.metadata);
  if (!meta) return fail('The escrow is not a plan lock.');

  const price = prices?.[meta.plan];
  if (typeof price !== 'string') return fail(`This operator does not sell the ${meta.plan} plan.`);
  const am = parseUnits(escrow.amount);
  const priceUnits = units(price);
  if (am === null || am < priceUnits) problems.push(`The escrow pays less than the ${meta.plan} price.`);

  const recipient = feeRecipientFor(operator, recipients);
  if (recipient) {
    const fa = parseUnits(escrow.additionalFeeAmount) ?? 0n;
    if (escrow.additionalFeeRecipientAddress !== recipient) problems.push('The escrow does not pay the platform fee recipient.');
    else if (fa < feeUnits(priceUnits)) problems.push('The escrow platform fee is short.');
  }

  const window = windowOf(meta.plan, meta.start);
  if (meta.start > now + BigInt(MAX_START_SKEW_EPOCHS)) problems.push('The plan starts in the future.');
  if (now >= window.cutoff) problems.push('The plan has ended.');
  if (mode === 'activate') {
    const re = EPOCH.test(escrow.refundEpoch ?? '') ? BigInt(escrow.refundEpoch) : null;
    if (re === null || re < now + BigInt(MIN_CLAIM_MARGIN_EPOCHS)) problems.push('Too little time left to claim the escrow.');
  }
  return problems.length ? { ok: false, problems } : { ok: true, problems, plan: meta.plan, devices: meta.devices, window };
}

/** Does `secret` open this escrow's hash lock? */
export function secretMatches(escrow, secret) {
  return typeof secret === 'string' && HEX32.test(secret) && sha256Hex(secret) === escrow?.hashLock;
}
