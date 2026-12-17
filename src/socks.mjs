// Minimal SOCKS5 (RFC 1928) server side: CONNECT, and UDP ASSOCIATE when the caller allows it (0.7+), IPv4 / domain /
// IPv6 addresses. No authentication, or
// username/password (RFC 1929) when `auth` is given, so other local users and programs cannot ride on the plan.
// Domain names are passed to the exit unresolved, so DNS happens at the exit (no local DNS leak).
import net from 'node:net';
import { timingSafeEqual, createHash } from 'node:crypto';

export const REP = Object.freeze({
  ok: 0x00, failure: 0x01, notAllowed: 0x02, netUnreachable: 0x03, hostUnreachable: 0x04, refused: 0x05,
  ttlExpired: 0x06, cmdUnsupported: 0x07, atypUnsupported: 0x08,
});

/** Map an exit refusal code to a SOCKS reply code. */
export function repFor(code) {
  switch (code) {
    case 'port_blocked': case 'not_allowed': case 'not_subscribed': return REP.notAllowed;
    case 'unresolved': return REP.hostUnreachable;
    case 'refused': return REP.refused;
    case 'timeout': return REP.ttlExpired;
    case 'unreachable': return REP.netUnreachable;
    case 'udp_off': return REP.cmdUnsupported;
    default: return REP.failure;
  }
}

export const reply = rep => Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);

/**
 * Run the SOCKS5 greeting and request on `reader` (a ByteReader over the client socket).
 * Resolves { host, port } for a CONNECT; otherwise writes the proper refusal and rejects.
 */
export async function socksHandshake(socket, reader, { auth = null, udp = false } = {}) {
  const [ver, nmethods] = await reader.read(2);
  if (ver !== 0x05) throw new Error('Not SOCKS5.');
  const methods = await reader.read(nmethods);
  if (auth) {
    if (!methods.includes(0x02)) { socket.end(Buffer.from([0x05, 0xff])); throw new Error('No acceptable auth method.'); }
    socket.write(Buffer.from([0x05, 0x02]));
    const [av, ulen] = await reader.read(2);
    if (av !== 0x01 || ulen === 0) { socket.end(Buffer.from([0x01, 0x01])); throw new Error('Bad auth request.'); }
    const user = await reader.read(ulen);
    const [plen] = await reader.read(1);
    const pass = await reader.read(plen);
    if (!(same(user, auth.user) & same(pass, auth.pass))) { socket.end(Buffer.from([0x01, 0x01])); throw new Error('Wrong proxy username or password.'); }
    socket.write(Buffer.from([0x01, 0x00]));
  } else {
    if (!methods.includes(0x00)) { socket.end(Buffer.from([0x05, 0xff])); throw new Error('No acceptable auth method.'); }
    socket.write(Buffer.from([0x05, 0x00]));
  }

  const [v, cmd, , atyp] = await reader.read(4);
  if (v !== 0x05) throw new Error('Not SOCKS5.');
  let host;
  if (atyp === 0x01) host = [...await reader.read(4)].join('.');
  else if (atyp === 0x03) {
    const [len] = await reader.read(1);
    if (len === 0) { socket.end(reply(REP.failure)); throw new Error('Empty domain.'); }
    host = (await reader.read(len)).toString('latin1');
  } else if (atyp === 0x04) {
    const b = await reader.read(16);
    const groups = [];
    for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
    host = groups.join(':');
  } else { socket.end(reply(REP.atypUnsupported)); throw new Error('Unsupported address type.'); }
  const port = (await reader.read(2)).readUInt16BE(0);
  if (cmd !== 0x01 && !(cmd === 0x03 && udp)) { socket.end(reply(REP.cmdUnsupported)); throw new Error('This command is not supported.'); }
  if (atyp === 0x04 && !net.isIPv6(host)) { socket.end(reply(REP.failure)); throw new Error('Bad IPv6 address.'); }
  return { host, port, cmd: cmd === 0x03 ? 'udp' : 'connect' };
}

/** The success reply for UDP ASSOCIATE: where the client sends its datagrams (BND.ADDR / BND.PORT). */
export function udpReply(address, port) {
  const p = Buffer.alloc(2);
  p.writeUInt16BE(port, 0);
  if (net.isIPv6(address)) {
    const b = Buffer.alloc(16);
    const groups = address.split('::');
    const head = groups[0] ? groups[0].split(':') : [];
    const tail = groups.length > 1 && groups[1] ? groups[1].split(':') : [];
    const all = groups.length > 1 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
    all.forEach((g, i) => b.writeUInt16BE(parseInt(g, 16) & 0xffff, i * 2));
    return Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x04]), b, p]);
  }
  return Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, ...address.split('.').map(Number)]), p]);
}

// Constant-time comparison of a received field with the expected string (hash both to equal lengths first).
function same(got, want) {
  const a = createHash('sha256').update(got).digest();
  const b = createHash('sha256').update(Buffer.from(String(want))).digest();
  return timingSafeEqual(a, b) ? 1 : 0;
}
