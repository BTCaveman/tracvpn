// Exit policy: where an exit node will open TCP connections for subscribers.
//
// The exit operator's own machine and network must never be reachable through the VPN. So the exit:
//   - refuses every private, loopback, link-local, CGNAT, multicast, reserved and documentation range (IPv4 + IPv6),
//     including IPv4-mapped, NAT64 and 6to4/Teredo IPv6 forms that can embed them;
//   - refuses its own public address(es) (a home router's WAN address often serves its admin page);
//   - resolves names itself and connects to the exact address it checked (no second lookup: DNS rebinding safe), and
//     refuses a name if ANY of its addresses is blocked;
//   - refuses outbound mail ports (25, 465, 587) by default, the classic abuse vector.

import net from 'node:net';
import dns from 'node:dns/promises';

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const V6_BLOCKED = [
  // No ::ffff:0:0/96 rule: Node's BlockList checks IPv4 addresses against IPv6 rules in mapped form, so that rule
  // would block all of IPv4. Mapped addresses (::ffff:a.b.c.d) are matched by the IPv4 rules above instead
  // (verified in test/policy.test.mjs).
  ['::', 128], ['::1', 128], ['::', 96] /* IPv4-compatible (deprecated) */, ['64:ff9b::', 96],
  ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32] /* Teredo */, ['2001:db8::', 32], ['2002::', 16] /* 6to4 */,
  ['3fff::', 20], ['5f00::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
];

export const DEFAULT_BLOCKED_PORTS = Object.freeze([25, 465, 587]);
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;

export class ExitPolicy {
  constructor({ blockedPorts = DEFAULT_BLOCKED_PORTS, extraBlocked = [], lookup = defaultLookup } = {}) {
    this.blockedPorts = new Set(blockedPorts);
    this.list = new net.BlockList();
    for (const [a, p] of V4_BLOCKED) this.list.addSubnet(a, p, 'ipv4');
    for (const [a, p] of V6_BLOCKED) this.list.addSubnet(a, p, 'ipv6');
    this.lookup = lookup;
    for (const entry of extraBlocked) this.block(entry);
  }

  /** Block one more address or CIDR ("203.0.113.9", "2001:db8::/48"). Used for the exit's own public addresses. */
  block(entry) {
    const [addr, bits] = String(entry).split('/');
    const family = net.isIP(addr);
    if (!family) throw new Error(`Not an IP address: ${entry}`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) this.list.addAddress(addr, type);
    else {
      const p = Number(bits);
      if (!Number.isInteger(p) || p < 0 || p > (family === 4 ? 32 : 128)) throw new Error(`Bad prefix: ${entry}`);
      this.list.addSubnet(addr, p, type);
    }
  }

  /** Is this literal IP address blocked? Unknown or malformed input counts as blocked. */
  isBlockedAddress(address) {
    const family = net.isIP(address);
    if (family === 4) return this.list.check(address, 'ipv4');
    if (family === 6) {
      const bare = address.split('%')[0]; // a zone index means link-local; the range check below also catches it
      if (bare !== address) return true;
      return this.list.check(bare, 'ipv6');
    }
    return true;
  }

  /**
   * Decide on a connect request. Returns { ok: true, address, family } to connect to exactly that address, or
   * { ok: false, code } where code is 'bad_request' | 'port_blocked' | 'not_allowed' | 'unresolved'.
   */
  async check(host, port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, code: 'bad_request' };
    if (typeof host !== 'string' || host.length === 0 || host.length > 253) return { ok: false, code: 'bad_request' };
    if (this.blockedPorts.has(port)) return { ok: false, code: 'port_blocked' };
    const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const family = net.isIP(literal);
    if (family) {
      return this.isBlockedAddress(literal) ? { ok: false, code: 'not_allowed' } : { ok: true, address: literal, family };
    }
    if (!HOSTNAME.test(host)) return { ok: false, code: 'bad_request' };
    if (/^localhost\.?$/i.test(host) || /\.localhost\.?$/i.test(host)) return { ok: false, code: 'not_allowed' };
    let addresses;
    try { addresses = await this.lookup(host); } catch { return { ok: false, code: 'unresolved' }; }
    if (!Array.isArray(addresses) || addresses.length === 0) return { ok: false, code: 'unresolved' };
    for (const a of addresses) {
      if (!a || !net.isIP(a.address) || this.isBlockedAddress(a.address)) return { ok: false, code: 'not_allowed' };
    }
    const pick = addresses.find(a => net.isIP(a.address) === 4) ?? addresses[0];
    return { ok: true, address: pick.address, family: net.isIP(pick.address) };
  }
}

async function defaultLookup(host) {
  return dns.lookup(host, { all: true, verbatim: true });
}
