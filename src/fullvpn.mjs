// Full-VPN mode ("Everything", 0.6): all of this computer's traffic goes through TracVPN, not only apps set to use
// the SOCKS proxy.
//
// The system network helper (tracvpn-helper, a small native program the person installs once with an administrator
// prompt) owns a virtual network adapter. It sends TCP into this daemon's SOCKS5 proxy and hands UDP to the
// UdpBridge below over loopback, tagged with the app's source address. The daemon keeps one UDP association at the exit
// per app source address, so the exit's mapping is endpoint independent and peer-to-peer apps on this computer (Trac
// nodes, Intercom apps) keep working behind the VPN.
//
// The daemon's own peer-to-peer socket is bound to the physical network address (bypassSource); the helper keeps
// traffic from that address out of the tunnel, so the link to the exit never loops into itself.
import net from 'node:net';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAddr, decodeAddr } from './mux.mjs';

export const HELPER_IPC = process.platform === 'win32' ? '\\\\.\\pipe\\tracvpn-helper' : '/var/run/tracvpn-helper.sock';
const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

/**
 * The helper binary for this computer, or null: the one AgentHub verified and staged from the release assets
 * ({app}/.agenthub-bin), else a local build in helper/dist/<target>/ (development).
 */
export function helperBinary(appDir = APP_DIR) {
  const staged = join(appDir, '.agenthub-bin', process.platform === 'win32' ? 'tracvpn-helper.exe' : 'tracvpn-helper');
  if (existsSync(staged)) return staged;
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : null;
  if (!arch) return null;
  const target = process.platform === 'win32' ? `${arch}-pc-windows-msvc` : process.platform === 'darwin' ? `${arch}-apple-darwin` : process.platform === 'linux' ? `${arch}-unknown-linux-gnu` : null;
  if (!target) return null;
  const file = join(appDir, 'helper', 'dist', target, process.platform === 'win32' ? 'tracvpn-helper.exe' : 'tracvpn-helper');
  return existsSync(file) ? file : null;
}

/** One JSON request to the helper over its local pipe or socket; resolves its answer. */
export class HelperClient {
  constructor({ path = HELPER_IPC, timeoutMs = 20_000 } = {}) {
    this.path = path;
    this.timeoutMs = timeoutMs;
  }

  /** timeoutMs: this request's limit (bringing the tunnel up on Windows takes several seconds). */
  request(body, { timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.path);
      let buf = '';
      const fail = err => { sock.destroy(); reject(err); };
      const timer = setTimeout(() => fail(Object.assign(new Error('The system helper did not answer.'), { code: 'helper_timeout' })), timeoutMs);
      sock.setEncoding('utf8');
      sock.on('error', err => { clearTimeout(timer); reject(Object.assign(new Error('The system helper is not running.'), { code: 'helper_missing', cause: err })); });
      sock.on('connect', () => sock.write(JSON.stringify(body) + '\n'));
      sock.on('data', d => {
        buf += d;
        if (buf.length > 65_536) { clearTimeout(timer); return fail(new Error('The system helper answered too much.')); }
        const i = buf.indexOf('\n');
        if (i === -1) return;
        clearTimeout(timer);
        sock.end();
        try { resolve(JSON.parse(buf.slice(0, i))); } catch { reject(new Error('The system helper answered something unreadable.')); }
      });
    });
  }
}

/** The local address this computer uses for the internet now (no packet is sent). */
export function physicalSource() {
  return new Promise(resolve => {
    const s = dgram.createSocket('udp4');
    s.on('error', () => { try { s.close(); } catch {} resolve(null); });
    s.connect(53, '1.1.1.1', () => {
      let a = null;
      try { a = s.address().address; } catch {}
      s.close();
      resolve(a && a !== '0.0.0.0' ? a : null);
    });
  });
}

/**
 * Loopback bridge between the helper and the exit: frames `v u8 (1) | app address | remote address | data` (address =
 * atyp | bytes | port, atyp 1 IPv4 or 4 IPv6).
 *
 * - One exit association per app address (endpoint-independent mapping), opened on the app's first datagram. Nothing
 *   is sent before the exit accepts it (up to 16 datagrams wait locally), so a refused association never puts app
 *   traffic on the session's reliable stream.
 * - The exit limits associations per device. The bridge stays within that limit (announced by the exit, or learned
 *   from its "busy" answers): a new app takes the slot of the least recently used one that has been quiet for a few
 *   seconds; otherwise its datagrams are dropped for a moment, as a full network would.
 * - An app the exit refused waits (10 s, doubling to 60 s) before the bridge asks again, instead of asking on every
 *   datagram.
 * - New associations are paced (20 a second, bursts of 40): when many apps move into the tunnel at once (or hole punch
 *   with many sockets), slots fill in order instead of all at once.
 * - DNS (port 53) from every app shares ONE association, kept open, so name lookups never compete for slots. Answers
 *   go back to the app that asked (matched by server, query ID and question).
 * - With IPv6 blocked, IPv6 address lookups (AAAA) are answered here with "no IPv6 address", so apps use IPv4 at once
 *   instead of waiting for IPv6 connections that cannot work.
 */
export class UdpBridge extends EventEmitter {
  constructor({ associate, getLimit = () => null, blockAaaa = false, maxAssocs = 256, idleMs = 60_000, openTimeoutMs = 10_000, evictIdleMs = 5_000, newPerSec = 20, newBurst = 40, log = () => {} }) {
    super();
    this.associate = associate; // async () => UdpAssoc | null (an association that may still wait for the exit: assoc.ready)
    this.getLimit = getLimit;   // () => the exit's per-device limit, or null when it did not say
    this.blockAaaa = blockAaaa; // IPv6 is blocked: answer AAAA lookups locally with no address
    this.maxAssocs = maxAssocs;
    this.idleMs = idleMs;
    this.openTimeoutMs = openTimeoutMs;
    this.evictIdleMs = evictIdleMs;
    this.log = log;
    this.sock = null;
    this.helperPort = null;
    this.entries = new Map();    // "host|port" of the app -> { app, assoc, open, timer, queue, last }, least recently used first
    this.backoff = new Map();    // "host|port" of the app -> { until, ms } after the exit refused it (bounded)
    this.learned = null;         // { limit, at }: the exit said "busy" at this many associations
    this.blockedUntil = 0;       // the session carries no UDP at all right now: do not ask until then
    this.dns = null;             // { assoc, open, queue } the shared DNS association
    this.dnsUntil = 0;
    this.dnsPending = new Map(); // "server|port|id|question" -> { app, at }, oldest first
    this.stats = { up: 0, down: 0, dropped: 0, refused: 0, noIpv6Answers: 0, paced: 0 };
    this.warned = 0;
    this.newPerSec = newPerSec;
    this.newBurst = newBurst;
    this.newTokens = newBurst;
    this.newAt = Date.now();
    this.dnsSent = [];          // DNS queries of the last 20 s (at most 2048): { at, answered } for dnsStuck
    this.lastDnsAnswer = Date.now();
  }

  async start() {
    this.sock = dgram.createSocket('udp4');
    this.sock.on('error', err => this.log(`udp bridge: ${err.message}`));
    this.sock.on('message', (msg, rinfo) => this.#fromHelper(msg, rinfo));
    await new Promise(r => this.sock.bind(0, '127.0.0.1', r));
    return this.sock.address().port;
  }

  /** Only frames from this loopback port are accepted, and answers go there. */
  setHelperPort(port) { this.helperPort = port; }

  /** How many associations the bridge may hold now (the shared DNS one is not counted). */
  limit() {
    if (this.learned && Date.now() - this.learned.at > 60_000) this.learned = null; // the exit may have room again
    const announced = this.getLimit();
    return Math.max(1, Math.min(this.maxAssocs, Number.isInteger(announced) && announced > 0 ? announced - 1 : this.maxAssocs, this.learned?.limit ?? Infinity));
  }

  #fromHelper(msg, rinfo) {
    if (rinfo.address !== '127.0.0.1' || rinfo.port !== this.helperPort || msg.length < 2 || msg[0] !== 1) return;
    const app = decodeAddr(msg, 1);
    const remote = app && decodeAddr(msg, app.end);
    if (!remote || remote.port === 0) return;
    const data = msg.subarray(remote.end);
    if (remote.port === 53) return this.#dnsQuery(app, remote, data);
    const key = `${app.host}|${app.port}`;
    const now = Date.now();
    let e = this.entries.get(key);
    if (!e) {
      if (this.blockedUntil > now || (this.backoff.get(key)?.until ?? 0) > now) { this.stats.dropped++; return; }
      this.newTokens = Math.min(this.newBurst, this.newTokens + (now - this.newAt) * this.newPerSec / 1000);
      this.newAt = now;
      if (this.newTokens < 1) { this.stats.paced++; this.stats.dropped++; this.#wait(key, 1_000); return; }
      if (this.entries.size >= this.limit()) {
        const [oldKey, old] = this.entries.entries().next().value;
        if (now - old.last < this.evictIdleMs) { this.stats.dropped++; this.#wait(key, 2_000); this.#warn('every UDP slot at the exit is busy'); return; }
        this.#close(oldKey);
      }
      this.newTokens--;
      e = { app, assoc: null, open: false, timer: null, queue: [], last: now };
      this.entries.set(key, e);
      this.#open(key, e);
    } else {
      this.entries.delete(key);
      this.entries.set(key, e); // most recently used last
    }
    e.last = now;
    this.#arm(key, e);
    this.stats.up += data.length;
    if (e.open) e.assoc.send(remote.host, remote.port, data);
    else if (e.queue.length < 16) e.queue.push([remote.host, remote.port, data]);
    else this.stats.dropped++;
  }

  /** An association the exit accepted, or { error } (null error: this session carries no UDP). */
  async #accepted() {
    let assoc = null;
    try {
      assoc = await this.associate();
      if (!assoc) return { error: null };
      if (assoc.ready) {
        let timer;
        const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('The exit did not answer in time.'), { code: 'timeout' })), this.openTimeoutMs); timer.unref?.(); });
        try { await Promise.race([assoc.ready, late]); } finally { clearTimeout(timer); }
      }
      return { assoc };
    } catch (err) {
      try { assoc?.close(); } catch {}
      return { error: err ?? new Error('failed') };
    }
  }

  async #open(key, e) {
    const { assoc, error } = await this.#accepted();
    if (this.entries.get(key) !== e) { try { assoc?.close(); } catch {} return; }
    if (!assoc) {
      this.stats.dropped += e.queue.length;
      this.entries.delete(key);
      clearTimeout(e.timer);
      if (error === null || error.code === 'udp_off' || error.code === 'not_subscribed') { this.blockedUntil = Date.now() + 30_000; return; }
      this.stats.refused++;
      if (error.code === 'busy') { this.learned = { limit: Math.max(1, this.entries.size), at: Date.now() }; this.#warn('the exit has no free UDP slot for this device'); }
      this.#wait(key);
      return;
    }
    e.assoc = assoc;
    e.open = true;
    this.backoff.delete(key);
    assoc.on('datagram', ({ host, port, data }) => this.#toHelper(e.app, host, port, data));
    assoc.on('close', () => { if (this.entries.get(key) === e) this.#close(key); });
    for (const [h, p, d] of e.queue) assoc.send(h, p, d);
    e.queue = [];
  }

  /** Do not ask the exit for this app again for a while: `ms`, or 10 s doubling to 60 s while it keeps being refused. */
  #wait(key, ms = null) {
    const prev = this.backoff.get(key);
    const now = Date.now();
    const grow = prev && prev.until > now - 120_000 ? Math.min(60_000, prev.ms * 2) : 10_000;
    this.backoff.delete(key);
    this.backoff.set(key, { until: now + (ms ?? grow), ms: ms === null ? grow : (prev?.ms ?? 5_000) });
    if (this.backoff.size > 4096) this.backoff.delete(this.backoff.keys().next().value);
  }

  #warn(what) {
    if (Date.now() - this.warned < 60_000) return;
    this.warned = Date.now();
    this.log(`udp bridge: ${what}; some UDP is dropped for a moment (TCP and DNS are not affected)`);
  }

  // ---- DNS: one shared association ----

  // A query and its answer share the server, the transaction id and the question section (an answer then carries its
  // records, a query often an EDNS record: neither belongs in the key). Names compare without case (0x20 randomising).
  #dnsKey(host, port, data) {
    const end = dnsQuestionEnd(data);
    return `${host}|${port}|${data.readUInt16BE(0)}|${end ? data.subarray(12, end).toString('latin1').toLowerCase() : ''}`;
  }

  #dnsQuery(app, remote, data) {
    if (data.length < 12) { this.stats.dropped++; return; }
    if (this.blockAaaa) {
      const empty = noAddressAnswer(data, 28);
      if (empty) { this.stats.noIpv6Answers++; this.#toHelper(app, remote.host, remote.port, empty); return; }
    }
    const now = Date.now();
    for (const [k, v] of this.dnsPending) { if (now - v.at > 15_000 || this.dnsPending.size > 4096) this.dnsPending.delete(k); else break; }
    const id = this.#dnsKey(remote.host, remote.port, data);
    this.dnsPending.delete(id);
    this.dnsPending.set(id, { app, at: now });
    const sent = { at: now, answered: false };
    this.dnsPending.get(id).sent = sent;
    this.dnsSent.push(sent);
    while (this.dnsSent.length && (now - this.dnsSent[0].at > 20_000 || this.dnsSent.length > 2048)) this.dnsSent.shift();
    this.stats.up += data.length;
    const d = this.#dnsChannel();
    if (!d) this.stats.dropped++;
    else if (d.open) d.assoc.send(remote.host, remote.port, data);
    else if (d.queue.length < 64) d.queue.push([remote.host, remote.port, data]);
    else this.stats.dropped++;
  }

  #dnsChannel() {
    if (this.dns) return this.dns;
    if (this.dnsUntil > Date.now() || !this.sock) return null;
    const d = this.dns = { assoc: null, open: false, queue: [] };
    this.#accepted().then(({ assoc, error }) => {
      if (this.dns !== d) { try { assoc?.close(); } catch {} return; }
      if (!assoc) {
        this.dns = null;
        this.dnsUntil = Date.now() + 2_000; // name lookups matter: ask again soon
        this.stats.dropped += d.queue.length;
        if (error) this.stats.refused++;
        return;
      }
      d.assoc = assoc;
      d.open = true;
      assoc.on('datagram', ({ host, port, data }) => this.#dnsAnswer(host, port, data));
      assoc.on('close', () => { if (this.dns === d) this.dns = null; });
      for (const [h, p, x] of d.queue) assoc.send(h, p, x);
      d.queue = [];
    });
    return d;
  }

  #dnsAnswer(host, port, data) {
    if (data.length < 12) return;
    const id = this.#dnsKey(host, port, data);
    const p = this.dnsPending.get(id);
    if (!p) return;
    this.dnsPending.delete(id);
    if (p.sent) p.sent.answered = true;
    this.lastDnsAnswer = Date.now();
    this.#toHelper(p.app, host, port, data);
  }

  /**
   * Name lookups stopped working: of the queries sent between `ms` and 20 s ago (at least 3), fewer than a fifth got an
   * answer. The exit may still answer pings while a congested or broken path loses most lookups, and an odd answer that
   * still gets through must not hide that.
   */
  dnsStuck(ms = 8_000) {
    const now = Date.now();
    const due = this.dnsSent.filter(s => now - s.at > ms && now - s.at < 20_000);
    return due.length >= 3 && due.filter(s => s.answered).length * 5 < due.length;
  }

  #toHelper(app, host, port, data) {
    if (!this.helperPort || !this.sock) return;
    let a, r;
    try { a = encodeAddr(app.host, app.port); r = encodeAddr(host, port); } catch { return; }
    this.stats.down += data.length;
    this.sock.send(Buffer.concat([Buffer.from([1]), a, r, data]), this.helperPort, '127.0.0.1');
  }

  #arm(key, e) {
    clearTimeout(e.timer);
    e.timer = setTimeout(() => this.#close(key), this.idleMs);
    e.timer.unref?.();
  }

  #close(key) {
    const e = this.entries.get(key);
    if (!e) return;
    this.entries.delete(key);
    clearTimeout(e.timer);
    try { e.assoc?.close(); } catch {}
  }

  /** Associations held now, the shared DNS one included. */
  get size() { return this.entries.size + (this.dns?.open ? 1 : 0); }

  view() { return { ...this.stats, limit: this.limit(), dnsWaiting: this.dnsPending.size }; }

  stop() {
    for (const key of [...this.entries.keys()]) this.#close(key);
    const d = this.dns;
    this.dns = null;
    try { d?.assoc?.close(); } catch {}
    this.dnsPending.clear();
    try { this.sock?.close(); } catch {}
    this.sock = null;
  }
}

/** Where the question section of a DNS message ends (one question, uncompressed name), or 0 when it cannot be read. */
export function dnsQuestionEnd(msg) {
  if (msg.length < 17 || msg.readUInt16BE(4) !== 1) return 0;
  let i = 12;
  for (let labels = 0; labels < 128; labels++) {
    if (i >= msg.length) return 0;
    const len = msg[i];
    if (len === 0) return i + 5 <= msg.length ? i + 5 : 0;
    if (len > 63) return 0;
    i += 1 + len;
  }
  return 0;
}

/**
 * For a standard DNS query with one question of type `qtype`: an answer saying the name exists but has no record of
 * that type (NOERROR, no answers), with the question echoed. Null for anything else (it is then sent as usual).
 */
export function noAddressAnswer(query, qtype) {
  if (query.length < 17 || (query[2] & 0xf8) !== 0 || query.readUInt16BE(4) !== 1 || query.readUInt16BE(6) !== 0 || query.readUInt16BE(8) !== 0) return null;
  let i = 12;
  for (let labels = 0; labels < 128; labels++) {
    if (i >= query.length) return null;
    const len = query[i];
    if (len === 0) { i++; break; }
    if (len > 63) return null; // compression pointers do not appear in a question
    i += 1 + len;
  }
  if (i + 4 > query.length || query.readUInt16BE(i) !== qtype || query.readUInt16BE(i + 2) !== 1) return null;
  const answer = Buffer.alloc(i + 4);
  query.copy(answer, 0, 0, i + 4);
  answer[2] = 0x80 | (query[2] & 0x01);   // a response; keep "recursion desired"
  answer[3] = 0x80;                       // recursion available, no error
  answer.writeUInt16BE(1, 4);             // one question, no answer, authority or additional records
  answer.writeUInt16BE(0, 6); answer.writeUInt16BE(0, 8); answer.writeUInt16BE(0, 10);
  return answer;
}

/**
 * The "Everything" switch for one connection: brings the helper's tunnel up towards this connection's SOCKS port and
 * UDP bridge, keeps it alive (the helper restores the network by itself when keep-alives stop), and takes it down.
 * Emits 'lost' { error } when the helper stops answering.
 */
export class FullVpn extends EventEmitter {
  constructor({ helper = new HelperClient(), keepAliveMs = 5_000, log = () => {} } = {}) {
    super();
    this.helper = helper;
    this.keepAliveMs = keepAliveMs;
    this.log = log;
    this.bridge = null;
    this.timer = null;
    this.active = null; // { socksPort, bypassSource, since }
    this.misses = 0;
  }

  async up({ associate, getLimit, socksPort, bypassSource, lan = 'direct', ipv6 = 'block', dns = ['1.1.1.1', '1.0.0.1'] }) {
    await this.down();
    const bridge = new UdpBridge({ associate, getLimit, blockAaaa: ipv6 !== 'tunnel', log: this.log });
    const udpPort = await bridge.start();
    let r;
    try {
      r = await this.helper.request({ op: 'up', socks: `127.0.0.1:${socksPort}`, udpRelay: `127.0.0.1:${udpPort}`, bypassSource, lan, ipv6, dns, revertAfterSec: 0 }, { timeoutMs: 120_000 });
    } catch (err) { bridge.stop(); throw err; }
    if (r?.ok !== true || !Number.isInteger(r.udpPort)) {
      bridge.stop();
      throw Object.assign(new Error(typeof r?.error === 'string' ? r.error.slice(0, 300) : 'The system helper could not start the tunnel.'), { code: r?.code ?? 'helper_failed' });
    }
    bridge.setHelperPort(r.udpPort);
    this.bridge = bridge;
    this.active = { socksPort, bypassSource, since: Date.now() };
    this.misses = 0;
    this.timer = setInterval(() => this.#keepAlive(), this.keepAliveMs);
    this.timer.unref?.();
    return { ok: true, since: new Date(this.active.since).toISOString() };
  }

  async #keepAlive() {
    try {
      const r = await this.helper.request({ op: 'keepalive' }, { timeoutMs: 10_000 });
      if (r?.ok === true) { this.misses = 0; return; }
      throw new Error(r?.error ?? 'refused');
    } catch (err) {
      if (++this.misses < 3) return;
      const error = 'The system helper stopped answering; your computer\'s network is back to normal (not protected).';
      this.log(`full VPN lost: ${err.message}`);
      this.#stopLocal();
      this.emit('lost', { error });
    }
  }

  #stopLocal() {
    clearInterval(this.timer);
    this.timer = null;
    this.bridge?.stop();
    this.bridge = null;
    this.active = null;
  }

  async down() {
    const was = this.active !== null;
    this.#stopLocal();
    if (was) await this.helper.request({ op: 'down' }, { timeoutMs: 60_000 }).catch(err => this.log(`helper down: ${err.message}`));
    return { ok: true, was };
  }

  view() {
    return this.active ? { active: true, since: new Date(this.active.since).toISOString(), udpAssociations: this.bridge?.size ?? 0, udp: this.bridge ? this.bridge.view() : null } : { active: false };
  }
}

/** Run the helper binary with arguments (status, elevate-install, elevate-uninstall). Resolves { code, stdout }. */
// A person has to answer the administrator prompt, so allow 10 minutes. When nobody answers, the whole process group
// is ended (on macOS that closes the password dialog too; osascript is the helper's child), so a late "yes" cannot
// install the helper after TracVPN already said it did not.
export const ELEVATE_TIMEOUT_MS = 10 * 60_000;

export function runHelper(binary, args, { timeoutMs = ELEVATE_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    const windows = process.platform === 'win32';
    const child = spawn(binary, args, { windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    let timedOut = false;
    child.stdout.on('data', d => { if (stdout.length < 4096) stdout += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { windows ? child.kill() : process.kill(-child.pid, 'SIGTERM'); } catch {}
    }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve({ code: 1, stdout, timedOut }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: timedOut ? 124 : (code ?? 1), stdout, timedOut }); });
  });
}
