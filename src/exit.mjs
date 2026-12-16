// Exit node: a HyperDHT server that forwards subscribers' TCP connections to the internet.
//
// Each client TCP flow is one end-to-end encrypted HyperDHT connection (Noise IK; the client authenticates with its
// device key). The first thing on every connection is one request frame:
//   { op: 'subscribe', lockId, secret? }  activate a PENDING plan lock (with its secret) or join a CLAIMED one
//   { op: 'connect', host, port }         open a TCP flow (only for a subscribed device)
// The exit answers with one frame { ok, ... } and, for a successful connect, then pipes raw bytes both ways.
//
// Privacy: the exit never logs destinations, secrets or payloads; it keeps per-device byte counts only.

import net from 'node:net';
import { verifyLock, secretMatches } from './subscription.mjs';
import { ByteReader, encodeFrame, pipeBoth } from './io.mjs';
import { ExitPolicy } from './policy.mjs';
import { EPOCH_SECONDS } from './plans.mjs';
import { feeRecipientFor, FEE_RECIPIENTS, FEE_BPS } from './fee.mjs';

const HEX32 = /^[0-9a-f]{64}$/;

export const EXIT_DEFAULTS = Object.freeze({
  handshakeTimeoutMs: 15_000,     // first frame must arrive this fast
  maxUnsubscribed: 32,            // concurrent connections from devices without an active plan
  maxFlowsPerDevice: 256,         // concurrent TCP flows per subscribed device
  maxFlows: 4096,                 // concurrent TCP flows in total
  connectTimeoutMs: 15_000,       // outbound TCP connect
  epochRefreshMs: 30_000,         // how often to read the chain epoch
  sweepMs: 60_000,                // how often to cut sessions whose plan ended
  maxEpochStaleMs: 10 * 60_000,   // with no fresh epoch for this long, refuse new subscriptions (fail closed)
});

export class Exit {
  /**
   * dht: a HyperDHT node. keyPair: the exit's DHT key pair. rail: HtlcRail (wallet = operator, to claim).
   * operator: the operator's Trac address (escrow claim address). prices: { day?: '1.5', month?: '20' } in TNK.
   */
  constructor({ dht, keyPair, rail, operator, prices, recipients, policy = new ExitPolicy(), options = {}, log = () => {} }) {
    if (!dht || !keyPair || !rail || !operator || !prices) throw new Error('Exit needs dht, keyPair, rail, operator and prices.');
    this.dht = dht;
    this.keyPair = keyPair;
    this.rail = rail;
    this.operator = operator;
    this.prices = prices;
    this.recipients = recipients; // undefined -> the built-in FEE_RECIPIENTS
    this.policy = policy;
    this.opts = { ...EXIT_DEFAULTS, ...options };
    this.log = log;
    this.devices = new Map();      // device key hex -> { lockId, plan, cutoff (BigInt epoch) }
    this.sockets = new Map();      // device key hex -> Set of open DHT sockets
    this.unsubscribedOpen = 0;
    this.flows = 0;
    this.flowsByDevice = new Map();
    this.bytes = new Map();        // device key hex -> { up, down }
    this.inflight = new Map();     // lockId -> Promise (one subscribe per lock at a time)
    this.epoch = null;             // { value: BigInt, at: ms }
    this.server = null;
    this.timers = [];
    this.closed = false;
  }

  get publicKey() { return this.keyPair.publicKey; }

  async start() {
    await this.refreshEpoch().catch(() => {}); // fine if the RPC is briefly down: subscriptions wait for an epoch
    this.server = this.dht.createServer({ firewall: remotePublicKey => this.#firewall(remotePublicKey) }, socket => this.#onConnection(socket));
    await this.server.listen(this.keyPair);
    // Never forward to our own public address (a home router's WAN address often serves its admin page).
    const self = this.server.address()?.host ?? this.dht.remoteAddress()?.host;
    if (self && net.isIP(self)) this.policy.block(self);
    this.timers.push(setInterval(() => this.refreshEpoch().catch(() => {}), this.opts.epochRefreshMs));
    this.timers.push(setInterval(() => this.sweep(), this.opts.sweepMs));
    for (const t of this.timers) t.unref?.();
    return this;
  }

  async close() {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const set of this.sockets.values()) for (const s of set) s.destroy();
    if (this.server) await this.server.close();
  }

  async refreshEpoch() {
    const value = await this.rail.currentEpoch();
    this.epoch = { value, at: Date.now() };
    return value;
  }

  /** The chain epoch now: the last one read plus whole epochs elapsed since. null when never read. */
  currentEpoch() {
    if (!this.epoch) return null;
    return this.epoch.value + BigInt(Math.floor((Date.now() - this.epoch.at) / (EPOCH_SECONDS * 1000)));
  }

  /** Cut every device whose plan has ended. Returns the device keys dropped. */
  sweep() {
    const now = this.currentEpoch();
    if (now === null) return [];
    const dropped = [];
    for (const [key, sub] of this.devices) {
      if (now < sub.cutoff) continue;
      this.devices.delete(key);
      for (const s of this.sockets.get(key) ?? []) s.destroy();
      dropped.push(key);
    }
    return dropped;
  }

  isSubscribed(key) {
    const sub = this.devices.get(key);
    const now = this.currentEpoch();
    return !!sub && now !== null && now < sub.cutoff;
  }

  /** Public terms a client needs before paying: who gets paid, prices, fee. */
  info() {
    const feeTo = feeRecipientFor(this.operator, this.recipients ?? FEE_RECIPIENTS);
    return {
      ok: true, v: 1, operator: this.operator, prices: { ...this.prices },
      fee: { bps: Number(FEE_BPS), recipient: feeTo }, epochSeconds: EPOCH_SECONDS,
    };
  }

  stats() {
    return { subscribedDevices: this.devices.size, flows: this.flows, unsubscribedOpen: this.unsubscribedOpen, bytes: Object.fromEntries([...this.bytes].map(([k, v]) => [k, { ...v }])) };
  }

  // HyperDHT calls this during the handshake; returning true rejects. A throw also rejects (hyperdht defaults to
  // firewalled). Subscribed devices always pass; others only while there is room for a few subscribe attempts.
  #firewall(remotePublicKey) {
    if (this.closed) return true;
    const key = Buffer.from(remotePublicKey).toString('hex');
    if (this.isSubscribed(key)) return false;
    return this.unsubscribedOpen >= this.opts.maxUnsubscribed;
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
    this.#track(key, socket);
    const counted = !this.isSubscribed(key);
    if (counted) {
      this.unsubscribedOpen++;
      socket.once('close', () => { this.unsubscribedOpen--; });
    }
    const reader = new ByteReader(socket, { maxBytes: 4096, timeoutMs: this.opts.handshakeTimeoutMs });
    let msg;
    try { msg = await reader.readFrame(); } catch { socket.destroy(); return; }
    const reply = body => { try { socket.write(encodeFrame(body)); } catch { socket.destroy(); } };
    try {
      if (msg.op === 'subscribe') {
        const result = await this.subscribe(key, msg);
        reply(result);
        socket.end();
        return;
      }
      if (msg.op === 'info') {
        reply(this.info());
        socket.end();
        return;
      }
      if (msg.op === 'connect') return await this.#connect(key, socket, reader, msg, reply);
      reply({ ok: false, error: 'Unknown request.' });
      socket.end();
    } catch {
      reply({ ok: false, error: 'The exit failed to handle the request.' });
      socket.destroy();
    }
  }

  /** Activate (PENDING + secret) or join (CLAIMED) a plan lock for device `key`. Returns the reply frame. */
  async subscribe(key, { lockId, secret }) {
    if (typeof lockId !== 'string' || !HEX32.test(lockId)) return { ok: false, error: 'Bad lock ID.' };
    if (secret !== undefined && (typeof secret !== 'string' || !HEX32.test(secret))) return { ok: false, error: 'Bad secret.' };
    if (this.epoch === null || Date.now() - this.epoch.at > this.opts.maxEpochStaleMs) {
      await this.refreshEpoch().catch(() => {});
      if (this.epoch === null || Date.now() - this.epoch.at > this.opts.maxEpochStaleMs) return { ok: false, error: 'The exit cannot read the chain epoch right now. Try again shortly.' };
    }
    const previous = this.inflight.get(lockId);
    if (previous) await previous.catch(() => {});
    const work = this.#subscribe(key, lockId, secret);
    this.inflight.set(lockId, work);
    try { return await work; } finally { if (this.inflight.get(lockId) === work) this.inflight.delete(lockId); }
  }

  async #subscribe(key, lockId, secret) {
    const ctx = { operator: this.operator, prices: this.prices, recipients: this.recipients };
    let escrow;
    try { escrow = await this.rail.get(lockId); } catch { return { ok: false, error: 'The exit cannot read the chain right now.' }; }
    if (!escrow) return { ok: false, error: 'No such plan lock.' };

    if (escrow.status === 'PENDING') {
      const check = verifyLock(escrow, { ...ctx, mode: 'activate', currentEpoch: this.currentEpoch() });
      if (!check.ok) return { ok: false, error: check.problems.join(' ') };
      if (!check.devices.includes(key)) return { ok: false, error: 'This device is not on the plan.' };
      if (!secretMatches(escrow, secret)) return { ok: false, error: 'The secret does not open this lock.' };
      try {
        await this.rail.claim({ lockId, preimage: secret });
      } catch {
        // Another exit of this operator may have claimed it first; fall through and re-read.
      }
      try { escrow = await this.rail.get(lockId); } catch { return { ok: false, error: 'The exit cannot read the chain right now.' }; }
      if (escrow?.status !== 'CLAIMED') return { ok: false, error: 'The plan could not be activated. Your lock is unchanged; try again.' };
    }

    const check = verifyLock(escrow, { ...ctx, mode: 'admit', currentEpoch: this.currentEpoch() });
    if (!check.ok) return { ok: false, error: check.problems.join(' ') };
    if (!check.devices.includes(key)) return { ok: false, error: 'This device is not on the plan.' };
    this.devices.set(key, { lockId, plan: check.plan, cutoff: check.window.cutoff });
    return { ok: true, plan: check.plan, cutoffEpoch: check.window.cutoff.toString() };
  }

  async #connect(key, socket, reader, { host, port }, reply) {
    if (!this.isSubscribed(key)) { reply({ ok: false, code: 'not_subscribed', error: 'No active plan for this device.' }); socket.end(); return; }
    const deviceFlows = this.flowsByDevice.get(key) ?? 0;
    if (this.flows >= this.opts.maxFlows || deviceFlows >= this.opts.maxFlowsPerDevice) {
      reply({ ok: false, code: 'busy', error: 'Too many open connections.' }); socket.end(); return;
    }
    const decision = await this.policy.check(host, port);
    if (!decision.ok) { reply({ ok: false, code: decision.code, error: 'The exit does not allow this destination.' }); socket.end(); return; }
    if (socket.destroyed) return;

    this.flows++;
    this.flowsByDevice.set(key, deviceFlows + 1);
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      this.flows--;
      const n = (this.flowsByDevice.get(key) ?? 1) - 1;
      if (n > 0) this.flowsByDevice.set(key, n); else this.flowsByDevice.delete(key);
    };

    const target = net.connect({ host: decision.address, port, family: decision.family, allowHalfOpen: true });
    target.setTimeout(this.opts.connectTimeoutMs);
    let settled = false;
    const failed = code => {
      if (settled) return;
      settled = true;
      releaseSlot();
      target.destroy();
      reply({ ok: false, code, error: 'The exit could not reach the destination.' });
      socket.end();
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
      const rest = reader.release();
      const meter = this.bytes.get(key) ?? { up: 0, down: 0 };
      this.bytes.set(key, meter);
      pipeBoth(socket, target, {
        restA: rest,
        onBytes: (dir, n) => { if (dir === 'aToB') meter.up += n; else meter.down += n; },
        onDone: releaseSlot,
      });
    });
  }
}
