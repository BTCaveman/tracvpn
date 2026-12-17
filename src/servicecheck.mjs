import { randomInt } from 'node:crypto';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { EPOCH_SECONDS, epochsFromNowText } from './plans.mjs';

const HOSTS = Object.freeze([
  'www.apple.com', 'www.bbc.com', 'www.cloudflare.com', 'www.google.com',
  'www.microsoft.com', 'www.mozilla.org', 'www.wikipedia.org', 'www.yahoo.com',
]);
const STATUS_LINE = /^HTTP\/1\.[01] [1-5]\d\d [\t\x20-\x7e\x80-\xff]*$/;
const MAX_LINE = 4096;

// Node TLS expects Node stream write callbacks. The legacy per-connection transport is a streamx Noise socket.
function tlsTransport(socket) {
  if (socket instanceof Duplex) return socket;
  let writing = null;
  const stream = new Duplex({
    read() { socket.resume(); },
    write(chunk, _encoding, done) {
      if (socket.write(chunk)) done();
      else writing = done;
    },
    final(done) { socket.end(); done(); },
    destroy(err, done) {
      socket.destroy();
      writing?.(err ?? new Error('The exit closed the connection.'));
      writing = null;
      done(err);
    },
  });
  socket.on('drain', () => {
    const done = writing;
    writing = null;
    done?.();
  });
  socket.on('data', chunk => { if (!stream.push(chunk)) socket.pause(); });
  socket.on('end', () => stream.push(null));
  socket.on('error', err => stream.destroy(err));
  socket.on('close', () => stream.destroy());
  return stream;
}

async function request(client, host, port, tlsOptions, signal) {
  const { socket, reader } = await client.open(host, port);
  let secure;
  try {
    signal.throwIfAborted();
    const { rest, ended } = reader.release();
    if (rest.length || ended) throw new Error('The connection ended or sent data before TLS.');
    secure = tls.connect({
      ...tlsOptions, socket: tlsTransport(socket), servername: host, rejectUnauthorized: true,
      checkServerIdentity: tls.checkServerIdentity, ALPNProtocols: ['http/1.1'],
    });
    await new Promise((resolve, reject) => {
      let line = '';
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      secure.once('close', () => {
        signal.removeEventListener('abort', abort);
        reject(new Error('The exit closed the connection before an HTTP response.'));
      });
      secure.on('error', reject);
      secure.once('secureConnect', () => secure.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      secure.on('data', chunk => {
        line += chunk.subarray(0, MAX_LINE + 2 - line.length).toString('latin1');
        const end = line.indexOf('\r\n');
        if (end >= 0 && STATUS_LINE.test(line.slice(0, end))) resolve();
        else if (end >= 0 || line.length >= MAX_LINE + 2) reject(new Error('The host sent an invalid HTTP status line.'));
      });
    });
  } finally {
    secure?.destroy();
    socket.destroy();
  }
}

/** Require two distinct HTTPS destinations to answer through this client within one deadline. */
export async function serviceCheck(client, { hosts = HOSTS, port = 443, tlsOptions = {}, timeoutMs = 15_000 } = {}) {
  const choices = [...new Set(hosts)];
  if (choices.length < 2) throw new Error('The service test needs two distinct HTTPS hosts.');
  const a = choices.splice(randomInt(choices.length), 1)[0];
  const b = choices[randomInt(choices.length)];
  const controller = new AbortController();
  let timer;
  try {
    await Promise.race([
      Promise.all([a, b].map(host => request(client, host, port, tlsOptions, controller.signal))),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The service test timed out.')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export const withheldReason = 'The exit did not carry traffic in the service test.';

/** Local reason kept alongside the normal chain/refund state. */
export function withheldPart(part, now, nowMs = Date.now()) {
  if (part.state !== 'locked' || part.revealed || !['service_test_failed', 'no_service_test'].includes(part.withheld)) return null;
  if (!/^\d{1,19}$/.test(part.refundEpoch ?? '')) return null;
  const delta = now === null ? null : Number(BigInt(part.refundEpoch) - now);
  return {
    k: part.k, code: part.withheld, reason: withheldReason, refundableFromEpoch: part.refundEpoch,
    refundableAt: delta === null ? null : epochsFromNowText(delta, nowMs),
    refundableAtMs: delta === null ? null : nowMs + delta * EPOCH_SECONDS * 1000,
    ...(part.revealed === undefined && { priorReleaseUnknown: true }),
  };
}
