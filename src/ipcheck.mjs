// The IP address websites see through the local SOCKS proxy (tracvpn check, and the dashboard's check).
import net from 'node:net';
import tls from 'node:tls';

// The address websites see: an HTTPS request to api.ipify.org through the local SOCKS proxy.
export function exitIp(port, auth) {
  return new Promise((resolveIp, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const fail = err => { s.destroy(); reject(new Error(`Could not check through the proxy on port ${port}: ${err.message ?? err}. Is "tracvpn connect" running?`)); };
    s.setTimeout(30_000, () => fail(new Error('timed out')));
    s.on('error', fail);
    let buf = Buffer.alloc(0);
    let stage = 0;
    const host = Buffer.from('api.ipify.org');
    s.on('connect', () => s.write(Buffer.from(auth ? [5, 1, 2] : [5, 1, 0])));
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        if (buf[0] !== 5 || buf[1] === 0xff) return fail(new Error('the proxy refused (try --auth)'));
        buf = buf.subarray(2);
        if (buf.length === 0 && auth) {
          const u = Buffer.from(auth.user), p = Buffer.from(auth.pass);
          s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
          stage = 1;
          return;
        }
        stage = 2;
        sendConnect();
      } else if (stage === 1 && buf.length >= 2) {
        if (buf[1] !== 0) return fail(new Error('wrong proxy username or password'));
        buf = buf.subarray(2);
        stage = 2;
        sendConnect();
      } else if (stage === 3 && buf.length >= 10) {
        if (buf[1] !== 0) return fail(new Error(`the exit could not connect (SOCKS code ${buf[1]})`));
        s.removeListener('data', onData);
        s.setTimeout(0);
        const t = tls.connect({ socket: s, servername: 'api.ipify.org' }, () => t.write('GET / HTTP/1.1\r\nHost: api.ipify.org\r\nConnection: close\r\nUser-Agent: tracvpn-check\r\n\r\n'));
        let body = '';
        t.setEncoding('utf8');
        t.on('data', d => { body += d; if (body.length > 65536) t.destroy(); });
        t.on('error', fail);
        t.on('end', () => {
          const ip = (body.split('\r\n\r\n')[1] ?? '').split(/\s+/).find(x => net.isIP(x));
          if (ip) resolveIp(ip); else fail(new Error('unexpected answer'));
        });
      }
    };
    const sendConnect = () => {
      stage = 3;
      s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([1, 187])]));
    };
    s.on('data', onData);
  });
}
