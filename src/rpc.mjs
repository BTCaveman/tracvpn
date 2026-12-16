// trac-kit 1.0.0 src/rpc.mjs sha256:d713fa2fdf1b3d22 (shared code: edit it in trac-kit, then run its sync.mjs)
// Guarded access to a Trac Network (MSB) RPC endpoint.
//
// The RPC URL is operator-set but points at a node that relays signed operations, so it is treated carefully:
// only https, or http on this machine, is allowed (no plain-http requests to arbitrary hosts); redirects are
// refused (a redirect could send a request to an internal address); the response body is size-capped; and the
// URL and any upstream error text are kept out of thrown messages, which name only the endpoint.
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|::1)$/i;
const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB ceiling on an RPC response body

/** Validate and normalize a Trac RPC URL. https anywhere, or http only to localhost. Throws a message with no URL. */
export function normalizeRpcUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { throw new Error('Set the Trac RPC URL to an http(s) address.'); }
  const local = LOCAL_HOST.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('The Trac RPC URL must be https, or http on localhost.');
  }
  return (u.origin + u.pathname).replace(/\/+$/, '');
}

/** Host (and port) of an RPC URL for display, without the path or query. 'the RPC' when it cannot be parsed. */
export function rpcHost(url) {
  try { return new URL(String(url)).host; } catch { return 'the RPC'; }
}

/** A short, URL-free reason for a failed RPC request. */
export function rpcErrorReason(error) {
  if (error?.name === 'TimeoutError') return 'timed out';
  if (/redirect/i.test(error?.message ?? '')) return 'blocked a redirect';
  return 'unreachable';
}

/**
 * Fetch an RPC endpoint with redirects refused, a timeout, and a hard body-size cap. Returns { status, text }.
 * Never follows the response anywhere; the caller parses `text`.
 */
export async function rpcFetch(fetchImpl, url, { timeoutMs = 10_000, ...options } = {}) {
  // A ref'd timer, unlike AbortSignal.timeout(): the timeout keeps the process alive until it fires, so a request
  // that hangs with nothing else pending still ends with a timeout instead of an idle event loop.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), timeoutMs);
  try {
    const response = await fetchImpl(url, { redirect: 'error', signal: controller.signal, ...options });
    return { status: response.status, text: await readCapped(response) };
  } finally {
    clearTimeout(timer);
  }
}

async function readCapped(response) {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error('The RPC response is too large.');
    return text;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error('The RPC response is too large.');
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.cancel?.().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}
