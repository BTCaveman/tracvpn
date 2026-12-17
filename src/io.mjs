// Stream helpers shared by the SOCKS front end and the exit protocol. They work on both Node net.Socket and
// Holepunch streamx sockets (NoiseSecretStream): both support 'data', pause/resume, write/'drain', end and destroy.

/**
 * Reads exact byte counts from the start of a stream, then hands the stream over with any bytes it read past the
 * request. The stream is paused whenever no read is waiting, so bytes that arrive while the caller is busy (for
 * example while the exit resolves and connects) stay in the stream instead of being dropped, and an end of stream
 * seen during the handshake is remembered and handed over. Bounded: a field longer than `maxBytes`, more than
 * `maxBytes + 64 KiB` buffered, or a handshake that does not finish within `timeoutMs` in total, fails and destroys
 * the stream.
 */
export class ByteReader {
  constructor(stream, { maxBytes = 4096, timeoutMs = 15_000 } = {}) {
    this.stream = stream;
    this.maxBytes = maxBytes;
    this.buffered = Buffer.alloc(0);
    this.waiter = null;
    this.failed = null;
    this.ended = false;
    this.released = false;
    this.timer = setTimeout(() => this.#fail(new Error('Handshake timed out.'), true), timeoutMs);
    this.onData = chunk => {
      this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : Buffer.from(chunk);
      if (this.buffered.length > this.maxBytes + 65_536) return this.#fail(new Error('Too much data before the handshake finished.'), true);
      this.#settle();
    };
    this.onEnd = () => {
      this.ended = true;
      if (this.waiter) this.#fail(new Error('The stream ended during the handshake.'));
    };
    this.onClose = () => this.#fail(new Error('The stream closed during the handshake.'));
    this.onError = err => this.#fail(err instanceof Error ? err : new Error('Stream error.'));
    stream.on('data', this.onData);
    stream.on('end', this.onEnd);
    stream.on('close', this.onClose);
    stream.on('error', this.onError);
  }

  /** Resolve with exactly n bytes. */
  read(n) {
    if (!Number.isInteger(n) || n < 0 || n > this.maxBytes) return Promise.reject(new Error('Handshake field too large.'));
    if (this.failed) return Promise.reject(this.failed);
    if (this.released) return Promise.reject(new Error('The reader was released.'));
    if (this.waiter) return Promise.reject(new Error('Concurrent reads are not supported.'));
    return new Promise((resolve, reject) => {
      this.waiter = { n, resolve, reject };
      this.#settle();
      if (this.waiter) {
        if (this.ended) return this.#fail(new Error('The stream ended during the handshake.'));
        this.stream.resume();
      }
    });
  }

  /** A 2-byte big-endian length followed by that many bytes of UTF-8 JSON (an object). */
  async readFrame() {
    const len = (await this.read(2)).readUInt16BE(0);
    if (len === 0 || len > this.maxBytes) throw new Error('Bad frame length.');
    const body = await this.read(len);
    let msg;
    try { msg = JSON.parse(body.toString('utf8')); } catch { throw new Error('Bad frame.'); }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('Bad frame.');
    return msg;
  }

  /**
   * The request is in: stop the handshake deadline (what follows, such as a chain claim or a slow destination, has
   * its own limits). Later reads still work; the stream stays paused between them.
   */
  stopTimer() { clearTimeout(this.timer); }

  /**
   * Stop reading and hand the stream over, paused. Returns { rest, ended }: the bytes read past the last request (to
   * forward first) and whether the other side already ended its writes.
   */
  release() {
    this.released = true;
    clearTimeout(this.timer);
    this.stream.pause();
    this.#detach();
    const rest = this.buffered;
    this.buffered = Buffer.alloc(0);
    return { rest, ended: this.ended };
  }

  #settle() {
    const w = this.waiter;
    if (w && this.buffered.length >= w.n) {
      this.waiter = null;
      const out = this.buffered.subarray(0, w.n);
      this.buffered = this.buffered.subarray(w.n);
      w.resolve(Buffer.from(out));
    }
    // Nobody is waiting: stop the flow so later bytes wait in the stream rather than pile up here.
    if (!this.waiter) this.stream.pause();
  }

  #fail(err, destroy = false) {
    if (this.failed || this.released) return;
    this.failed = err;
    clearTimeout(this.timer);
    this.#detach();
    const w = this.waiter;
    this.waiter = null;
    if (w) w.reject(err);
    if (destroy) this.stream.destroy();
  }

  #detach() {
    this.stream.removeListener('data', this.onData);
    this.stream.removeListener('end', this.onEnd);
    this.stream.removeListener('close', this.onClose);
    // Keep an error listener so a late error can never crash the process; pipeBoth installs its own.
    this.stream.removeListener('error', this.onError);
    this.stream.on('error', noop);
  }
}

function noop() {}

/** Encode a frame: 2-byte big-endian length + UTF-8 JSON. Throws when over `maxBytes`. */
export function encodeFrame(msg, maxBytes = 4096) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  if (body.length === 0 || body.length > maxBytes) throw new Error('Frame too large.');
  const head = Buffer.alloc(2);
  head.writeUInt16BE(body.length, 0);
  return Buffer.concat([head, body]);
}

/**
 * Pipe two duplex streams both ways with backpressure and half-close, counting bytes. `restA` / `restB` are bytes
 * already read from a / b that must go to the other side first; `endedA` / `endedB` say a side already ended its
 * writes during a handshake. A side that closes cleanly (it ended, and everything we wrote to it was flushed) lets the
 * other side finish sending what is still in flight; a side that fails or is reset tears both down at once. Calls
 * onDone({ aToB, bToA }) once, when both are closed, or when no byte moved either way for `idleMs` (0 = no limit).
 */
export function pipeBoth(a, b, { restA, restB, endedA = false, endedB = false, bytesLeft, onBytes, onDone, idleMs = 0, lingerMs = 30_000 } = {}) {
  const counts = { aToB: 0, bToA: 0 };
  let done = false;
  let idle = null;
  let linger = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (idle) clearTimeout(idle);
    if (linger) clearTimeout(linger);
    a.destroy();
    b.destroy();
    onDone?.(counts);
  };
  if (idleMs > 0) {
    idle = setTimeout(finish, idleMs);
    idle.unref?.();
  }
  const touch = () => idle?.refresh();
  const forward = (from, to, key, chunk) => {
    if (done) return;
    const n = Math.min(chunk.length, bytesLeft?.() ?? chunk.length);
    if (n > 0) {
      counts[key] += n;
      onBytes?.(key, n);
      touch();
      if (!to.write(n === chunk.length ? chunk : chunk.subarray(0, n))) from.pause();
    }
    if (bytesLeft?.() === 0) finish();
  };
  const state = new Map([[a, { readEnded: endedA, writeFinished: false, closed: false }], [b, { readEnded: endedB, writeFinished: false, closed: false }]]);
  const one = (from, to, key, rest, ended) => {
    const st = state.get(from);
    if (rest?.length) forward(from, to, key, rest);
    if (done) return;
    from.on('data', chunk => forward(from, to, key, chunk));
    to.on('drain', () => from.resume());
    from.on('end', () => { st.readEnded = true; to.end(); });
    from.on('finish', () => { st.writeFinished = true; });
    from.on('error', finish);
    from.on('close', () => {
      st.closed = true;
      const other = state.get(to);
      if (other.closed) return finish();
      if (!(st.readEnded && st.writeFinished)) return finish(); // reset or destroyed mid-stream
      linger = setTimeout(finish, lingerMs);                     // clean: let the other side flush and close
      linger.unref?.();
    });
    if (ended) to.end();
    from.resume();
  };
  if (a.destroyed || b.destroyed) { finish(); return { counts, close: finish }; }
  one(a, b, 'aToB', restA, endedA);
  one(b, a, 'bToA', restB, endedB);
  return { counts, close: finish };
}
