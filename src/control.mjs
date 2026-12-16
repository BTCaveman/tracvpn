// Loopback control API between the running daemon (tracvpn start) and its CLI / MCP server. Same design as Gib Job:
// bound to 127.0.0.1, a random bearer token in {data}/control.json (0600), a 64 KiB request cap, a fixed method list.
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonPrivate } from './store.mjs';

const controlFile = data => join(data, 'control.json');

export const METHODS = {
  read: ['status', 'doctor', 'exits', 'exitInfo', 'quote', 'plans', 'refundQuote', 'panel', 'tipQuote', 'tips', 'directory', 'usd', 'agentSpend', 'checkIp'],
  // The owner's one-time dashboard sign-in link (tracvpn open, which AgentHub runs). No MCP tool calls it.
  owner: ['dashboardTicket'],
  write: ['connect', 'disconnect', 'saveExit', 'recover'],
  money: ['buy', 'renew', 'refund', 'tip'],
};
const ALLOWED = new Set(Object.values(METHODS).flat());

export async function serveControl(node, { data, onShutdown }) {
  const token = randomBytes(32).toString('base64url');
  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') return reply(200, { ok: true, running: true });
    const auth = Buffer.from(req.headers.authorization ?? '');
    const want = Buffer.from('Bearer ' + token);
    if (auth.length !== want.length || !timingSafeEqual(auth, want)) return reply(401, { error: 'Unauthorized.' });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) return reply(413, { error: 'Request too large.' });
      chunks.push(chunk);
    }
    let request;
    try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400, { error: 'Invalid JSON.' }); }
    if (request?.method === 'shutdown') {
      reply(200, { stopping: true });
      return onShutdown?.();
    }
    if (typeof request?.method !== 'string' || !ALLOWED.has(request.method)) return reply(404, { error: 'Unknown method.' });
    const raw = request.params && typeof request.params === 'object' && !Array.isArray(request.params) ? request.params : {};
    // _agent names the agent (MCP client) behind a money call, for the agent spending limits; nothing else reads it.
    const { _agent, ...params } = raw;
    if (typeof node[request.method] !== 'function') return reply(404, { error: request.method === 'dashboardTicket' ? 'The dashboard is not running.' : 'Unknown method.' });
    const money = METHODS.money.includes(request.method) && typeof node.agentMoney === 'function';
    try {
      reply(200, { result: await (money ? node.agentMoney(request.method, { ...params, _agent }) : node[request.method](params)) });
    } catch (error) {
      reply(400, { error: error.message, code: error.code ?? 'error' });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  writeJsonPrivate(controlFile(data), { pid: process.pid, port, token });
  return {
    port,
    close: () => new Promise(resolve => {
      try { rmSync(controlFile(data)); } catch {}
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

export function readControl(data) {
  if (!existsSync(controlFile(data))) return null;
  try { return JSON.parse(readFileSync(controlFile(data), 'utf8')); } catch { return null; }
}

export async function isRunning(data) {
  const control = readControl(data);
  if (!control) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${control.port}/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch { return false; }
}

export async function callControl(data, method, params = {}, { timeoutMs = 900_000 } = {}) {
  const control = readControl(data);
  if (!control) throw Object.assign(new Error('TracVPN is not running. Start it from AgentHub or run: tracvpn start'), { code: 'not_running' });
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${control.port}/`, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: 'Bearer ' + control.token, 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }),
    });
  } catch (error) {
    throw Object.assign(new Error(error?.name === 'TimeoutError' ? 'TracVPN did not answer in time.' : 'TracVPN is not running. Start it from AgentHub or run: tracvpn start'), { code: 'not_running' });
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error ?? `TracVPN answered HTTP ${response.status}.`), { code: body.code ?? 'error' });
  return body.result;
}
