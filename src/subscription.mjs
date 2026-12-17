// A plan is one or more native Trac HTLC escrows ("tranches"). Each lock's signed terms are the whole record:
//   ca = the operator's payout address (paid on claim)  am = this tranche's share of the price  fa/fr = platform fee
//   ra = the client (refunded if never activated)        hl = SHA-256(this tranche's secret)
//   re = tranche start + claim window (the exit must claim before it)
//   md = { v, plan, s, k, n, p, price, bps, exp, dc, sig }
//        s = plan start epoch, k = tranche index, n = tranches, p = tranche length in epochs,
//        price/bps/exp/sig = the exit's signed quote (see quote.mjs), dc = commitment to the plan's device keys.
// MSB signs md into the lock, so nobody can change the plan, window, quote or devices after locking.
//
// Privacy: device keys are not on chain. dc = SHA-256(salt || sorted device keys) with a random 32-byte salt that only
// the client (and the devices it shares the plan with) knows; a device proves membership by sending the salt and the
// key list to the exit. Each plan also gets a fresh device key by default, so plans cannot be linked through keys.
//
// On Ethereum (TAP in the TapEthHTLC contract, see rails/eth.mjs) the same record is used, but the contract stores only
// its hash (counterpartyHash = SHA-256(md)), so the client also hands the exit `md` itself, and the exit checks it
// against the hash. The token, the claimant, the amount, the hash lock and the refund block are on chain as above.
//
// Activation: the client connects with a listed device key and hands over { lockId, secret, devices, salt }. The exit
// checks the escrow with verifyLock, claims it with the secret, and admits the plan's devices until the tranche's
// cutoff. Later tranches are activated the same way as they begin. Any exit of the same operator can admit a device
// for a CLAIMED tranche later, because everything it needs is on chain or in the device's proof.

import { createHash, randomBytes } from 'node:crypto';
import { PLANS, planById, trancheWindow, trancheShare, claimEpochsFor, MAX_DEVICES, MIN_CLAIM_MARGIN_EPOCHS, MAX_START_SKEW_EPOCHS } from './plans.mjs';
import { feeUnits, feeRecipientFor, FEE_RECIPIENTS, FEE_BPS, LEGACY_FEE_BPS, prefixOf } from './fee.mjs';
import { parseUnits } from './units.mjs';
import { verifyQuote } from './quote.mjs';
import { isEvmAddress } from './networks.mjs';

export const METADATA_VERSION = 2;
const HEX32 = /^[0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;
const EPOCH = /^\d{1,19}$/;
const UNITS = /^[1-9]\d{0,39}$/;
const MAX_METADATA_BYTES = 1024; // HTLC_METADATA_MAX_BYTE_LENGTH in trac-msb
const META_KEYS = 'bps,dc,exp,k,n,p,plan,price,s,sig,v';

export const sha256Hex = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

/** Canonical device list: lowercase, sorted, unique, 1..MAX_DEVICES 32-byte hex keys. Throws otherwise. */
export function normalizeDevices(devices) {
  if (!Array.isArray(devices) || devices.length < 1 || devices.length > MAX_DEVICES) throw new Error(`A plan needs 1 to ${MAX_DEVICES} device keys.`);
  const d = devices.map(k => String(k).toLowerCase());
  if (!d.every(k => HEX32.test(k))) throw new Error('Device keys must be 32-byte hex public keys.');
  const sorted = [...new Set(d)].sort();
  if (sorted.length !== d.length) throw new Error('Device keys must be unique.');
  return sorted;
}

/** dc: SHA-256(salt || sorted device keys), hex. */
export function deviceCommitment(salt, devices) {
  if (typeof salt !== 'string' || !HEX32.test(salt)) throw new Error('The device salt must be 32 bytes of hex.');
  const keys = normalizeDevices(devices);
  return createHash('sha256').update(Buffer.from(salt, 'hex')).update(Buffer.concat(keys.map(k => Buffer.from(k, 'hex')))).digest('hex');
}

/** Does this proof { devices, salt } open commitment `dc` and include `key`? Never throws. */
export function devicesMatch(dc, proof, key) {
  try {
    if (!proof || typeof proof !== 'object') return false;
    const devices = normalizeDevices(proof.devices);
    return deviceCommitment(proof.salt, devices) === dc && devices.includes(String(key).toLowerCase());
  } catch { return false; }
}

/** Metadata bytes for one tranche lock. Throws on bad input. */
export function encodeMetadata({ plan, start, k, n, p, price, bps, exp, dc, sig }) {
  const pl = planById(plan);
  if (!EPOCH.test(String(start)) || !EPOCH.test(String(exp))) throw new Error('start and exp must be epoch numbers.');
  if (!Number.isInteger(n) || n < 1 || n > 64 || !Number.isInteger(k) || k < 0 || k >= n) throw new Error('Bad tranche index.');
  if (!Number.isInteger(p) || p < 1) throw new Error('Bad tranche length.');
  if (!UNITS.test(String(price))) throw new Error('price must be positive base units.');
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error('Bad fee rate.');
  if (!HEX32.test(dc ?? '') || !SIG.test(sig ?? '')) throw new Error('Bad device commitment or quote signature.');
  const bytes = Buffer.from(JSON.stringify({ v: METADATA_VERSION, plan: pl.id, s: String(start), k, n, p, price: String(price), bps, exp: String(exp), dc, sig }));
  if (bytes.length > MAX_METADATA_BYTES) throw new Error('Lock metadata is too large.');
  return bytes;
}

/** Parsed metadata from the RPC's hex `metadata`, or null when it is not a valid plan tranche record. */
export function decodeMetadata(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length > MAX_METADATA_BYTES * 2 || !/^([0-9a-f]{2})+$/.test(hex)) return null;
  let m;
  try { m = JSON.parse(Buffer.from(hex, 'hex').toString('utf8')); } catch { return null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  if (Object.keys(m).sort().join(',') !== META_KEYS) return null;
  if (m.v !== METADATA_VERSION || !Object.hasOwn(PLANS, m.plan)) return null;
  if (!EPOCH.test(m.s) || !EPOCH.test(m.exp) || !UNITS.test(m.price)) return null;
  if (!Number.isInteger(m.n) || m.n < 1 || m.n > 64 || !Number.isInteger(m.k) || m.k < 0 || m.k >= m.n) return null;
  if (!Number.isInteger(m.p) || m.p < 1 || !Number.isInteger(m.bps) || m.bps < 0 || m.bps > 10_000) return null;
  if (typeof m.dc !== 'string' || !HEX32.test(m.dc) || typeof m.sig !== 'string' || !SIG.test(m.sig)) return null;
  return { plan: m.plan, start: BigInt(m.s), k: m.k, n: m.n, p: m.p, price: BigInt(m.price), bps: m.bps, exp: BigInt(m.exp), dc: m.dc, sig: m.sig };
}

/**
 * Client side: check an exit's signed quote for `plan` against this client's rules. Returns the parsed quote or
 * throws a plain-language reason. The official client only buys from exits that charge the published platform fee to
 * the published recipient, with the standard plan lengths.
 */
export function acceptQuote(q, { plan, client, recipients = FEE_RECIPIENTS, network = null }) {
  const pl = planById(plan);
  if (!q || typeof q !== 'object') throw new Error(`This exit does not sell the ${plan} plan.`);
  if (q.plan !== plan || !UNITS.test(String(q.price)) || !EPOCH.test(String(q.exp)) || !SIG.test(String(q.sig ?? ''))) throw new Error('The exit sent a malformed quote.');
  if (q.n !== pl.tranches || q.p * q.n !== pl.epochs) throw new Error(`The exit's ${plan} plan is not the standard length.`);
  if (network?.kind === 'evm') {
    // Ethereum: no platform fee, a payout address on Ethereum, and the quote names this very network.
    if (q.bps !== 0 || (q.fr ?? null) !== null) throw new Error('The exit charges a platform fee on Ethereum. TracVPN does not buy from it.');
    if (!isEvmAddress(q.ca)) throw new Error('The exit\'s payout address is not an Ethereum address.');
    if (q.net !== network.net) throw new Error(`The exit quoted for another network (${String(q.net).slice(0, 16)}).`);
    return { ...q, ca: q.ca.toLowerCase(), priceUnits: BigInt(q.price) };
  }
  const fr = feeRecipientFor(client, recipients);
  // Accepted: no fee (0.4+ exits), or the published fee to the published recipient (this release's, or 0.3's 5%).
  const noFee = q.bps === 0 && (q.fr ?? null) === null;
  const published = fr !== null && q.fr === fr && [Number(FEE_BPS), Number(LEGACY_FEE_BPS)].includes(q.bps) && q.bps > 0;
  if (!noFee && !published) throw new Error('The exit does not charge the standard platform fee to the published recipient. TracVPN does not buy from it.');
  if (prefixOf(q.ca) !== prefixOf(client)) throw new Error('The exit is on another Trac network.');
  if (q.net !== prefixOf(client)) throw new Error('The exit quoted for another Trac network.');
  return { ...q, priceUnits: BigInt(q.price) };
}

/**
 * Client side: the locks for a plan bought against an accepted quote, plus the secrets and device salt to keep.
 * Returns { salt, devices, dc, start, tranches: [{ k, secret, lock }] }.
 */
export function buildPlanLocks({ quote: q, client, devices, currentEpoch, salt = randomBytes(32).toString('hex'), secrets, network = null }) {
  const evm = network?.kind === 'evm';
  if (evm ? !isEvmAddress(q.ca) || !isEvmAddress(client) : prefixOf(q.ca) === null || prefixOf(q.ca) !== prefixOf(client)) throw new Error('Operator and client must be addresses on the same network.');
  const start = BigInt(currentEpoch);
  if (start > BigInt(q.exp)) throw new Error('The exit\'s quote has expired. Run the command again for a fresh quote.');
  const devs = normalizeDevices(devices);
  const dc = deviceCommitment(salt, devs);
  const priceUnits = BigInt(q.price);
  const tranches = [];
  for (let k = 0; k < q.n; k++) {
    const secret = secrets?.[k] ?? randomBytes(32).toString('hex');
    const amount = trancheShare(priceUnits, q.n, k);
    const fee = q.fr && !evm ? feeUnits(amount, BigInt(q.bps)) : 0n;
    const { refundEpoch } = trancheWindow(start, q.p, k);
    tranches.push({
      k, secret,
      lock: {
        amount, fee, feeRecipient: q.fr ?? null,
        claimAddress: q.ca, hashLock: sha256Hex(secret), refundEpoch,
        metadata: encodeMetadata({ plan: q.plan, start, k, n: q.n, p: q.p, price: q.price, bps: q.bps, exp: q.exp, dc, sig: q.sig }),
      },
    });
  }
  return { salt, devices: devs, dc, start, tranches };
}

/**
 * Exit side: is this escrow a valid plan tranche for us, now? Pure: give it the RPC's `htlc` object.
 *   mode 'activate' — a PENDING lock about to be claimed (needs claim time left)
 *   mode 'admit'    — a lock we (or another exit of ours) already CLAIMED
 * quoteKeys: public keys whose quote signatures this exit honours (its own key, plus any other exits of the operator).
 * Checks against the quote signed into the lock, never against current prices. On Ethereum also give `network` (the
 * EVM record): the lock must pay in its pinned TAP token, and `escrow.metadata` is the md the client sent, present only
 * when it matched the lock's counterpartyHash (rails/eth.mjs get()).
 * Returns { ok, problems, plan, k, n, p, start, dc, window }.
 */
export function verifyLock(escrow, { mode, quoteKeys, currentEpoch, network = null }) {
  const problems = [];
  const fail = msg => { problems.push(msg); return { ok: false, problems }; };
  if (!escrow || typeof escrow !== 'object') return fail('No such escrow.');
  if (mode !== 'activate' && mode !== 'admit') throw new Error('mode must be "activate" or "admit".');
  const now = BigInt(currentEpoch);

  const wantStatus = mode === 'activate' ? 'PENDING' : 'CLAIMED';
  if (escrow.status !== wantStatus) return fail(`The escrow is ${escrow.status ?? 'unknown'}, not ${wantStatus}.`);
  const evm = network?.kind === 'evm';
  const ca = evm ? String(escrow.claimRecipientAddress ?? '').toLowerCase() : escrow.claimRecipientAddress;
  const net = evm ? network.net : prefixOf(ca);
  if (evm) {
    if (!isEvmAddress(ca)) return fail('The escrow pays a malformed address.');
    if (String(escrow.token ?? '').toLowerCase() !== network.token.address) return fail(`The escrow does not pay in ${network.token.symbol}.`);
  } else if (!net || prefixOf(escrow.lockerAddress) !== net) return fail('The escrow is on another network.');

  const meta = decodeMetadata(escrow.metadata);
  if (!meta) return fail('The escrow is not a TracVPN plan lock.');
  const fr = evm ? null : escrow.additionalFeeRecipientAddress || null;
  const terms = { net, ca, plan: meta.plan, price: meta.price.toString(), bps: meta.bps, fr, n: meta.n, p: meta.p, exp: meta.exp.toString() };
  if (!verifyQuote(terms, meta.sig, quoteKeys)) return fail('The escrow was not bought with a quote from this operator\'s exits.');

  const share = trancheShare(meta.price, meta.n, meta.k);
  const am = parseUnits(escrow.amount);
  if (am === null || am < share) problems.push('The escrow pays less than the quoted price.');
  if (meta.bps > 0 && evm) problems.push('A plan on Ethereum carries no platform fee.');
  else if (meta.bps > 0) {
    const fa = parseUnits(escrow.additionalFeeAmount) ?? 0n;
    if (!fr) problems.push('The escrow does not pay the platform fee.');
    else if (fa < feeUnits(share, BigInt(meta.bps))) problems.push('The escrow platform fee is short.');
  }

  const window = trancheWindow(meta.start, meta.p, meta.k);
  if (meta.start > meta.exp) problems.push('The plan was bought after its quote expired.');
  if (meta.start > now + BigInt(MAX_START_SKEW_EPOCHS)) problems.push('The plan starts in the future.');
  if (now >= window.cutoff) problems.push('This part of the plan has ended.');
  if (mode === 'activate') {
    const re = EPOCH.test(escrow.refundEpoch ?? '') ? BigInt(escrow.refundEpoch) : null;
    if (re === null || re < now + BigInt(MIN_CLAIM_MARGIN_EPOCHS)) problems.push('Too little time left to claim the escrow.');
    // A refund epoch far past the claim window would let a lock be claimed with little of its time left.
    else if (re > window.start + BigInt(claimEpochsFor(meta.k))) problems.push('The escrow\'s claim window is longer than TracVPN allows.');
  }
  return problems.length
    ? { ok: false, problems }
    : { ok: true, problems, plan: meta.plan, k: meta.k, n: meta.n, p: meta.p, start: meta.start, dc: meta.dc, window };
}

/** Does `secret` open this escrow's hash lock? */
export function secretMatches(escrow, secret) {
  return typeof secret === 'string' && HEX32.test(secret) && sha256Hex(secret) === escrow?.hashLock;
}
