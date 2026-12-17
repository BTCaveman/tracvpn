// Exit side of one UDP association (since 0.7): datagrams from the client go out from one UDP socket of the exit,
// and answers come back the same way.
//
// - One socket per association, used for every destination: the outside world sees one stable address and port for
//   it (endpoint-independent mapping), so peer-to-peer apps behind the VPN can still hole punch.
// - Datagrams from outside are passed on only from addresses the association has sent to (address-dependent
//   filtering): unsolicited traffic from strangers does not reach the client.
// - Every destination is checked by the exit policy, as for TCP (no private or own addresses, blocked ports); names
//   are resolved by the exit. Decisions are cached briefly.
// - Bounded: destinations and peers remembered, datagrams waiting for a check, an idle timeout.
import dgram from 'node:dgram';

export const UDP_DEFAULTS = Object.freeze({
  idleMs: 120_000,        // no datagram either way for this long: the association closes
  maxPeers: 4096,         // addresses remembered for inbound filtering (oldest dropped first)
  maxDecisions: 4096,     // destination checks remembered
  decisionTtlMs: 60_000,  // ...for this long
  maxPendingPerDest: 16,  // datagrams waiting while their destination is being checked
  maxChecking: 32,        // destination checks in flight
});

export class ExitUdp {
  /**
   * assoc: the mux UdpAssoc. policy: the exit policy. allow(n): false = drop this datagram (rate or quota).
   * onBytes(dir, n): 'aToB' client to world, 'bToA' world to client. onClose(): once, when it ends.
   */
  constructor({ assoc, policy, allow = () => true, onBytes = () => {}, onClose = () => {}, options = {} }) {
    this.assoc = assoc;
    this.policy = policy;
    this.allow = allow;
    this.onBytes = onBytes;
    this.onClose = onClose;
    this.opts = { ...UDP_DEFAULTS, ...options };
    this.sockets = { 4: null, 6: null };
    this.peers = new Map();      // address -> true (insertion order = age)
    this.decisions = new Map();  // "host|port" -> { ok, address, family, at }
    this.pending = new Map();    // "host|port" -> [datagram data]
    this.checking = 0;
    this.closed = false;
    this.idle = null;
  }

  async start() {
    await this.#socket(4);
    this.assoc.on('datagram', d => this.#outbound(d));
    this.assoc.on('close', () => this.close());
    this.idle = setTimeout(() => this.close(), this.opts.idleMs);
    this.idle.unref?.();
    return this;
  }

  #socket(family) {
    if (this.sockets[family]) return Promise.resolve(this.sockets[family]);
    const s = dgram.createSocket(family === 6 ? { type: 'udp6', ipv6Only: true } : 'udp4');
    this.sockets[family] = s;
    s.on('error', () => this.close());
    s.on('message', (msg, rinfo) => this.#inbound(msg, rinfo));
    return new Promise(resolve => s.bind(0, () => resolve(s)));
  }

  #touch() { this.idle?.refresh(); }

  #remember(map, key, value, max) {
    map.delete(key);
    map.set(key, value);
    if (map.size > max) map.delete(map.keys().next().value);
  }

  #outbound({ host, port, data }) {
    if (this.closed || !port || port > 65535 || !this.allow(data.length)) return;
    this.#touch();
    const key = `${host}|${port}`;
    const d = this.decisions.get(key);
    if (d && Date.now() - d.at < this.opts.decisionTtlMs) { if (d.ok) this.#send(d, port, data); return; }
    const queue = this.pending.get(key);
    if (queue) { if (queue.length < this.opts.maxPendingPerDest) queue.push(data); return; }
    if (this.checking >= this.opts.maxChecking) return;
    this.pending.set(key, [data]);
    this.checking++;
    Promise.resolve().then(() => this.policy.check(host, port)).catch(() => ({ ok: false })).then(dec => {
      this.checking--;
      const waiting = this.pending.get(key) ?? [];
      this.pending.delete(key);
      if (this.closed) return;
      const rec = { ok: !!dec?.ok, address: dec?.address, family: dec?.family === 6 ? 6 : 4, at: Date.now() };
      this.#remember(this.decisions, key, rec, this.opts.maxDecisions);
      if (rec.ok) for (const w of waiting) this.#send(rec, port, w);
    });
  }

  async #send(dec, port, data) {
    const s = await this.#socket(dec.family);
    if (this.closed) return;
    this.#remember(this.peers, dec.address, true, this.opts.maxPeers);
    this.onBytes('aToB', data.length);
    s.send(data, port, dec.address, () => {});
  }

  #inbound(msg, rinfo) {
    if (this.closed) return;
    const from = rinfo.address.startsWith('::ffff:') ? rinfo.address.slice(7) : rinfo.address;
    if (!this.peers.has(from)) return;        // only answers from addresses we sent to
    if (!this.allow(msg.length)) return;
    this.#touch();
    this.onBytes('bToA', msg.length);
    this.assoc.send(from, rinfo.port, msg);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    for (const f of [4, 6]) { try { this.sockets[f]?.close(); } catch {} }
    this.pending.clear();
    this.assoc.close();
    this.onClose();
  }
}
