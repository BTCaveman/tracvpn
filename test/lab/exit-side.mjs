import dgram from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import DHT from 'hyperdht';

const HOST = '10.77.0.2';
const DNS_PORT = 53;
const SINK_PORT = 7000;
const HTTP_PORT = 8080;
const OPERATOR = 'trac1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sj0kmx6';
const { values } = parseArgs({ options: { src: { type: 'string' } } });
const src = resolve(values.src ?? fileURLToPath(new URL('../../src', import.meta.url)));
const { Exit } = await import(pathToFileURL(resolve(src, 'exit.mjs')));

const sinkStats = { packets: 0, bytes: 0 };
const sockets = [];
let bootstrap;
let dht;
let exit;
let http;

async function bindUdp(port, onMessage) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', onMessage.bind(socket));
  const ready = once(socket, 'listening');
  socket.bind(port, HOST);
  await ready;
  sockets.push(socket);
}

try {
  await bindUdp(SINK_PORT, msg => {
    sinkStats.packets++;
    sinkStats.bytes += msg.length;
  });
  await bindUdp(DNS_PORT, function (msg, from) {
    // Answer like a real resolver: the question, then an address record (not an echo of the query's own bytes).
    if (msg.length < 17 || msg[2] & 0x80) return;
    let end = 12;
    while (end < msg.length && msg[end] !== 0) end += 1 + msg[end];
    end += 5;
    if (end > msg.length) return;
    const head = Buffer.from(msg.subarray(0, 12));
    head[2] = 0x80 | (msg[2] & 1); head[3] = 0x80;
    head.writeUInt16BE(1, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
    const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 77, 0, 2]);
    this.send(Buffer.concat([head, msg.subarray(12, end), record]), from.port, from.address);
  });
  http = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 3, Connection: 'close' });
    res.end('ok\n');
  });
  const listening = once(http, 'listening');
  http.listen(HTTP_PORT, HOST);
  await listening;

  bootstrap = DHT.bootstrapper(49737, HOST, { host: HOST, nodes: [] });
  await bootstrap.fullyBootstrapped();
  const bootstrapAddress = { host: HOST, port: bootstrap.address().port };
  dht = new DHT({ host: HOST, port: 49738, ephemeral: true, firewalled: false, bootstrap: [bootstrapAddress], nodes: [] });
  const ports = new Set([DNS_PORT, SINK_PORT, HTTP_PORT]);
  const policy = {
    block() {},
    setSelf() { return 0; },
    async check(host, port) {
      return host === HOST && ports.has(port)
        ? { ok: true, address: HOST, family: 4 }
        : { ok: false, code: 'not_allowed' };
    },
  };
  exit = new Exit({
    dht, keyPair: DHT.keyPair(), operator: OPERATOR, free: { access: 'open' }, udp: 'all',
    policy, options: { shareLocalAddress: true },
  });
  await exit.start();

  const shutdown = new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  console.log(JSON.stringify({ type: 'ready', bootstrap: bootstrapAddress, exitKey: Buffer.from(exit.publicKey).toString('hex') }));
  await shutdown;
  console.log(JSON.stringify({ type: 'sink', ...sinkStats }));
} finally {
  try {
    await exit?.close();
  } finally {
    if (http?.listening) http.close();
    for (const socket of sockets) socket.close();
    await Promise.all([dht?.destroy(), bootstrap?.destroy()]);
  }
}
