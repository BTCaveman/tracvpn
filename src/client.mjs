// Client: talks to one exit with one device key. Activates or joins plan tranches, then serves a local SOCKS5 proxy
// whose connections each travel as their own end-to-end encrypted HyperDHT connection to the exit.
import net from 'node:net';
import { ByteReader, encodeFrame, pipeBoth } from './io.mjs';
import { socksHandshake, reply, repFor, REP } from './socks.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export const CLIENT_DEFAULTS = Object.freeze({
  subscribeTimeoutMs: 270_000, // the exit may wait up to ~2.5 min for its on-chain claim to confirm, plus chain reads
  connectTimeoutMs: 30_000,    // DHT connect + exit's outbound connect
  socksHandshakeMs: 15_000,
  idleTimeoutMs: 10 * 60_000,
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
  }

  get deviceKey() { return Buffer.from(this.keyPair.publicKey).toString('hex'); }

  /** Open a connection, send one request frame, await the reply frame. Returns { socket, reader, reply }. */
  async #request(frame, timeoutMs) {
    const socket = this.dht.connect(this.exitKey, { keyPair: this.keyPair });
    socket.on('error', () => {});
    const reader = new ByteReader(socket, { maxBytes: 4096, timeoutMs });
    try {
      socket.write(encodeFrame(frame));
      const res = await reader.readFrame();
      return { socket, reader, reply: res };
    } catch (err) {
      socket.destroy();
      throw err;
    }
  }

  /** The exit's public terms and signed quotes: { ok, operator, prices, fee, epochSeconds, epoch, quotes }. */
  async info() {
    const { socket, reply: res } = await this.#request({ op: 'info' }, this.opts.connectTimeoutMs);
    socket.destroy();
    return res;
  }

  /** Activate a plan tranche (pass its secret) or join an active one (no secret). `devices` + `salt` prove membership. */
  async subscribe({ lockId, secret, devices, salt }) {
    const { socket, reply: res } = await this.#request({ op: 'subscribe', lockId, ...(secret && { secret }), devices, salt }, this.opts.subscribeTimeoutMs);
    socket.destroy();
    if (res?.ok === true) this.subscription = { lockId, devices, salt };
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
    const { socket, reader, reply: res } = await this.#request({ op: 'connect', host, port }, this.opts.connectTimeoutMs);
    if (res.ok === true) return { socket, reader };
    socket.destroy();
    if (res.code === 'not_subscribed' && !retried) {
      const sub = (await this.onRejoin?.().catch(() => null)) ?? this.subscription;
      const again = !sub ? null : sub.free ? await this.joinFree().catch(() => null) : await this.subscribe(sub).catch(() => null);
      if (again?.ok) return this.open(host, port, { retried: true });
    }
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
      target = await socksHandshake(local, reader, { auth });
    } catch {
      // A refusal reply was already queued with end(): let it flush. Anything else (bad bytes, timeout): drop now.
      if (local.writableEnded) local.setTimeout(5000, () => local.destroy());
      else local.destroy();
      return;
    }
    let tunnel;
    try {
      tunnel = await this.open(target.host, target.port);
    } catch (err) {
      if (!local.destroyed) local.end(reply(repFor(err.code)));
      return;
    }
    if (local.destroyed) { tunnel.socket.destroy(); return; }
    local.write(reply(REP.ok));
    const a = reader.release();
    const b = tunnel.reader.release();
    pipeBoth(local, tunnel.socket, { restA: a.rest, endedA: a.ended, restB: b.rest, endedB: b.ended, idleMs: this.opts.idleTimeoutMs });
  }

  async close() {
    for (const l of this.locals) l.destroy();
    for (const s of this.servers) await new Promise(r => s.close(() => r()));
    this.servers.clear();
  }
}
