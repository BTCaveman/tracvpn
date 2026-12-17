// Local data: ~/.tracvpn (or $TRACVPN_HOME / --data). Everything is owner-only: the folder is 0700, files are 0600
// and written durably (temp file, fsync, rename). Plan secrets (lock preimages, device salts and per-plan device keys)
// are encrypted at rest with a key derived from the wallet, so they are not left in plain text; a wallet password
// (recommended) protects both.
import { mkdirSync, chmodSync, readFileSync, renameSync, existsSync, linkSync, mkdtempSync, rmSync, openSync, writeSync, fsyncSync, closeSync, statSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { execFileSync } from 'node:child_process';
import sodium from 'sodium-native';
import { exportWallet, importFromFile, WalletProvider } from 'trac-wallet';
import { tracConfig } from './rails/htlc.mjs';
import { normalizeRpcUrl } from './rpc.mjs';
import { isAddress, prefixOf } from './fee.mjs';
import { units } from './units.mjs';
import { MIN_PRICE } from './plans.mjs';
import { NETWORKS, DEFAULT_NETWORK, networkOf, isEvmAddress } from './networks.mjs';
import { encryptKeystore, decryptKeystore, newPrivateKey, KeystoreError } from './eth/keystore.mjs';
import { addressOf, normalizeAddress } from './eth/core.mjs';

export const dataDir = () => process.env.TRACVPN_HOME || join(homedir(), '.tracvpn');

/**
 * Create `path` owner-only, or check that an existing one is ours and private. A folder someone else owns, or one
 * other users can read, is refused rather than silently re-permissioned.
 */
export function privateDir(path) {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    try { chmodSync(path, 0o700); } catch {}
    windowsPrivate(path);
    return path;
  }
  if (process.platform === 'win32') windowsPrivate(path);
  else {
    const st = statSync(path);
    if (!st.isDirectory()) throw new Error(`${path} is not a folder.`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${path} belongs to another user. Use a folder of your own.`);
    if (st.mode & 0o077) throw new Error(`${path} is readable by other users. Run: chmod 700 "${path}"`);
  }
  return path;
}

// Windows has no mode bits: make the folder owner-only with an ACL instead. This user (by SID, as names are localized
// and USERDOMAIN may name the workgroup) and SYSTEM get full access first; only once that worked is inheritance from
// the parent cut, so a failure can never lock the user out. Files created inside inherit the (OI)(CI) entries.
const aclDone = new Set();

/** This Windows user's SID (S-1-5-...), or null. */
export function windowsSid({ run = execFileSync } = {}) {
  try {
    return /"(S-1-5-[\d-]+)"\s*$/m.exec(String(run('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 30_000, encoding: 'utf8' })))?.[1] ?? null;
  } catch { return null; }
}

export function windowsPrivate(path, { run = execFileSync, platform = process.platform } = {}) {
  if (platform !== 'win32' || aclDone.has(path)) return false;
  aclDone.add(path);
  const opts = { windowsHide: true, timeout: 30_000 };
  try {
    const sid = windowsSid({ run });
    if (!sid) return false;
    run('icacls', [path, '/grant:r', `*${sid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F', '/C', '/Q'], { ...opts, stdio: 'ignore' });
    run('icacls', [path, '/inheritance:r', '/C', '/Q'], { ...opts, stdio: 'ignore' }); // files inside inherit this
    return true;
  } catch { return false; } // the folder still works; doctor reports it
}

// Windows: a file that was just written is often held open for a moment by a virus scanner or the indexer, and copy or
// rename then fails with EPERM/EBUSY. Retry briefly there (at most ~1 s); anywhere else, or for other errors, fail now.
export function retryWindowsLocks(fn, { platform = process.platform, tries = 20 } = {}) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (err) {
      if (platform !== 'win32' || i >= tries || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Write JSON owner-only and durably: temp file, fsync, rename, fsync the folder. */
export function writeJsonPrivate(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, JSON.stringify(value, null, 2));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { retryWindowsLocks(() => renameSync(tmp, file)); } catch (err) { rmSync(tmp, { force: true }); throw err; }
  syncDir(dirname(file));
}

function syncDir(dir) {
  let fd;
  try { fd = openSync(dir, 'r'); fsyncSync(fd); } catch {} finally { if (fd !== undefined) closeSync(fd); }
}

/** Serialize small read-modify-write operations across processes. Call the returned release function in finally. */
export function lockPrivateFile(lockFile, busyMessage, waitMs = 10_000) {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      return () => rmSync(lockFile, { force: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Take over a dead process's lock or an old lock (including an empty file left before the PID was written).
      try {
        const pid = Number(readFileSync(lockFile, 'utf8'));
        const old = Date.now() - statSync(lockFile).mtimeMs > 60_000;
        let alive = false;
        try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch {}
        if (old || (pid > 0 && !alive)) { rmSync(lockFile, { force: true }); continue; }
      } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      const left = until - Date.now();
      if (left <= 0) throw new Error(busyMessage);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, left));
    }
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${file} is unreadable.`);
  }
}

// ---- config ----

export const DEFAULT_CONFIG = Object.freeze({
  network: DEFAULT_NETWORK,         // ethereum (TAP on Ethereum), sepolia (test), mainnet or testnet (TNK on Trac)
  rpcUrl: 'http://127.0.0.1:5170',  // Trac networks: a Trac MSB 0.3 node; the public mainnet RPC has no HTLC yet
  checkRpcUrl: null,                // Trac networks: optional second RPC an exit cross-checks reads against
  // Ethereum networks: your own RPC, used first (TRACVPN_ETH_RPC_URL, set in AgentHub's settings, wins over this);
  // free public RPCs (networks.mjs) are the fallback, one at a time. ethPublicRpcs null = that built-in list.
  ethRpcUrl: null,
  ethPublicRpcs: null,
  dhtBootstrap: null,               // null = the public HyperDHT bootstrap; a list only for private test networks
  exit: { enabled: false, prices: {}, payoutAddress: null, ipv6: false, lanClients: false, quoteKeys: [], dailyGbCap: null,
    maxPaidDevices: 0, capacityMbps: 0,
    // Free access, no payment and no chain: off, invite (only the device keys in invites) or open (anyone with the key).
    free: 'off', invites: [], freeDailyGbCap: 1, freeMaxDevices: 50,
    // Public directory (opt-in): announce this exit so clients can find it with "tracvpn directory".
    listed: false, label: null,
    // UDP (full-VPN mode, 0.7+): paid = for paid plans only, all = also free devices, off = TCP only.
    udp: 'paid' },
  // All-in cap per plan purchase, per network; only the owner raises it. Real networks start at 0 (buying off).
  // maxGasEth caps the network fee of any one Ethereum transaction (worst case).
  limits: { maxPlanTnk: '50', mainnetMaxPlanTnk: '0', ethereumMaxPlanTap: '0', sepoliaMaxPlanTap: '1000', maxGasEth: '0.01' },
  plans: { testBeforePaying: true },
  // The local SOCKS5 proxy. auth: require a generated username and password (curl and most tools can send one;
  // Chrome and Firefox cannot, so browsers need auth off).
  proxy: { port: 1080, auth: false },
  // Blind relays to fall back to when a direct connection to an exit fails (both sides behind hard NATs). null = the
  // project's relays (relay.mjs DEFAULT_RELAYS); [] = none.
  relays: null,
  // Run a blind relay on this machine for others (tracvpn relay, or AgentHub's "Run a blind relay" feature).
  relay: { enabled: false, listed: false, maxSessions: 512, port: null }, // port: fixed UDP port (null = any free one)
  // Everything mode (0.7): all of this computer's traffic through TracVPN via the system helper, not only proxy apps.
  // lan: direct = the local network (printers, NAS, local Trac peers) stays reachable outside the tunnel; tunnel = local
  // traffic goes to the exit too (which refuses private addresses, so local devices are unreachable: for untrusted
  // Wi-Fi). ipv6: block = no IPv6 while the tunnel is up; tunnel = IPv6 through the exit (works only on exits with
  // exit.ipv6 true; otherwise IPv6 connections fail like block).
  vpn: { everything: false, lan: 'direct', ipv6: 'block', linkLoss: 'restore' },
  saved: {},                        // exits you named: { name: exitKey }
  // Tips: a plain TNK transfer to an exit's operator or to TracVPN. rpcUrl null = Trac's public RPC on mainnet
  // (it relays transfers; no HTLC needed), rpcUrl on testnet. maxTnk null = 5 on mainnet, 10 on testnet, per tip.
  tips: { rpcUrl: null, maxTnk: null, maxTap: null },
});

const bool = name => v => { if (v !== 'true' && v !== 'false') throw new Error(`${name} must be true or false.`); return v === 'true'; };
const rpc = optional => v => {
  if (optional && v === 'off') return null;
  normalizeRpcUrl(v); // throws a plain message on a bad URL
  return String(v);
};
const tnkCap = v => {
  if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('A limit is an amount like 25 (0 turns buying off).');
  return String(v);
};
const ethCap = v => {
  if (!/^\d{1,3}(\.\d{1,18})?$/.test(String(v)) || Number(v) <= 0) throw new Error('limits.maxGasEth is an ETH amount like 0.01 (the most one transaction may cost in network fees).');
  return String(v);
};

// Settable keys and their validators. Anything else is refused.
export const SETTERS = {
  'plans.testBeforePaying': bool('plans.testBeforePaying'),
  network: v => { networkOf(v); return v; },
  rpcUrl: rpc(false),
  checkRpcUrl: rpc(true),
  ethRpcUrl: rpc(true),
  ethPublicRpcs: v => {
    if (v === 'default') return null;
    const list = String(v).split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length || list.length > 8) throw new Error('ethPublicRpcs is a comma list of up to 8 RPC URLs, or "default".');
    for (const u of list) normalizeRpcUrl(u);
    return list;
  },
  dhtBootstrap: v => {
    if (v === 'default') return null;
    const list = String(v).split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length || !list.every(s => /^[\w.-]+:\d{1,5}$/.test(s))) throw new Error('dhtBootstrap must be host:port[,host:port] or "default".');
    return list;
  },
  'exit.enabled': bool('exit.enabled'),
  'exit.prices.day': v => price(v),
  'exit.prices.month': v => price(v),
  'exit.payoutAddress': v => {
    if (v === 'off') return null;
    if (isEvmAddress(v)) return normalizeAddress(v); // throws on a bad checksum
    if (!isAddress(v) || (prefixOf(v) !== 'trac' && prefixOf(v) !== 'testtrac')) throw new Error('exit.payoutAddress must be an Ethereum address (0x…) or a Trac address (trac1… or testtrac1…), or "off" to use the wallet.');
    return v;
  },
  'exit.ipv6': bool('exit.ipv6'),
  'exit.listed': bool('exit.listed'),
  'exit.label': v => {
    if (v === 'off') return null;
    const s = String(v).trim();
    if (!s || s.length > 40 || /[\u0000-\u001f\u007f]/.test(s)) throw new Error('exit.label is a short name for the directory, up to 40 characters (or "off").');
    return s;
  },
  // Clients on the exit's own network can only connect if the exit tells them its LAN addresses (off: they stay private).
  'exit.lanClients': bool('exit.lanClients'),
  'vpn.everything': bool('vpn.everything'),
  'vpn.lan': v => { if (!['direct', 'tunnel'].includes(v)) throw new Error('vpn.lan is direct (the local network stays reachable) or tunnel (local traffic goes to the exit too).'); return v; },
  'vpn.linkLoss': v => { if (!['restore', 'block'].includes(v)) throw new Error('vpn.linkLoss is restore (when the exit stops answering, bring the normal internet back until it answers again) or block (keep blocking traffic: a kill switch).'); return v; },
  'vpn.ipv6': v => { if (!['block', 'tunnel'].includes(v)) throw new Error('vpn.ipv6 is block (no IPv6 while the tunnel is up) or tunnel (IPv6 through the exit).'); return v; },
  'exit.udp': v => { if (!['paid', 'all', 'off'].includes(v)) throw new Error('exit.udp is paid (UDP for paid plans only), all (also free devices) or off (TCP only).'); return v; },
  'exit.quoteKeys': v => {
    if (v === 'off') return [];
    const list = String(v).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!list.length || list.length > 16 || !list.every(k => /^[0-9a-f]{64}$/.test(k))) throw new Error('exit.quoteKeys is a comma list of exit keys (64 hex characters each), or "off".');
    return list;
  },
  'exit.dailyGbCap': v => {
    if (v === 'off') return null;
    if (!/^\d{1,6}(\.\d{1,3})?$/.test(String(v)) || Number(v) <= 0) throw new Error('exit.dailyGbCap is a number of GB per plan per day, or "off".');
    return Number(v);
  },
  'exit.free': v => { if (!['off', 'invite', 'open'].includes(v)) throw new Error('exit.free is off, invite (only device keys in exit.invites) or open (anyone with the exit key).'); return v; },
  'exit.invites': v => {
    if (v === 'off') return [];
    const list = String(v).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!list.length || list.length > 1000 || !list.every(k => /^[0-9a-f]{64}$/.test(k))) throw new Error('exit.invites is a comma list of device keys (64 hex characters each, from "tracvpn address" on each device), or "off".');
    return [...new Set(list)];
  },
  'exit.freeDailyGbCap': v => {
    if (v === 'off') return 0;
    if (!/^\d{1,6}(\.\d{1,3})?$/.test(String(v)) || Number(v) <= 0) throw new Error('exit.freeDailyGbCap is GB per free device per day, or "off" for no cap.');
    return Number(v);
  },
  'exit.freeMaxDevices': v => {
    if (!/^\d{1,5}$/.test(String(v)) || Number(v) < 1) throw new Error('exit.freeMaxDevices is a whole number, at least 1.');
    return Number(v);
  },
  'exit.maxPaidDevices': v => {
    if (!/^\d{1,6}$/.test(String(v)) || Number(v) > 100_000) throw new Error('exit.maxPaidDevices must be a whole number from 0 to 100000 (0 means no cap).');
    return Number(v);
  },
  'exit.capacityMbps': v => {
    if (!/^\d{1,7}(\.\d{1,3})?$/.test(String(v)) || Number(v) > 1_000_000) throw new Error('exit.capacityMbps must be from 0 to 1000000, with up to 3 decimal places (0 means unknown).');
    return Number(v);
  },
  'tips.rpcUrl': v => (v === 'default' ? null : rpc(false)(v)),
  'tips.maxTnk': v => {
    if (v === 'default') return null;
    if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('tips.maxTnk is a TNK amount like 5, or "default".');
    return String(v);
  },
  'tips.maxTap': v => {
    if (v === 'default') return null;
    if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('tips.maxTap is a TAP amount like 20, or "default".');
    return String(v);
  },
  'limits.maxPlanTnk': tnkCap,
  'limits.mainnetMaxPlanTnk': tnkCap,
  'limits.ethereumMaxPlanTap': tnkCap,
  'limits.sepoliaMaxPlanTap': tnkCap,
  'limits.maxGasEth': ethCap,
  'proxy.port': v => {
    if (!/^\d{4,5}$/.test(String(v)) || Number(v) < 1024 || Number(v) > 65535) throw new Error('proxy.port is 1024-65535.');
    return Number(v);
  },
  'proxy.auth': bool('proxy.auth'),
  relays: v => {
    if (v === 'default') return null;
    if (v === 'off') return [];
    const list = String(v).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!list.length || list.length > 16 || !list.every(k => /^[0-9a-f]{64}$/.test(k))) throw new Error('relays is a comma list of relay keys (64 hex characters each), "default" (the project\'s relays) or "off".');
    return [...new Set(list)];
  },
  'relay.enabled': bool('relay.enabled'),
  'relay.listed': bool('relay.listed'),
  'relay.port': v => {
    if (v === 'off' || v === 'any') return null;
    if (!/^\d{1,5}$/.test(String(v)) || Number(v) < 1024 || Number(v) > 65535) throw new Error('relay.port is a UDP port 1024-65535, or "any".');
    return Number(v);
  },
  'relay.maxSessions': v => {
    if (!/^\d{1,6}$/.test(String(v)) || Number(v) < 16) throw new Error('relay.maxSessions is a whole number, at least 16.');
    return Number(v);
  },
};

// Settings agents never change through the control API (MCP): secrets stay out of chat, and spending limits have
// their own money tool (vpn_spending_limit) that needs the amount the user named.
export const AGENT_REFUSED = {
  ethRpcUrl: 'Your own Ethereum RPC URL can contain an access key, so it never goes through chat. The user sets it in AgentHub > TracVPN > Settings ("Your own Ethereum RPC"), or in a terminal: agent-hub secret set tracvpn TRACVPN_ETH_RPC_URL',
  'limits.maxPlanTnk': 'Spending limits change only with vpn_spending_limit, when the user asks for a limit they name.',
  'limits.mainnetMaxPlanTnk': 'Spending limits change only with vpn_spending_limit, when the user asks for a limit they name.',
  'limits.ethereumMaxPlanTap': 'Spending limits change only with vpn_spending_limit, when the user asks for a limit they name.',
  'limits.sepoliaMaxPlanTap': 'Spending limits change only with vpn_spending_limit, when the user asks for a limit they name.',
  'limits.maxGasEth': 'Spending limits change only with vpn_spending_limit, when the user asks for a limit they name.',
  'tips.maxTnk': 'The tip cap is a spending limit: only the user changes it (tracvpn config tips.maxTnk <amount>).',
  'tips.maxTap': 'The tip cap is a spending limit: only the user changes it (tracvpn config tips.maxTap <amount>).',
};
/** Settings an agent may change with vpn_setting_set (every setting except the refused ones). */
export const AGENT_SETTINGS = Object.freeze(Object.keys(SETTERS).filter(k => !Object.hasOwn(AGENT_REFUSED, k)));
/** The spending-limit setting for a network ("limits.ethereumMaxPlanTap", ...). */
export const limitKey = network => ({ testnet: 'limits.maxPlanTnk', mainnet: 'limits.mainnetMaxPlanTnk', ethereum: 'limits.ethereumMaxPlanTap', sepolia: 'limits.sepoliaMaxPlanTap' })[network];

export function price(v, net = null) {
  if (v === 'off') return undefined;
  if (net?.kind === 'evm') {
    // Ethereum: plans are paid in TAP; the operator pays each activation's network fee in ETH (shown by the exit status).
    if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v)) || units(String(v)) <= 0n) throw new Error(`A price is a ${net.token.symbol} amount like 5 (or "off").`);
    return String(v);
  }
  if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('A price is a TNK amount like 1.5 (or "off").');
  if (units(String(v)) < units(MIN_PRICE)) throw new Error(`A plan price must be at least ${MIN_PRICE} TNK, so the 0.03 TNK network fee stays under 5% of it.`);
  return String(v);
}

export function loadConfig(home = dataDir()) {
  const c = readJson(join(home, 'config.json'), {});
  return {
    ...DEFAULT_CONFIG, ...c,
    exit: { ...DEFAULT_CONFIG.exit, ...(c.exit ?? {}), prices: { ...(c.exit?.prices ?? {}) } },
    limits: { ...DEFAULT_CONFIG.limits, ...(c.limits ?? {}) },
    plans: { ...DEFAULT_CONFIG.plans, ...(c.plans ?? {}) },
    proxy: { ...DEFAULT_CONFIG.proxy, ...(c.proxy ?? {}) },
    relay: { ...DEFAULT_CONFIG.relay, ...(c.relay ?? {}) },
    vpn: { ...DEFAULT_CONFIG.vpn, ...(c.vpn ?? {}) },
    tips: { ...DEFAULT_CONFIG.tips, ...(c.tips ?? {}) },
    saved: { ...(c.saved ?? {}) },
  };
}

/**
 * Change one setting. Switching to mainnet (real TNK) needs { confirmMainnet: true }. Returns { config, key, value }.
 */
export const OPEN_EXIT_WARNING = 'Open free access lets ANYONE with your exit key send traffic from your internet connection, and abuse by strangers can be traced to your IP address. Prefer invite (only the device keys you add to exit.invites).';

export const EXIT_RISK_WARNING = 'Running an exit sends other people\'s traffic out from this computer\'s internet connection: websites, abuse desks and authorities see this IP address. Only run one where you are allowed to (your ISP\'s or host\'s terms and local law); a rented server is the usual place.';

/** Parse one setting's value for this config (prices depend on the network). Throws a plain message. */
export function parseSetting(key, value, c) {
  if (!Object.hasOwn(SETTERS, key)) throw new Error(`Unknown setting "${key}". Settings: ${Object.keys(SETTERS).join(', ')}.`);
  return key.startsWith('exit.prices.') ? price(value, networkOf(c.network)) : SETTERS[key](value);
}

export function setConfig(key, value, home = dataDir(), { confirmMainnet = false, confirmOpen = false } = {}) {
  if (!Object.hasOwn(SETTERS, key)) throw new Error(`Unknown setting "${key}". Settings: ${Object.keys(SETTERS).join(', ')}.`);
  const c = loadConfig(home);
  const parsed = parseSetting(key, value, c);
  if (key === 'network' && parsed !== c.network && NETWORKS[parsed].real && !confirmMainnet) {
    throw new Error(`${NETWORKS[parsed].label} uses real ${NETWORKS[parsed].token.symbol}. To switch, run: tracvpn config network ${parsed} --confirm-mainnet`);
  }
  if (key === 'exit.free' && parsed === 'open' && c.exit.free !== 'open' && !confirmOpen) {
    throw new Error(`${OPEN_EXIT_WARNING} To open it anyway, run: tracvpn config exit.free open --confirm-open`);
  }
  const [head, mid, tail] = key.split('.');
  if (key.startsWith('exit.prices.')) {
    if (parsed === undefined) delete c.exit.prices[tail]; else c.exit.prices[tail] = parsed;
  } else if (mid !== undefined) c[head][mid] = parsed;
  else c[key] = parsed;
  privateDir(home);
  writeJsonPrivate(join(home, 'config.json'), c);
  return { config: c, key, value: parsed };
}

/**
 * Change several settings at once: every value is checked first, and nothing is written when one is wrong. Same
 * confirmations as setConfig. changes: [[key, value], ...] in order. Returns the new config.
 */
export function setConfigMany(changes, home = dataDir(), { confirmMainnet = false, confirmOpen = false } = {}) {
  const c = loadConfig(home);
  const parsed = changes.map(([key, value]) => [key, parseSetting(key, value, c)]);
  for (const [key, v] of parsed) {
    if (key === 'network' && v !== c.network && NETWORKS[v].real && !confirmMainnet) throw new Error(`${NETWORKS[v].label} uses real ${NETWORKS[v].token.symbol}; switching needs the user's confirmation.`);
    if (key === 'exit.free' && v === 'open' && c.exit.free !== 'open' && !confirmOpen) throw new Error(`${OPEN_EXIT_WARNING} Opening it needs the user's confirmation.`);
  }
  for (const [key, v] of parsed) {
    const [head, mid, tail] = key.split('.');
    if (key.startsWith('exit.prices.')) { if (v === undefined) delete c.exit.prices[tail]; else c.exit.prices[tail] = v; }
    else if (mid !== undefined) c[head][mid] = v;
    else c[key] = v;
  }
  privateDir(home);
  writeJsonPrivate(join(home, 'config.json'), c);
  return c;
}

/** Save an exit under a short name (letters, digits, - and _), or remove it with exitKey null. */
export function saveExit(name, exitKey, home = dataDir()) {
  if (!/^[a-z0-9_-]{1,32}$/i.test(name)) throw new Error('An exit name is 1-32 letters, digits, - or _.');
  if (exitKey !== null && !/^[0-9a-f]{64}$/.test(exitKey)) throw new Error('An exit key is 64 hex characters.');
  const c = loadConfig(home);
  if (exitKey === null) delete c.saved[name]; else c.saved[name] = exitKey;
  privateDir(home);
  writeJsonPrivate(join(home, 'config.json'), c);
  return c.saved;
}

// ---- wallet (same key on testnet as testtrac1… and on mainnet as trac1…) ----

export const walletFile = home => join(home, 'wallet', 'keypair.json');
let passwordOverride = null;
let passwordCache = null;

/** Use this password for the wallet in this process (e.g. one typed at a prompt). */
export function setWalletPassword(pw) { passwordOverride = Buffer.from(String(pw)); }

/**
 * The wallet password: one set in this process, else TRACVPN_WALLET_PASSWORD_FILE (a 0600 file), else
 * TRACVPN_WALLET_PASSWORD. The variables are removed from the environment once read, so child processes never see
 * them.
 */
export function walletPassword() {
  if (passwordOverride) return passwordOverride;
  if (passwordCache) return passwordCache;
  const file = process.env.TRACVPN_WALLET_PASSWORD_FILE;
  let pw = '';
  if (file) {
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077)) throw new Error('The wallet password file is readable by other users. Run: chmod 600 on it.');
    pw = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  } else pw = process.env.TRACVPN_WALLET_PASSWORD ?? '';
  delete process.env.TRACVPN_WALLET_PASSWORD;
  delete process.env.TRACVPN_WALLET_PASSWORD_FILE;
  passwordCache = Buffer.from(pw);
  return passwordCache;
}

export const hasPasswordSource = () => !!(passwordOverride || process.env.TRACVPN_WALLET_PASSWORD_FILE || process.env.TRACVPN_WALLET_PASSWORD || passwordCache?.length);

async function onNetwork(wallet, network) {
  const { addressPrefix } = tracConfig(network);
  if (wallet.address?.startsWith(addressPrefix + '1')) return wallet;
  return new WalletProvider({ addressPrefix }).fromSecretKey(Buffer.from(wallet.secretKey).toString('hex'));
}

export class WalletError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/** The Trac network a wallet address is shown on: the network itself, or Trac mainnet for Ethereum networks. */
export const tracNetworkFor = network => (NETWORKS[network]?.kind === 'trac' ? network : 'mainnet');

export async function loadWallet(network, home = dataDir()) {
  network = tracNetworkFor(network);
  const file = walletFile(home);
  if (!existsSync(file)) throw new WalletError('There is no wallet yet. Run: tracvpn init', 'no_wallet');
  const { addressPrefix } = tracConfig(network);
  try {
    return await onNetwork(await importFromFile(file, walletPassword(), addressPrefix), network);
  } catch (err) {
    if (err instanceof WalletError) throw err;
    throw new WalletError('Could not open the wallet: the password is wrong or missing. Set TRACVPN_WALLET_PASSWORD_FILE (or TRACVPN_WALLET_PASSWORD), or type it when asked.', 'bad_password');
  }
}

/** Does the wallet file need a password? (Tries the empty one.) */
export async function walletNeedsPassword(home = dataDir()) {
  if (!existsSync(walletFile(home))) return false;
  try { await importFromFile(walletFile(home), Buffer.alloc(0), 'testtrac'); return false; } catch { return true; }
}

export async function ensureWallet(network, home = dataDir()) {
  network = tracNetworkFor(network);
  if (existsSync(walletFile(home))) return { wallet: await loadWallet(network, home), created: false };
  const cfg = tracConfig(network);
  const dir = privateDir(join(privateDir(home), 'wallet'));
  const wallet = await new WalletProvider(cfg).generate({ derivationPath: cfg.derivationPath });
  const tmp = mkdtempSync(join(dir, '.new-'));
  try {
    const file = join(tmp, 'keypair.json');
    exportWallet(wallet, file, walletPassword());
    chmodSync(file, 0o600);
    linkSync(file, walletFile(home)); // fails rather than overwrite an existing wallet
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { wallet: await loadWallet(network, home), created: true };
}

// ---- Ethereum wallet (pays plans in TAP on Ethereum networks, and the gas for them in ETH) ----

export const ethWalletFile = home => join(home, 'eth-wallet.json');
const ethCache = new Map(); // file -> { privateKey, address }: scrypt runs once per process

/** The Ethereum wallet { address, privateKey }. Throws WalletError 'no_wallet' / 'bad_password'. */
export function loadEthWallet(home = dataDir()) {
  const file = ethWalletFile(home);
  if (ethCache.has(file)) return ethCache.get(file);
  if (!existsSync(file)) throw new WalletError('There is no Ethereum wallet yet. Run: tracvpn init', 'no_wallet');
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077)) throw new WalletError(`${file} is readable by other users. Run: chmod 600 "${file}"`, 'bad_permissions');
  let privateKey;
  try { privateKey = decryptKeystore(JSON.parse(readFileSync(file, 'utf8')), walletPassword()); } catch (err) {
    if (err instanceof KeystoreError && err.code === 'bad_password') throw new WalletError('Could not open the Ethereum wallet: the password is wrong or missing. Set TRACVPN_WALLET_PASSWORD_FILE (or TRACVPN_WALLET_PASSWORD), or type it when asked.', 'bad_password');
    throw new WalletError(err instanceof SyntaxError ? `${file} is unreadable.` : err.message, 'bad_file');
  }
  const wallet = Object.freeze({ address: addressOf(privateKey), privateKey });
  ethCache.set(file, wallet);
  return wallet;
}

/** Create the Ethereum wallet when there is none (same password as the Trac wallet). Never overwrites one. */
export function ensureEthWallet(home = dataDir()) {
  const file = ethWalletFile(home);
  if (existsSync(file)) return { wallet: loadEthWallet(home), created: false };
  privateDir(home);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const key = newPrivateKey();
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, JSON.stringify(encryptKeystore(key, walletPassword()), null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
    // link, not rename: never replace a wallet another process created meanwhile.
    try { linkSync(tmp, file); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  } finally { rmSync(tmp, { force: true }); key.fill(0); }
  syncDir(home);
  return { wallet: loadEthWallet(home), created: true };
}

/** Public info of an Ethereum wallet file (for AgentHub's key listing and import checks). Needs the password. */
export function ethWalletInfo(file) {
  const privateKey = decryptKeystore(JSON.parse(readFileSync(file, 'utf8')), walletPassword());
  try { return { address: addressOf(privateKey) }; } finally { privateKey.fill(0); }
}

// ---- encrypted plan store ----

const CONTEXT = Buffer.from('tracvpn/plans-at-rest/v1');
const NONCE = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
const ABYTES = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;

function storeKey(wallet) {
  const key = Buffer.alloc(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  sodium.crypto_generichash(key, CONTEXT, Buffer.from(wallet.secretKey).subarray(0, 32));
  return key;
}

export function encryptJson(value, key) {
  const message = Buffer.from(JSON.stringify(value));
  const nonce = Buffer.alloc(NONCE);
  sodium.randombytes_buf(nonce);
  const cipher = Buffer.alloc(message.length + ABYTES);
  try { sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(cipher, message, null, null, nonce, key); } finally { message.fill(0); }
  return { v: 1, enc: Buffer.concat([nonce, cipher]).toString('base64url') };
}

export class DecryptError extends Error {}

export function decryptJson(parsed, key) {
  if (!parsed || parsed.v !== 1 || typeof parsed.enc !== 'string') throw new Error('The plan store is not in a known format.');
  const packet = Buffer.from(parsed.enc, 'base64url');
  if (packet.length < NONCE + ABYTES) throw new Error('The plan store is corrupt.');
  const message = Buffer.alloc(packet.length - NONCE - ABYTES);
  let ok;
  try { ok = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(message, null, packet.subarray(NONCE), null, packet.subarray(0, NONCE), key); } catch { ok = false; }
  if (ok === false || ok === 0) throw new DecryptError('Could not decrypt the plan store: wrong wallet, or the file was changed.');
  try { return JSON.parse(message.toString()); } finally { message.fill(0); }
}

/**
 * Plans bought by this wallet, keyed by plan ID (the first tranche's lock ID):
 *   { v: 2, network, exitKey, operator, plan, start, p, n, salt, devices, deviceKey: { publicKey, secretKey } | null,
 *     tranches: [{ k, lockId, secret, refundEpoch, state }], createdAt }
 * state: 'locking' (signed, maybe broadcast) | 'locked' (on chain) | 'active' | 'refunded'.
 * Writes are serialized with a lock file and the previous version is kept as plans.json.bak.
 */
export class PlanStore {
  constructor(wallet, home = dataDir()) {
    this.dir = privateDir(home);
    this.file = join(this.dir, 'plans.json');
    this.bak = this.file + '.bak';
    this.lockFile = this.file + '.lock';
    this.key = storeKey(wallet);
  }

  #read(file) {
    return decryptJson(readJson(file, null), this.key);
  }

  all() {
    if (!existsSync(this.file)) return existsSync(this.bak) ? this.#read(this.bak) : {};
    try { return this.#read(this.file); } catch (err) {
      // A torn or damaged main file: fall back to the last good copy. A wrong wallet fails on both and says so.
      if (!(err instanceof DecryptError) && existsSync(this.bak)) return this.#read(this.bak);
      throw err;
    }
  }

  get(id) { return this.all()[id] ?? null; }

  /** Read-modify-write under the store lock. `fn(all)` changes `all` in place (or returns a new object). */
  update(fn) {
    const release = lockPrivateFile(this.lockFile, 'The plan store is busy (another tracvpn is writing it). Try again.');
    try {
      const all = this.all();
      const next = fn(all) ?? all;
      if (existsSync(this.file)) {
        retryWindowsLocks(() => { try { copyFileSync(this.file, this.bak); } catch (err) { if (process.platform !== 'win32' || err.code !== 'EPERM') throw err; rmSync(this.bak, { force: true }); copyFileSync(this.file, this.bak); } });
        chmodSync(this.bak, 0o600);
      }
      writeJsonPrivate(this.file, encryptJson(next, this.key));
      return next;
    } finally { release(); }
  }

  put(id, record) { return this.update(all => { all[id] = record; }); }
}
