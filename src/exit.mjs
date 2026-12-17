// Exit node: a HyperDHT server that forwards subscribers' TCP connections to the internet.
//
// Each client TCP flow is one end-to-end encrypted HyperDHT connection (Noise IK; the client authenticates with its
// device key). The first thing on every connection is one request frame:
//   { op: 'info' }                                        signed quotes and public terms
//   { op: 'subscribe', lockId, secret?, devices, salt, md? }
//                                                         activate a PENDING tranche (with its secret) or join a
//                                                         CLAIMED one; devices + salt prove this key is on the plan;
//                                                         md (hex) is the lock's plan record, required on Ethereum
//   { op: 'free' }                                        join a free exit (no payment): allowed when the operator
//                                                         offers free access to everyone ('open') or to this device
//                                                         key ('invite'). Lasts free.sessionMinutes; clients renew.
//   { op: 'connect', host, port }                         open a TCP flow (only for a subscribed device)
//   { op: 'session', window? }                            (since 0.7) one connection for all of a device's flows:
//                                                         after the reply the connection carries mux frames
//                                                         (src/mux.mjs), each flow checked like a connect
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
import { EPOCH_SECONDS, PLANS, QUOTE_TTL_EPOCHS, trancheWindow } from './plans.mjs';
import { feeRecipientFor, FEE_RECIPIENTS, FEE_BPS, prefixOf } from './fee.mjs';
import { Listing, directoryTopic, LABEL_MAX } from './directory.mjs';
import { signQuote } from './quote.mjs';
import { units, parseUnits } from './units.mjs';
import { writeJsonPrivate } from './store.mjs';
import { networkByNet } from './networks.mjs';
import { Mux, clampWindow } from './mux.mjs';
import { ExitUdp } from './udp.mjs';

const HEX32 = /^[0-9a-f]{64}$/;
const MD_HEX = /^([0-9a-f]{2}){1,1024}$/;
const DAY_MS = 86_400_000;
const TRAFFIC_SECONDS = 30;
const PAID_PROBE_MS = 30_000;
const TRIAL_BYTES = 2 * 1024 * 1024;
const TRIAL_FLOWS = 4;
const TRIAL_HOUR_MS = 60 * 60_000;
const TRIALS_PER_HOUR = 3;
const TRIALS_PER_LOCK = 3;      // a failed test (a short outage on either side) can be repeated before the claim window ends
const MAX_TRIAL_RECORDS = 4096;
const paidFull = () => ({ ok: false, code: 'full', error: 'This exit is full for paid devices. If your lock is still pending, you can refund it after its refund time.' });
const stopping = () => ({ ok: false, code: 'not_ready', error: 'The exit is shutting down. Try again shortly.' });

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
  maxPaidDevices: 0,             // active paid devices, 0 = no cap
  capacityMbps: 0,               // aggregate traffic capacity, 0 = unknown
  trialMs: 60_000,                // may be shortened in local tests
  trafficClock: () => performance.now(),
  shareLocalAddress: false,       // never tell clients the exit's LAN addresses (tests on one machine need true)
  maxSessionsPerDevice: 4,        // session connections per device (each carries many flows)
  sessionWindow: 256 * 1024,      // bytes per flow a client may have in flight towards the exit
  keepAliveMs: 5_000,             // session keep-alive (also keeps NAT mappings open)
  sessionIdleMs: 30_000,          // a session that received nothing this long is closed: clients send keep-alives every
                                  // 5 s, and a silent session would hold one of the device's session slots for good
  maxUdpPerDevice: 256,           // UDP associations per device (a desktop in Everything mode: DNS, QUIC, P2P apps)
  maxUdp: 2048,                   // ...in total
  udpPpsPerDevice: 4000,          // datagrams per second per device, both directions together
});

export const UDP_MODES = Object.freeze(['paid', 'all', 'off']); // who gets UDP: paid plans only (default), also free, nobody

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
   * network: the payment network record (networks.mjs); by default the Trac network of the operator's address. On
   * Ethereum, rail is an EthTapRail whose wallet pays the gas for claims (the TAP goes to `operator`).
   */
  constructor({ dht, keyPair, rail = null, checkRail = null, operator, prices = {}, recipients, quoteKeys = [], policy = new ExitPolicy(), ledgerFile = null, options = {}, free = {}, listed = false, label = null, network = null, udp = 'paid', log = () => {} }) {
    if (!UDP_MODES.includes(udp)) throw new Error(`udp must be one of ${UDP_MODES.join(', ')}.`);
    this.udp = udp;
    this.free = { ...FREE_DEFAULTS, ...free, invites: new Set((free.invites ?? []).map(k => String(k).toLowerCase())) };
    if (!FREE_ACCESS.includes(this.free.access)) throw new Error(`free.access must be one of ${FREE_ACCESS.join(', ')}.`);
    const paid = Object.keys(prices ?? {}).length > 0;
    if (!dht || !keyPair || !operator) throw new Error('Exit needs dht, keyPair and operator.');
    if (paid && !rail) throw new Error('Paid plans need a rail (a Trac RPC with native HTLC).');
    if (!paid && this.free.access === 'off') throw new Error('An exit needs prices, or free access (free.access invite or open).');
    this.network = network ?? networkByNet(prefixOf(operator));
    if (!this.network) throw new Error('The exit\'s network is unknown: give `network`, or a Trac operator address.');
    this.evm = this.network.kind === 'evm';
    if (this.evm && checkRail) throw new Error('On Ethereum an exit reads one RPC; there is no check RPC.');
    this.dht = dht;
    this.keyPair = keyPair;
    this.listed = listed === true;  // announce this exit in the public directory (opt-in)
    this.label = typeof label === 'string' && label.trim() ? label.trim().slice(0, LABEL_MAX) : null;
    this.listing = null;
    this.rail = rail;
    this.checkRail = checkRail;
    this.operator = operator;
    this.prices = prices;
    this.recipients = recipients ?? FEE_RECIPIENTS;
    this.quoteKeys = [Buffer.from(keyPair.publicKey), ...quoteKeys.map(k => Buffer.from(k, 'hex'))];
    this.policy = policy;
    this.ledgerFile = ledgerFile;
    this.opts = { ...EXIT_DEFAULTS, ...options };
    this.log = log;
    this.devices = new Map();      // device key hex -> { dc, lockId, cutoff (BigInt) }
    this.freeDevices = new Map();  // device key hex -> { until (ms) }: free admissions, by wall-clock time
    this.paidHistory = new Map();  // device + plan -> final cutoff, for later tranches after a gap
    this.paidSlots = new Map();    // device -> reserved slot for a verified pending lock
    this.trials = new Map();       // device -> current trial and its sockets
    this.trialLocks = new Map();   // lock -> { refund epoch, trials started }, kept after each trial ends
    this.trialRate = new Map();    // device -> start times within the past hour
    this.locks = new Map();        // lockId -> { dc, cutoff (BigInt), am (base units string), here (claimed by us) }
    this.sockets = new Map();      // device key hex -> Set of open DHT sockets
    this.unsub = new Map();        // device key hex -> { reserved: [timers], open: n } (no active plan)
    this.unsubTotal = 0;
    this.flows = 0;
    this.flowsByDevice = new Map();
    this.flowsByPlan = new Map();
    this.sessionsByDevice = new Map();
    this.udpByDevice = new Map();
    this.udpTotal = 0;
    this.udpRate = new Map();      // device key hex -> { sec, n }
    this.bytes = new Map();        // device key hex -> { up, down }
    this.traffic = Array.from({ length: TRAFFIC_SECONDS }, () => ({ second: -1, bytes: 0 }));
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
    this.sweep(); // discard expired ledger entries before publishing capacity
    // No LAN addresses in handshakes: clients have no business knowing the exit's local network.
    this.server = this.dht.createServer({ shareLocalAddress: this.opts.shareLocalAddress === true, firewall: remotePublicKey => this.#firewall(remotePublicKey) }, socket => this.#onConnection(socket));
    await this.server.listen(this.keyPair);
    this.refreshSelf();
    if (this.listed) this.listing = new Listing({ dht: this.dht, keyPair: this.keyPair, topic: directoryTopic(this.network.net), log: this.log }).start();
    const every = (ms, fn) => { const t = setInterval(fn, ms); t.unref?.(); this.timers.push(t); };
    if (this.rail) every(this.opts.epochRefreshMs, () => this.refreshEpoch().catch(err => this.log(`epoch: ${err.message}`)));
    every(this.opts.selfRefreshMs, () => this.refreshSelf());
    every(this.opts.sweepMs, () => this.sweep());
    return this;
  }

  async close() {
    this.closed = true;
    if (this.listing) await this.listing.stop();
    for (const t of this.timers) clearInterval(t);
    for (const slot of this.paidSlots.values()) clearTimeout(slot.timer);
    for (const [key, trial] of this.trials) this.#endTrial(key, trial);
    this.timers = [];
    for (const u of this.unsub.values()) for (const t of u.reserved) clearTimeout(t);
    for (const set of this.sockets.values()) for (const s of set) s.destroy();
    if (this.server) await this.server.close();
    this.#saveLedger(true);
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
    this.#pruneTrialRecords(now);
    for (const [key, sub] of this.devices) {
      if (now < sub.cutoff) continue;
      this.devices.delete(key);
      for (const s of this.sockets.get(key) ?? []) if (!this.trials.get(key)?.sockets.has(s)) s.destroy();
      dropped.push(key);
    }
    let changed = dropped.length > 0;
    for (const [id, cutoff] of this.paidHistory) if (now >= cutoff) { this.paidHistory.delete(id); changed = true; }
    for (const [key, slot] of this.paidSlots) if (slot.cutoff !== undefined && now >= slot.cutoff) { this.#releasePaidSlot(key); changed = true; }
    for (const [id, l] of this.locks) if (now >= l.cutoff) { this.locks.delete(id); changed = true; }
    for (const key of this.bytes.keys()) if (!this.devices.has(key) && !this.flowsByDevice.has(key)) this.bytes.delete(key);
    const today = Math.floor(Date.now() / DAY_MS);
    for (const [dc, b] of this.planBytes) if (b.day !== today) this.planBytes.delete(dc);
    for (const [key, r] of this.rate) if (Date.now() - r.at > 60_000) this.rate.delete(key);
    const sec = Math.floor(Date.now() / 1000);
    for (const [key, r] of this.udpRate) if (r.sec !== sec) this.udpRate.delete(key);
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
      if (!this.#paidSubscribed(key)) {
        for (const s of this.sockets.get(key) ?? []) if (!this.trials.get(key)?.sockets.has(s)) s.destroy();
        dropped.push(key);
      }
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
    this.#endTrial(key);
    return { ok: true, free: true, untilMs: until, ...(this.free.maxBytesPerDevicePerDay > 0 && { dailyBytes: this.free.maxBytesPerDevicePerDay }) };
  }

  #paidDeviceRatio() {
    return this.rail && this.opts.maxPaidDevices > 0 ? (this.devices.size + this.paidSlots.size) / this.opts.maxPaidDevices : 0;
  }

  loadStatus() {
    // Admission maps are pruned by the periodic sweep. No ledger or device scan on public info requests.
    const paid = this.rail && this.opts.maxPaidDevices > 0 ? this.devices.size / this.opts.maxPaidDevices : 0;
    const freeOffered = this.free.access !== 'off';
    const free = freeOffered ? this.freeDevices.size / this.free.maxDevices : 0;
    const full = { paid: this.#paidDeviceRatio() >= 1, free: free >= 1 };
    const paidOffered = Object.keys(this.prices).length > 0;
    if ((full.paid || full.free) && (!paidOffered || full.paid) && (!freeOffered || full.free)) return { load: 'full', full };
    let traffic = 0;
    if (this.opts.capacityMbps > 0) {
      const current = Math.floor(this.opts.trafficClock() / 1000);
      for (const bucket of this.traffic) if (current - bucket.second < TRAFFIC_SECONDS) traffic += bucket.bytes;
    }
    const trafficRatio = this.opts.capacityMbps > 0 ? traffic * 8 / (TRAFFIC_SECONDS * 1e6 * this.opts.capacityMbps) : 0;
    const ratio = Math.max(full.paid ? 0 : paid, full.free ? 0 : free, trafficRatio);
    return { load: ratio >= 0.8 ? 'high' : ratio >= 0.5 ? 'medium' : 'low', full };
  }

  /** Public terms a client needs before paying: who gets paid, prices, fee, and a signed quote per plan. */
  info() {
    const load = this.loadStatus();
    const freeTerms = this.free.access === 'off' ? null
      : { access: this.free.access, sessionMinutes: this.free.sessionMinutes, ...(this.free.maxBytesPerDevicePerDay > 0 && { dailyBytes: this.free.maxBytesPerDevicePerDay }) };
    const now = this.currentEpoch();
    if (now === null || !this.#epochFresh()) {
      // Free access needs no chain: answer with the free terms only (no prices, no quotes).
      if (freeTerms) return { ok: true, v: 2, operator: this.operator, prices: {}, fee: { bps: 0, recipient: null }, epochSeconds: EPOCH_SECONDS, epoch: null, quotes: {}, free: freeTerms, features: this.#features(), ...load, ...(this.label && { label: this.label }) };
      return { ok: false, code: 'not_ready', error: 'The exit cannot read the chain epoch right now. Try again shortly.', quotes: {}, ...load };
    }
    const fr = FEE_BPS > 0n && !this.evm ? feeRecipientFor(this.operator, this.recipients) : null; // 0.4+: no platform fee
    const bps = fr ? Number(FEE_BPS) : 0;
    const net = this.network.net;
    const exp = (now + BigInt(QUOTE_TTL_EPOCHS)).toString();
    const quotes = {};
    for (const [plan, price] of Object.entries(load.full.paid ? {} : this.prices)) {
      if (!Object.hasOwn(PLANS, plan)) continue;
      const pl = PLANS[plan];
      const terms = { net, ca: this.operator, plan, price: units(price).toString(), bps, fr, n: pl.tranches, p: pl.epochs / pl.tranches, exp };
      quotes[plan] = { ...terms, sig: signQuote(terms, this.keyPair.secretKey) };
    }
    return {
      ok: true, v: 2, operator: this.operator, network: net, token: this.network.token.symbol, prices: { ...this.prices }, fee: { bps, recipient: fr },
      epochSeconds: EPOCH_SECONDS, epoch: now.toString(), quotes, ...(freeTerms && { free: freeTerms }), features: this.#features(), ...(this.label && { label: this.label }),
      ...load,
    };
  }

  // What this exit can do beyond the basics (0.7+): sessions, and UDP for paid plans ('udp') or for everyone ('udp-free').
  #features() {
    return ['session', 'trial', ...(this.udp !== 'off' ? ['udp'] : []), ...(this.udp === 'all' ? ['udp-free'] : [])];
  }

  #udpAllowed(key) {
    if (this.udp === 'off') return false;
    if (this.#paidSubscribed(key)) return true;
    return this.udp === 'all' && this.#freeSubscribed(key);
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
      sessions: [...this.sessionsByDevice.values()].reduce((a, b) => a + b, 0), udpAssociations: this.udpTotal, udp: this.udp,
      ...this.loadStatus(), maxPaidDevices: this.opts.maxPaidDevices, capacityMbps: this.opts.capacityMbps,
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
    if (this.unsubTotal >= this.opts.maxUnsubscribed || u.reserved.length + u.open >= this.#unsubLimit(key)) return true;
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

  #unsubLimit(key) {
    // Let trial clients use four individual connect requests plus a subscribe probe. The global limit still applies.
    return this.#activeTrial(key) ? Math.max(this.opts.maxUnsubscribedPerKey, TRIAL_FLOWS + 1) : this.opts.maxUnsubscribedPerKey;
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
      if (this.unsubTotal >= this.opts.maxUnsubscribed || v.open + v.reserved.length >= this.#unsubLimit(key)) { socket.destroy(); return; }
      this.unsub.set(key, v);
      v.open++;
      this.unsubTotal++;
      socket.once('close', () => { v.open--; this.unsubTotal--; this.#dropUnsub(key, v); });
    }
    this.#track(key, socket);
    const reader = new ByteReader(socket, { maxBytes: 4096, timeoutMs: this.opts.handshakeTimeoutMs });
    let msg;
    try { msg = await reader.readFrame(); } catch { socket.destroy(); return; }
    // The deadline covers the request only. Activating a plan waits for an on-chain claim (12 s or more on Ethereum)
    // and a connect waits for the destination; those have their own limits.
    reader.stopTimer();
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
      if (msg.op === 'session') return this.#session(key, socket, reader, msg, reply);
      reply({ ok: false, code: 'bad_request', error: 'Unknown request.' });
      socket.end();
    } catch (err) {
      this.log(`request failed: ${err?.message ?? err}`);
      reply({ ok: false, code: 'failure', error: 'The exit failed to handle the request.' });
      socket.destroy();
    }
  }

  /** Activate (PENDING + secret) or join (CLAIMED) a plan tranche for device `key`. Returns the reply frame. */
  async subscribe(key, { lockId, secret, devices, salt, md }) {
    if (this.closed) return stopping();
    if (!this.rail) return { ok: false, code: 'not_paid', error: 'This exit runs free access only; it sells no plans right now.' };
    if (typeof lockId !== 'string' || !HEX32.test(lockId)) return { ok: false, code: 'bad_request', error: 'Bad lock ID.' };
    if (secret !== undefined && (typeof secret !== 'string' || !HEX32.test(secret))) return { ok: false, code: 'bad_request', error: 'Bad secret.' };
    if (md !== undefined && (typeof md !== 'string' || !MD_HEX.test(md))) return { ok: false, code: 'bad_request', error: 'Bad plan record.' };
    if (this.evm && md === undefined) return { ok: false, code: 'bad_request', error: 'A plan on Ethereum needs its plan record (update TracVPN).' };
    const proof = { devices, salt };
    const r = this.rate.get(key);
    if (!r || Date.now() - r.at > 60_000) this.rate.set(key, { at: Date.now(), n: 1 });
    else if (++r.n > this.opts.subscribesPerMinute) return { ok: false, code: 'busy', error: 'Too many requests from this device. Wait a minute.' };

    // Already admitted for this tranche (e.g. a reconnect): no chain read needed.
    const known = this.locks.get(lockId);
    const now = this.currentEpoch();
    if (known && now !== null && now < known.cutoff && devicesMatch(known.dc, proof, key)) {
      if (!this.#canAdmitPaid(key, lockId, known.planId)) return paidFull();
      if (this.#admit(key, lockId, known)) this.#saveLedger();
      return { ok: true, cutoffEpoch: known.cutoff.toString() };
    }

    if (!this.#epochFresh()) {
      await this.refreshEpoch().catch(() => {});
      if (!this.#epochFresh()) return { ok: false, code: 'not_ready', error: 'The exit cannot read the chain epoch right now. Try again shortly.' };
    }
    // One subscribe per lock at a time, in arrival order.
    const prev = this.queues.get(lockId) ?? Promise.resolve();
    const work = prev.catch(() => {}).then(() => this.#subscribe(key, lockId, secret, proof, md));
    this.queues.set(lockId, work);
    try { return await work; } finally { if (this.queues.get(lockId) === work) this.queues.delete(lockId); }
  }

  async #read(lockId, md) {
    const escrow = await this.rail.get(lockId, { md });
    if (!this.checkRail || !escrow) return escrow;
    const other = await this.checkRail.get(lockId);
    const same = other && ['status', 'hashLock', 'amount', 'additionalFeeAmount', 'additionalFeeRecipientAddress', 'claimRecipientAddress', 'refundEpoch', 'metadata']
      .every(f => String(other[f] ?? '') === String(escrow[f] ?? ''));
    if (!same) throw new Error('the two Trac RPCs disagree about this lock');
    return escrow;
  }

  async #subscribe(key, lockId, secret, proof, md) {
    const ctx = { quoteKeys: this.quoteKeys, network: this.evm ? this.network : null };
    let escrow;
    try { escrow = await this.#read(lockId, md); } catch (err) { this.log(`read: ${err.message}`); return { ok: false, code: 'not_ready', error: 'The exit cannot read the chain right now. Try again shortly.' }; }
    if (this.closed) return stopping();
    if (!escrow) return { ok: false, code: 'not_found', error: 'No such plan lock on chain (yet).' };
    if (escrow.status === 'REFUNDED' && this.paidSlots.get(key)?.lockId === lockId) {
      this.#releasePaidSlot(key);
      this.#saveLedger();
    }
    let claimedHere = false;
    let claimAuthorized = false;

    if (escrow.status === 'PENDING') {
      const check = verifyLock(escrow, { ...ctx, mode: 'activate', currentEpoch: this.currentEpoch() });
      if (!check.ok) return { ok: false, code: 'rejected', error: check.problems.join(' ') };
      if (!devicesMatch(check.dc, proof, key)) return { ok: false, code: 'rejected', error: 'This device is not on the plan.' };
      const planId = `${check.dc}:${check.start}`;
      if (!this.#canAdmitPaid(key, lockId, planId)) return paidFull();
      if (secret !== undefined && !secretMatches(escrow, secret)) return { ok: false, code: 'rejected', error: 'The secret does not open this lock.' };

      // The secretless probe reserves the slot. Legacy clients can still send the secret in one request.
      const slot = this.#reservePaidSlot(key, lockId, planId);
      if (secret === undefined) {
        const admitted = this.isSubscribed(key);
        const trial = admitted ? null : this.#offerTrial(key, lockId, BigInt(escrow.refundEpoch), slot);
        return { ok: false, code: 'needs_secret', error: 'This part of the plan is not active yet.', admitted, ...(trial && { trial }) };
      }
      clearTimeout(slot?.timer);
      if (this.evm && !(await this.#canPayClaim())) {
        if (slot && slot.cutoff === undefined && this.paidSlots.get(key) === slot) {
          const trial = this.#activeTrial(key);
          if (trial?.lockId === lockId) this.#timePaidSlot(key, slot, trial.until - performance.now());
          else this.#releasePaidSlot(key);
        }
        return { ok: false, code: 'not_ready', error: `The exit cannot pay the ${this.network.gasToken} network fee to activate plans right now. Try again later; your ${this.network.token.symbol} stays in escrow and is refundable if the exit never activates it.` };
      }
      if (this.closed) return stopping();
      if (!this.#canAdmitPaid(key, lockId, planId)) return paidFull();
      claimAuthorized = true;
      if (slot && slot.cutoff === undefined) {
        // A submission can land even if the RPC times out. Keep the slot through this tranche and across restarts.
        slot.cutoff = check.window.cutoff;
        this.#saveLedger();
      }
      try {
        await this.rail.claim({ lockId, preimage: secret });
        claimedHere = true;
      } catch (err) {
        // Another exit of this operator may have claimed it first, or the claim is still confirming. Re-read.
        this.log(`claim ${lockId.slice(0, 8)}: ${err.message}`);
      }
      try { escrow = await this.#read(lockId, md); } catch { escrow = null; }
      if (escrow?.status === 'REFUNDED' && slot && this.paidSlots.get(key) === slot) { this.#releasePaidSlot(key); this.#saveLedger(); }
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
    const planId = `${check.dc}:${check.start}`;
    if (!claimAuthorized && !this.#canAdmitPaid(key, lockId, planId)) return paidFull();
    const prior = this.locks.get(lockId);
    const entry = { dc: check.dc, cutoff: check.window.cutoff, am: escrow.amount, here: claimedHere || prior?.here === true,
      planId, planCutoff: trancheWindow(check.start, check.p, check.n - 1).cutoff };
    this.locks.set(lockId, entry);
    this.#admit(key, lockId, entry);
    this.#saveLedger();
    return { ok: true, plan: check.plan, tranche: check.k, tranches: check.n, cutoffEpoch: check.window.cutoff.toString() };
  }

  // Ethereum: the claim is a transaction the exit pays gas for. Check the exit wallet can cover it (worst case).
  async #canPayClaim() {
    try {
      const [have, q] = await Promise.all([this.rail.gasBalance(), this.rail.gasQuote({ claims: 1 })]);
      if (have >= q.max) return true;
      this.log(`claim gas: the exit wallet ${this.rail.address} needs ${this.network.gasToken} for network fees (has too little)`);
      return false;
    } catch (err) { this.log(`claim gas check: ${err.message}`); return false; }
  }

  #continuingPaid(key, planId) {
    return this.#paidSubscribed(key) || (planId && this.paidHistory.get(`${key}:${planId}`) > this.currentEpoch());
  }

  #canAdmitPaid(key, lockId, planId) {
    const slot = this.paidSlots.get(key);
    return this.opts.maxPaidDevices === 0 || this.#continuingPaid(key, planId) ||
      (slot ? slot.lockId === lockId : this.#paidDeviceRatio() < 1);
  }

  #reservePaidSlot(key, lockId, planId) {
    if (this.opts.maxPaidDevices === 0 || this.#continuingPaid(key, planId)) return null;
    const existing = this.paidSlots.get(key);
    if (existing) return existing;
    const slot = { lockId, timer: null };
    this.paidSlots.set(key, slot);
    this.#timePaidSlot(key, slot, PAID_PROBE_MS);
    return slot;
  }

  #timePaidSlot(key, slot, ms) {
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => this.#releasePaidSlot(key), ms);
    slot.timer.unref?.();
  }

  #releasePaidSlot(key) {
    const slot = this.paidSlots.get(key);
    clearTimeout(slot?.timer);
    return this.paidSlots.delete(key);
  }

  #admit(key, lockId, { dc, cutoff, planId, planCutoff }) {
    this.#endTrial(key);
    let changed = this.#releasePaidSlot(key);
    const cur = this.devices.get(key);
    if (!cur || cur.cutoff < cutoff) { this.devices.set(key, { dc, lockId, cutoff }); changed = true; }
    if (planCutoff > cutoff && this.paidHistory.get(`${key}:${planId}`) !== planCutoff) {
      this.paidHistory.set(`${key}:${planId}`, planCutoff);
      changed = true;
    }
    return changed;
  }

  #pruneTrialRecords(epoch, now = performance.now()) {
    for (const [lockId, rec] of this.trialLocks) if (epoch >= rec.refund) this.trialLocks.delete(lockId);
    for (const [key, times] of this.trialRate) if (now - times.at(-1) >= TRIAL_HOUR_MS) this.trialRate.delete(key);
  }

  #offerTrial(key, lockId, refundEpoch, slot) {
    const now = performance.now();
    let trial = this.#activeTrial(key);
    if (!trial) {
      if (this.trialLocks.size >= MAX_TRIAL_RECORDS || this.trialRate.size >= MAX_TRIAL_RECORDS) this.#pruneTrialRecords(this.currentEpoch(), now);
      const used = this.trialLocks.get(lockId);
      // One trial per lock at a time (trials are bounded by the unsubscribed-connection limits, so this scan is small).
      for (const [other, t] of this.trials) if (other !== key && t.lockId === lockId && this.#activeTrial(other)) return null;
      if ((used?.n ?? 0) >= TRIALS_PER_LOCK || (!used && this.trialLocks.size >= MAX_TRIAL_RECORDS) || this.trialRate.size >= MAX_TRIAL_RECORDS) return null;
      const recent = (this.trialRate.get(key) ?? []).filter(at => now - at < TRIAL_HOUR_MS);
      if (recent.length >= TRIALS_PER_HOUR) return null;

      const ms = Math.min(this.opts.trialMs, EXIT_DEFAULTS.trialMs);
      trial = { lockId, until: now + ms, bytes: 0, sockets: new Set(), timer: null };
      this.trialLocks.set(lockId, { refund: refundEpoch, n: (used?.n ?? 0) + 1 });
      this.trialRate.set(key, [...recent, now]);
      this.trials.set(key, trial);
      trial.timer = setTimeout(() => this.#endTrial(key, trial), ms);
      trial.timer.unref?.();
      if (slot && slot.cutoff === undefined) this.#timePaidSlot(key, slot, Math.max(PAID_PROBE_MS, ms));
    }
    // A repeat probe can use what remains of the same admission. It cannot reset the time or byte budget.
    return trial.lockId === lockId ? { seconds: Math.ceil((trial.until - now) / 1000), bytes: TRIAL_BYTES - trial.bytes } : null;
  }

  #activeTrial(key) {
    const trial = this.trials.get(key);
    if (trial && performance.now() < trial.until && trial.bytes < TRIAL_BYTES) return trial;
    if (trial) this.#endTrial(key, trial);
    return null;
  }

  #endTrial(key, trial = this.trials.get(key)) {
    if (!trial || this.trials.get(key) !== trial) return;
    this.trials.delete(key);
    clearTimeout(trial.timer);
    for (const socket of trial.sockets) socket.destroy();
  }

  #trackTrial(trial, socket) {
    trial.sockets.add(socket);
    socket.once('close', () => trial.sockets.delete(socket));
  }

  #countBytes(meter, dir, n) {
    if (dir === 'aToB') meter.up += n; else meter.down += n;
    if (this.opts.capacityMbps <= 0) return;
    const second = Math.floor(this.opts.trafficClock() / 1000);
    const bucket = this.traffic[second % TRAFFIC_SECONDS];
    if (bucket.second !== second) { bucket.second = second; bucket.bytes = 0; }
    bucket.bytes += n;
  }

  /**
   * Check everything for one TCP flow of device `key` and connect it. Resolves { ok: true, target, onBytes, release }
   * (the caller pipes it and calls release when done) or { ok: false, code, error }. `alive()` false = give up.
   */
  async #dial(key, host, port, alive, trial) {
    const no = (code, error) => ({ ok: false, code, error });
    // A paid plan wins over free access; free devices are counted one by one ("free:<key>").
    const paid = this.#paidSubscribed(key);
    if (trial ? this.#activeTrial(key) !== trial : !paid && !this.#freeSubscribed(key)) return no('not_subscribed', 'No active plan for this device.');
    if (!this.selfKnown) return no('not_ready', 'The exit is still starting. Try again shortly.');
    if (typeof host !== 'string' || !Number.isInteger(port)) return no('bad_request', 'Bad connect request.');
    const dc = trial ? `trial:${key}` : paid ? this.devices.get(key).dc : `free:${key}`;
    const cap = trial ? 0 : paid ? this.opts.maxBytesPerPlanPerDay : this.free.maxBytesPerDevicePerDay;
    if (cap > 0) {
      const b = this.planBytes.get(dc);
      if (b && b.day === Math.floor(Date.now() / DAY_MS) && b.bytes >= cap) {
        return no('quota', paid ? 'This plan reached the exit\'s daily fair-use limit.' : 'This device reached the free exit\'s daily limit. Try again tomorrow (UTC).');
      }
    }
    const deviceFlows = this.flowsByDevice.get(key) ?? 0;
    const planFlows = this.flowsByPlan.get(dc) ?? 0;
    if (this.flows >= this.opts.maxFlows || deviceFlows >= this.#flowLimit(trial) || planFlows >= this.opts.maxFlowsPerPlan) {
      return no('busy', 'Too many open connections.');
    }
    // Take the slot before resolving, so lookups in flight count against the limits too.
    this.flows++;
    this.flowsByDevice.set(key, deviceFlows + 1);
    this.flowsByPlan.set(dc, planFlows + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.flows--;
      const n = (this.flowsByDevice.get(key) ?? 1) - 1;
      if (n > 0) this.flowsByDevice.set(key, n); else this.flowsByDevice.delete(key);
      const m = (this.flowsByPlan.get(dc) ?? 1) - 1;
      if (m > 0) this.flowsByPlan.set(dc, m); else this.flowsByPlan.delete(dc);
      if (trial?.bytes === TRIAL_BYTES) this.#endTrial(key, trial);
    };

    let decision;
    try { decision = await this.policy.check(host, port); } catch { decision = { ok: false, code: 'failure' }; }
    if (!decision.ok) { release(); return no(decision.code, 'The exit does not allow this destination.'); }
    const stillOpen = () => alive() && (!trial || this.#activeTrial(key) === trial);
    if (!stillOpen()) { release(); return no('closed', 'The connection closed.'); }

    const target = net.connect({ host: decision.address, port, family: decision.family, allowHalfOpen: true });
    target.setTimeout(this.opts.connectTimeoutMs);
    if (trial) this.#trackTrial(trial, target);
    const outcome = await new Promise(resolve => {
      target.on('error', err => resolve(err?.code === 'ECONNREFUSED' ? 'refused' : 'unreachable'));
      target.once('timeout', () => resolve('timeout'));
      target.once('close', () => resolve('closed'));
      target.once('connect', () => resolve('ok'));
    });
    if (outcome !== 'ok') { release(); target.destroy(); return no(outcome, 'The exit could not reach the destination.'); }
    if (!stillOpen()) { release(); target.destroy(); return no('closed', 'The connection closed.'); }
    target.removeAllListeners('timeout');
    target.removeAllListeners('error');
    target.on('error', () => {});
    target.setTimeout(0);
    if (trial) return {
      ok: true, target, release,
      meters: {
        bytesLeft: () => performance.now() < trial.until ? TRIAL_BYTES - trial.bytes : 0,
        onBytes: (_dir, n) => { trial.bytes += n; },
      },
    };
    const meter = this.bytes.get(key) ?? { up: 0, down: 0 };
    this.bytes.set(key, meter);
    const day = Math.floor(Date.now() / DAY_MS);
    let pb = this.planBytes.get(dc);
    if (!pb || pb.day !== day) this.planBytes.set(dc, pb = { day, bytes: 0 });
    const onBytes = (dir, n) => { this.#countBytes(meter, dir, n); pb.bytes += n; };
    return { ok: true, target, meters: { onBytes }, release };
  }

  #flowLimit(trial) { return trial ? Math.min(TRIAL_FLOWS, this.opts.maxFlowsPerDevice) : this.opts.maxFlowsPerDevice; }

  async #connect(key, socket, reader, { host, port }, reply) {
    const trial = this.isSubscribed(key) ? null : this.#activeTrial(key);
    if (trial) this.#trackTrial(trial, socket);
    const r = await this.#dial(key, host, port, () => !socket.destroyed, trial);
    if (!r.ok) { if (!socket.destroyed) { reply({ ok: false, code: r.code, error: r.error }); socket.end(); } return; }
    if (socket.destroyed) { r.release(); r.target.destroy(); return; }
    reply({ ok: true });
    const { rest, ended } = reader.release();
    pipeBoth(socket, r.target, { restA: rest, endedA: ended, idleMs: this.opts.idleTimeoutMs, ...r.meters, onDone: r.release });
  }

  // One connection for all of a device's flows (mux frames after the reply).
  #session(key, socket, reader, msg, reply) {
    const subscribed = this.isSubscribed(key);
    const trial = subscribed ? null : this.#activeTrial(key);
    if (!subscribed && !trial) { reply({ ok: false, code: 'not_subscribed', error: 'No active plan for this device.' }); socket.end(); return; }
    const open = this.sessionsByDevice.get(key) ?? 0;
    if (open >= this.opts.maxSessionsPerDevice) { reply({ ok: false, code: 'busy', error: 'Too many sessions for this device.' }); socket.end(); return; }
    this.sessionsByDevice.set(key, open + 1);
    socket.once('close', () => {
      const n = (this.sessionsByDevice.get(key) ?? 1) - 1;
      if (n > 0) this.sessionsByDevice.set(key, n); else this.sessionsByDevice.delete(key);
    });
    const sendWindow = clampWindow(msg.window) ?? this.opts.sessionWindow;
    const maxFlows = this.#flowLimit(trial);
    if (trial) this.#trackTrial(trial, socket);
    reply({ ok: true, mux: 1, window: this.opts.sessionWindow, maxFlows, udp: !trial && this.#udpAllowed(key), udpMax: this.opts.maxUdpPerDevice, ...(trial && { trial: true }) });
    const { rest } = reader.release();
    socket.setKeepAlive?.(this.opts.keepAliveMs);
    socket.setTimeout?.(this.opts.sessionIdleMs);
    new Mux(socket, {
      role: 'exit', rest,
      options: { recvWindow: this.opts.sessionWindow, sendWindow, maxFlows },
      onOpen: (flow, { host, port }) => { this.#openFlow(key, flow, host, port, trial).catch(() => flow.refuse('failure', 'The exit failed to handle the request.')); },
      onUdpOpen: assoc => {
        if (trial) return assoc.refuse('udp_off', 'The trial carries only TCP.');
        this.#openUdp(key, assoc).catch(() => assoc.refuse('failure', 'The exit failed to handle the request.'));
      },
    });
  }

  async #openUdp(key, assoc) {
    if (!this.#udpAllowed(key)) {
      return assoc.refuse(this.isSubscribed(key) ? 'udp_off' : 'not_subscribed', this.isSubscribed(key) ? 'This exit does not carry UDP for this plan.' : 'No active plan for this device.');
    }
    if (!this.selfKnown) return assoc.refuse('not_ready', 'The exit is still starting. Try again shortly.');
    const mine = this.udpByDevice.get(key) ?? 0;
    if (mine >= this.opts.maxUdpPerDevice || this.udpTotal >= this.opts.maxUdp) return assoc.refuse('busy', 'Too many UDP associations.');
    this.udpByDevice.set(key, mine + 1);
    this.udpTotal++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.udpTotal--;
      const n = (this.udpByDevice.get(key) ?? 1) - 1;
      if (n > 0) this.udpByDevice.set(key, n); else this.udpByDevice.delete(key);
    };
    const paid = this.#paidSubscribed(key);
    const dc = paid ? this.devices.get(key).dc : `free:${key}`;
    const cap = paid ? this.opts.maxBytesPerPlanPerDay : this.free.maxBytesPerDevicePerDay;
    const meter = this.bytes.get(key) ?? { up: 0, down: 0 };
    this.bytes.set(key, meter);
    const day = () => {
      const d = Math.floor(Date.now() / DAY_MS);
      let pb = this.planBytes.get(dc);
      if (!pb || pb.day !== d) this.planBytes.set(dc, pb = { day: d, bytes: 0 });
      return pb;
    };
    const allow = n => {
      if (cap > 0 && day().bytes + n > cap) return false;
      const sec = Math.floor(Date.now() / 1000);
      const r = this.udpRate.get(key);
      if (!r || r.sec !== sec) { this.udpRate.set(key, { sec, n: 1 }); return true; }
      return ++r.n <= this.opts.udpPpsPerDevice;
    };
    const relay = new ExitUdp({
      assoc, policy: this.policy, allow, onClose: release,
      onBytes: (dir, n) => { this.#countBytes(meter, dir, n); day().bytes += n; },
    });
    try { await relay.start(); } catch { release(); return assoc.refuse('failure', 'The exit could not open a UDP socket.'); }
    if (!assoc.accept()) relay.close();
  }

  async #openFlow(key, flow, host, port, trial) {
    const r = await this.#dial(key, host, port, () => flow.state === 'opening', trial);
    if (!r.ok) return flow.refuse(r.code, r.error);
    if (!flow.accept()) { r.release(); r.target.destroy(); return; }
    pipeBoth(flow, r.target, { idleMs: this.opts.idleTimeoutMs, ...r.meters, onDone: r.release });
  }

  #loadLedger() {
    if (!this.ledgerFile || !existsSync(this.ledgerFile)) return;
    let data;
    try { data = JSON.parse(readFileSync(this.ledgerFile, 'utf8')); } catch { this.log('ledger unreadable; starting empty'); return; }
    const big = v => (/^\d{1,19}$/.test(String(v)) ? BigInt(v) : null);
    for (const [id, l] of Object.entries(data?.locks ?? {})) {
      if (!HEX32.test(id) || !HEX32.test(l?.dc ?? '') || big(l.cutoff) === null) continue;
      const planCutoff = big(l.planCutoff);
      this.locks.set(id, { dc: l.dc, cutoff: big(l.cutoff), am: String(l.am ?? '0'), here: l.here === true,
        ...(planCutoff !== null && /^[0-9a-f]{64}:\d{1,19}$/.test(l.planId) && { planId: l.planId, planCutoff }) });
    }
    for (const [key, d] of Object.entries(data?.devices ?? {})) {
      if (HEX32.test(key) && HEX32.test(d?.dc ?? '') && HEX32.test(d?.lockId ?? '') && big(d.cutoff) !== null) this.devices.set(key, { dc: d.dc, lockId: d.lockId, cutoff: big(d.cutoff) });
    }
    for (const [id, cutoff] of Object.entries(data?.paidHistory ?? {})) {
      if (/^[0-9a-f]{64}:[0-9a-f]{64}:\d{1,19}$/.test(id) && big(cutoff) !== null) this.paidHistory.set(id, big(cutoff));
    }
    for (const [key, slot] of Object.entries(data?.paidSlots ?? {})) {
      if (HEX32.test(key) && HEX32.test(slot?.lockId ?? '') && big(slot.cutoff) !== null) this.paidSlots.set(key, { lockId: slot.lockId, cutoff: big(slot.cutoff) });
    }
  }

  #saveLedger(closing = false) {
    // A claim's RPC may finish after shutdown has handed the ledger to a new exit instance.
    if (!this.ledgerFile || (this.closed && !closing)) return;
    const locks = Object.fromEntries([...this.locks].map(([id, l]) => [id, { ...l, cutoff: l.cutoff.toString(), planCutoff: l.planCutoff?.toString() }]));
    const devices = Object.fromEntries([...this.devices].map(([k, d]) => [k, { dc: d.dc, lockId: d.lockId, cutoff: d.cutoff.toString() }]));
    const paidHistory = Object.fromEntries([...this.paidHistory].map(([id, cutoff]) => [id, cutoff.toString()]));
    const paidSlots = Object.fromEntries([...this.paidSlots].filter(([, s]) => s.cutoff !== undefined)
      .map(([key, s]) => [key, { lockId: s.lockId, cutoff: s.cutoff.toString() }]));
    try { writeJsonPrivate(this.ledgerFile, { v: 1, locks, devices, paidHistory, paidSlots }); } catch (err) { this.log(`ledger not saved: ${err.message}`); }
  }
}
