// Client: talks to one exit with one device key. Activates or joins plan tranches, then serves a local SOCKS5 proxy.
// Its connections travel inside one end-to-end encrypted HyperDHT connection to the exit (a session, src/mux.mjs);
// with an exit older than 0.6, each connection is its own HyperDHT connection, as before.
import net from 'node:net';
import dgram from 'node:dgram';
import { ByteReader, encodeFrame, pipeBoth } from './io.mjs';
import { socksHandshake, reply, udpReply, repFor, REP } from './socks.mjs';
import { relayable } from './relay.mjs';
import { Mux, clampWindow, MUX_DEFAULTS, decodeAddr, encodeAddr } from './mux.mjs';
import { serviceCheck, withheldReason } from './servicecheck.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
// A session flow starts clean (nothing read ahead), but callers use the same { socket, reader } shape for both.
const FLOW_READER = Object.freeze({ release: () => ({ rest: Buffer.alloc(0), ended: false }) });
const FLOW_HISTORY_MS = 30 * 60_000;
const MAX_FLOW_HISTORY = 1024;

export const CLIENT_DEFAULTS = Object.freeze({
  subscribeTimeoutMs: 270_000, // the exit may wait up to ~2.5 min for its on-chain claim to confirm, plus chain reads
  connectTimeoutMs: 30_000,    // DHT connect + exit's outbound connect
  socksHandshakeMs: 15_000,
  idleTimeoutMs: 10 * 60_000,
  relays: [],                  // blind relay keys (hex) to fall back to when a direct connection cannot be made
  relayForMs: 10 * 60_000,     // after a relay was needed for this exit, use it right away for this long
  forceRelay: false,           // always go through a relay (tests, or a network known to block hole punching)
  session: true,               // carry all flows in one connection when the exit supports it (0.7+)
  udp: true,                   // offer SOCKS5 UDP ASSOCIATE when the exit carries UDP for this device
  sessionWindow: 512 * 1024,   // bytes per flow the exit may have in flight towards us
  keepAliveMs: 5_000,
  sessionIdleMs: 30_000,       // a session that received nothing this long is closed (the exit sends keep-alives every 5 s)
  testBeforePaying: true,        // require a trial when a legacy exit has not yet admitted us
  serviceCheck: {},             // HTTPS hosts, port and trust roots can be injected in local tests
});

export class Client {
  /** dht: HyperDHT node. keyPair: this device's key pair (listed in the plan). exitKey: the exit's public key. */
  constructor({ dht, keyPair, exitKey, options = {} }) {
    if (!dht || !keyPair || !exitKey) throw new Error('Client needs dht, keyPair and exitKey.');
    this.dht = dht;
    this.keyPair = keyPair;
    this.exitKey = Buffer.isBuffer(exitKey) ? exitKey : Buffer.from(exitKey, 'hex');
    if (this.exitKey.length !== 32) throw new Error('exitKey must be a 32-byte public key.');
    this.opts = { ...CLIENT_DEFAULTS, ...options };
    this.subscription = null; // { lockId, devices, salt } to re-join after an exit restart
    this.servers = new Set();
    this.locals = new Set();
    this.onRejoin = null;     // optional async () => subscription to try when the exit forgot this device
    this.relays = (this.opts.relays ?? []).map(k => Buffer.from(String(k), 'hex')).filter(k => k.length === 32);
    this.relayUntil = this.opts.forceRelay ? Infinity : 0;
    this.relayed = 0;         // connections that went through a relay
    this.muxP = null;         // Promise<Mux> of the current session
    this.legacy = false;      // the exit is older than 0.6: one connection per flow
    this.sessionsOpened = 0;
    this.flowHistory = [];
  }

  /** How flows travel now: 'session', 'per-connection' (old exit) or null (not decided yet). */
  get transport() { return this.legacy ? 'per-connection' : this.sessionsOpened > 0 ? 'session' : null; }

  #mux() {
    if (this.muxP) return this.muxP;
    const p = (async () => {
      const { socket, reader, reply: res } = await this.#request({ op: 'session', window: this.opts.sessionWindow }, this.opts.connectTimeoutMs);
      if (res?.ok !== true || res.mux !== 1) {
        socket.destroy();
        if (res?.code === 'bad_request') { this.legacy = true; throw Object.assign(new Error('The exit is older than 0.6.'), { code: 'legacy' }); }
        throw Object.assign(new Error(typeof res?.error === 'string' ? res.error.slice(0, 200) : 'The exit refused the session.'), { code: typeof res?.code === 'string' ? res.code : 'failure' });
      }
      const { rest } = reader.release();
      socket.setKeepAlive?.(this.opts.keepAliveMs);
      socket.setTimeout?.(this.opts.sessionIdleMs); // closed when nothing arrives, not even the exit's keep-alives
      const mux = new Mux(socket, {
        role: 'client', rest,
        options: { recvWindow: this.opts.sessionWindow, sendWindow: clampWindow(res.window) ?? MUX_DEFAULTS.sendWindow, maxFlows: Number.isInteger(res.maxFlows) && res.maxFlows > 0 ? Math.min(res.maxFlows, 1024) : MUX_DEFAULTS.maxFlows },
      });
      mux.udpAllowed = res.udp === true;
      mux.trial = res.trial === true;
      this.udpMax = Number.isInteger(res.udpMax) && res.udpMax > 0 ? res.udpMax : null; // the exit's UDP associations per device
      this.sessionsOpened++;
      this.current = mux;
      mux.once('close', () => { if (this.muxP === p) this.muxP = null; });
      return mux;
    })();
    this.muxP = p;
    p.catch(() => { if (this.muxP === p) this.muxP = null; });
    return p;
  }

  /** The session's round-trip time in ms (null without a session or without an answer in time). */
  async rtt(timeoutMs) {
    const mux = this.muxP ? await this.muxP.catch(() => null) : null;
    return mux ? mux.ping(timeoutMs) : null;
  }

  /** Close the current session so the next use dials a new one (it stopped answering). True when one was closed. */
  resetSession() {
    const mux = this.current;
    if (!mux || mux.closed) return false;
    mux.destroy(); // its 'close' clears muxP
    return true;
  }

  /** The session, re-joining once first when the exit has forgotten this device (e.g. it restarted). */
  async #joinedMux() {
    try { return await this.#mux(); } catch (err) {
      if (err.code === 'not_subscribed' && await this.#rejoin()) return this.#mux();
      throw err;
    }
  }

  async #rejoin() {
    const sub = (await this.onRejoin?.().catch(() => null)) ?? this.subscription;
    const again = !sub ? null : sub.free ? await this.joinFree().catch(() => null) : await this.subscribe(sub).catch(() => null);
    return again?.ok === true;
  }

  #relay() { return this.relays[Math.floor(Math.random() * this.relays.length)]; }

  get deviceKey() { return Buffer.from(this.keyPair.publicKey).toString('hex'); }

  /**
   * Open a connection, send one request frame, await the reply frame. Returns { socket, reader, reply }. When the
   * direct connection fails in a way a relay can get around (both sides behind hard NATs), it is tried once more
   * through one of `relays`, and later connections to this exit go through a relay for a while.
   */
  async #request(frame, timeoutMs) {
    const useRelay = this.relays.length > 0 && Date.now() < this.relayUntil;
    try {
      return await this.#attempt(frame, timeoutMs, useRelay ? this.#relay() : null);
    } catch (err) {
      if (useRelay || !this.relays.length || !relayable(err.code)) throw err;
      this.relayUntil = Date.now() + this.opts.relayForMs;
      return this.#attempt(frame, timeoutMs, this.#relay());
    }
  }

  async #attempt(frame, timeoutMs, relayThrough) {
    const socket = this.dht.connect(this.exitKey, { keyPair: this.keyPair, ...(relayThrough && { relayThrough }) });
    let socketError = null;
    let openedAt = null; // the frame waits in the socket until the connection is open: from then on it is one round trip
    socket.on('error', err => { socketError ??= err; });
    socket.once('open', () => { openedAt = performance.now(); });
    const reader = new ByteReader(socket, { maxBytes: 4096, timeoutMs });
    try {
      socket.write(encodeFrame(frame));
      const res = await reader.readFrame();
      if (relayThrough) this.relayed++;
      this.lastRttMs = openedAt === null ? null : Math.round(performance.now() - openedAt);
      return { socket, reader, reply: res };
    } catch (err) {
      socket.destroy();
      // The reader may only see "closed": keep the socket's own error code (it says whether a relay can help).
      if (!err.code && socketError?.code) err.code = socketError.code;
      throw err;
    }
  }

  /** The exit's public terms and signed quotes: { ok, operator, prices, fee, epochSeconds, epoch, quotes }. */
  async info() {
    const { socket, reply: res } = await this.#request({ op: 'info' }, this.opts.connectTimeoutMs);
    socket.destroy();
    return res;
  }

  /**
   * Activate a plan tranche (pass its secret) or join an active one (no secret). `devices` + `salt` prove membership.
   * `md` (hex) is the lock's plan record: needed on Ethereum, where the chain keeps only its hash.
   */
  async subscribe({ lockId, secret, devices, salt, md }, { testBeforePaying = this.opts.testBeforePaying, alreadyAdmitted = this.subscription !== null, beforeReveal } = {}) {
    const frame = { op: 'subscribe', lockId, devices, salt, ...(md && { md }) };
    const send = async request => {
      const { socket, reply } = await this.#request(request, this.opts.subscribeTimeoutMs);
      socket.destroy();
      // Only a decision made here can attest that we withheld the secret.
      const { withheld, ...remote } = reply;
      return remote;
    };
    let res = await send(frame);
    if (secret && res?.ok !== true && res?.code === 'needs_secret') {
      const admitted = typeof res.admitted === 'boolean' ? res.admitted : alreadyAdmitted;
      const trial = res.trial?.seconds > 0 && res.trial?.bytes > 0;
      if (admitted || trial) {
        try { await serviceCheck(this, this.opts.serviceCheck); }
        catch { return { ok: false, code: 'service_test_failed', error: withheldReason, withheld: true }; }
        if (this.#badTrafficHealth()) {
          return { ok: false, code: 'service_test_failed', error: 'Fewer than 30% of your recent TCP connections through the exit returned data.', withheld: true };
        }
      } else {
        const legacyReply = !Object.hasOwn(res, 'admitted') && !Object.hasOwn(res, 'trial');
        const info = testBeforePaying === false && legacyReply ? await this.info().catch(() => null) : null;
        const legacyFeatures = info?.features === undefined || (Array.isArray(info.features) && !info.features.includes('trial'));
        if (info?.ok !== true || !legacyFeatures) {
          return { ok: false, code: 'no_service_test', error: 'The exit did not provide a service test for this part.', withheld: true };
        }
      }
      const refusal = await beforeReveal?.();
      if (refusal) return refusal;
      if (this.current?.trial) {
        this.current.destroy();
        this.muxP = null;
      }
      res = await send({ ...frame, secret });
    }
    if (res?.ok === true) this.subscription = { lockId, devices, salt, ...(md && { md }) };
    return res;
  }

  /** Join a free exit with this device key (no payment). Resolves the exit's reply: { ok, free, untilMs } or a refusal. */
  async joinFree() {
    const { socket, reply: res } = await this.#request({ op: 'free' }, this.opts.connectTimeoutMs);
    socket.destroy();
    if (res?.ok === true) this.subscription = { free: true };
    return res;
  }

  /**
   * One tunneled TCP flow. Resolves { socket, reader } ready to pipe, or rejects with err.code set to the exit's
   * refusal code. Re-joins the plan once if the exit has forgotten this device (e.g. it restarted).
   */
  async open(host, port, { retried = false } = {}) {
    if (this.opts.session && !this.legacy) {
      let mux = null;
      try {
        mux = await this.#mux();
      } catch (err) {
        if (err.code === 'not_subscribed' && !retried && await this.#rejoin()) return this.open(host, port, { retried: true });
        if (err.code !== 'legacy') throw err;
      }
      if (mux) {
        try {
          return { socket: await mux.open(host, port), reader: FLOW_READER };
        } catch (err) {
          if (!retried && (err.code === 'session_closed' || (err.code === 'not_subscribed' && await this.#rejoin()))) return this.open(host, port, { retried: true });
          throw err;
        }
      }
    }
    const { socket, reader, reply: res } = await this.#request({ op: 'connect', host, port }, this.opts.connectTimeoutMs);
    if (res.ok === true) return { socket, reader };
    socket.destroy();
    if (res.code === 'not_subscribed' && !retried && await this.#rejoin()) return this.open(host, port, { retried: true });
    const err = new Error(typeof res.error === 'string' ? res.error.slice(0, 200) : 'The exit refused the connection.');
    err.code = typeof res.code === 'string' ? res.code : 'failure';
    throw err;
  }

  /**
   * Serve SOCKS5 on a loopback address only. `auth` = { user, pass } requires those credentials. Resolves the
   * net.Server once listening.
   */
  async listenSocks({ host = '127.0.0.1', port = 1080, auth = null } = {}) {
    if (!LOOPBACK.has(host)) throw new Error('The SOCKS proxy only listens on this machine (127.0.0.1 or ::1).');
    const server = net.createServer({ allowHalfOpen: true }, local => this.#onSocks(local, auth));
    server.on('error', () => {});
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
    });
    this.servers.add(server);
    return server;
  }

  async #onSocks(local, auth) {
    local.on('error', () => {});
    this.locals.add(local);
    local.once('close', () => this.locals.delete(local));
    const reader = new ByteReader(local, { maxBytes: 512, timeoutMs: this.opts.socksHandshakeMs });
    let target;
    try {
      target = await socksHandshake(local, reader, { auth, udp: this.opts.udp && this.opts.session });
    } catch {
      // A refusal reply was already queued with end(): let it flush. Anything else (bad bytes, timeout): drop now.
      if (local.writableEnded) local.setTimeout(5000, () => local.destroy());
      else local.destroy();
      return;
    }
    if (target.cmd === 'udp') return this.#udpAssociate(local, reader, target);
    let tunnel;
    try {
      tunnel = await this.open(target.host, target.port);
    } catch (err) {
      this.#recordFlow(false);
      if (!local.destroyed) local.end(reply(repFor(err.code)));
      return;
    }
    if (local.destroyed) { this.#recordFlow(false); tunnel.socket.destroy(); return; }
    local.write(reply(REP.ok));
    const a = reader.release();
    const b = tunnel.reader.release();
    let received = false;
    pipeBoth(local, tunnel.socket, {
      restA: a.rest, endedA: a.ended, restB: b.rest, endedB: b.ended, idleMs: this.opts.idleTimeoutMs,
      onBytes: dir => {
        if (dir !== 'bToA' || received) return;
        received = true;
        this.#recordFlow(true);
      },
      onDone: () => { if (!received) this.#recordFlow(false); },
    });
  }

  #pruneFlowHistory(now) {
    while (this.flowHistory.length && (now - this.flowHistory[0].at >= FLOW_HISTORY_MS || this.flowHistory.length > MAX_FLOW_HISTORY)) this.flowHistory.shift();
  }

  #recordFlow(received) {
    const at = performance.now();
    this.flowHistory.push({ at, received });
    this.#pruneFlowHistory(at);
  }

  #badTrafficHealth() {
    this.#pruneFlowHistory(performance.now());
    if (this.flowHistory.length < 10) return false;
    const received = this.flowHistory.filter(flow => flow.received).length;
    return received * 10 < this.flowHistory.length * 3;
  }

  /**
   * A UDP association for full-VPN mode, usable at once (see Mux.udpAssociate). Resolves null when this exit has no
   * UDP for this device.
   */
  async udpAssociate() {
    if (!this.opts.session || this.legacy) return null;
    const mux = await this.#joinedMux();
    return mux.udpAllowed ? mux.udpAssociate({ dropBig: true }) : null;
  }

  /** The session's round trip and Everything-mode UDP pacing, for status views (null without a session). */
  linkView() {
    const mux = this.current;
    if (!mux || mux.closed) return null;
    return { rttMs: mux.rttMs, ...(mux.shaper && { udpPacing: mux.shaper.view() }), oversizedDropped: mux.oversized };
  }

  /** The exit's limit of UDP associations for this device, when it said (null before a session or from older exits). */
  udpLimit() { return this.udpMax ?? null; }

  /** Whether this exit carries UDP for this device (opens the session to find out). */
  async udpAvailable() {
    if (!this.opts.session || this.legacy) return false;
    const mux = await this.#joinedMux().catch(() => null);
    return mux?.udpAllowed === true;
  }

  // SOCKS5 UDP ASSOCIATE: a local UDP port for the app's datagrams, carried over the session. It lives as long as the
  // app's TCP control connection.
  async #udpAssociate(local, reader, target) {
    reader.release();
    let assoc;
    try {
      const mux = await this.#mux();
      if (!mux.udpAllowed) throw Object.assign(new Error('no udp'), { code: 'udp_off' });
      assoc = await mux.udpOpen();
    } catch (err) {
      if (!local.destroyed) local.end(reply(repFor(err.code)));
      return;
    }
    const host = local.localAddress?.startsWith('::ffff:') ? local.localAddress.slice(7) : local.localAddress;
    const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    sock.on('error', () => {});
    try { await new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(0, host, resolve); }); } catch {
      assoc.close();
      if (!local.destroyed) local.end(reply(REP.failure));
      return;
    }
    let app = null; // the app's UDP address: the first loopback sender (and the one it named, if it named one)
    const named = target.port && !['0.0.0.0', '::'].includes(target.host) ? target : null;
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      assoc.close();
      try { sock.close(); } catch {}
      local.destroy();
    };
    sock.on('message', (msg, rinfo) => {
      if (!LOOPBACK.has(rinfo.address.replace(/^::ffff:/, ''))) return;
      if (named && rinfo.port !== named.port) return;
      if (app && (app.address !== rinfo.address || app.port !== rinfo.port)) return;
      if (msg.length < 4 || msg[2] !== 0) return; // fragments are not supported (RFC 1928 allows dropping them)
      const dst = decodeAddr(msg, 3);
      if (!dst) return;
      app ??= { address: rinfo.address, port: rinfo.port };
      assoc.send(dst.host, dst.port, msg.subarray(dst.end));
    });
    assoc.on('datagram', ({ host: from, port, data }) => {
      if (!app || done) return;
      let addr;
      try { addr = encodeAddr(from, port); } catch { return; }
      sock.send(Buffer.concat([Buffer.from([0, 0, 0]), addr, data]), app.port, app.address);
    });
    assoc.on('close', end);
    local.on('close', end);
    local.on('end', end);
    local.on('data', () => {}); // the control connection carries nothing more
    local.resume();
    const a = sock.address();
    local.write(udpReply(a.address, a.port));
  }

  async close() {
    const mux = this.muxP ? await this.muxP.catch(() => null) : null;
    mux?.destroy();
    for (const l of this.locals) l.destroy();
    for (const s of this.servers) await new Promise(r => s.close(() => r()));
    this.servers.clear();
  }
}
