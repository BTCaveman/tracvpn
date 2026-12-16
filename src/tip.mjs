// trac-kit 1.0.0 src/tip.mjs sha256:bd20022829be0ef5 (shared code: edit it in trac-kit, then run its sync.mjs)
// Tips: a plain TNK transfer to someone who helped you (a worker, a client, an exit operator) or to the platform.
//
// - No escrow: a tip is a gift, sent at once and not refundable. It needs no HTLC, so it works on mainnet today
//   through Trac's public RPC (tracapi.trac.network), which relays plain transfers. The wallet signs locally; the
//   RPC only relays the signed transfer.
// - The amount and the network fee are quoted first; the caller must pass the exact total back (confirmTnk) before
//   anything is sent, and a per-tip cap applies.
// - A tip is written to the tips log before it is broadcast, so a crash or timeout never loses track of it, and the
//   same tip is not sent twice by accident.
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeRpcUrl, rpcFetch, rpcErrorReason } from './rpc.mjs';

/** Trac's public RPC per network: plain transfers, balances and transaction lookups (no HTLC escrow yet). */
export const PUBLIC_RPC = Object.freeze({ mainnet: 'https://tracapi.trac.network' });
export const TIP_DEFAULTS = Object.freeze({ maxTnk: { mainnet: '5', testnet: '10' } });
const DECIMALS = 18n;
const SCALE = 10n ** DECIMALS;
const AMOUNT = /^(0|[1-9]\d{0,11})(\.\d{1,18})?$/;
const HEX64 = /^[a-f0-9]{64}$/;
const REPEAT_MS = 2 * 60_000; // the same tip again this soon needs `again: true`

export function toUnits(value) {
  const s = String(value ?? '').trim();
  if (!AMOUNT.test(s)) throw new Error('Give the tip in TNK, e.g. "1" or "0.5".');
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * SCALE + BigInt((frac + '0'.repeat(18)).slice(0, 18));
}

export function toTnk(units) {
  const u = BigInt(units);
  const whole = u / SCALE;
  const frac = (u % SCALE).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

/** Signing config for a network name ("mainnet" or "testnet"). */
export const tipConfig = network => createConfig(network === 'mainnet' ? ENV.MAINNET : ENV.TESTNET1);

export class Tipper {
  /**
   * @param o.network   "mainnet" or "testnet"
   * @param o.rpcUrl    a Trac RPC that relays transfers (default: the public one for mainnet)
   * @param o.wallet    the sender's trac-wallet
   * @param o.logFile   where sent tips are recorded (0600)
   * @param o.maxTnk    largest single tip
   */
  constructor({ network, rpcUrl, wallet, logFile, maxTnk, config = tipConfig(network), fetchImpl = fetch, confirmTimeoutMs = 120_000, pollMs = 2000, now = () => Date.now() }) {
    const url = rpcUrl ?? PUBLIC_RPC[network];
    if (!url) throw new Error('Tips need a Trac RPC on this network (set tips.rpcUrl).');
    this.network = network;
    this.rpcUrl = normalizeRpcUrl(url);
    this.wallet = wallet;
    this.config = config;
    this.logFile = logFile;
    this.max = toUnits(maxTnk ?? TIP_DEFAULTS.maxTnk[network] ?? '5');
    this.fetch = fetchImpl;
    this.confirmTimeoutMs = confirmTimeoutMs;
    this.pollMs = pollMs;
    this.now = now;
    this.log = logFile && existsSync(logFile) ? JSON.parse(readFileSync(logFile, 'utf8')) : [];
  }

  get rpcHost() { try { return new URL(this.rpcUrl).host; } catch { return 'the RPC'; } }

  async #call(path, body) {
    let status, text;
    try {
      ({ status, text } = await rpcFetch(this.fetch, this.rpcUrl + path, {
        timeoutMs: 20_000,
        ...(body !== undefined && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      }));
    } catch (error) {
      throw new Error(`The Trac RPC ${rpcErrorReason(error)}.`);
    }
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (status === 404 && body === undefined) return null;
    if (status < 200 || status >= 300) throw new Error(json?.error && status < 500 ? `The Trac RPC refused it: ${String(json.error).slice(0, 160)}` : `The Trac RPC failed (HTTP ${status}).`);
    if (json === null) throw new Error('The Trac RPC returned an unreadable response.');
    return json;
  }

  #save() {
    if (!this.logFile) return;
    writeFileSync(this.logFile + '.tmp', JSON.stringify(this.log, null, 2), { mode: 0o600 });
    renameSync(this.logFile + '.tmp', this.logFile);
  }

  async fee() {
    const { fee } = await this.#call('/v1/fee');
    if (!/^\d+$/.test(String(fee))) throw new Error('The Trac RPC returned an unreadable fee.');
    return BigInt(fee);
  }

  async balance(address = this.wallet.address) {
    const result = await this.#call('/v1/balance/' + address + '?confirmed=true');
    const raw = String(result?.balance ?? '0');
    return /^\d+$/.test(raw) ? BigInt(raw) : 0n;
  }

  #check(to, amount) {
    if (typeof to !== 'string' || !to.startsWith(this.config.addressPrefix + '1')) throw new Error('That address is not on this Trac network.');
    if (to === this.wallet.address) throw new Error('You cannot tip yourself.');
    const units = toUnits(amount);
    if (units <= 0n) throw new Error('A tip must be more than 0 TNK.');
    if (units > this.max) throw new Error(`Tips are at most ${toTnk(this.max)} TNK each (setting tips.maxTnk).`);
    return units;
  }

  /** What a tip would cost. Moves nothing. */
  async quote({ to, amount }) {
    const units = this.#check(to, amount);
    const [fee, balance] = await Promise.all([this.fee(), this.balance()]);
    const total = units + fee;
    return {
      to, amountTnk: toTnk(units), networkFeeTnk: toTnk(fee), totalTnk: toTnk(total), balanceTnk: toTnk(balance),
      enough: balance >= total, rpc: this.rpcHost, network: this.network, refundable: false,
    };
  }

  /**
   * Send a tip. confirmTnk must equal the quote's totalTnk (tip + network fee). Returns { tx, confirmed }.
   * Never retried automatically: a timeout after broadcast may still land, so check the log before sending again.
   */
  async send({ to, amount, confirmTnk, memo = {}, again = false }) {
    const units = this.#check(to, amount);
    const q = await this.quote({ to, amount });
    if (confirmTnk === undefined || confirmTnk === null) throw new Error(`Confirm the total first: pass confirmTnk "${q.totalTnk}" (tip ${q.amountTnk} + network fee ${q.networkFeeTnk} TNK).`);
    let confirmed;
    try { confirmed = toUnits(confirmTnk); } catch { throw new Error('confirmTnk must be a TNK amount.'); }
    if (confirmed !== toUnits(q.totalTnk)) throw new Error(`confirmTnk must be exactly the total, ${q.totalTnk} TNK (tip ${q.amountTnk} + network fee ${q.networkFeeTnk}).`);
    if (!q.enough) throw new Error(`Not enough TNK: the tip needs ${q.totalTnk} and the balance is ${q.balanceTnk}.`);
    const recent = this.log.find(t => t.to === to && t.amount === units.toString() && this.now() - t.at < REPEAT_MS);
    if (recent && !again) throw new Error(`You sent this tip ${Math.round((this.now() - recent.at) / 1000)} s ago (${recent.status}). To send it again anyway, pass again: true.`);

    const { txv } = await this.#call('/v1/txv');
    if (!HEX64.test(String(txv))) throw new Error('The Trac RPC returned an unreadable txv.');
    const payload = await applyStateMessageFactory(this.wallet, this.config)
      .buildPartialTransferOperationMessage(this.wallet.address, to, bigIntTo16ByteBuffer(units), Buffer.from(txv, 'hex'), 'json');
    const tx = payload.tro.tx;
    const entry = { at: this.now(), tx, to, amount: units.toString(), amountTnk: toTnk(units), feeTnk: q.networkFeeTnk, status: 'sending', ...memo };
    this.log.push(entry);
    if (this.log.length > 1000) this.log.splice(0, this.log.length - 1000);
    this.#save();
    try {
      await this.#call('/v1/broadcast-transaction', { payload: Buffer.from(JSON.stringify(payload)).toString('base64') });
    } catch (error) {
      entry.status = 'unknown';
      entry.error = error.message;
      this.#save();
      throw new Error(`${error.message} The tip may or may not have gone through: check it with its transaction ID ${tx} before sending again.`);
    }
    entry.status = 'sent';
    this.#save();
    const ok = await this.#waitConfirmed(tx);
    if (ok) { entry.status = 'confirmed'; this.#save(); }
    return { tx, confirmed: ok, ...entry };
  }

  async #waitConfirmed(tx) {
    const until = this.now() + this.confirmTimeoutMs;
    while (this.now() < until) {
      const found = await this.#call('/v1/tx/' + tx).catch(() => null);
      if (found?.txDetails) return true;
      await delay(this.pollMs);
    }
    return false;
  }

  /** Does a confirmed transfer `tx` move `amount` from `from` to `to`? (For tips other people say they sent.) */
  async verify({ tx, from, to, amount }) {
    if (!HEX64.test(String(tx ?? ''))) return false;
    const found = await this.#call('/v1/tx/' + tx).catch(() => null);
    const t = found?.txDetails;
    const tro = t?.tro;
    if (!tro) return false;
    const am = /^\d+$/.test(String(tro.am)) ? BigInt(tro.am) : null;
    return t.address === from && tro.to === to && am === toUnits(amount);
  }

  /** Recheck tips that were sent but not seen confirmed yet. */
  async refresh() {
    let changed = false;
    for (const t of this.log) {
      if (t.status !== 'sent' && t.status !== 'unknown') continue;
      if (this.now() - t.at > 7 * 86_400_000) continue;
      const found = await this.#call('/v1/tx/' + t.tx).catch(() => null);
      if (found?.txDetails) { t.status = 'confirmed'; delete t.error; changed = true; }
    }
    if (changed) this.#save();
    return this.log;
  }

  list({ limit = 50 } = {}) {
    return this.log.slice(-limit).reverse().map(t => ({ ...t }));
  }
}
