// Ethereum JSON-RPC client. One endpoint answers each request; there is no cross-checking between providers.
//
// Endpoints, in order: the person's own RPC (TRACVPN_ETH_RPC_URL, or ethRpcUrl in the config) when set, then a short
// list of free public endpoints pinned in networks.mjs. The client sticks with the endpoint that works and moves to
// the next one only when it fails (unreachable, timed out, HTTP 5xx, a rate limit, a method it does not serve, or the
// wrong chain). The person's own endpoint keeps priority: after a failure it is tried again once its cool-down ends.
//
// Rate limits: requests are spaced per endpoint (minIntervalMs) and never run more than `concurrency` at a time; a
// rate-limited endpoint cools down for its Retry-After (or 15 s, doubling to 5 min) before it is used again. Every
// caller in the process shares one client per network, so the pacing holds across the daemon, exit and CLI calls.
//
// Like the Trac RPC (rpc.mjs): https only (http on localhost), redirects refused, responses capped, and the URL
// (which may embed an API key) never appears in an error or log line; only its host does.
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeRpcUrl, rpcFetch, rpcHost } from '../rpc.mjs';

export class RpcError extends Error {
  /** An error the chain itself answered (a revert, a nonce problem): not an endpoint failure. */
  constructor(message, { code = null, data = null } = {}) { super(message); this.code = code; this.data = data; }
}

export class LogRangeError extends RpcError {}

const RATE_LIMIT = /rate.?limit|too many requests|exceeded|throttl|capacity|quota/i;
const UNSUPPORTED = /not (whitelisted|supported|available)|method not found|does not exist|unsupported/i;
const LOG_RANGE_LIMIT = /(?:block|query|request).*range|(?:response|result|payload|logs?) (?:size|limit|too large)|too (?:many|large).*(?:logs?|results?)|(?:returned|exceed\w*|more than).*\d+ (?:logs?|results?|blocks?)|(?:limited to|maximum of).*blocks?|ranges? (?:over|above|greater than|exceed\w*) \d+ blocks?/i;

export class EthRpc {
  /**
   * own: the person's own endpoint URL or null. publicUrls: the free fallbacks. chainId: BigInt every endpoint must
   * answer to eth_chainId before it is used.
   */
  constructor({ own = null, publicUrls = [], chainId, fetchImpl = fetch, timeoutMs = 15_000, minIntervalMs = 250, concurrency = 2, maxWaitMs = 60_000, log = () => {} }) {
    const list = [];
    if (own) list.push({ url: normalizeRpcUrl(own), own: true });
    for (const u of publicUrls) list.push({ url: normalizeRpcUrl(u), own: false });
    if (!list.length) throw new Error('No Ethereum RPC endpoint.');
    this.endpoints = list.map(e => ({ ...e, host: rpcHost(e.url), coolUntil: 0, backoffMs: 0, nextAt: 0, chainOk: false, lacks: new Set() }));
    this.active = 0;
    this.chainId = chainId;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.minIntervalMs = minIntervalMs;
    this.concurrency = concurrency;
    this.maxWaitMs = maxWaitMs;
    this.log = log;
    this.inFlight = 0;
    this.waiters = [];
    this.id = 0;
    this.lastError = null;
  }

  /** The endpoint in use now: { host, own }. */
  current() {
    const e = this.endpoints[this.active];
    return { host: e.host, own: e.own };
  }

  hasOwn() { return this.endpoints[0].own; }

  async #slot() {
    if (this.inFlight < this.concurrency) { this.inFlight++; return; }
    await new Promise(resolve => this.waiters.push(resolve));
    this.inFlight++;
  }

  #release() {
    this.inFlight--;
    this.waiters.shift()?.();
  }

  // The endpoint to use: the own one when it is not cooling down, else the active one if usable, else the next usable.
  #pick(method, skip) {
    const usable = (e, i) => !skip.has(i) && e.coolUntil <= Date.now() && !e.lacks.has(method);
    if (this.endpoints[0].own && usable(this.endpoints[0], 0)) return 0;
    if (usable(this.endpoints[this.active], this.active)) return this.active;
    for (let k = 1; k <= this.endpoints.length; k++) {
      const i = (this.active + k) % this.endpoints.length;
      if (usable(this.endpoints[i], i)) return i;
    }
    return -1;
  }

  #cool(e, ms, why) {
    e.backoffMs = ms ?? Math.min(300_000, Math.max(15_000, e.backoffMs * 2));
    e.coolUntil = Date.now() + e.backoffMs;
    this.lastError = `${e.host}: ${why}`;
    this.log(`eth rpc ${e.host} ${why}; cooling ${Math.round(e.backoffMs / 1000)} s`);
  }

  /** One JSON-RPC request. Resolves `result`; rejects RpcError for chain answers, Error when no endpoint could answer. */
  async call(method, params = [], { allowLogRangeFallback = false } = {}) {
    const started = Date.now();
    const skip = new Set();   // endpoints not to try again for this request
    const failed = new Set(); // ...of which these failed (not just lacking the method)
    for (;;) {
      const i = this.#pick(method, skip);
      if (i === -1) {
        const soonest = Math.min(...this.endpoints.filter((e, j) => !skip.has(j) && !e.lacks.has(method)).map(e => e.coolUntil));
        if (!Number.isFinite(soonest) || Date.now() + Math.max(0, soonest - Date.now()) - started > this.maxWaitMs) {
          throw new Error(`No Ethereum RPC could answer ${method}${this.lastError ? ` (last: ${this.lastError})` : ''}.`);
        }
        await delay(Math.max(50, soonest - Date.now()));
        continue;
      }
      const e = this.endpoints[i];
      try {
        if (!e.chainOk) await this.#checkChain(e);
        const result = await this.#send(e, method, params);
        // Switch the endpoint in use only when the current one failed or the own RPC is back, not when the current
        // one merely lacks this one method.
        const a = this.endpoints[this.active];
        if (this.active !== i && (failed.has(this.active) || a.coolUntil > Date.now() || e.own || !a.lacks.has(method))) {
          this.log(`eth rpc now using ${e.host}${e.own ? ' (your own RPC)' : ''}`);
          this.active = i;
        }
        e.backoffMs = 0;
        return result;
      } catch (err) {
        if (err instanceof LogRangeError && allowLogRangeFallback) {
          skip.add(i);
          this.lastError = `${e.host}: limit for ${method}`;
          continue;
        }
        if (err instanceof RpcError) throw err; // the chain answered: not the endpoint's fault
        skip.add(i);
        if (err.unsupported) { e.lacks.add(method); this.lastError = `${e.host}: no ${method}`; continue; }
        failed.add(i);
        this.#cool(e, err.retryAfterMs, err.message);
      }
    }
  }

  async #checkChain(e) {
    const got = await this.#send(e, 'eth_chainId', []);
    if (typeof got !== 'string' || !/^0x[0-9a-f]+$/i.test(got) || BigInt(got) !== this.chainId) {
      const err = new Error(`is on another chain (${String(got).slice(0, 20)})`);
      err.retryAfterMs = 3_600_000;
      throw err;
    }
    e.chainOk = true;
  }

  async #send(e, method, params) {
    await this.#slot();
    try {
      // Reserve this request's send time first, so concurrent requests are spaced too.
      const at = Math.max(Date.now(), e.nextAt);
      e.nextAt = at + this.minIntervalMs;
      if (at > Date.now()) await delay(at - Date.now());
      let status, text, headers = null;
      const capture = async (url, options) => { const r = await this.fetch(url, options); headers = r.headers; return r; };
      try {
        ({ status, text } = await rpcFetch(capture, e.url, {
          timeoutMs: this.timeoutMs, method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        }));
      } catch (error) {
        if (method === 'eth_getLogs' && error?.message === 'The RPC response is too large.') throw new LogRangeError(error.message);
        throw new Error(error?.name === 'TimeoutError' ? 'timed out' : /redirect/i.test(error?.message ?? '') ? 'redirected (refused)' : 'unreachable');
      }
      if (method === 'eth_getLogs' && status === 413) throw new LogRangeError('The log request or response is too large.');
      if (status === 429) throw Object.assign(new Error('rate limited (HTTP 429)'), { retryAfterMs: retryAfter(headers) });
      if (status >= 500 || status === 403 || status === 401) throw new Error(`HTTP ${status}`);
      let json;
      try { json = JSON.parse(text); } catch { throw new Error(`unreadable answer (HTTP ${status})`); }
      if (json?.error) {
        const msg = String(json.error.message ?? '').slice(0, 200);
        const code = Number(json.error.code);
        if (method === 'eth_getLogs' && LOG_RANGE_LIMIT.test(msg)) throw new LogRangeError(msg, { code });
        if (code === -32005 || code === -32029 || RATE_LIMIT.test(msg)) throw Object.assign(new Error('rate limited'), { retryAfterMs: retryAfter(headers) });
        if (code === -32601 || (UNSUPPORTED.test(msg) && !/revert/i.test(msg))) throw Object.assign(new Error(`does not serve ${method}`), { unsupported: true });
        throw new RpcError(msg || 'The chain refused the request.', { code, data: typeof json.error.data === 'string' ? json.error.data : null });
      }
      if (status !== 200 || !json || !('result' in json)) throw new Error(`unexpected answer (HTTP ${status})`);
      return json.result;
    } finally { this.#release(); }
  }
}

function retryAfter(headers) {
  const v = headers?.get?.('retry-after');
  const s = Number(v);
  if (Number.isFinite(s) && s > 0) return Math.min(300_000, s * 1000);
  return undefined;
}
