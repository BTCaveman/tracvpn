// The local dashboard: a page for the person at this computer, served by the daemon on 127.0.0.1 only.
//
// Sign-in: AgentHub runs `tracvpn dashboard` (manifest dashboard.ticket), which asks the daemon for a one-time ticket
// over the control API and prints http://127.0.0.1:<port>/auth?t=<ticket>. Opening it sets an HttpOnly, SameSite=Strict
// session cookie and redirects to the page. Tickets last 60 s and work once.
//
// Every API call needs the session cookie, the header `x-tracvpn: 1` (a cross-site form or image cannot send it), a
// loopback Host (no DNS rebinding) and, when the browser says so, a same-origin request. The page runs under a strict
// CSP and may only be framed by AgentHub's own origin (AGENT_HUB_ORIGIN). The dashboard can do what the person can:
// money actions carry the exact amount the person confirmed, and are checked again by the daemon.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const TICKET_MS = 60_000;
const MAX_TICKETS = 16;
const MAX_BODY = 64 * 1024;
const COOKIE = 'tracvpn_session';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };

// Dashboard methods and the daemon methods they call. Nothing else is reachable.
export const DASHBOARD_METHODS = Object.freeze([
  'overview', 'status', 'directory', 'exits', 'exitInfo', 'quote', 'plans', 'refundQuote', 'completeQuote', 'tipQuote', 'tips', 'settings', 'job', 'doctor', 'relays', 'helperStatus', 'leakCheck',
  'exitStatus', 'exitInvites', 'relayStatus', 'sharePlan',
  'connect', 'disconnect', 'saveExit', 'recover', 'setSetting', 'setEverything', 'helperInstall', 'helperUninstall', 'exitInvite', 'removeExit', 'addSharedPlan',
  'buy', 'renew', 'complete', 'refund', 'tip',
]);
const MONEY = new Set(['buy', 'renew', 'complete', 'refund', 'tip']);

const equal = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

export async function serveDashboard(daemon, { hubOrigin = process.env.AGENT_HUB_ORIGIN, log = () => {} } = {}) {
  const hub = /^http:\/\/(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(String(hubOrigin ?? ''))?.[0] ?? null;
  const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; "
    + `frame-ancestors ${hub ? `'self' ${hub}` : "'self'"}`;
  const session = randomBytes(32).toString('base64url'); // one per daemon run: a restart signs the page out
  const tickets = new Map();
  let port = 0;

  const issueTicket = () => {
    const now = Date.now();
    for (const [t, until] of tickets) if (until <= now) tickets.delete(t);
    while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value);
    const t = randomBytes(32).toString('base64url');
    tickets.set(t, now + TICKET_MS);
    return t;
  };
  const redeem = t => {
    for (const [k, until] of tickets) {
      if (!equal(t, k)) continue;
      tickets.delete(k);
      return until > Date.now();
    }
    return false;
  };

  const headers = extra => ({ 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', ...extra });
  const json = (res, status, body) => {
    let text;
    try { text = JSON.stringify(body); } catch { status = 500; text = JSON.stringify({ error: 'The answer could not be encoded.', code: 'error' }); }
    res.writeHead(status, headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }));
    res.end(text);
  };

  const server = createServer(async (req, res) => {
    try {
      const host = String(req.headers.host ?? '');
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(res, 421, { error: 'Wrong host.' });
      const url = new URL(req.url, `http://${host}`);
      const path = url.pathname;
      if (path === '/auth' && req.method === 'GET') {
        if (!redeem(url.searchParams.get('t') ?? '')) {
          res.writeHead(401, headers({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }));
          return res.end('This sign-in link was used or has expired. Open TracVPN from AgentHub again.');
        }
        res.writeHead(303, headers({ 'Set-Cookie': `${COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict`, Location: '/', 'Cache-Control': 'no-store' }));
        return res.end();
      }
      if (!path.startsWith('/api/')) return staticFile(req, res, path, headers);
      const cookie = String(req.headers.cookie ?? '').split(';').map(c => c.trim()).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
      if (!equal(cookie, session)) return json(res, 401, { error: 'Session ended. Reopen TracVPN from AgentHub.', code: 'signed_out' });
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin') return json(res, 403, { error: 'Cross-site request.', code: 'forbidden' });
      const origin = req.headers.origin;
      if (origin && origin !== `http://${host}`) return json(res, 403, { error: 'Cross-origin request.', code: 'forbidden' });
      if (req.headers['x-tracvpn'] !== '1' || req.method !== 'POST') return json(res, 403, { error: 'Not allowed.', code: 'forbidden' });
      const method = path.slice('/api/'.length);
      if (!DASHBOARD_METHODS.includes(method)) return json(res, 404, { error: 'Unknown method.', code: 'not_found' });
      const chunks = [];
      let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return json(res, 413, { error: 'Request too large.' }); chunks.push(c); }
      let params = {};
      if (size) { try { params = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(res, 400, { error: 'Invalid JSON.', code: 'bad_request' }); } }
      if (!params || typeof params !== 'object' || Array.isArray(params)) params = {};
      try {
        const result = MONEY.has(method) ? daemon.startJob(method, params) : await daemon[method](params);
        return json(res, 200, { result });
      } catch (err) {
        return json(res, 400, { error: String(err?.message ?? err).slice(0, 600), code: err?.code ?? 'error' });
      }
    } catch (err) {
      log(`dashboard: ${err?.message ?? err}`);
      if (!res.headersSent) json(res, 500, { error: 'The dashboard failed to answer.' });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  return {
    port,
    ticketUrl: () => ({ url: `http://127.0.0.1:${port}/auth?t=${issueTicket()}`, expiresIn: TICKET_MS / 1000 }),
    close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

async function staticFile(req, res, path, headers) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, headers({ Allow: 'GET' })); return res.end(); }
  const rel = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1));
  const file = normalize(join(UI_DIR, rel));
  const type = TYPES[extname(file)];
  if (!file.startsWith(UI_DIR) || !type || rel.includes('\0')) { res.writeHead(404, headers({ 'Content-Type': 'text/plain' })); return res.end('Not found.'); }
  let body;
  try { body = await readFile(file); } catch { res.writeHead(404, headers({ 'Content-Type': 'text/plain' })); return res.end('Not found.'); }
  res.writeHead(200, headers({ 'Content-Type': type, 'Cache-Control': 'no-cache' }));
  res.end(req.method === 'HEAD' ? undefined : body);
}
