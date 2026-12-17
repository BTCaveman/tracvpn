// Tips on Ethereum: a plain TAP transfer to an exit's operator (or to TracVPN, when it has an Ethereum address).
// Same rules as the Trac tipper (tip.mjs): quoted first, sent only with the exact amount confirmed, capped per tip,
// written to the tips log before it is broadcast, never sent twice by accident. The network fee is paid in ETH.
import { existsSync, readFileSync } from 'node:fs';
import { units, tnk } from '../units.mjs';
import { normalizeAddress } from './core.mjs';
import { formatEth } from '../rails/eth.mjs';
import { writeJsonPrivate } from '../store.mjs';

const REPEAT_MS = 2 * 60_000;
const AMOUNT = /^(0|[1-9]\d{0,11})(\.\d{1,18})?$/;
export const TAP_TIP_DEFAULT_MAX = '20';

export class EthTipper {
  constructor({ rail, logFile, maxTap = TAP_TIP_DEFAULT_MAX, now = () => Date.now() }) {
    this.rail = rail;
    this.network = rail.network;
    this.symbol = rail.network.token.symbol;
    this.logFile = logFile;
    this.max = units(String(maxTap ?? TAP_TIP_DEFAULT_MAX));
    this.now = now;
    let log = [];
    try { if (logFile && existsSync(logFile)) log = JSON.parse(readFileSync(logFile, 'utf8')); } catch {}
    this.log = Array.isArray(log) ? log : [];
  }

  #save() { if (this.logFile) writeJsonPrivate(this.logFile, this.log); }

  #check(to, amount) {
    const s = String(amount ?? '').trim();
    if (!AMOUNT.test(s)) throw new Error(`Give the tip in ${this.symbol}, e.g. "1" or "0.5".`);
    const addr = normalizeAddress(to);
    if (addr === this.rail.address) throw new Error('You cannot tip yourself.');
    const amountUnits = units(s);
    if (amountUnits <= 0n) throw new Error(`A tip must be more than 0 ${this.symbol}.`);
    if (amountUnits > this.max) throw new Error(`Tips are at most ${tnk(this.max)} ${this.symbol} each (setting tips.maxTap).`);
    return { addr, amountUnits };
  }

  /** What a tip would cost: the tip in TAP plus the network fee in ETH. Moves nothing. */
  async quote({ to, amount }) {
    const { addr, amountUnits } = this.#check(to, amount);
    const [balance, gasBalance, gas] = await Promise.all([this.rail.balance(), this.rail.gasBalance(), this.rail.gasQuote({ transfers: 1 })]);
    return {
      to: addr, token: this.symbol, amount: tnk(amountUnits), total: tnk(amountUnits), balance: tnk(balance),
      gas: { token: this.network.gasToken, estimate: formatEth(gas.estimate), max: formatEth(gas.max), enough: gasBalance >= gas.max },
      enough: balance >= amountUnits && gasBalance >= gas.max, network: this.network.id, refundable: false,
    };
  }

  /** Send a tip. confirmTotal must equal the quote's total. Returns { tx, confirmed, ... }. Never retried. */
  async send({ to, amount, confirmTotal, memo = {}, again = false }) {
    const { addr, amountUnits } = this.#check(to, amount);
    const q = await this.quote({ to, amount });
    if (confirmTotal === undefined || confirmTotal === null) throw new Error(`Confirm the total first: pass the exact total, ${q.total} ${this.symbol}.`);
    let confirmed;
    try { confirmed = units(String(confirmTotal)); } catch { throw new Error(`The confirmed total must be a ${this.symbol} amount.`); }
    if (confirmed !== amountUnits) throw new Error(`The confirmed total must be exactly ${q.total} ${this.symbol}.`);
    if (!q.enough) throw new Error(q.gas.enough ? `Not enough ${this.symbol}: the tip needs ${q.total} and the balance is ${q.balance}.` : `Not enough ${q.gas.token} for the network fee (up to ${q.gas.max} ${q.gas.token}).`);
    const recent = this.log.find(t => t.to === addr && t.amount === amountUnits.toString() && this.now() - t.at < REPEAT_MS);
    if (recent && !again) throw new Error(`You sent this tip ${Math.round((this.now() - recent.at) / 1000)} s ago (${recent.status}). To send it again anyway, pass again: true.`);
    const entry = { at: this.now(), network: this.network.id, tx: null, to: addr, amount: amountUnits.toString(), amountText: tnk(amountUnits), token: this.symbol, status: 'sending', ...memo };
    this.log.push(entry);
    if (this.log.length > 1000) this.log.splice(0, this.log.length - 1000);
    try {
      await this.rail.transfer({ to: addr, amount: amountUnits }, {
        onPrepared: ({ tx, nonce }) => { entry.tx = tx; entry.nonce = nonce; this.#save(); },
        onBroadcast: () => { entry.status = 'sent'; this.#save(); },
      });
    } catch (error) {
      entry.status = entry.tx ? 'unknown' : 'failed';
      entry.error = String(error.message).slice(0, 200);
      this.#save();
      if (!entry.tx) throw error;
      throw new Error(`${error.message} The tip may or may not have gone through: check transaction ${entry.tx} before sending again.`);
    }
    entry.status = 'confirmed';
    this.#save();
    return { tx: entry.tx, confirmed: true, amount: entry.amountText, token: this.symbol, to: addr };
  }

  /** Recheck tips that were sent but not seen mined yet. */
  async refresh() {
    let changed = false;
    for (const t of this.log) {
      if ((t.status !== 'sent' && t.status !== 'unknown') || !t.tx || t.network !== this.network.id) continue;
      if (this.now() - t.at > 7 * 86_400_000) continue;
      const s = await this.rail.txState(t.tx, { nonce: t.nonce ?? null }).catch(() => null);
      if (s?.state === 'mined') { t.status = 'confirmed'; delete t.error; changed = true; }
      else if (s?.state === 'reverted' || s?.state === 'dropped') { t.status = 'failed'; changed = true; }
    }
    if (changed) this.#save();
    return this.log;
  }

  /** Tips on this network, newest first: { total, tips }. */
  list({ offset = 0, limit = 50 } = {}) {
    const mine = this.log.filter(t => t.network === this.network.id).reverse();
    return { total: mine.length, tips: mine.slice(offset, offset + limit).map(t => ({ ...t })) };
  }
}
