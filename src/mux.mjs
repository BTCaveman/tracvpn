// Session multiplexer: many TCP flows over one end-to-end encrypted HyperDHT connection to the exit.
//
// Before 0.6 every TCP flow was its own HyperDHT connection, so each new connection an app opened waited for a DHT
// lookup and a handshake. A session opens one connection ({ op: 'session' }) and carries every flow over it.
//
// Frames (after the session reply), on the reliable stream:
//   type u8 | flow id u32 BE | length u32 BE | payload
//   OPEN    client -> exit   JSON { host, port }       open a TCP flow (ids are odd, chosen by the client)
//   OPENED  exit -> client   (empty)                   the exit reached the destination
//   REFUSE  exit -> client   JSON { code, error }      it did not; the flow is gone
//   DATA    both             bytes (at most 64 KiB)
//   FIN     both             (empty)                   the sender will send no more on this flow
//   RESET   both             (empty)                   abort the flow
//   WINDOW  both             u32 BE                    the receiver has room for this many more bytes
//   PING / PONG  id 0        up to 8 bytes             keep-alive and round-trip time
//   UOPEN   client -> exit   JSON {}                   open a UDP association (ids are odd, own number space)
//   UOPENED exit -> client   JSON {}
//   UREFUSE exit -> client   JSON { code, error }
//   UCLOSE  both             (empty)                   the association is gone
//   UDATA   both             address + datagram        a datagram too big to send unreliably (see below)
// Unknown frame types are ignored, so later versions can add frames.
//
// UDP datagrams travel as unreliable encrypted messages on the same connection (UDX datagrams, no retransmission and
// no head-of-line blocking): kind u8 (1) | association u32 BE | address | data. Address = atyp u8 (1 IPv4, 4 IPv6,
// 3 name: length u8 + name) | address bytes | port u16 BE. From the client it is the destination, from the exit the
// sender. A datagram whose message would be larger than MAX_UNRELIABLE goes as an UDATA frame on the reliable stream
// instead, so it is not lost to IP fragmentation.
//
// Flow control: each side grants the other a receive window per flow (the client asks for its own in the session
// request, the exit names its own in the reply). A sender may have at most that many bytes of a flow in flight that
// the receiver has not handed on yet; the receiver returns credit (WINDOW) as its reader takes the bytes. So one slow
// destination holds up only its own flow, never the connection, and memory per flow stays bounded. A peer that sends
// past its credit is broken and the session ends.
import { Duplex } from 'node:stream';
import { DelayShaper } from './shaper.mjs';
import { EventEmitter } from 'node:events';
import net from 'node:net';

export const T = Object.freeze({ OPEN: 1, OPENED: 2, REFUSE: 3, DATA: 4, FIN: 5, RESET: 6, WINDOW: 7, PING: 8, PONG: 9, UOPEN: 10, UOPENED: 11, UREFUSE: 12, UCLOSE: 13, UDATA: 14 });
export const MAX_UNRELIABLE = 1320;   // plaintext message bytes sent as one UDX datagram (fits a 1500-byte path)
export const MAX_DATAGRAM = 65_507;   // the largest UDP payload
const HEAD = 9;
export const MAX_DATA = 64 * 1024;
const MAX_CONTROL = 4096;

export const MUX_DEFAULTS = Object.freeze({
  recvWindow: 256 * 1024, // what this side lets the other have in flight per flow
  sendWindow: 256 * 1024, // what the other side lets this side have in flight per flow
  maxFlows: 256,          // open flows on one session
  openTimeoutMs: 30_000,
});
export const WINDOW_MIN = 16 * 1024;
export const WINDOW_MAX = 1024 * 1024;
export const clampWindow = n => (Number.isInteger(n) ? Math.min(WINDOW_MAX, Math.max(WINDOW_MIN, n)) : null);

export function encode(type, id, payload = null) {
  const len = payload ? payload.length : 0;
  const head = Buffer.allocUnsafe(HEAD);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(id >>> 0, 1);
  head.writeUInt32BE(len, 5);
  return len ? Buffer.concat([head, payload]) : head;
}

const json = obj => Buffer.from(JSON.stringify(obj), 'utf8');

/** Encode host (IPv4, IPv6 or a name) and port as atyp | address | port. */
export function encodeAddr(host, port) {
  const p = Buffer.allocUnsafe(2);
  p.writeUInt16BE(port & 0xffff, 0);
  const v = net.isIP(host);
  if (v === 4) return Buffer.concat([Buffer.from([1, ...host.split('.').map(Number)]), p]);
  if (v === 6) {
    const b = Buffer.alloc(17);
    b[0] = 4;
    ipv6Bytes(host).copy(b, 1);
    return Buffer.concat([b, p]);
  }
  const name = Buffer.from(String(host), 'latin1');
  if (!name.length || name.length > 255) throw new Error('Bad host name.');
  return Buffer.concat([Buffer.from([3, name.length]), name, p]);
}

/** Decode an address at `off`: { host, port, end } or null. */
export function decodeAddr(buf, off = 0) {
  const atyp = buf[off];
  let host, i;
  if (atyp === 1) { if (buf.length < off + 7) return null; host = [...buf.subarray(off + 1, off + 5)].join('.'); i = off + 5; }
  else if (atyp === 4) {
    if (buf.length < off + 19) return null;
    const g = [];
    for (let k = 0; k < 16; k += 2) g.push(buf.readUInt16BE(off + 1 + k).toString(16));
    host = g.join(':'); i = off + 17;
  } else if (atyp === 3) {
    const len = buf[off + 1];
    if (!len || buf.length < off + 2 + len + 2) return null;
    host = buf.subarray(off + 2, off + 2 + len).toString('latin1'); i = off + 2 + len;
  } else return null;
  return { host, port: buf.readUInt16BE(i), end: i + 2 };
}

function ipv6Bytes(host) {
  // Expand "::" and an embedded IPv4 tail into 16 bytes.
  let h = host;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (v4) { const b = v4[1].split('.').map(Number); h = h.slice(0, -v4[1].length) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16); }
  const [head, tail] = h.split('::');
  const hs = head ? head.split(':') : [];
  const ts = tail !== undefined && tail ? tail.split(':') : [];
  const groups = tail === undefined ? hs : [...hs, ...Array(8 - hs.length - ts.length).fill('0'), ...ts];
  const out = Buffer.alloc(16);
  groups.forEach((g, k) => out.writeUInt16BE(parseInt(g, 16) & 0xffff, k * 2));
  return out;
}
function parseJson(buf) {
  try { const v = JSON.parse(buf.toString('utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

export class Mux extends EventEmitter {
  /**
   * stream: the session's duplex (a HyperDHT socket). role: 'client' opens flows; 'exit' answers them through
   * onOpen(flow, { host, port }), which must call flow.accept() or flow.refuse(code, error).
   */
  constructor(stream, { role, onOpen = null, onUdpOpen = null, rest = null, options = {} } = {}) {
    super();
    this.onUdpOpen = onUdpOpen;
    this.assocs = new Map();
    this.nextAssoc = 1;
    if (role !== 'client' && role !== 'exit') throw new Error('Mux role must be client or exit.');
    this.stream = stream;
    this.role = role;
    this.onOpen = onOpen;
    this.opts = { ...MUX_DEFAULTS, ...options };
    this.flows = new Map();
    this.nextId = 1;
    this.closed = false;
    this.rttMs = null;
    this.pingAt = 0;
    this.oversized = 0;       // datagrams dropped for not fitting one unreliable message
    this.shaper = null;       // paces Everything-mode UDP by the session's round trip (shaper.mjs)
    this.shapeTimer = null;
    this.setMaxListeners(64); // pings from the shaper and the link watch wait for pongs at the same time
    this.chunks = [];
    this.buffered = 0;
    this.blocked = false;     // the stream asked us to wait for 'drain'
    this.waiters = [];        // callbacks to run on the next 'drain'
    this.onData = chunk => this.#ingest(chunk);
    this.onDrain = () => { this.blocked = false; const w = this.waiters; this.waiters = []; for (const f of w) f(); };
    this.onClose = () => this.destroy(new Error('The session closed.'));
    stream.on('data', this.onData);
    stream.on('drain', this.onDrain);
    stream.on('close', this.onClose);
    stream.on('error', err => this.destroy(err));
    this.onMessage = msg => this.#datagram(msg);
    stream.on('message', this.onMessage);
    if (rest?.length) this.#ingest(rest);
    stream.resume?.();
  }

  get size() { return this.flows.size; }

  /** Client: open a TCP flow to host:port through the exit. Resolves a MuxFlow once the exit reached it. */
  open(host, port) {
    if (this.role !== 'client') return Promise.reject(new Error('Only the client opens flows.'));
    if (this.closed) return Promise.reject(Object.assign(new Error('The session closed.'), { code: 'session_closed' }));
    if (this.flows.size >= this.opts.maxFlows) return Promise.reject(Object.assign(new Error('Too many open connections.'), { code: 'busy' }));
    const id = this.nextId;
    this.nextId = (this.nextId + 2) >>> 0 || 1;
    const flow = new MuxFlow(this, id);
    this.flows.set(id, flow);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => flow.fail(Object.assign(new Error('The exit did not answer in time.'), { code: 'timeout' })), this.opts.openTimeoutMs);
      timer.unref?.();
      flow.pending = {
        resolve: () => { clearTimeout(timer); resolve(flow); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
      this.send(T.OPEN, id, json({ host, port }));
    });
  }

  /**
   * Client: open a UDP association and use it at once. Until the exit agrees, datagrams go on the reliable stream
   * (after the UOPEN, so the exit sees them in order); afterwards unreliably. `ready` settles with the exit's answer.
   */
  udpAssociate({ dropBig = false } = {}) {
    if (this.role !== 'client' || this.closed) return null;
    const id = this.nextAssoc;
    this.nextAssoc = (this.nextAssoc + 2) >>> 0 || 1;
    const assoc = new UdpAssoc(this, id);
    assoc.dropBig = dropBig;
    this.assocs.set(id, assoc);
    assoc.ready = new Promise((resolve, reject) => { assoc.pending = { resolve, reject }; });
    assoc.ready.catch(() => {});
    this.send(T.UOPEN, id, json(dropBig ? { big: 'drop' } : {})); // older exits ignore the field
    if (dropBig) this.#startShaping();
    return assoc;
  }

  /** Client: open a UDP association. Resolves a UdpAssoc once the exit agreed. */
  udpOpen() {
    if (this.role !== 'client') return Promise.reject(new Error('Only the client opens associations.'));
    if (this.closed) return Promise.reject(Object.assign(new Error('The session closed.'), { code: 'session_closed' }));
    const id = this.nextAssoc;
    this.nextAssoc = (this.nextAssoc + 2) >>> 0 || 1;
    const assoc = new UdpAssoc(this, id);
    this.assocs.set(id, assoc);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { assoc.pending = null; assoc.gone(true); reject(Object.assign(new Error('The exit did not answer in time.'), { code: 'timeout' })); }, this.opts.openTimeoutMs);
      timer.unref?.();
      assoc.pending = { resolve: () => { clearTimeout(timer); resolve(assoc); }, reject: err => { clearTimeout(timer); reject(err); } };
      this.send(T.UOPEN, id, json({}));
    });
  }

  /**
   * Send one datagram of association `id`: unreliably when it fits, else on the reliable stream (or, with dropBig,
   * not at all unless it is DNS).
   */
  sendDatagram(id, host, port, data, { reliable = false, dropBig = false } = {}) {
    if (this.closed) return false;
    let addr;
    try { addr = encodeAddr(host, port); } catch { return false; }
    if (!reliable && 5 + addr.length + data.length <= MAX_UNRELIABLE && typeof this.stream.trySend === 'function') {
      if (dropBig && port !== 53 && this.shaper && !this.shaper.take(5 + addr.length + data.length)) return false;
      const head = Buffer.allocUnsafe(5);
      head[0] = 1;
      head.writeUInt32BE(id >>> 0, 1);
      this.stream.trySend(Buffer.concat([head, addr, data]));
      return true;
    }
    if (dropBig && !reliable && port !== 53 && typeof this.stream.trySend === 'function') {
      // Everything mode: too big for one datagram. Only DNS (rare, small) may take the reliable stream; anything else
      // is dropped, as on a path with a smaller MTU: QUIC and UDX settle on a size that fits, and bulk UDP never queues
      // ahead of TCP flows and keep-alives (on a busy computer, big QUIC and P2P packets filled the stream and starved
      // them).
      this.oversized++;
      return false;
    }
    if (addr.length + data.length > MAX_DATAGRAM + 300) return false;
    if (this.blocked) return false; // the reliable path is congested: drop, as UDP would
    return this.send(T.UDATA, id, Buffer.concat([addr, data])) || true;
  }

  #datagram(msg) {
    if (this.closed || msg.length < 5 || msg[0] !== 1) return;
    const id = msg.readUInt32BE(1);
    const a = this.assocs.get(id);
    if (!a || a.state !== 'open') return;
    const addr = decodeAddr(msg, 5);
    if (!addr) return;
    a.emit('datagram', { host: addr.host, port: addr.port, data: msg.subarray(addr.end) });
  }

  /** Pace Everything-mode UDP while such associations exist: a round-trip sample every quarter second. */
  #startShaping() {
    if (this.shaper || this.closed) return;
    this.shaper = new DelayShaper(this.opts.shaper ?? {});
    const every = this.opts.shapeEveryMs ?? 250;
    let pingAt = 0, pingId = 0;
    const tick = () => {
      if (this.closed || !this.shaper) return;
      if (![...this.assocs.values()].some(a => a.dropBig)) { this.shaper = null; return; }
      const now = Date.now();
      if (!pingAt) {
        const id = ++pingId;
        pingAt = now;
        this.ping().then(ms => { if (id !== pingId) return; pingAt = 0; this.shaper?.sample(ms); });
      } else if (now - pingAt > (this.opts.shapePingTimeoutMs ?? 3_000)) {
        pingId++; pingAt = 0; this.shaper.sample(null); // no answer at all
      } else {
        this.shaper.waiting(now - pingAt); // a late answer already means a queue: react now
      }
      this.shapeTimer = setTimeout(tick, every);
      this.shapeTimer.unref?.();
    };
    this.shapeTimer = setTimeout(tick, 0);
    this.shapeTimer.unref?.();
  }

  /** Measure the round trip (resolves ms, or null without an answer in time) and keep NAT mappings warm. */
  ping(timeoutMs = 10_000) {
    if (this.closed) return Promise.resolve(null);
    this.pingAt = Date.now();
    const at = Buffer.allocUnsafe(8);
    at.writeDoubleBE(this.pingAt, 0);
    this.send(T.PING, 0, at);
    return new Promise(resolve => {
      // An unanswered ping removes its listener: on a link that stopped answering they would pile up otherwise.
      const onPong = ms => { clearTimeout(t); resolve(ms); };
      const t = setTimeout(() => { this.off('pong', onPong); resolve(null); }, timeoutMs);
      t.unref?.();
      this.once('pong', onPong);
    });
  }

  /** Write one frame. Returns false when the stream wants us to wait for 'drain'. */
  send(type, id, payload = null) {
    if (this.closed) return false;
    const ok = this.stream.write(encode(type, id, payload));
    if (!ok) this.blocked = true;
    return ok;
  }

  whenWritable(fn) { if (!this.blocked || this.closed) fn(); else this.waiters.push(fn); }

  destroy(err = null) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.shapeTimer);
    this.shaper = null;
    this.stream.removeListener('data', this.onData);
    this.stream.removeListener('drain', this.onDrain);
    this.stream.removeListener('close', this.onClose);
    this.stream.removeListener('message', this.onMessage);
    this.stream.on('error', () => {});
    for (const a of [...this.assocs.values()]) a.gone(false);
    this.assocs.clear();
    for (const flow of [...this.flows.values()]) flow.fail(Object.assign(new Error('The session closed.'), { code: 'session_closed' }), false);
    this.flows.clear();
    const w = this.waiters; this.waiters = []; for (const f of w) f();
    this.stream.destroy();
    this.emit('close', err);
  }

  #protocolError(why) {
    this.destroy(Object.assign(new Error(`Session protocol error: ${why}`), { code: 'protocol' }));
  }

  #ingest(chunk) {
    if (this.closed) return;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    while (!this.closed && this.buffered >= HEAD) {
      const head = this.#peek(HEAD);
      const type = head.readUInt8(0);
      const id = head.readUInt32BE(1);
      const len = head.readUInt32BE(5);
      if (len > (type === T.DATA ? MAX_DATA : MAX_CONTROL)) return this.#protocolError('frame too large');
      if (this.buffered < HEAD + len) return;
      this.#take(HEAD);
      const payload = len ? this.#take(len) : Buffer.alloc(0);
      this.#frame(type, id, payload);
    }
  }

  #peek(n) {
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    const all = Buffer.concat(this.chunks);
    this.chunks = [all];
    return all.subarray(0, n);
  }

  #take(n) {
    let out;
    if (this.chunks[0].length >= n) {
      out = this.chunks[0].subarray(0, n);
      this.chunks[0] = this.chunks[0].subarray(n);
      if (!this.chunks[0].length) this.chunks.shift();
    } else {
      const parts = [];
      let need = n;
      while (need > 0) {
        const c = this.chunks[0];
        if (c.length <= need) { parts.push(c); this.chunks.shift(); need -= c.length; } else { parts.push(c.subarray(0, need)); this.chunks[0] = c.subarray(need); need = 0; }
      }
      out = Buffer.concat(parts);
    }
    this.buffered -= n;
    return out;
  }

  #frame(type, id, payload) {
    if (type === T.PING) return this.send(T.PONG, 0, payload);
    if (type === T.PONG) {
      if (payload.length === 8) { this.rttMs = Math.max(0, Date.now() - payload.readDoubleBE(0)); this.emit('pong', this.rttMs); }
      return;
    }
    if (type >= T.UOPEN && type <= T.UDATA) return this.#udpFrame(type, id, payload);
    if (type === T.OPEN) {
      if (this.role !== 'exit') return this.#protocolError('unexpected OPEN');
      if (id % 2 !== 1 || this.flows.has(id)) return this.#protocolError('bad flow id');
      const req = parseJson(payload);
      const flow = new MuxFlow(this, id);
      this.flows.set(id, flow);
      if (!req || typeof req.host !== 'string' || !Number.isInteger(req.port)) return flow.refuse('bad_request', 'Bad connect request.');
      if (this.flows.size > this.opts.maxFlows) return flow.refuse('busy', 'Too many open connections.');
      if (!this.onOpen) return flow.refuse('failure', 'This exit does not open flows.');
      try { this.onOpen(flow, { host: req.host, port: req.port }); } catch { flow.refuse('failure', 'The exit failed to handle the request.'); }
      return;
    }
    const flow = this.flows.get(id);
    if (!flow) return; // a frame for a flow already closed (it crossed our RESET or FIN): harmless
    switch (type) {
      case T.OPENED: return this.role === 'client' ? flow.opened() : this.#protocolError('unexpected OPENED');
      case T.REFUSE: {
        if (this.role !== 'client') return this.#protocolError('unexpected REFUSE');
        const r = parseJson(payload) ?? {};
        const err = new Error(typeof r.error === 'string' ? r.error.slice(0, 200) : 'The exit refused the connection.');
        err.code = typeof r.code === 'string' ? r.code.slice(0, 40) : 'failure';
        return flow.fail(err, false);
      }
      case T.DATA: return flow.incoming(payload) || this.#protocolError('flow sent past its window');
      case T.FIN: return flow.remoteEnd();
      case T.RESET: return flow.fail(Object.assign(new Error('The other side reset the connection.'), { code: 'reset' }), false);
      case T.WINDOW: return payload.length === 4 ? flow.credit(payload.readUInt32BE(0)) : this.#protocolError('bad WINDOW');
      default: return undefined; // unknown frame types are ignored
    }
  }

  #udpFrame(type, id, payload) {
    if (type === T.UOPEN) {
      if (this.role !== 'exit') return this.#protocolError('unexpected UOPEN');
      if (id % 2 !== 1 || this.assocs.has(id)) return this.#protocolError('bad association id');
      const a = new UdpAssoc(this, id);
      a.dropBig = parseJson(payload)?.big === 'drop';
      this.assocs.set(id, a);
      if (a.dropBig) this.#startShaping();
      if (!this.onUdpOpen) return a.refuse('udp_off', 'This exit does not carry UDP.');
      try { this.onUdpOpen(a); } catch { a.refuse('failure', 'The exit failed to handle the request.'); }
      return;
    }
    const a = this.assocs.get(id);
    if (!a) return;
    if (type === T.UOPENED) return this.role === 'client' ? a.opened() : this.#protocolError('unexpected UOPENED');
    if (type === T.UREFUSE) {
      if (this.role !== 'client') return this.#protocolError('unexpected UREFUSE');
      const r = parseJson(payload) ?? {};
      const err = Object.assign(new Error(typeof r.error === 'string' ? r.error.slice(0, 200) : 'The exit refused UDP.'), { code: typeof r.code === 'string' ? r.code.slice(0, 40) : 'failure' });
      const p = a.pending; a.pending = null;
      a.gone(false);
      return p?.reject(err);
    }
    if (type === T.UCLOSE) return a.gone(false);
    if (type === T.UDATA) {
      const addr = decodeAddr(payload, 0);
      if (!addr) return;
      const d = { host: addr.host, port: addr.port, data: payload.subarray(addr.end) };
      if (a.state === 'open') return a.emit('datagram', d);
      // Exit: datagrams sent right after UOPEN wait (a few) until the association is ready.
      if (a.state === 'opening' && this.role === 'exit' && a.early.length < 16) a.early.push(d);
    }
  }

  forget(id) { this.flows.delete(id); }
  forgetAssoc(id) { this.assocs.delete(id); }
}

/** One UDP association inside a session. Events: 'datagram' { host, port, data }, 'close'. */
export class UdpAssoc extends EventEmitter {
  constructor(mux, id) {
    super();
    this.mux = mux;
    this.id = id;
    this.state = 'opening';
    this.pending = null;
    this.ready = null;
    this.early = [];
    this.dropBig = false; // Everything mode: datagrams too big for one message are dropped (DNS excepted)
  }

  accept() {
    if (this.state !== 'opening' || this.mux.closed) return false;
    this.state = 'open';
    this.mux.send(T.UOPENED, this.id, json({}));
    const early = this.early; this.early = [];
    for (const d of early) this.emit('datagram', d);
    return true;
  }

  refuse(code, error) {
    if (this.state !== 'opening') return;
    this.mux.send(T.UREFUSE, this.id, json({ code, error }));
    this.gone(false);
  }

  opened() {
    if (this.state !== 'opening') return;
    this.state = 'open';
    const p = this.pending; this.pending = null;
    p?.resolve();
  }

  /** Send a datagram: to `host:port` (client), or from `host:port` (exit). */
  send(host, port, data) {
    if (this.state === 'open') return this.mux.sendDatagram(this.id, host, port, data, { dropBig: this.dropBig });
    // Client, before the exit answered: on the reliable stream, behind the UOPEN.
    if (this.state === 'opening' && this.mux.role === 'client') return this.mux.sendDatagram(this.id, host, port, data, { reliable: true });
    return false;
  }

  close() { this.gone(true); }

  gone(tell) {
    if (this.state === 'closed') return;
    if (tell && !this.mux.closed) this.mux.send(T.UCLOSE, this.id);
    this.state = 'closed';
    this.mux.forgetAssoc(this.id);
    const p = this.pending; this.pending = null;
    p?.reject(Object.assign(new Error('The association closed.'), { code: 'session_closed' }));
    this.emit('close');
  }
}

/** One TCP flow inside a session. A normal Duplex: works with pipeBoth like a socket. */
export class MuxFlow extends Duplex {
  constructor(mux, id) {
    const w = mux.opts.recvWindow;
    super({ allowHalfOpen: true, readableHighWaterMark: Math.max(WINDOW_MIN, w >> 1), writableHighWaterMark: 64 * 1024 });
    this.mux = mux;
    this.id = id;
    this.window = w;                      // our receive window
    this.sendWindow = mux.opts.sendWindow;
    this.sendCredit = this.sendWindow;    // bytes we may still send
    this.unacked = 0;      // bytes received and handed on, not yet credited back
    this.inFlight = 0;     // bytes received that the peer still counts against our window
    this.starved = false;  // our reader was full: credit waits for _read
    this.state = 'opening'; // opening | open | closed
    this.pending = null;
    this.waitCredit = null;
    this.sentFin = false;
  }

  // ---- exit side
  accept() {
    if (this.state !== 'opening' || this.mux.closed) return false;
    this.state = 'open';
    this.mux.send(T.OPENED, this.id);
    return true;
  }

  refuse(code, error) {
    if (this.state !== 'opening') return;
    this.mux.send(T.REFUSE, this.id, json({ code, error }));
    this.state = 'closed';
    this.mux.forget(this.id);
    super.destroy();
  }

  // ---- client side
  opened() {
    if (this.state !== 'opening') return;
    this.state = 'open';
    const p = this.pending; this.pending = null;
    p?.resolve();
  }

  // ---- both
  incoming(buf) {
    if (this.state !== 'open') return true; // late data after we closed: drop
    this.inFlight += buf.length;
    if (this.inFlight > this.window) return false;
    if (!this.push(buf)) { this.starved = true; return true; } // our reader is full: credit goes back from _read
    this.unacked += buf.length;
    this.#flushCredit(false);
    return true;
  }

  _read() {
    if (!this.starved) return this.#flushCredit(false);
    // The reader drained what had piled up: everything received so far can be credited back.
    this.starved = false;
    this.unacked = this.inFlight;
    this.#flushCredit(true);
  }

  #flushCredit(force) {
    const n = this.unacked;
    if (n <= 0 || this.state !== 'open') return;
    if (!force && n < Math.min(16 * 1024, this.window >> 2)) return;
    this.unacked = 0;
    this.inFlight -= n;
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(n, 0);
    this.mux.send(T.WINDOW, this.id, b);
  }

  credit(n) {
    this.sendCredit += n;
    if (this.sendCredit > this.sendWindow) this.sendCredit = this.sendWindow; // a confused peer cannot open the tap wider
    const w = this.waitCredit; this.waitCredit = null;
    w?.();
  }

  remoteEnd() { if (this.state === 'open') this.push(null); }

  _write(chunk, enc, cb) {
    let off = 0;
    const step = () => {
      if (this.state !== 'open' || this.mux.closed) return cb(Object.assign(new Error('The connection is closed.'), { code: 'closed' }));
      while (off < chunk.length) {
        if (this.sendCredit <= 0) { this.waitCredit = step; return; }
        const n = Math.min(chunk.length - off, MAX_DATA, this.sendCredit);
        this.sendCredit -= n;
        this.mux.send(T.DATA, this.id, chunk.subarray(off, off + n));
        off += n;
      }
      this.mux.whenWritable(() => cb());
    };
    step();
  }

  _final(cb) {
    if (this.state === 'open' && !this.sentFin) { this.sentFin = true; this.mux.send(T.FIN, this.id); }
    cb();
  }

  /** Abort locally (and tell the peer unless `tell` is false). */
  fail(err, tell = true) {
    if (this.state === 'closed') return;
    if (tell && !this.mux.closed) this.mux.send(T.RESET, this.id);
    this.state = 'closed';
    this.mux.forget(this.id);
    const p = this.pending; this.pending = null;
    if (p) p.reject(err);
    const w = this.waitCredit; this.waitCredit = null;
    w?.();
    super.destroy(); // no 'error' event: users watch 'close' (pipeBoth treats an unclean close as a reset)
  }

  _destroy(err, cb) {
    if (this.state !== 'closed') {
      // Destroyed by its user (pipeBoth's finish, an error): a clean close after both FINs needs no RESET.
      const clean = this.sentFin && this.readableEnded;
      if (!clean && !this.mux.closed) this.mux.send(T.RESET, this.id);
      this.state = 'closed';
      this.mux.forget(this.id);
      const p = this.pending; this.pending = null;
      p?.reject(err ?? Object.assign(new Error('The connection closed.'), { code: 'closed' }));
      const w = this.waitCredit; this.waitCredit = null;
      w?.();
    }
    cb(err);
  }
}
