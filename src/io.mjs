// Stream helpers shared by the SOCKS front end and the exit protocol. They work on both Node net.Socket and
// Holepunch streamx sockets (NoiseSecretStream): both support 'data', pause/resume, write/'drain', end and destroy.

/**
 * Reads exact byte counts from the start of a stream, then hands the stream over with any bytes it read past the
 * request. Bounded: a read longer than `maxBytes`, or one that does not finish within `timeoutMs`, fails.
 */
export class ByteReader {
  constructor(stream, { maxBytes = 4096, timeoutMs = 15_000 } = {}) {
    this.stream = stream;
    this.maxBytes = maxBytes;
    this.timeoutMs = timeoutMs;
    this.buffered = Buffer.alloc(0);
    this.total = 0;
    this.waiter = null;
    this.failed = null;
    this.onData = chunk => {
      this.total += chunk.length;
      this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : Buffer.from(chunk);
      if (this.total > this.maxBytes + 65_536) return this.#fail(new Error('Too much data before the handshake finished.'));
      this.#settle();
    };
    this.onEnd = () => this.#fail(new Error('The stream ended during the handshake.'));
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
    if (this.waiter) return Promise.reject(new Error('Concurrent reads are not supported.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#fail(new Error('Handshake timed out.')), this.timeoutMs);
      this.waiter = { n, resolve, reject, timer };
      this.#settle();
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

  /** Stop reading. The stream is paused; returns the bytes read past the last request (to forward first). */
  release() {
    this.stream.pause();
    this.#detach();
    const rest = this.buffered;
    this.buffered = Buffer.alloc(0);
    return rest;
  }

  #settle() {
    const w = this.waiter;
    if (!w || this.buffered.length < w.n) return;
    this.waiter = null;
    clearTimeout(w.timer);
    const out = this.buffered.subarray(0, w.n);
    this.buffered = this.buffered.subarray(w.n);
    w.resolve(Buffer.from(out));
  }

  #fail(err) {
    if (this.failed) return;
    this.failed = err;
    this.#detach();
    const w = this.waiter;
    this.waiter = null;
    if (w) { clearTimeout(w.timer); w.reject(err); }
  }

  #detach() {
    this.stream.removeListener('data', this.onData);
    this.stream.removeListener('end', this.onEnd);
    this.stream.removeListener('close', this.onClose);
    // Keep an error listener so a late error can never crash the process; pipe() installs its own.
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
 * already read from a / b that must go to the other side first. Calls onDone({ aToB, bToA }) once, when both are
 * closed. Either side closing or failing tears down the other.
 */
export function pipeBoth(a, b, { restA, restB, onBytes, onDone } = {}) {
  const counts = { aToB: 0, bToA: 0 };
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    a.destroy();
    b.destroy();
    onDone?.(counts);
  };
  const one = (from, to, key, rest) => {
    if (rest?.length) { counts[key] += rest.length; onBytes?.(key, rest.length); to.write(rest); }
    from.on('data', chunk => {
      counts[key] += chunk.length;
      onBytes?.(key, chunk.length);
      if (!to.write(chunk)) from.pause();
    });
    to.on('drain', () => from.resume());
    from.on('end', () => to.end());
    from.on('error', finish);
    from.on('close', finish);
    from.resume();
  };
  one(a, b, 'aToB', restA);
  one(b, a, 'bToA', restB);
  return { counts, close: finish };
}
