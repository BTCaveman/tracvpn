// A running connection: the local SOCKS5 proxy for one plan, kept alive across the plan's tranches.
//
// Every 30 seconds it reads the chain epoch and, when the next tranche is about to begin (REVEAL_LEAD_EPOCHS before
// its start), hands that tranche's secret to the exit, and only then. That staging is what limits an exit that stops
// serving to the tranche in progress: the client keeps every later secret, and refunds those locks.
import { Client } from './client.mjs';
import { trancheWindow, REVEAL_LEAD_EPOCHS } from './plans.mjs';
import { clean } from './text.mjs';

export class PlanSession {
  constructor({ app, planId, port = 1080, auth = null, onEvent = () => {}, tickMs = 30_000 }) {
    this.app = app;
    this.planId = planId;
    this.port = port;
    this.auth = auth;
    this.onEvent = onEvent;
    this.tickMs = tickMs;
    this.client = null;
    this.dht = null;
    this.timer = null;
    this.cutoff = null;     // BigInt epoch the current admission lasts until
    this.joinedLock = null; // the latest lock this run is admitted on (used to re-join)
    this.joined = new Set(); // every lock this run is admitted on
  }

  async #ctx() {
    const wallet = await this.app.wallet();
    const store = this.app.store(wallet);
    const record = store.get(this.planId);
    if (!record) throw new Error('That is not one of your plans.');
    return { store, record, rail: this.app.rail(wallet) };
  }

  async start() {
    const { record } = await this.#ctx();
    this.dht = this.app.makeDht();
    this.client = new Client({ dht: this.dht, keyPair: this.app.planKeyFor(record), exitKey: record.exitKey, options: this.app.clientOptions });
    this.client.onRejoin = async () => {
      const { record: r } = await this.#ctx();
      const t = r.tranches.find(x => x.lockId === this.joinedLock);
      return t ? { lockId: t.lockId, devices: r.devices, salt: r.salt } : null;
    };
    try {
      const first = await this.tick();
      if (!first.admitted) throw new Error(first.reason ?? 'The exit did not accept the plan.');
      await this.client.listenSocks({ host: '127.0.0.1', port: this.port, auth: this.auth });
    } catch (err) {
      await this.stop();
      throw err;
    }
    this.timer = setInterval(() => this.tick().catch(err => this.onEvent({ type: 'error', error: clean(err.message) })), this.tickMs);
    this.timer.unref?.();
    return { port: this.port, cutoffEpoch: this.cutoff?.toString() ?? null };
  }

  /** Make sure this device is admitted for the tranche in force, and activate the next one when it is due. */
  async tick() {
    const { store, record, rail } = await this.#ctx();
    const now = await rail.currentEpoch();
    let admitted = this.cutoff !== null && now < this.cutoff;
    let reason = null;
    for (const t of [...record.tranches].sort((a, b) => a.k - b.k)) {
      if (!t.lockId || t.state === 'refunded') continue;
      const w = trancheWindow(record.start, record.p, t.k);
      if (now >= w.cutoff) continue;                              // over
      const due = now >= w.start - BigInt(REVEAL_LEAD_EPOCHS);    // in force, or about to be
      if (!due) break;                                            // later tranches wait their turn
      if (this.joined.has(t.lockId)) continue;
      const withSecret = t.state !== 'active' && t.secret;
      if (t.state !== 'active' && !t.secret && t.state !== 'shared') continue;
      if (withSecret && now >= w.refundEpoch) { reason = `Part ${t.k + 1} was not activated in time; it can be refunded.`; continue; }
      const res = await this.client.subscribe({ lockId: t.lockId, ...(withSecret && { secret: t.secret }), devices: record.devices, salt: record.salt });
      if (res?.ok === true) {
        if (withSecret) store.update(all => { all[this.planId].tranches.find(x => x.k === t.k).state = 'active'; });
        const cutoff = /^\d{1,19}$/.test(res.cutoffEpoch ?? '') ? BigInt(res.cutoffEpoch) : w.cutoff;
        if (this.cutoff === null || cutoff > this.cutoff) this.cutoff = cutoff;
        this.joinedLock = t.lockId;
        this.joined.add(t.lockId);
        admitted = true;
        this.onEvent({ type: withSecret ? 'activated' : 'joined', k: t.k, cutoffEpoch: this.cutoff.toString() });
      } else {
        reason = clean(res?.error) || 'The exit did not accept the plan.';
        this.onEvent({ type: 'refused', k: t.k, code: clean(res?.code, 32), error: reason });
      }
    }
    if (!admitted && !reason) reason = 'No part of this plan is in force now.';
    return { admitted, reason, epoch: now.toString(), cutoffEpoch: this.cutoff?.toString() ?? null };
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.client?.close().catch(() => {});
    await this.dht?.destroy({ force: true }).catch(() => {});
    this.client = null;
    this.dht = null;
  }
}

/**
 * A connection to a free exit: no plan, no chain. Joins with this device's own key (the one an operator invites) and
 * renews the admission well before it runs out, for as long as the proxy runs.
 */
export class FreeSession {
  constructor({ app, exitKey, port = 1080, auth = null, onEvent = () => {}, renewMs = null }) {
    this.app = app;
    this.exitKey = exitKey;
    this.port = port;
    this.auth = auth;
    this.onEvent = onEvent;
    this.renewMs = renewMs;
    this.client = null;
    this.dht = null;
    this.timer = null;
    this.until = null; // ms the current admission lasts until
  }

  async start() {
    this.dht = this.app.makeDht();
    this.client = new Client({ dht: this.dht, keyPair: this.app.deviceKey(), exitKey: this.exitKey, options: this.app.clientOptions });
    try {
      const first = await this.tick();
      if (!first.admitted) throw Object.assign(new Error(first.reason ?? 'The exit did not let this device in.'), { code: first.code });
      await this.client.listenSocks({ host: '127.0.0.1', port: this.port, auth: this.auth });
    } catch (err) {
      await this.stop();
      throw err;
    }
    // Renew at half the admission time (at least every minute, at most every 15 minutes).
    const every = this.renewMs ?? Math.min(15 * 60_000, Math.max(60_000, Math.floor((this.until - Date.now()) / 2)));
    this.timer = setInterval(() => this.tick().catch(err => this.onEvent({ type: 'error', error: clean(err.message) })), every);
    this.timer.unref?.();
    return { port: this.port, free: true, until: new Date(this.until).toISOString() };
  }

  async tick() {
    const res = await this.client.joinFree();
    if (res?.ok === true) {
      const fresh = this.until === null;
      this.until = Number.isFinite(res.untilMs) ? res.untilMs : Date.now() + 60 * 60_000;
      this.onEvent({ type: fresh ? 'joined' : 'renewed', free: true, until: new Date(this.until).toISOString() });
      return { admitted: true, until: this.until };
    }
    const reason = clean(res?.error) || 'The exit did not let this device in.';
    this.onEvent({ type: 'refused', free: true, code: clean(res?.code, 32), error: reason });
    return { admitted: false, reason, code: clean(res?.code, 32) };
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.client?.close().catch(() => {});
    await this.dht?.destroy({ force: true }).catch(() => {});
    this.client = null;
    this.dht = null;
  }
}
