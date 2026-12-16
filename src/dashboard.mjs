// trac-kit 1.0.0 src/dashboard.mjs sha256:70c94073e17dfb73 (shared code: edit it in trac-kit, then run its sync.mjs)
// Owner dashboard: a local web page served on 127.0.0.1, shared by Gib Job, Agent Credit and TracVPN.
//
// Security model
// - Binds 127.0.0.1 only. Requests whose Host header is not this loopback address are refused (DNS rebinding).
// - Static files carry no data. Every /api call needs a session token in the Authorization header. The token is
//   never a cookie, so other sites cannot ride on it (no CSRF), and there are no CORS headers.
// - A session starts from a one-time ticket that expires in 60 seconds. Only the app's owner can get one: AgentHub
//   asks for it through the app's private control channel (`gibjob open` / `agentcredit open`).
// - The page receives the session in the URL fragment, which browsers never send to servers or in Referer headers.
// - Strict CSP: scripts and connections to this origin only. Only the AgentHub page that started the app (its exact
//   origin, from AGENT_HUB_ORIGIN) may frame it; otherwise no other page may.
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, extname } from 'node:path';

const TICKET_MS = 60_000;
const SESSION_MS = 12 * 3600_000;
const MAX_BODY = 64 * 1024;
const MAX_PREFS = 128 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const CSP_BASE = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; " +
  "font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/**
 * The AgentHub page that may show this dashboard in a frame. AgentHub passes its exact origin to the apps it starts
 * (AGENT_HUB_ORIGIN) and only frames a dashboard whose frame-ancestors names that origin. Anything else: no framing.
 */
export function hubEmbedder(origin = process.env.AGENT_HUB_ORIGIN) {
  const m = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(origin ?? '');
  return m && Number(m[1]) <= 65535 ? m[0] : null;
}

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * @param {object} o
 * @param {string} o.data       app data folder (prefs are stored there as dashboard-prefs.json, 0600)
 * @param {number} o.port       loopback port
 * @param {string} o.uiDir      folder with the page files
 * @param {Record<string, Function>} o.api   name -> async (params) => result
 * @param {object} [o.info]     static facts the page may read (name, version)
 * @param {object} [o.files]    optional file transfer: { maxBytes, upload(name, bytes), download(params) -> { bytes, type, name } }
 *                              (POST /upload with raw bytes and an X-File-Name header; POST /download with JSON).
 *                              Downloads are served as attachments; only png, jpeg, gif and webp keep their image type.
 */
export async function serveDashboard({ data, port, uiDir, api, info = {}, files: transfer = null, embedder = hubEmbedder() }) {
  const CSP = CSP_BASE + (embedder ? ' ' + embedder : '');
  const tickets = new Map();   // ticket -> expiresAt
  const sessions = new Map();  // token -> expiresAt
  const prefsFile = join(data, 'dashboard-prefs.json');
  const files = new Map();
  for (const name of ['index.html', 'core.css', 'core.js', 'app.css', 'app.js', 'icon.svg']) {
    const path = join(uiDir, name);
    if (existsSync(path)) files.set('/' + name, { body: readFileSync(path), type: TYPES[extname(name)] });
  }
  files.set('/', files.get('/index.html'));

  let actualPort = port;
  const allowedHost = host => host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}`;
  const sweep = () => {
    const now = Date.now();
    for (const [k, exp] of tickets) if (exp < now) tickets.delete(k);
    for (const [k, exp] of sessions) if (exp < now) sessions.delete(k);
  };

  const readPrefs = () => {
    try { return existsSync(prefsFile) ? JSON.parse(readFileSync(prefsFile, 'utf8')) : {}; } catch { return {}; }
  };
  const writePrefs = prefs => {
    if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) throw new Error('Preferences must be an object.');
    const text = JSON.stringify(prefs);
    if (text.length > MAX_PREFS) throw new Error('Preferences are too large.');
    writeFileSync(prefsFile + '.tmp', text, { mode: 0o600 });
    renameSync(prefsFile + '.tmp', prefsFile);
    return { saved: true };
  };

  const server = createServer(async (req, res) => {
    const send = (status, body, type = 'application/json', extra = {}) => {
      res.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer', 'content-security-policy': CSP, 'cross-origin-resource-policy': 'same-origin', ...extra,
      });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    if (!allowedHost(req.headers.host ?? '')) return send(403, { error: 'Forbidden host.' });
    let url;
    try { url = new URL(req.url, `http://127.0.0.1:${actualPort}`); } catch { return send(400, { error: 'Bad request.' }); }
    sweep();

    if (req.method === 'GET' && url.pathname === '/auth') {
      const ticket = url.searchParams.get('ticket') ?? '';
      const exp = tickets.get(ticket);
      tickets.delete(ticket);
      if (!exp || exp < Date.now()) {
        return send(401, '<!doctype html><meta charset="utf-8"><title>Link expired</title><link rel="stylesheet" href="/core.css">' +
          '<p class="expired">This sign-in link has expired or was already used. Open the dashboard again from AgentHub.</p>',
        'text/html; charset=utf-8');
      }
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, Date.now() + SESSION_MS);
      return send(302, '', 'text/plain', { location: '/#s=' + token });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && files.has(url.pathname)) {
      const file = files.get(url.pathname);
      if (req.method === 'HEAD') return send(200, '', file.type); // AgentHub probes the page's headers before framing it
      return send(200, file.body, file.type);
    }

    const signedIn = () => {
      const auth = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const exp = [...sessions.entries()].find(([k]) => same(k, auth))?.[1];
      if (!exp || exp < Date.now()) return false;
      sessions.set(auth, Date.now() + SESSION_MS); // sliding
      return true;
    };

    if (transfer && (url.pathname === '/upload' || url.pathname === '/download')) {
      if (req.method !== 'POST') return send(405, { error: 'Use POST.' });
      if (!signedIn()) return send(401, { error: 'Session expired. Open the dashboard again from AgentHub.' });
      try {
        if (url.pathname === '/upload') {
          if (!(req.headers['content-type'] ?? '').startsWith('application/octet-stream')) return send(415, { error: 'Send the file bytes.' });
          let name;
          try { name = decodeURIComponent(String(req.headers['x-file-name'] ?? '')); } catch { return send(400, { error: 'Bad file name.' }); }
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > transfer.maxBytes) return send(413, { error: `Files are at most ${Math.round(transfer.maxBytes / 1e5) / 10} MB.` });
            chunks.push(chunk);
          }
          return send(200, { result: await transfer.upload(name, Buffer.concat(chunks)) });
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BODY) return send(413, { error: 'Request too large.' });
          chunks.push(chunk);
        }
        const file = await transfer.download(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        const type = /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? file.type : 'application/octet-stream';
        return send(200, file.bytes, type, {
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name ?? 'file')}`,
          'content-security-policy': "default-src 'none'; sandbox",
        });
      } catch (error) {
        return send(400, { error: error.message });
      }
    }

    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'POST') return send(405, { error: 'Use POST.' });
      if (!signedIn()) return send(401, { error: 'Session expired. Open the dashboard again from AgentHub.' });
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, { error: 'Send JSON.' });
      // Join raw bytes before decoding, so a multi-byte character split across chunks stays intact.
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) return send(413, { error: 'Request too large.' });
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      let params;
      try { params = body ? JSON.parse(body) : {}; } catch { return send(400, { error: 'Invalid JSON.' }); }
      if (!params || typeof params !== 'object' || Array.isArray(params)) return send(400, { error: 'Send a JSON object.' });
      const name = url.pathname.slice(5);
      try {
        if (name === 'info') return send(200, { result: info });
        if (name === 'prefs.get') return send(200, { result: readPrefs() });
        if (name === 'prefs.set') return send(200, { result: writePrefs(params.prefs) });
        if (!Object.hasOwn(api, name)) return send(404, { error: 'Unknown call.' });
        return send(200, { result: await api[name](params) });
      } catch (error) {
        return send(400, { error: error.message });
      }
    }
    return send(404, { error: 'Not found.' });
  });

  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE'
      ? new Error(`Dashboard port ${port} is in use. Set another with: config dashboard.port <port>`) : error));
    server.listen(port, '127.0.0.1', resolve);
  });
  actualPort = server.address().port;
  const timer = setInterval(sweep, 60_000);
  timer.unref();

  return {
    port: actualPort,
    /** One-time sign-in link for the local owner. */
    ticket() {
      const ticket = randomBytes(24).toString('base64url');
      tickets.set(ticket, Date.now() + TICKET_MS);
      return { url: `http://127.0.0.1:${actualPort}/auth?ticket=${ticket}`, expiresIn: TICKET_MS / 1000 };
    },
    close: () => new Promise(resolve => {
      clearInterval(timer);
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}
