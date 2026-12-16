// Plans and their on-chain timing.
//
// Time on Trac is the MSB epoch: contracts have no timestamp and escrows do not record when they were locked, so a
// plan's window is written into the lock's signed metadata as a start epoch, and every exit of an operator checks it
// against /v1/current-epoch.
//
// A plan is paid in tranches: one native HTLC lock per tranche. The client hands the exit one tranche's secret at a
// time, as that tranche begins, so an exit that stops serving can never take more than the tranche in progress; the
// client refunds the rest. A day pass is one tranche; a month is four tranches of 7.5 days.
//
// EPOCH_SECONDS is MSB's configured epochInterval (3 min on mainnet and testnet, src/config/env.js). The real
// interval has not been measured yet; if epochs run slow, plans run long in wall time, never short. Plan lengths are
// part of the exit's signed quote (see quote.mjs), so a later change here never invalidates a plan already bought.

import { units, tnk } from './units.mjs';
import { feeUnits, FEE_BPS } from './fee.mjs';

export const EPOCH_SECONDS = 180;
const epochsFor = seconds => Math.ceil(seconds / EPOCH_SECONDS);

export const PLANS = Object.freeze({
  day: Object.freeze({ id: 'day', label: 'Day pass', epochs: epochsFor(24 * 3600), tranches: 1 }),         // 480
  month: Object.freeze({ id: 'month', label: 'Monthly', epochs: epochsFor(30 * 24 * 3600), tranches: 4 }), // 14,400 = 4 × 3,600
});

export const MAX_DEVICES = 3;              // device keys one plan may connect with
export const GRACE_EPOCHS = 3;             // ~9 min after a tranche ends before its sessions are cut
export const CLAIM_WINDOW_EPOCHS = 20;     // ~1 h: the first tranche must be activated within this, or it refunds
export const LATER_CLAIM_EPOCHS = 480;     // ~1 day: a later tranche must be activated within this of its start
export const MIN_CLAIM_MARGIN_EPOCHS = 2;  // an exit refuses to activate a lock with less time than this left to claim
export const MAX_START_SKEW_EPOCHS = 1;    // a lock may name a start epoch at most this far past the current one
export const QUOTE_TTL_EPOCHS = 10;        // ~30 min: a signed quote must be used (plan start) before it expires
export const REVEAL_LEAD_EPOCHS = 5;       // the client activates the next tranche this many epochs before it starts
export const MIN_PRICE = '0.6';            // below this the 0.03 TNK network fee per lock is over 5% of the price

// MSB network fee per operation (trac-msb src/core/state/utils/transaction.js). Only HTLC_LOCK pays it;
// HTLC_CLAIM and HTLC_REFUND are free (their apply handlers charge nothing). Read it live from /v1/fee when online.
export const DEFAULT_NETWORK_FEE = 30_000_000_000_000_000n; // 0.03 TNK

export function planById(id) {
  if (typeof id !== 'string' || !Object.hasOwn(PLANS, id)) throw new Error(`Unknown plan "${id}". Plans: ${Object.keys(PLANS).join(', ')}.`);
  return PLANS[id];
}

/** Tranche k's share of a plan price (base units): an equal split, with the remainder on the last tranche. */
export function trancheShare(priceUnits, n, k) {
  if (typeof priceUnits !== 'bigint' || priceUnits <= 0n) throw new Error('A plan price must be above zero.');
  if (!Number.isInteger(n) || n < 1 || !Number.isInteger(k) || k < 0 || k >= n) throw new Error('Bad tranche.');
  const base = priceUnits / BigInt(n);
  return k === n - 1 ? priceUnits - base * BigInt(n - 1) : base;
}

/** Epochs from a tranche's start within which its lock must be claimed (the lock's refund epoch). */
export const claimEpochsFor = k => (k === 0 ? CLAIM_WINDOW_EPOCHS : LATER_CLAIM_EPOCHS);

/**
 * What a plan costs, in base units. `price` is the operator's listed price as a TNK string. Every tranche is its own
 * lock with its own platform fee and network fee. Returns { plan, tranches: [{ am, fa }], am, fa, networkFee,
 * outlay } where am and fa are totals and networkFee is the total for all locks.
 */
export function quote(planId, price, { feeEnabled = true, bps = FEE_BPS, networkFee = DEFAULT_NETWORK_FEE } = {}) {
  const plan = planById(planId);
  const total = units(price);
  if (total <= 0n) throw new Error('A plan price must be above zero.');
  const tranches = [];
  for (let k = 0; k < plan.tranches; k++) {
    const am = trancheShare(total, plan.tranches, k);
    tranches.push({ am, fa: feeEnabled ? feeUnits(am, bps) : 0n });
  }
  const fa = tranches.reduce((s, t) => s + t.fa, 0n);
  const nf = networkFee * BigInt(plan.tranches);
  return { plan: plan.id, tranches, am: total, fa, networkFee: nf, outlay: total + fa + nf };
}

/** A quote with every amount as a TNK string, for display. */
export const quoteText = q => ({
  plan: q.plan, am: tnk(q.am), fa: tnk(q.fa), networkFee: tnk(q.networkFee), outlay: tnk(q.outlay),
  tranches: q.tranches.map(t => ({ am: tnk(t.am), fa: tnk(t.fa) })),
});

/**
 * The window tranche k of a plan covers: [start, end), sessions cut at cutoff = end + grace. `p` is the tranche
 * length in epochs. refundEpoch is when the tranche's lock becomes refundable if no exit claimed it.
 */
export function trancheWindow(planStart, p, k) {
  const start = BigInt(planStart) + BigInt(p) * BigInt(k);
  const end = start + BigInt(p);
  return { start, end, cutoff: end + BigInt(GRACE_EPOCHS), refundEpoch: start + BigInt(claimEpochsFor(k)) };
}

/** Tranche length in epochs for a plan. */
export const trancheEpochs = planId => planById(planId).epochs / planById(planId).tranches;

/** Rough wall-clock duration for a number of epochs ("15 h 36 m", "7 d 12 h"). Estimates only. */
export function epochsToText(epochs) {
  const s = Number(epochs) * EPOCH_SECONDS;
  if (!Number.isFinite(s) || s <= 0) return '0 m';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return h ? `${d} d ${h} h` : `${d} d`;
  if (h > 0) return m ? `${h} h ${m} m` : `${h} h`;
  return `${m} m`;
}

/** Estimated local date and time `epochs` from now ("Tue 16 Dec 11:40"). */
export function epochsFromNowText(epochs, now = Date.now()) {
  const when = new Date(now + Number(epochs) * EPOCH_SECONDS * 1000);
  const wd = when.toLocaleDateString('en-GB', { weekday: 'short' });
  const date = when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const time = when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${wd} ${date} ${time}`;
}
