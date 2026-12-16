// Exit node: a HyperDHT server that forwards subscribers' TCP connections to the internet.
//
// Each client TCP flow is one end-to-end encrypted HyperDHT connection (Noise IK; the client authenticates with its
// device key). The first thing on every connection is one request frame:
//   { op: 'info' }                                        signed quotes and public terms
//   { op: 'subscribe', lockId, secret?, devices, salt }   activate a PENDING tranche (with its secret) or join a
//                                                         CLAIMED one; devices + salt prove this key is on the plan
//   { op: 'free' }                                        join a free exit (no payment): allowed when the operator
//                                                         offers free access to everyone ('open') or to this device
//                                                         key ('invite'). Lasts free.sessionMinutes; clients renew.
//   { op: 'connect', host, port }                         open a TCP flow (only for a subscribed device)
// The exit answers with one frame { ok, ... } and, for a successful connect, then pipes raw bytes both ways.
//
// State that judges past payments is never re-derived from current settings: locks are checked against the quote
// signed into them, and admitted devices are kept in a small ledger on disk, so a restart or a price change does
// not lock out anyone who paid.
//
// Privacy: the exit never logs destinations, secrets or payloads; it keeps per-device and per-plan byte counts only.
//
// Free access needs no chain at all: an exit with no prices runs without a Trac RPC (for example on mainnet before it
// serves HTLC). Free devices are judged by wall-clock time, never by epoch, and each has its own daily byte cap.

import net from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { verifyLock, secretMatches, devicesMatch } from './subscription.mjs';
import { ByteReader, encodeFrame, pipeBoth } from './io.mjs';
import { ExitPolicy } from './policy.mjs';
import { EPOCH_SECONDS, PLANS, QUOTE_TTL_EPOCHS, MIN_PRICE } from './plans.mjs';
import { feeRecipientFor, FEE_RECIPIENTS, FEE_BPS, prefixOf } from './fee.mjs';
import { Listing, directoryTopic, LABEL_MAX } from './directory.mjs';
import { signQuote } from './quote.mjs';
import { units, parseUnits } from './units.mjs';
import { writeJsonPrivate } from './store.mjs';
import { usdToTnk } from './price.mjs';

const HEX32 = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;

export const EXIT_DEFAULTS = Object.freeze({
  handshakeTimeoutMs: 5_000,      // the whole first frame must arrive this fast
  maxUnsubscribed: 32,            // concurrent connections from devices without an active plan
  maxUnsubscribedPerKey: 2,       // ...and from any one of them
  reserveMs: 20_000,              // a handshake the firewall let through holds its slot this long for its connection
  maxFlowsPerDevice: 128,         // concurrent TCP flows per subscribed device
  maxFlowsPerPlan: 256,           // ...per plan (all of its devices together)
  maxFlows: 1024,                 // ...in total (keep under the process file limit: ulimit -n)
  connectTimeoutMs: 15_000,       // outbound TCP connect
  idleTimeoutMs: 10 * 60_000,     // a piped flow with no bytes either way for this long is closed
  epochRefreshMs: 30_000,         // how often to read the chain epoch
  selfRefreshMs: 60_000,          // how often to re-read this machine's own addresses
  sweepMs: 60_000,                // how often to cut sessions whose plan ended
  maxEpochStaleMs: 10 * 60_000,   // with no fresh epoch for this long, refuse new subscriptions (fail closed)
  maxEpochSkew: 2,                // the main and check RPC may differ by this many epochs
  subscribesPerMinute: 12,        // per device key
  maxBytesPerPlanPerDay: 0,       // fair-use cap per plan per UTC day, 0 = none
  shareLocalAddress: false,       // never tell clients the exit's LAN addresses (tests on one machine need true)
});

export const FREE_ACCESS = Object.freeze(['off', 'invite', 'open']);
export const FREE_DEFAULTS = Object.freeze({
  access: 'off',                  // off | invite (only device keys in `invites`) | open (anyone with the exit key)
  invites: [],                    // device keys (hex) allowed when access is 'invite'
  sessionMinutes: 60,             // a free admission lasts this long; a connected client renews it
  maxDevices: 50,                 // free devices admitted at once
  maxBytesPerDevicePerDay: 1e9,   // per free device per UTC day; 0 = none
});

export class Exit {
  /**
   * dht: a HyperDHT node. keyPair: the exit's DHT key pair (also signs quotes). rail: HtlcRail with a wallet that
   * submits claims (it needs no balance: claims are free and pay `operator`). checkRail: optional second RPC to
   * cross-check reads. operator: the payout address written into quotes. prices: { day?: '1.5', month?: '20' } in TNK.
   * quoteKeys: extra exit public keys (hex) of the same operator whose quotes this exit honours.
   * ledgerFile: where admitted devices are kept across restarts (none = memory only).
   */
  constructor({ dht, keyPair, rail = null, checkRail = null, operator, prices = {}, pricesUsd = {}, usd = null, bond = null, recipients, quoteKeys = [], policy = new ExitPolicy(), ledgerFile = null, options = {}, free = {}, listed = false, label = null, log = () => {} }) {
    this.free = { ...FREE_DEFAULTS, ...free, invites: new Set((free.invites ?? []).map(k => String(k).toLowerCase())) };
    if (!FREE_ACCESS.includes(this.free.access)) throw new Error(`free.access must be one of ${FREE_ACCESS.join(', ')}.`);
    // Plans priced in dollars need a dollar price source (usd, with get()); each quote then fixes the TNK amount.
    const usdPlans = usd ? Object.fromEntries(Object.entries(pricesUsd ?? {}).filter(([p]) => Object.hasOwn(PLANS, p))) : {};
    const paid = Object.keys(prices ?? {}).length > 0 || Object.keys(usdPlans).length > 0;
    if (!dht || !keyPair || !operator) throw new Error('Exit needs dht, keyPair and operator.');
    if (paid && !rail) throw new Error('Paid plans need a rail (a Trac RPC with native HTLC).');
    if (!paid && this.free.access === 'off') throw new Error('An exit needs prices, or free access (free.access invite or open).');
    this.dht = dht;
    this.keyPair = keyPair;
    this.listed = listed === true;  // announce this exit in the public directory (opt-in)
    this.label = typeof label === 'string' && label.trim() ? label.trim().slice(0, LABEL_MAX) : null;
    this.listing = null;
    this.rail = rail;
    this.checkRail = checkRail;
    this.operator = operator;
    this.prices = prices;
    this.pricesUsd = usdPlans;
    this.usd = usd;
    this.usdNow = null;            // the last dollar price read (UsdPrice shape); only ok prices are used
    // { address, sig }: the payout wallet's signature over this exit key, so the directory can show (and filter on) the
    // TNK the operator holds there: a deposit that never leaves their wallet.
    this.bond = bond && typeof bond.address === 'string' && /^[0-9a-f]{128}$/.test(bond.sig ?? '') ? { address: bond.address, sig: bond.sig } : null;
    this.recipients = recipients ?? FEE_RECIPIENTS;
    this.quoteKeys = [Buffer.from(keyPair.publicKey), ...quoteKeys.map(k => Buffer.from(k, 'hex'))];
    this.policy = policy;
    this.ledgerFile = ledgerFile;
    this.opts = { ...EXIT_DEFAULTS, ...options };
    this.log = log;
    this.devices = new Map();      // device key hex -> { dc, lockId, cutoff (BigInt) }
    this.freeDevices = new Map();  // device key hex -> { until (ms) }: free admissions, by wall-clock time
    this.locks = new Map();        // lockId -> { dc, cutoff (BigInt), am (base units string), here (claimed by us) }
    this.sockets = new Map();      // device key hex -> Set of open DHT sockets
    this.unsub = new Map();        // device key hex -> { reserved: [timers], open: n } (no active plan)
    this.unsubTotal = 0;
    this.flows = 0;
    this.flowsByDevice = new Map();
    this.flowsByPlan = new Map();
    this.bytes = new Map();        // device key hex -> { up, down }
    this.planBytes = new Map();    // dc -> { day, bytes }
    this.rate = new Map();         // device key hex -> { at, n } subscribe rate window
    this.queues = new Map();       // lockId -> Promise tail (one subscribe per lock at a time)
    this.epoch = null;             // { value: BigInt, at: ms }
    this.selfKnown = false;
    this.server = null;
    this.timers = [];
    this.closed = false;
    this.#loadLedger();
  }

  get publicKey() { return this.keyPair.publicKey; }

  async start() {
    if (this.rail) await this.refreshEpoch().catch(err => this.log(`epoch: ${err.message}`)); // subscriptions wait for an epoch
    // No LAN addresses in handshakes: clients have no business knowing the exit's local network.
    this.server = this.dht.createServer({ shareLocalAddress: this.opts.shareLocalAddress === true, firewall: remotePublicKey => this.#firewall(remotePublicKey) }, socket => this.#onConnection(socket));
    await this.server.listen(this.keyPair);
    this.refreshSelf();
    if (this.listed) this.listing = new Listing({ dht: this.dht, keyPair: this.keyPair, topic: directoryTopic(prefixOf(this.operator)), log: this.log }).start();
    const every = (ms, fn) => { const t = setInterval(fn, ms); t.unref?.(); this.timers.push(t); };
    if (this.rail) every(this.opts.epochRefreshMs, () => this.refreshEpoch().catch(err => this.log(`epoch: ${err.message}`)));
    if (Object.keys(this.pricesUsd).length) {
      await this.refreshUsd();
      every(60_000, () => this.refreshUsd());
    }
    every(this.opts.selfRefreshMs, () => this.refreshSelf());
    every(this.opts.sweepMs, () => this.sweep());
    return this;
  }

  async close() {
    this.closed = true;
    if (this.listing) await this.listing.stop();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const u of this.unsub.values()) for (const t of u.reserved) clearTimeout(t);
    for (const set of this.sockets.values()) for (const s of set) s.destroy();
    if (this.server) await this.server.close();
    this.#saveLedger();
  }

  /** Block every address of this machine (all interfaces, and the public address the DHT sees). */
  refreshSelf() {
    const hosts = [this.server?.address()?.host, this.dht.host, this.dht.remoteAddress?.()?.host].filter(h => h && net.isIP(h));
    this.policy.setSelf(hosts);
    this.selfKnown = hosts.length > 0;
    return this.selfKnown;
  }

  async refreshEpoch() {
    let value = await this.rail.currentEpoch();
    if (this.checkRail) {
      const other = await this.checkRail.currentEpoch();
      const diff = value > other ? value - other : other - value;
      if (diff > BigInt(this.opts.maxEpochSkew)) throw new Error('the two Trac RPCs disagree on the epoch');
      if (other > value) value = other;
    }
    // Never move backwards (a lagging node), so a session is never judged against an older epoch than we knew.
    if (this.epoch && value < this.epoch.value) value = this.epoch.value;
    this.epoch = { value, at: Date.now() };
    return value;
  }

  /**
   * The chain epoch now: the last one read, plus at most one epoch for the time since. Capped, so an RPC outage
   * cannot make the exit run ahead of the chain and cut sessions early. null when never read.
   */
  currentEpoch() {
    if (!this.epoch) return null;
    const elapsed = Math.floor((Date.now() - this.epoch.at) / (EPOCH_SECONDS * 1000));
    return this.epoch.value + (elapsed >= 1 ? 1n : 0n);
  }

  #epochFresh() { return this.epoch !== null && Date.now() - this.epoch.at <= this.opts.maxEpochStaleMs; }

  /** Cut every device whose plan has ended and forget finished plans. Returns the device keys dropped. */
  sweep() {
    const dropped = this.#sweepFree();
    const now = this.currentEpoch();
    if (now === null) return dropped;
    for (const [key, sub] of this.devices) {
      if (now < sub.cutoff) continue;
      this.devices.delete(key);
      for (const s of this.sockets.get(key) ?? []) s.destroy();
      dropped.push(key);
    }
    let changed = dropped.length > 0;
    for (const [id, l] of this.locks) if (now >= l.cutoff) { this.locks.delete(id); changed = true; }
    for (const key of this.bytes.keys()) if (!this.devices.has(key) && !this.flowsByDevice.has(key)) this.bytes.delete(key);
    const today = Math.floor(Date.now() / DAY_MS);
    for (const [dc, b] of this.planBytes) if (b.day !== today) this.planBytes.delete(dc);
    for (const [key, r] of this.rate) if (Date.now() - r.at > 60_000) this.rate.delete(key);
    if (changed) this.#saveLedger();
    return dropped;
  }

  isSubscribed(key) { return this.#paidSubscribed(key) || this.#freeSubscribed(key); }

  #paidSubscribed(key) {
    const sub = this.devices.get(key);
    const now = this.currentEpoch();
    return !!sub && now !== null && now < sub.cutoff;
  }

  #freeSubscribed(key) {
    const f = this.freeDevices.get(key);
    return !!f && Date.now() < f.until && this.#freeAllows(key);
  }

  // Whether the operator's current setting lets this device key in for free.
  #freeAllows(key) {
    return this.free.access === 'open' || (this.free.access === 'invite' && this.free.invites.has(key));
  }

  #sweepFree() {
    const dropped = [];
    for (const [key, f] of this.freeDevices) {
      if (Date.now() < f.until && this.#freeAllows(key)) continue;
      this.freeDevices.delete(key);
      if (!this.#paidSubscribed(key)) { for (const s of this.sockets.get(key) ?? []) s.destroy(); dropped.push(key); }
    }
    return dropped;
  }

  /** Admit device `key` for free, when the operator allows it. Returns the reply frame. */
  joinFree(key) {
    if (this.free.access === 'off') return { ok: false, code: 'not_free', error: 'This exit has no free access. See its prices with "tracvpn info".' };
    if (!this.#freeAllows(key)) return { ok: false, code: 'not_invited', error: 'This exit is free by invitation only, and this device is not invited. Send its operator your device key (tracvpn address).' };
    const r = this.rate.get(key);
    if (!r || Date.now() - r.at > 60_000) this.rate.set(key, { at: Date.now(), n: 1 });
    else if (++r.n > this.opts.subscribesPerMinute) return { ok: false, code: 'busy', error: 'Too many requests from this device. Wait a minute.' };
    this.#sweepFree();
    if (!this.freeDevices.has(key) && this.freeDevices.size >= this.free.maxDevices) return { ok: false, code: 'full', error: 'This free exit is full right now. Try again later.' };
    const until = Date.now() + this.free.sessionMinutes * 60_000;
    this.freeDevices.set(key, { until });
    return { ok: true, free: true, untilMs: until, ...(this.free.maxBytesPerDevicePerDay > 0 && { dailyBytes: this.free.maxBytesPerDevicePerDay }) };
  }

  /** Re-read the dollar price for plans priced in dollars. Without a confirmed price those plans are not offered. */
  async refreshUsd() {
    try {
      const was = this.usdNow?.ok;
      this.usdNow = await this.usd.get();
      if (was !== this.usdNow.ok) this.log(this.usdNow.ok ? `dollar prices on: $${this.usdNow.usd} per TNK` : `dollar-priced plans paused: ${this.usdNow.reason}`);
    } catch (err) { this.usdNow = null; this.log(`dollar price: ${err.message}`); }
  }

  /** TNK prices in force now: the TNK prices, with dollar-priced plans converted at the current confirmed price. */
  currentPrices() {
    const out = { ...this.prices };
    for (const [plan, usd] of Object.entries(this.pricesUsd)) {
      if (!this.usdNow?.ok) { if (!Object.hasOwn(this.prices, plan)) delete out[plan]; continue; }
      try {
        const tnk = usdToTnk(usd, this.usdNow);
        if (units(tnk) >= units(MIN_PRICE)) out[plan] = tnk;
      } catch {}
    }
    return out;
  }

  /** Public terms a client needs before paying: who gets paid, prices, fee, and a signed quote per plan. */
  info() {
    const extras = {
      ...(this.label && { label: this.label }),
      ...(this.bond && { bond: this.bond }),
      ...(Object.keys(this.pricesUsd).length && { pricesUsd: { ...this.pricesUsd } }),
    };
    const freeTerms = this.free.access === 'off' ? null
      : { access: this.free.access, sessionMinutes: this.free.sessionMinutes, ...(this.free.maxBytesPerDevicePerDay > 0 && { dailyBytes: this.free.maxBytesPerDevicePerDay }) };
    const now = this.currentEpoch();
    if (now === null || !this.#epochFresh()) {
      // Free access needs no chain: answer with the free terms only (no prices, no quotes).
      if (freeTerms) return { ok: true, v: 2, operator: this.operator, prices: {}, fee: { bps: 0, recipient: null }, epochSeconds: EPOCH_SECONDS, epoch: null, quotes: {}, free: freeTerms, ...extras };
      return { ok: false, code: 'not_ready', error: 'The exit cannot read the chain epoch right now. Try again shortly.' };
    }
    const fr = FEE_BPS > 0n ? feeRecipientFor(this.operator, this.recipients) : null; // 0.4+: no platform fee
    const bps = fr ? Number(FEE_BPS) : 0;
    const net = prefixOf(this.operator);
    const exp = (now + BigInt(QUOTE_TTL_EPOCHS)).toString();
    const quotes = {};
    const prices = this.currentPrices();
    for (const [plan, price] of Object.entries(prices)) {
      if (!Object.hasOwn(PLANS, plan)) continue;
      const pl = PLANS[plan];
      const terms = { net, ca: this.operator, plan, price: units(price).toString(), bps, fr, n: pl.tranches, p: pl.epochs / pl.tranches, exp };
      quotes[plan] = { ...terms, sig: signQuote(terms, this.keyPair.secretKey) };
    }
    return {
      ok: true, v: 2, operator: this.operator, prices, fee: { bps, recipient: fr },
      epochSeconds: EPOCH_SECONDS, epoch: now.toString(), quotes, ...(freeTerms && { free: freeTerms }), ...extras,
    };
  }

  stats() {
    let earned = 0n;
    let claimed = 0;
    for (const l of this.locks.values()) if (l.here) { earned += parseUnits(l.am) ?? 0n; claimed++; }
    let up = 0, down = 0;
    for (const b of this.bytes.values()) { up += b.up; down += b.down; }
    return {
      subscribedDevices: this.devices.size, freeDevices: [...this.freeDevices.values()].filter(f => Date.now() < f.until).length, freeAccess: this.free.access, flows: this.flows, unsubscribed: this.unsubTotal,
      activePlans: new Set([...this.devices.values()].map(d => d.dc)).size, claimedHere: claimed, earnedUnits: earned.toString(),
      bytesUp: up, bytesDown: down, epoch: this.currentEpoch()?.toString() ?? null, selfKnown: this.selfKnown,
    };
  }

  // HyperDHT calls this during the handshake; returning true rejects. A throw also rejects (hyperdht defaults to
  // firewalled). Subscribed devices always pass. Others take a slot here, at handshake time, so a burst of handshakes
  // cannot slip past the cap before any connection is counted; the slot passes to the connection when it arrives.
  #firewall(remotePublicKey) {
    if (this.closed) return true;
    const key = Buffer.from(remotePublicKey).toString('hex');
    if (this.isSubscribed(key)) return false;
    const u = this.unsub.get(key) ?? { reserved: [], open: 0 };
    if (this.unsubTotal >= this.opts.maxUnsubscribed || u.reserved.length + u.open >= this.opts.maxUnsubscribedPerKey) return true;
    const timer = setTimeout(() => {
      const i = u.reserved.indexOf(timer);
      if (i === -1) return;
      u.reserved.splice(i, 1);
      this.unsubTotal--;
      this.#dropUnsub(key, u);
    }, this.opts.reserveMs);
    timer.unref?.();
    u.reserved.push(timer);
    this.unsub.set(key, u);
    this.unsubTotal++;
    return false;
  }

  #dropUnsub(key, u) {
    if (u.reserved.length === 0 && u.open === 0 && this.unsub.get(key) === u) this.unsub.delete(key);
  }

  #track(key, socket) {
    let set = this.sockets.get(key);
    if (!set) this.sockets.set(key, set = new Set());
    set.add(socket);
    socket.on('close', () => {
      set.delete(socket);
      if (set.size === 0 && this.sockets.get(key) === set) this.sockets.delete(key);
    });
  }

  async #onConnection(socket) {
    socket.on('error', () => {});
    const key = Buffer.from(socket.remotePublicKey).toString('hex');
    const u = this.unsub.get(key);
    if (u?.reserved.length) {
      clearTimeout(u.reserved.shift()); // the slot taken at handshake time becomes this connection's
      u.open++;
      socket.once('close', () => { u.open--; this.unsubTotal--; this.#dropUnsub(key, u); });
    } else if (!this.isSubscribed(key)) {
      const v = u ?? { reserved: [], open: 0 };
      if (this.unsubTotal >= this.opts.maxUnsubscribed || v.open >= this.opts.maxUnsubscribedPerKey) { socket.destroy(); return; }
      this.unsub.set(key, v);
      v.open++;
      this.unsubTotal++;
      socket.once('close', () => { v.open--; this.unsubTotal--; this.#dropUnsub(key, v); });
    }
    this.#track(key, socket);
    const reader = new ByteReader(socket, { maxBytes: 4096, timeoutMs: this.opts.handshakeTimeoutMs });
    let msg;
    try { msg = await reader.readFrame(); } catch { socket.destroy(); return; }
    const reply = body => { try { socket.write(encodeFrame(body)); } catch { socket.destroy(); } };
    try {
      if (msg.op === 'info') {
        reply(this.info());
        socket.end();
        return;
      }
      if (msg.op === 'free') {
        reply(this.joinFree(key));
        socket.end();
        return;
      }
      if (msg.op === 'subscribe') {
        const result = await this.subscribe(key, msg);
        reply(result);
        socket.end();
        return;
      }
      if (msg.op === 'connect') return await this.#connect(key, socket, reader, msg, reply);
      reply({ ok: false, code: 'bad_request', error: 'Unknown request.' });
      socket.end();
    } catch (err) {
      this.log(`request failed: ${err?.message ?? err}`);
      reply({ ok: false, code: 'failure', error: 'The exit failed to handle the request.' });
      socket.destroy();
    }
  }

  /** Activate (PENDING + secret) or join (CLAIMED) a plan tranche for device `key`. Returns the reply frame. */
  async subscribe(key, { lockId, secret, devices, salt }) {
    if (!this.rail) return { ok: false, code: 'not_paid', error: 'This exit runs free access only; it sells no plans right now.' };
    if (typeof lockId !== 'string' || !HEX32.test(lockId)) return { ok: false, code: 'bad_request', error: 'Bad lock ID.' };
    if (secret !== undefined && (typeof secret !== 'string' || !HEX32.test(secret))) return { ok: false, code: 'bad_request', error: 'Bad secret.' };
    const proof = { devices, salt };
    const r = this.rate.get(key);
    if (!r || Date.now() - r.at > 60_000) this.rate.set(key, { at: Date.now(), n: 1 });
    else if (++r.n > this.opts.subscribesPerMinute) return { ok: false, code: 'busy', error: 'Too many requests from this device. Wait a minute.' };

    // Already admitted for this tranche (e.g. a reconnect): no chain read needed.
    const known = this.locks.get(lockId);
    const now = this.currentEpoch();
    if (known && now !== null && now < known.cutoff && devicesMatch(known.dc, proof, key)) {
      this.#admit(key, lockId, known.dc, known.cutoff);
      return { ok: true, cutoffEpoch: known.cutoff.toString() };
    }

    if (!this.#epochFresh()) {
      await this.refreshEpoch().catch(() => {});
      if (!this.#epochFresh()) return { ok: false, code: 'not_ready', error: 'The exit cannot read the chain epoch right now. Try again shortly.' };
    }
    // One subscribe per lock at a time, in arrival order.
    const prev = this.queues.get(lockId) ?? Promise.resolve();
    const work = prev.catch(() => {}).then(() => this.#subscribe(key, lockId, secret, proof));
    this.queues.set(lockId, work);
    try { return await work; } finally { if (this.queues.get(lockId) === work) this.queues.delete(lockId); }
  }

  async #read(lockId) {
    const escrow = await this.rail.get(lockId);
    if (!this.checkRail || !escrow) return escrow;
    const other = await this.checkRail.get(lockId);
    const same = other && ['status', 'hashLock', 'amount', 'additionalFeeAmount', 'additionalFeeRecipientAddress', 'claimRecipientAddress', 'refundEpoch', 'metadata']
      .every(f => String(other[f] ?? '') === String(escrow[f] ?? ''));
    if (!same) throw new Error('the two Trac RPCs disagree about this lock');
    return escrow;
  }

  async #subscribe(key, lockId, secret, proof) {
    const ctx = { quoteKeys: this.quoteKeys };
    let escrow;
    try { escrow = await this.#read(lockId); } catch (err) { this.log(`read: ${err.message}`); return { ok: false, code: 'not_ready', error: 'The exit cannot read the chain right now. Try again shortly.' }; }
    if (!escrow) return { ok: false, code: 'not_found', error: 'No such plan lock on chain (yet).' };
    let claimedHere = false;

    if (escrow.status === 'PENDING') {
      const check = verifyLock(escrow, { ...ctx, mode: 'activate', currentEpoch: this.currentEpoch() });
      if (!check.ok) return { ok: false, code: 'rejected', error: check.problems.join(' ') };
      if (!devicesMatch(check.dc, proof, key)) return { ok: false, code: 'rejected', error: 'This device is not on the plan.' };
      if (secret === undefined) return { ok: false, code: 'needs_secret', error: 'This part of the plan is not active yet.' };
      if (!secretMatches(escrow, secret)) return { ok: false, code: 'rejected', error: 'The secret does not open this lock.' };
      try {
        await this.rail.claim({ lockId, preimage: secret });
        claimedHere = true;
      } catch (err) {
        // Another exit of this operator may have claimed it first, or the claim is still confirming. Re-read.
        this.log(`claim ${lockId.slice(0, 8)}: ${err.message}`);
      }
      try { escrow = await this.#read(lockId); } catch { escrow = null; }
      if (escrow?.status !== 'CLAIMED') {
        return {
          ok: false, code: 'pending',
          error: `The exit could not confirm the activation yet. It can still activate until epoch ${check.window.refundEpoch}; try again in a few minutes. After that, if it is still not active, the lock can be refunded.`,
        };
      }
    }

    const check = verifyLock(escrow, { ...ctx, mode: 'admit', currentEpoch: this.currentEpoch() });
    if (!check.ok) return { ok: false, code: 'rejected', error: check.problems.join(' ') };
    if (!devicesMatch(check.dc, proof, key)) return { ok: false, code: 'rejected', error: 'This device is not on the plan.' };
    const prior = this.locks.get(lockId);
    this.locks.set(lockId, { dc: check.dc, cutoff: check.window.cutoff, am: escrow.amount, here: claimedHere || prior?.here === true });
    this.#admit(key, lockId, check.dc, check.window.cutoff);
    this.#saveLedger();
    return { ok: true, plan: check.plan, tranche: check.k, tranches: check.n, cutoffEpoch: check.window.cutoff.toString() };
  }

  #admit(key, lockId, dc, cutoff) {
    const cur = this.devices.get(key);
    if (!cur || cur.cutoff < cutoff) this.devices.set(key, { dc, lockId, cutoff });
  }

  async #connect(key, socket, reader, { host, port }, reply) {
    const refuse = (code, error) => { reply({ ok: false, code, error }); socket.end(); };
    // A paid plan wins over free access; free devices are counted one by one ("free:<key>").
    const paid = this.#paidSubscribed(key);
    if (!paid && !this.#freeSubscribed(key)) return refuse('not_subscribed', 'No active plan for this device.');
    if (!this.selfKnown) return refuse('not_ready', 'The exit is still starting. Try again shortly.');
    const dc = paid ? this.devices.get(key).dc : `free:${key}`;
    const cap = paid ? this.opts.maxBytesPerPlanPerDay : this.free.maxBytesPerDevicePerDay;
    if (cap > 0) {
      const b = this.planBytes.get(dc);
      if (b && b.day === Math.floor(Date.now() / DAY_MS) && b.bytes >= cap) {
        return refuse('quota', paid ? 'This plan reached the exit\'s daily fair-use limit.' : 'This device reached the free exit\'s daily limit. Try again tomorrow (UTC).');
      }
    }
    const deviceFlows = this.flowsByDevice.get(key) ?? 0;
    const planFlows = this.flowsByPlan.get(dc) ?? 0;
    if (this.flows >= this.opts.maxFlows || deviceFlows >= this.opts.maxFlowsPerDevice || planFlows >= this.opts.maxFlowsPerPlan) {
      return refuse('busy', 'Too many open connections.');
    }
    // Take the slot before resolving, so lookups in flight count against the limits too.
    this.flows++;
    this.flowsByDevice.set(key, deviceFlows + 1);
    this.flowsByPlan.set(dc, planFlows + 1);
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      this.flows--;
      const n = (this.flowsByDevice.get(key) ?? 1) - 1;
      if (n > 0) this.flowsByDevice.set(key, n); else this.flowsByDevice.delete(key);
      const m = (this.flowsByPlan.get(dc) ?? 1) - 1;
      if (m > 0) this.flowsByPlan.set(dc, m); else this.flowsByPlan.delete(dc);
    };

    let decision;
    try { decision = await this.policy.check(host, port); } catch { decision = { ok: false, code: 'failure' }; }
    if (!decision.ok) { releaseSlot(); return refuse(decision.code, 'The exit does not allow this destination.'); }
    if (socket.destroyed) { releaseSlot(); return; }

    const target = net.connect({ host: decision.address, port, family: decision.family, allowHalfOpen: true });
    target.setTimeout(this.opts.connectTimeoutMs);
    let settled = false;
    const failed = code => {
      if (settled) return;
      settled = true;
      releaseSlot();
      target.destroy();
      refuse(code, 'The exit could not reach the destination.');
    };
    target.on('error', err => failed(err?.code === 'ECONNREFUSED' ? 'refused' : 'unreachable'));
    target.once('timeout', () => failed('timeout'));
    target.once('connect', () => {
      if (settled) return;
      settled = true;
      target.removeAllListeners('timeout');
      target.setTimeout(0);
      if (socket.destroyed) { releaseSlot(); target.destroy(); return; }
      reply({ ok: true });
      const { rest, ended } = reader.release();
      const meter = this.bytes.get(key) ?? { up: 0, down: 0 };
      this.bytes.set(key, meter);
      const day = Math.floor(Date.now() / DAY_MS);
      let pb = this.planBytes.get(dc);
      if (!pb || pb.day !== day) this.planBytes.set(dc, pb = { day, bytes: 0 });
      pipeBoth(socket, target, {
        restA: rest, endedA: ended, idleMs: this.opts.idleTimeoutMs,
        onBytes: (dir, n) => { if (dir === 'aToB') meter.up += n; else meter.down += n; pb.bytes += n; },
        onDone: releaseSlot,
      });
    });
  }

  #loadLedger() {
    if (!this.ledgerFile || !existsSync(this.ledgerFile)) return;
    let data;
    try { data = JSON.parse(readFileSync(this.ledgerFile, 'utf8')); } catch { this.log('ledger unreadable; starting empty'); return; }
    const big = v => (/^\d{1,19}$/.test(String(v)) ? BigInt(v) : null);
    for (const [id, l] of Object.entries(data?.locks ?? {})) {
      if (HEX32.test(id) && HEX32.test(l?.dc ?? '') && big(l.cutoff) !== null) this.locks.set(id, { dc: l.dc, cutoff: big(l.cutoff), am: String(l.am ?? '0'), here: l.here === true });
    }
    for (const [key, d] of Object.entries(data?.devices ?? {})) {
      if (HEX32.test(key) && HEX32.test(d?.dc ?? '') && HEX32.test(d?.lockId ?? '') && big(d.cutoff) !== null) this.devices.set(key, { dc: d.dc, lockId: d.lockId, cutoff: big(d.cutoff) });
    }
  }

  #saveLedger() {
    if (!this.ledgerFile) return;
    const locks = Object.fromEntries([...this.locks].map(([id, l]) => [id, { dc: l.dc, cutoff: l.cutoff.toString(), am: l.am, here: l.here }]));
    const devices = Object.fromEntries([...this.devices].map(([k, d]) => [k, { dc: d.dc, lockId: d.lockId, cutoff: d.cutoff.toString() }]));
    try { writeJsonPrivate(this.ledgerFile, { v: 1, locks, devices }); } catch (err) { this.log(`ledger not saved: ${err.message}`); }
  }
}
