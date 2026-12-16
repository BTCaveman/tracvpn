// Shared by the tunnel tests: a loopback-only policy, an echo server, and a tiny SOCKS5 client.
import net from 'node:net';

// Test-only policy: allows exactly one loopback port (the echo server). The real ExitPolicy is tested separately
// and below, where it refuses the same loopback destination.
export class OnlyPort {
  constructor(port) { this.port = port; }
  block() {}
  setSelf() { return 0; }
  async check(host, port) { return host === '127.0.0.1' && port === this.port ? { ok: true, address: host, family: 4 } : { ok: false, code: 'not_allowed' }; }
}

export function echoServer() {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, s => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); s.pipe(s); });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => { for (const s of sockets) s.destroy(); return new Promise(r => server.close(r)); } })));
}

// Speak SOCKS5 to the client's proxy, CONNECT to 127.0.0.1:port. Resolves { socket, rep }.
export function socksConnect(proxyPort, host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let stage = 0;
    s.on('error', reject);
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        buf = buf.subarray(2);
        stage = 1;
        const ip = host.split('.').map(Number);
        const p = Buffer.alloc(2); p.writeUInt16BE(port);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 1, ...ip]), p]));
      }
      if (stage === 1 && buf.length >= 10) {
        s.removeListener('data', onData);
        const rep = buf[1];
        const rest = buf.subarray(10);
        resolve({ socket: s, rep, rest });
      }
    };
    s.on('data', onData);
    s.on('close', () => { if (stage < 2) resolve({ socket: s, rep: stage === 1 && buf.length >= 2 ? buf[1] : -1, rest: Buffer.alloc(0) }); });
  });
}

export function sendAndCollect(socket, payload, rest = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    const chunks = [rest];
    let got = rest.length;
    socket.on('data', c => { chunks.push(c); got += c.length; if (got >= payload.length) { resolve(Buffer.concat(chunks)); socket.destroy(); } });
    socket.on('error', reject);
    socket.on('close', () => resolve(Buffer.concat(chunks)));
    socket.write(payload);
  });
}
