// Exit policy: where an exit node will open TCP connections for subscribers.
//
// The exit operator's own machine and network must never be reachable through the VPN. So the exit:
//   - refuses every private, loopback, link-local, CGNAT, multicast, reserved and documentation range (IPv4 + IPv6),
//     including IPv4-mapped, IPv4-translated, NAT64 and 6to4/Teredo IPv6 forms that can embed them;
//   - refuses every address of its own machine and the subnets they sit in (all network interfaces, refreshed while
//     it runs), plus the public address the DHT sees (a home router's WAN address often serves its admin page);
//   - by default uses IPv4 only, so the operator's IPv6 network (where home devices often have public addresses) is
//     never a destination;
//   - resolves names itself with its own DNS client (no hosts file, no search domains, no mDNS), only fully
//     qualified names, with a timeout and a cap on lookups in flight; connects to the exact address it checked (no
//     second lookup: DNS rebinding safe); refuses a name if ANY of its addresses is blocked; picks up the system's
//     DNS servers again when its own addresses change or lookups stop being answered (a network change);
//   - refuses outbound mail, Windows file sharing and common file-sharing ports by default (after Tor's default
//     exit policy).

import net from 'node:net';
import os from 'node:os';
import { Resolver } from 'node:dns/promises';

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const V6_BLOCKED = [
  // No ::ffff:0:0/96 rule: Node's BlockList checks IPv4 addresses against IPv6 rules in mapped form, so that rule
  // would block all of IPv4. Mapped addresses (::ffff:a.b.c.d) are matched by the IPv4 rules above instead
  // (verified in test/policy.test.mjs).
  ['::', 128], ['::1', 128], ['::', 96] /* IPv4-compatible (deprecated) */, ['::ffff:0:0:0', 96] /* IPv4-translated (SIIT) */,
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23] /* IETF special, incl. Teredo */,
  ['2001:db8::', 32], ['2002::', 16] /* 6to4 */, ['3fff::', 20], ['5f00::', 16], ['fc00::', 7], ['fe80::', 10],
  ['fec0::', 10], ['ff00::', 8],
];

// Tor's default exit policy rejects these: mail, NNTP, Windows RPC/NetBIOS/SMB, and common peer-to-peer ports.
export const DEFAULT_BLOCKED_PORTS = Object.freeze([
  25, 119, 135, 136, 137, 138, 139, 445, 465, 563, 587, 1214,
  ...range(4661, 4666), ...range(6346, 6429), 6699, ...range(6881, 6999),
]);
function range(a, b) { return Array.from({ length: b - a + 1 }, (_, i) => a + i); }

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+\.?$/i;
// Names that only mean something on a private network.
const INTERNAL_SUFFIX = /\.(localhost|local|internal|intranet|lan|home|corp|private|localdomain|home\.arpa|in-addr\.arpa|ip6\.arpa|test|invalid|example|onion)\.?$/i;

export class ExitPolicy {
  /**
   * ipv6: allow IPv6 destinations (off by default). lookup(host, { ipv6 }) -> [{ address }] replaces DNS (tests).
   * maxLookups: DNS lookups in flight at once. dnsTimeoutMs: per lookup.
   */
  constructor({ blockedPorts = DEFAULT_BLOCKED_PORTS, extraBlocked = [], ipv6 = false, lookup = null, maxLookups = 64, dnsTimeoutMs = 4000 } = {}) {
    this.blockedPorts = new Set(blockedPorts);
    this.ipv6 = ipv6 === true;
    this.base = [...extraBlocked];
    this.self = [];
    this.lookup = lookup ?? makeLookup(dnsTimeoutMs);
    this.maxLookups = maxLookups;
    this.lookups = 0;
    this.#rebuild();
  }

  #rebuild() {
    const list = staticList();
    for (const entry of [...this.base, ...this.self]) addEntry(list, entry);
    this.list = list;
  }

  /** Block one more address or CIDR ("203.0.113.9", "2001:db8::/48"), permanently. */
  block(entry) {
    addEntry(new net.BlockList(), entry); // validate first
    this.base.push(String(entry));
    this.#rebuild();
  }

  /**
   * Replace the set of this machine's own addresses: every interface address with its subnet, plus `publicHosts`
   * (the addresses the outside world sees). Global IPv6 addresses also block their /64 (the home or VPS network).
   */
  setSelf(publicHosts = [], interfaces = os.networkInterfaces()) {
    const entries = new Set();
    for (const h of publicHosts) if (h && net.isIP(h)) entries.add(h);
    const fixed = staticList();
    for (const list of Object.values(interfaces ?? {})) {
      for (const i of list ?? []) {
        const addr = String(i.address ?? '').split('%')[0];
        const family = net.isIP(addr);
        if (!family) continue;
        // Loopback, link-local, private and the like are blocked already. Adding their subnets is not only useless
        // but harmful: ::1/64 covers the IPv4-mapped range, which BlockList would apply to every IPv4 address.
        if (fixed.check(addr, family === 4 ? 'ipv4' : 'ipv6')) continue;
        entries.add(addr);
        const bits = Number(String(i.cidr ?? '').split('/')[1]);
        if (family === 4) { if (Number.isInteger(bits) && bits >= 8) entries.add(`${addr}/${bits}`); }
        else entries.add(`${addr}/${Number.isInteger(bits) && bits >= 48 ? Math.min(bits, 64) : 64}`);
      }
    }
    const next = [...entries].filter(e => { try { addEntry(new net.BlockList(), e); return true; } catch { return false; } });
    // Other addresses mean another network, and with it other DNS servers: the DNS client must read them again.
    const before = new Set(this.self);
    if (next.length !== before.size || next.some(e => !before.has(e))) this.lookup.renew?.();
    this.self = next;
    this.#rebuild();
    return next.length;
  }

  /** Is this literal IP address blocked? Unknown or malformed input counts as blocked. */
  isBlockedAddress(address) {
    const family = net.isIP(address);
    if (family === 4) return this.list.check(address, 'ipv4');
    if (family === 6) {
      if (address.includes('%')) return true; // a zone index means link-local
      if (!this.ipv6 && !isMappedV4(address)) return true;
      return this.list.check(address, 'ipv6');
    }
    return true;
  }

  /**
   * Decide on a connect request. Returns { ok: true, address, family } to connect to exactly that address, or
   * { ok: false, code } where code is 'bad_request' | 'port_blocked' | 'not_allowed' | 'unresolved' | 'busy'.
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
    if (/^localhost\.?$/i.test(host) || INTERNAL_SUFFIX.test(host)) return { ok: false, code: 'not_allowed' };
    // Only fully qualified public names: a bare name ("intranet") could mean a host on the exit's own network.
    if (!HOSTNAME.test(host)) return { ok: false, code: 'bad_request' };
    if (this.lookups >= this.maxLookups) return { ok: false, code: 'busy' };
    this.lookups++;
    let addresses;
    try { addresses = await this.lookup(host, { ipv6: this.ipv6 }); } catch { return { ok: false, code: 'unresolved' }; } finally { this.lookups--; }
    if (!Array.isArray(addresses) || addresses.length === 0) return { ok: false, code: 'unresolved' };
    for (const a of addresses) {
      if (!a || !net.isIP(a.address) || this.isBlockedAddress(a.address)) return { ok: false, code: 'not_allowed' };
    }
    const pick = addresses.find(a => net.isIP(a.address) === 4) ?? addresses[0];
    return { ok: true, address: pick.address, family: net.isIP(pick.address) };
  }
}

function staticList() {
  const list = new net.BlockList();
  for (const [a, p] of V4_BLOCKED) list.addSubnet(a, p, 'ipv4');
  for (const [a, p] of V6_BLOCKED) list.addSubnet(a, p, 'ipv6');
  return list;
}

function isMappedV4(address) {
  return /^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(address);
}

function addEntry(list, entry) {
  const [addr, bits] = String(entry).split('/');
  const family = net.isIP(addr);
  if (!family) throw new Error(`Not an IP address: ${entry}`);
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (bits === undefined) list.addAddress(addr, type);
  else {
    const p = Number(bits);
    if (!/^\d{1,3}$/.test(bits) || p > (family === 4 ? 32 : 128)) throw new Error(`Bad prefix: ${entry}`);
    list.addSubnet(addr, p, type);
  }
}

// A dedicated DNS client (c-ares, not getaddrinfo): it ignores the hosts file, search domains and mDNS, and does not
// occupy Node's small file-system thread pool.
//
// A Resolver keeps the DNS servers the system had when it was created. After a network change those servers are
// often unreachable, and every name would fail until the exit restarts. So the client is created again (reading
// the current servers) when renew() is called, and by itself after `renewAfter` lookups in a row got no answer from
// any server, at most once per `renewEveryMs`. A server that answers "no such name" is working and does not count.
const UNANSWERED = new Set(['ETIMEOUT', 'ECONNREFUSED', 'ESERVFAIL', 'EREFUSED']);

export function makeLookup(timeoutMs, { createResolver = () => new Resolver({ timeout: timeoutMs, tries: 2 }), renewAfter = 3, renewEveryMs = 30_000, now = Date.now } = {}) {
  let resolver = null;
  let unanswered = 0;
  let renewedAt = -Infinity;
  const renew = () => { resolver = null; unanswered = 0; renewedAt = now(); };
  const lookup = async (host, { ipv6 }) => {
    const name = host.replace(/\.$/, '');
    const r = (resolver ??= createResolver());
    const [v4, v6] = await Promise.allSettled([r.resolve4(name), ipv6 ? r.resolve6(name) : Promise.resolve([])]);
    const out = [];
    if (v4.status === 'fulfilled') for (const a of v4.value) out.push({ address: a });
    if (v6.status === 'fulfilled') for (const a of v6.value) out.push({ address: a });
    if (r === resolver) {
      if (v4.status === 'rejected' && UNANSWERED.has(v4.reason?.code)) {
        if (++unanswered >= renewAfter && now() - renewedAt >= renewEveryMs) renew();
      } else unanswered = 0;
    }
    if (out.length === 0) throw new Error('unresolved');
    return out;
  };
  lookup.renew = renew;
  return lookup;
}
