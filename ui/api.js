// API client for the TracVPN daemon (see API.md). Every call is POST /api/<method> with JSON and x-tracvpn: 1.
export class ApiError extends Error {
  constructor(message, code, status) { super(message); this.code = code; this.status = status; }
}

const listeners = { session: [], offline: [], online: [] };
export function on(evt, fn) { listeners[evt].push(fn); }
const emit = (evt, x) => listeners[evt].forEach((f) => f(x));

let offline = false;

export async function call(method, params = {}, { timeout = 30000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let res;
  try {
    res = await fetch('/api/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tracvpn': '1' },
      body: JSON.stringify(params || {}),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (!offline) { offline = true; emit('offline'); }
    throw new ApiError('TracVPN is not running. Start it in AgentHub.', 'offline', 0);
  }
  clearTimeout(timer);
  if (offline) { offline = false; emit('online'); }
  if (res.status === 401) {
    emit('session');
    throw new ApiError('Session ended. Reopen TracVPN from AgentHub.', 'session', 401);
  }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || !body || !('result' in body)) {
    const msg = (body && typeof body.error === 'string' && body.error) || `TracVPN answered with an error (${res.status}).`;
    throw new ApiError(msg, (body && body.code) || 'http_' + res.status, res.status);
  }
  return body.result;
}
