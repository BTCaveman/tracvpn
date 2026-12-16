// trac-kit 1.0.0 src/price.mjs sha256:b9eeadf633f03a14 (shared code: edit it in trac-kit, then run its sync.mjs)
// Dollar prices for TNK, read from the owner's own Gator node (intercom-gator) over its local API.
//
// Gator listens on 127.0.0.1 (port in {gator}/daemon.json, default 7420) and keeps an agent token in {gator}/api-token
// (mode 0600). Before sending the token this client asks the listener to prove it holds the same token (an HMAC of a
// fresh nonce and the port, Gator's own scheme), so a process squatting the port never receives it. Only GET
// /api/v1/assets/TNK/price is called.
//
// A price is used only when Gator marks it green (sources agree, fresh). Anything else, or no Gator, means "no dollar
// price": amounts are then shown in TNK only, and anything priced in dollars is refused rather than guessed.
// Test TNK has no dollar value, so testnet never gets a price.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const GATOR_DEFAULT_PORT = 7420;
export const PRICE_MAX_AGE_MS = 15 * 60_000;
const CACHE_MS = 60_000;
const FAIL_CACHE_MS = 15_000;
const TNK_DECIMALS = 18n;
const NANO = 1_000_000_000n;

export const gatorDir = () => process.env.GATOR_DATA || join(homedir(), '.intercom-gator');

/** Decimal string → integer scaled by 10^decimals (truncates extra digits). Throws on anything but a plain decimal. */
function scaled(value, decimals) {
  const s = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`"${value}" is not an amount like 12.50.`);
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}
const unscaled = (n, decimals, keep) => {
  const d = 10n ** BigInt(decimals);
  const whole = n / d;
  const frac = (n % d).toString().padStart(decimals, '0').slice(0, keep).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};

/** Nano-dollars per TNK from a float price, or null. */
const priceNano = usd => (Number.isFinite(usd) && usd > 0 ? BigInt(Math.round(usd * 1e9)) : null);

/** TNK base units (18 decimals) → dollars as a string with cents ("1.23"), or null without a confirmed price. */
export function unitsToUsd(units, price) {
  if (!price?.ok) return null; // only a confirmed price is ever shown
  const p = priceNano(price.usd);
  if (!p || typeof units !== 'bigint') return null;
  const nano = units * p / 10n ** TNK_DECIMALS;
  const cents = (nano + 5_000_000n) / 10_000_000n; // round to the cent
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

/** "$1.23", "<$0.01" or null: for showing next to a TNK amount. */
export function usdLabel(units, price) {
  const usd = unitsToUsd(units, price);
  if (usd === null) return null;
  return usd === '0.00' && units > 0n ? '<$0.01' : `$${usd}`;
}

/**
 * Dollars → TNK at a confirmed price, as a TNK string rounded up to 0.01 TNK (a seller never gets less than asked).
 * Throws when there is no confirmed price.
 */
export function usdToTnk(usd, price) {
  if (!price?.ok) throw new Error(`No confirmed dollar price for TNK${price?.reason ? `: ${price.reason}` : ''}. Give the amount in TNK instead.`);
  const p = priceNano(price.usd);
  const units = scaled(usd, 9) * 10n ** TNK_DECIMALS / p; // nano-dollars / (nano-dollars per TNK)
  const step = 10n ** (TNK_DECIMALS - 2n);
  const rounded = (units + step - 1n) / step * step;
  if (rounded <= 0n) throw new Error('That dollar amount is too small.');
  return unscaled(rounded, Number(TNK_DECIMALS), 2);
}

/** The prove-then-send handshake Gator's own clients use (see intercom-gator packages/api/src/local.js). */
const serverProof = (token, kind, port, nonce) =>
  createHmac('sha256', token).update(['intercom-gator/server-proof/v1', kind, String(port), nonce].join('\n')).digest('hex');

export class UsdPrice {
  /**
   * network: 'mainnet' | 'testnet'. dir: Gator's data folder. enabled: false turns dollar prices off.
   * Returns from get(): { ok, usd, at, trust, source: 'gator', reason? }; ok is true only for a fresh green price.
   */
  constructor({ network, dir = gatorDir(), enabled = true, asset = 'TNK', fetchImpl = globalThis.fetch, now = Date.now, maxAgeMs = PRICE_MAX_AGE_MS } = {}) {
    Object.assign(this, { network, dir, enabled, asset, fetchImpl, now, maxAgeMs, cached: null, pending: null });
  }

  #none(reason) { return { ok: false, usd: null, at: null, trust: null, source: 'gator', reason }; }

  async get() {
    if (!this.enabled) return this.#none('Dollar prices are off (usd.source off).');
    if (this.network !== 'mainnet') return this.#none('Test TNK has no dollar value.');
    const c = this.cached;
    if (c && this.now() - c.fetchedAt < (c.value.ok ? CACHE_MS : FAIL_CACHE_MS)) return c.value;
    this.pending ??= this.#fetch().then(value => {
      this.cached = { value, fetchedAt: this.now() };
      return value;
    }).finally(() => { this.pending = null; });
    return this.pending;
  }

  async #fetch() {
    let token, port = GATOR_DEFAULT_PORT;
    try {
      token = readFileSync(join(this.dir, 'api-token'), 'utf8').trim();
      if (!token) throw new Error('empty');
    } catch { return this.#none('Gator is not installed or has not started yet (no api-token).'); }
    try {
      const saved = JSON.parse(readFileSync(join(this.dir, 'daemon.json'), 'utf8'))?.port;
      if (Number.isInteger(saved) && saved > 0 && saved < 65536) port = saved;
    } catch {}
    const base = `http://127.0.0.1:${port}`;
    try {
      const nonce = randomBytes(24).toString('base64url');
      const res = await this.fetchImpl(`${base}/proof?kind=agent&nonce=${nonce}`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      const proof = res.ok ? (await res.json())?.proof : null;
      const want = Buffer.from(serverProof(token, 'agent', port, nonce));
      const got = Buffer.from(typeof proof === 'string' ? proof : '');
      if (got.length !== want.length || !timingSafeEqual(got, want)) return this.#none(`The process on 127.0.0.1:${port} is not your Gator node; no token was sent.`);
    } catch { return this.#none('Gator is not running.'); }
    let body;
    try {
      const res = await this.fetchImpl(`${base}/api/v1/assets/${encodeURIComponent(this.asset)}/price`, {
        redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: 'Bearer ' + token },
      });
      body = await res.json();
      if (!res.ok) return this.#none(`Gator answered: ${String(body?.error ?? res.status).slice(0, 120)}`);
    } catch { return this.#none('Gator did not answer.'); }
    const usd = Number(body?.price);
    const at = Number(body?.at);
    const trust = typeof body?.trust === 'string' ? body.trust : null;
    if (!(usd > 0) || !Number.isFinite(usd)) return this.#none('Gator has no TNK price yet.');
    const base_ = { usd, at: Number.isFinite(at) ? at : null, trust, source: 'gator' };
    if (trust !== 'green') return { ...base_, ok: false, reason: `Gator's TNK price is not confirmed (trust ${trust ?? 'unknown'}).` };
    if (body?.visibility === 'stale' || !Number.isFinite(at) || this.now() - at > this.maxAgeMs) return { ...base_, ok: false, reason: 'Gator\'s TNK price is stale.' };
    return { ...base_, ok: true };
  }
}
