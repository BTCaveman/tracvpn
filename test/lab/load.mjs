import dgram from 'node:dgram';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate as immediate, setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import DHT from 'hyperdht';

const CLIENT = '10.77.0.1';
const EXIT = '10.77.0.2';
const APP = '10.88.0.2';
const FIRST_APP_PORT = 20000;
const DNS_APP_PORT = FIRST_APP_PORT - 1;
const DNS_PORT = 53;
const SINK_PORT = 7000;
const HTTP_PORT = 8080;
const PAYLOAD_BYTES = 1200;
const DNS_TIMEOUT_MS = 2000;
const TCP_TIMEOUT_MS = 5000;
const PROBE_INTERVAL_MS = 500;
const HTTP_REQUEST = `GET / HTTP/1.1\r\nHost: ${EXIT}\r\nConnection: close\r\n\r\n`;
// A query as resolvers see it: the question (lab.invalid A), then an EDNS record that the answer does not echo.
const DNS_QUERY = Buffer.from('000001000001000000000001036c616207696e76616c69640000010001' + '0000290fa0000000000000', 'hex');
const DNS_QUESTION = DNS_QUERY.subarray(12, 29);

const { values } = parseArgs({ options: {
  ready: { type: 'string' },
  src: { type: 'string' },
  apps: { type: 'string', default: '250' },
  'mb-per-s': { type: 'string', default: '2' },
  seconds: { type: 'string', default: '60' },
} });
if (!values.ready) throw new Error('Usage: load.mjs --ready <exit log> [--apps 250] [--mb-per-s 2] [--seconds 60] [--src <dir>]');
const apps = Number(values.apps);
const bytesPerSecond = Number(values['mb-per-s']) * 1_000_000;
const durationMs = Number(values.seconds) * 1000;
if (!Number.isInteger(apps) || apps < 1 || FIRST_APP_PORT + apps - 1 > 65535) throw new Error('Invalid app count');
if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 0 || !Number.isSafeInteger(Math.floor(bytesPerSecond * durationMs / 1000))) {
  throw new Error('Invalid offered rate');
}
if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 2 ** 31 - 1) throw new Error('Invalid duration');

const { type, bootstrap, exitKey } = JSON.parse((await readFile(values.ready, 'utf8')).split('\n', 1)[0]);
if (type !== 'ready' || bootstrap?.host !== EXIT || !Number.isInteger(bootstrap.port) || bootstrap.port < 1 || bootstrap.port > 65535 || !/^[a-f0-9]{64}$/.test(exitKey)) {
  throw new Error('Invalid lab exit readiness record');
}
const src = resolve(values.src ?? fileURLToPath(new URL('../../src', import.meta.url)));
const [{ Client }, { UdpBridge }, { encodeAddr, decodeAddr }] = await Promise.all(
  ['client.mjs', 'fullvpn.mjs', 'mux.mjs'].map(file => import(pathToFileURL(resolve(src, file)))),
);

function helperFrame(appPort, port, payload) {
  return Buffer.concat([Buffer.from([1]), encodeAddr(APP, appPort), encodeAddr(EXIT, port), payload]);
}

const metrics = () => ({ sent: 0, times: [], failures: 0, errors: {} });
const round = ms => Math.round(ms * 10) / 10;

function fail(metric, error) {
  metric.failures++;
  metric.errors[error] = (metric.errors[error] ?? 0) + 1;
}

function counts({ sent, times, failures }) {
  return { sent, ok: times.length, failures };
}

function latency(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const at = p => sorted.length ? round(sorted[Math.ceil(sorted.length * p) - 1]) : null;
  return { p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}

function summarize(metric) {
  return { ...counts(metric), ...latency(metric.times), errors: metric.errors };
}

const dht = new DHT({ host: CLIENT, ephemeral: true, firewalled: false, bootstrap: [bootstrap], nodes: [] });
const client = new Client({ dht, keyPair: DHT.keyPair(), exitKey });
const bridge = new UdpBridge({
  associate: () => client.udpAssociate(), getLimit: () => client.udpLimit(),
  log: message => console.error(message),
});
const helper = dgram.createSocket('udp4');
const pendingDns = new Map();
const pending = new Set();
const dns = metrics();
const tcp = metrics();
const ping = metrics();
let offeredPackets = 0;
let dnsId = 0;

helper.on('message', msg => {
  if (msg[0] !== 1) return;
  const app = decodeAddr(msg, 1);
  const remote = app && decodeAddr(msg, app.end);
  if (app?.host !== APP || app.port !== DNS_APP_PORT || remote?.host !== EXIT || remote.port !== DNS_PORT) return;
  const answer = msg.subarray(remote.end);
  if (answer.length < 29 || !(answer[2] & 0x80) || answer.readUInt16BE(6) < 1 || !answer.subarray(12, 29).equals(DNS_QUESTION)) return;
  const query = pendingDns.get(answer.readUInt16BE(0));
  query?.finish(performance.now() - query.sentAt);
});

function probeDns() {
  const id = dnsId++ & 0xffff;
  const msg = Buffer.from(DNS_QUERY);
  msg.writeUInt16BE(id, 0);
  const sentAt = performance.now();
  dns.sent++;
  return new Promise(resolve => {
    const finish = ms => {
      clearTimeout(timer);
      pendingDns.delete(id);
      if (ms > DNS_TIMEOUT_MS) fail(dns, 'timeout');
      else dns.times.push(ms);
      resolve();
    };
    const timer = setTimeout(finish, DNS_TIMEOUT_MS, Infinity);
    pendingDns.set(id, { sentAt, finish });
    helper.send(helperFrame(DNS_APP_PORT, DNS_PORT, msg));
  });
}

async function probeTcp() {
  const sentAt = performance.now();
  tcp.sent++;
  let socket;
  let timer;
  let expired = false;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(Object.assign(new Error('HTTP probe timed out'), { code: 'timeout' }));
    }, TCP_TIMEOUT_MS);
  });
  const exchange = async () => {
    ({ socket } = await client.open(EXIT, HTTP_PORT));
    if (expired) return socket.destroy();
    socket.end(HTTP_REQUEST);
    let response = '';
    for await (const chunk of socket) response += chunk.toString('utf8');
    if (!/^HTTP\/1\.[01] 200 /.test(response) || response.split('\r\n\r\n')[1] !== 'ok\n') {
      throw Object.assign(new Error('Unexpected HTTP response'), { code: 'http_response' });
    }
  };
  try {
    await Promise.race([exchange(), deadline]);
    const ms = performance.now() - sentAt;
    if (ms > TCP_TIMEOUT_MS) fail(tcp, 'timeout');
    else tcp.times.push(ms);
  } catch (err) {
    fail(tcp, err.code ?? 'error');
  } finally {
    clearTimeout(timer);
    socket?.destroy();
  }
}

function track(promise) {
  pending.add(promise);
  promise.then(() => pending.delete(promise));
}

async function probePing() {
  ping.sent++;
  const ms = await client.rtt().catch(() => null);
  if (ms === null) fail(ping, 'no_pong');
  else ping.times.push(ms);
}

const timers = [];
try {
  const joined = await client.joinFree().catch(cause => { throw new Error('Free join failed', { cause }); });
  if (joined.ok !== true) throw new Error(`Free join failed (${joined.code ?? 'unknown'})`);
  if (!await client.udpAvailable()) throw new Error('The lab exit did not enable UDP');
  const sessionMux = await client.muxP;
  // Observe the shaper's pongs without sending probes that could resolve its own outstanding ping.
  const passivePing = typeof client.linkView === 'function';
  const onPong = ms => ping.times.push(ms);
  if (passivePing) sessionMux?.on('pong', onPong);
  const bridgePort = await bridge.start();
  const connected = once(helper, 'connect');
  helper.connect(bridgePort, '127.0.0.1');
  await connected;
  bridge.setHelperPort(helper.address().port);

  const payload = Buffer.alloc(PAYLOAD_BYTES, 0x61);
  const frames = Array.from({ length: apps }, (_, i) => helperFrame(FIRST_APP_PORT + i, SINK_PORT, payload));
  const budget = Math.floor(bytesPerSecond * durationMs / (1000 * PAYLOAD_BYTES));
  const offer = target => {
    while (offeredPackets < target) helper.send(frames[offeredPackets++ % apps]);
  };
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const probes = () => {
    if (elapsed() >= durationMs) return;
    track(probeDns());
    track(probeTcp());
    if (!passivePing && dns.sent % 2 === 1 && ping.sent === ping.times.length + ping.failures) track(probePing());
  };

  // Give every app its first packet in one startup burst, yielding to loopback reads between batches.
  const burst = Math.min(apps, budget);
  while (offeredPackets < burst) {
    offer(Math.min(burst, offeredPackets + 32));
    await immediate();
  }
  probes();
  timers.push(setInterval(probes, PROBE_INTERVAL_MS));
  timers.push(setInterval(() => {
    offer(Math.floor(bytesPerSecond * Math.min(elapsed(), durationMs) / (1000 * PAYLOAD_BYTES)));
  }, 5));
  let lastOffered = 0;
  timers.push(setInterval(() => {
    const offeredBytes = offeredPackets * PAYLOAD_BYTES;
    console.log(JSON.stringify({ type: 'second', elapsedMs: Math.round(elapsed()), offeredBytes,
      offeredBytesThisInterval: offeredBytes - lastOffered, dns: counts(dns), tcp: counts(tcp),
      ping: passivePing ? { samples: ping.times.length } : counts(ping) }));
    lastOffered = offeredBytes;
  }, 1000));

  await sleep(Math.max(0, durationMs - elapsed()));
  for (const timer of timers) clearInterval(timer);
  offer(budget);
  if (passivePing) sessionMux?.off('pong', onPong);
  await Promise.all(pending);
  const mux = await client.muxP?.catch(() => null);
  console.log(JSON.stringify({ type: 'summary', apps, durationMs, bytesPerSecond, offeredPackets,
    offeredBytes: offeredPackets * PAYLOAD_BYTES,
    dns: { ...summarize(dns), timeoutMs: DNS_TIMEOUT_MS, timeouts: dns.errors.timeout ?? 0 },
    tcp: { ...summarize(tcp), timeoutMs: TCP_TIMEOUT_MS },
    ping: passivePing ? { source: 'session', samples: ping.times.length, ...latency(ping.times) } : summarize(ping),
    bridge: bridge.view(), bridgeAssociations: bridge.size, sessionsOpened: client.sessionsOpened,
    ...(client.linkView ? { link: client.linkView() } : {}),
    ...(Number.isInteger(mux?.oversized) ? { oversized: mux.oversized } : {}),
  }));
} finally {
  for (const timer of timers) clearInterval(timer);
  bridge.stop();
  helper.close();
  try {
    await client.close();
  } finally {
    await dht.destroy();
  }
}
