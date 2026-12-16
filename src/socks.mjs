// Minimal SOCKS5 (RFC 1928) server side: no authentication, CONNECT only, IPv4 / domain / IPv6 addresses.
// Domain names are passed to the exit unresolved, so DNS happens at the exit (no local DNS leak).
import net from 'node:net';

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
    default: return REP.failure;
  }
}

export const reply = rep => Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);

/**
 * Run the SOCKS5 greeting and request on `reader` (a ByteReader over the client socket).
 * Resolves { host, port } for a CONNECT; otherwise writes the proper refusal and rejects.
 */
export async function socksHandshake(socket, reader) {
  const [ver, nmethods] = await reader.read(2);
  if (ver !== 0x05) throw new Error('Not SOCKS5.');
  const methods = await reader.read(nmethods);
  if (!methods.includes(0x00)) { socket.end(Buffer.from([0x05, 0xff])); throw new Error('No acceptable auth method.'); }
  socket.write(Buffer.from([0x05, 0x00]));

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
  if (cmd !== 0x01) { socket.end(reply(REP.cmdUnsupported)); throw new Error('Only CONNECT is supported.'); }
  if (atyp === 0x04 && !net.isIPv6(host)) { socket.end(reply(REP.failure)); throw new Error('Bad IPv6 address.'); }
  return { host, port };
}
