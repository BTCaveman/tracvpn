// Local data: ~/.tracvpn (or $TRACVPN_HOME / --data). Everything is owner-only: the folder is 0700, files are 0600
// and written durably (temp file, fsync, rename). Plan secrets (lock preimages, device salts and per-plan device keys)
// are encrypted at rest with a key derived from the wallet, so they are not left in plain text; a wallet password
// (recommended) protects both.
import { mkdirSync, chmodSync, readFileSync, renameSync, existsSync, linkSync, mkdtempSync, rmSync, openSync, writeSync, fsyncSync, closeSync, statSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import sodium from 'sodium-native';
import { exportWallet, importFromFile, WalletProvider } from 'trac-wallet';
import { tracConfig } from './rails/htlc.mjs';
import { normalizeRpcUrl } from './rpc.mjs';
import { isAddress, prefixOf } from './fee.mjs';
import { units } from './units.mjs';
import { MIN_PRICE } from './plans.mjs';

export const dataDir = () => process.env.TRACVPN_HOME || join(homedir(), '.tracvpn');

/**
 * Create `path` owner-only, or check that an existing one is ours and private. A folder someone else owns, or one
 * other users can read, is refused rather than silently re-permissioned.
 */
export function privateDir(path) {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    try { chmodSync(path, 0o700); } catch {}
    return path;
  }
  if (process.platform !== 'win32') {
    const st = statSync(path);
    if (!st.isDirectory()) throw new Error(`${path} is not a folder.`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${path} belongs to another user. Use a folder of your own.`);
    if (st.mode & 0o077) throw new Error(`${path} is readable by other users. Run: chmod 700 "${path}"`);
  }
  return path;
}

/** Write JSON owner-only and durably: temp file, fsync, rename, fsync the folder. */
export function writeJsonPrivate(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, JSON.stringify(value, null, 2));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(tmp, file); } catch (err) { rmSync(tmp, { force: true }); throw err; }
  syncDir(dirname(file));
}

function syncDir(dir) {
  let fd;
  try { fd = openSync(dir, 'r'); fsyncSync(fd); } catch {} finally { if (fd !== undefined) closeSync(fd); }
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${file} is unreadable.`);
  }
}

// ---- config ----

export const DEFAULT_CONFIG = Object.freeze({
  network: 'testnet',
  rpcUrl: 'http://127.0.0.1:5170',  // a Trac MSB 0.3 node; the public mainnet RPC has no HTLC yet
  checkRpcUrl: null,                // optional second RPC an exit cross-checks reads against
  dhtBootstrap: null,               // null = the public HyperDHT bootstrap; a list only for private test networks
  exit: { enabled: false, prices: {}, pricesUsd: {}, payoutAddress: null, ipv6: false, lanClients: false, quoteKeys: [], dailyGbCap: null,
    // Free access, no payment and no chain: off, invite (only the device keys in invites) or open (anyone with the key).
    free: 'off', invites: [], freeDailyGbCap: 1, freeMaxDevices: 50,
    // Public directory (opt-in): announce this exit so clients can find it with "tracvpn directory".
    listed: false, label: null },
  limits: { maxPlanTnk: '50', mainnetMaxPlanTnk: '0' }, // all-in cap per plan purchase; only the owner raises it
  saved: {},                        // exits you named: { name: exitKey }
  // Tips: a plain TNK transfer to an exit's operator or to TracVPN. rpcUrl null = Trac's public RPC on mainnet
  // (it relays transfers; no HTLC needed), rpcUrl on testnet. maxTnk null = 5 on mainnet, 10 on testnet, per tip.
  tips: { rpcUrl: null, maxTnk: null },
  // Dollar values: "gator" reads TNK/USD from your own Gator node (the intercom-gator app) and uses it only when Gator
  // confirms it (green); "off" shows TNK only. Gator's agent token comes only from the GATOR_API_TOKEN secret (set by
  // you: agent-hub secret set tracvpn GATOR_API_TOKEN, or the environment); gatorPort is Gator's local port. Exits can price plans in dollars (exit.pricesUsd.day/month): each quote
  // then fixes the TNK amount at that moment. Test TNK has no dollar value, so testnet has none.
  usd: { source: 'gator', gatorPort: 7420 },
  // Agent spending limits: the most TNK agents (MCP tools) may send in a rolling day and week, in total and per agent
  // (agents.<name>). null = no limit. Defaults: 10 a day and 30 a week on mainnet, none on testnet.
  agentSpend: {},
  // Directory: minBondTnk hides listed exits whose operator does not hold at least this much TNK at the payout address
  // they signed for (a refundable deposit: it never leaves their wallet). null shows every listed exit.
  directory: { minBondTnk: null },
  // Owner dashboard on 127.0.0.1 (AgentHub's Dashboard tab, or: tracvpn open). "off" turns it off; 0 picks a free port.
  dashboard: { port: 47331 },
});

const bool = name => v => { if (v !== 'true' && v !== 'false') throw new Error(`${name} must be true or false.`); return v === 'true'; };
const rpc = optional => v => {
  if (optional && v === 'off') return null;
  normalizeRpcUrl(v); // throws a plain message on a bad URL
  return String(v);
};
const spendCap = v => {
  if (v === 'none' || v === 'off') return null;
  if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('A spending limit is an amount like 10, or "none".');
  return String(v);
};
export const usdAmount = v => {
  if (v === 'off') return undefined;
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(String(v)) || Number(v) <= 0) throw new Error('A dollar price is an amount like 2.50 (or "off").');
  return String(v);
};
const tnkCap = v => {
  if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('A limit is a TNK amount like 25 (0 turns buying off).');
  return String(v);
};

// Settable keys and their validators. Anything else is refused.
export const SETTERS = {
  network: v => { if (v !== 'testnet' && v !== 'mainnet') throw new Error('network must be testnet or mainnet.'); return v; },
  rpcUrl: rpc(false),
  checkRpcUrl: rpc(true),
  dhtBootstrap: v => {
    if (v === 'default') return null;
    const list = String(v).split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length || !list.every(s => /^[\w.-]+:\d{1,5}$/.test(s))) throw new Error('dhtBootstrap must be host:port[,host:port] or "default".');
    return list;
  },
  'exit.enabled': bool('exit.enabled'),
  'exit.prices.day': v => price(v),
  'exit.prices.month': v => price(v),
  'exit.pricesUsd.day': usdAmount,
  'exit.pricesUsd.month': usdAmount,
  'dashboard.port': v => { if (v === 'off') return 'off'; if (!/^\d{1,5}$/.test(String(v)) || Number(v) > 65535 || (Number(v) !== 0 && Number(v) < 1024)) throw new Error('dashboard.port is a port 1024-65535, 0 (any free port) or off.'); return Number(v); },
  'usd.source': v => { if (v !== 'gator' && v !== 'off') throw new Error('usd.source is gator or off.'); return v; },
  'usd.gatorPort': v => { if (!/^\d{1,5}$/.test(String(v)) || Number(v) < 1 || Number(v) > 65535) throw new Error('usd.gatorPort is a port number (Gator\'s default is 7420).'); return Number(v); },
  'agentSpend.dailyTnk': spendCap,
  'agentSpend.weeklyTnk': spendCap,
  'agentSpend.dailyUsd': spendCap,
  'agentSpend.weeklyUsd': spendCap,
  'directory.minBondTnk': v => {
    if (v === 'off' || v === '0') return null;
    if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('directory.minBondTnk is a TNK amount like 100, or "off".');
    return String(v);
  },
  'exit.payoutAddress': v => {
    if (v === 'off') return null;
    if (!isAddress(v) || (prefixOf(v) !== 'trac' && prefixOf(v) !== 'testtrac')) throw new Error('exit.payoutAddress must be a Trac address (trac1… or testtrac1…), or "off" to use the wallet.');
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
  'tips.rpcUrl': v => (v === 'default' ? null : rpc(false)(v)),
  'tips.maxTnk': v => {
    if (v === 'default') return null;
    if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('tips.maxTnk is a TNK amount like 5, or "default".');
    return String(v);
  },
  'limits.maxPlanTnk': tnkCap,
  'limits.mainnetMaxPlanTnk': tnkCap,
};

export function price(v) {
  if (v === 'off') return undefined;
  if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v))) throw new Error('A price is a TNK amount like 1.5 (or "off").');
  if (units(String(v)) < units(MIN_PRICE)) throw new Error(`A plan price must be at least ${MIN_PRICE} TNK, so the 0.03 TNK network fee stays under 5% of it.`);
  return String(v);
}

export function loadConfig(home = dataDir()) {
  const c = readJson(join(home, 'config.json'), {});
  return {
    ...DEFAULT_CONFIG, ...c,
    exit: { ...DEFAULT_CONFIG.exit, ...(c.exit ?? {}), prices: { ...(c.exit?.prices ?? {}) }, pricesUsd: { ...(c.exit?.pricesUsd ?? {}) } },
    limits: { ...DEFAULT_CONFIG.limits, ...(c.limits ?? {}) },
    tips: { ...DEFAULT_CONFIG.tips, ...(c.tips ?? {}) },
    usd: { ...DEFAULT_CONFIG.usd, ...(c.usd ?? {}) },
    agentSpend: { ...(c.agentSpend ?? {}), agents: { ...(c.agentSpend?.agents ?? {}) } },
    directory: { ...DEFAULT_CONFIG.directory, ...(c.directory ?? {}) },
    dashboard: { ...DEFAULT_CONFIG.dashboard, ...(c.dashboard ?? {}) },
    saved: { ...(c.saved ?? {}) },
  };
}

/**
 * Change one setting. Switching to mainnet (real TNK) needs { confirmMainnet: true }. Returns { config, key, value }.
 */
export const OPEN_EXIT_WARNING = 'Open free access lets ANYONE with your exit key send traffic from your internet connection, and abuse by strangers can be traced to your IP address. Prefer invite (only the device keys you add to exit.invites).';

const AGENT_LIMIT = /^agentSpend\.agents\.([A-Za-z0-9_-]{1,40})\.(dailyTnk|weeklyTnk|dailyUsd|weeklyUsd)$/;

export function setConfig(key, value, home = dataDir(), { confirmMainnet = false, confirmOpen = false } = {}) {
  const agentLimit = AGENT_LIMIT.exec(key);
  if (agentLimit) { // a limit for one agent, by the name its MCP client gives (agentSpend.agents.claude-code.dailyTnk 5)
    const parsed = spendCap(value);
    const c = loadConfig(home);
    c.agentSpend.agents[agentLimit[1]] = { ...(c.agentSpend.agents[agentLimit[1]] ?? {}), [agentLimit[2]]: parsed };
    privateDir(home);
    writeJsonPrivate(join(home, 'config.json'), c);
    return { config: c, key, value: parsed };
  }
  if (!Object.hasOwn(SETTERS, key)) throw new Error(`Unknown setting "${key}". Settings: ${Object.keys(SETTERS).join(', ')}.`);
  const parsed = SETTERS[key](value);
  const c = loadConfig(home);
  if (key === 'network' && parsed === 'mainnet' && c.network !== 'mainnet' && !confirmMainnet) {
    throw new Error('Mainnet uses real TNK. To switch, run: tracvpn config network mainnet --confirm-mainnet');
  }
  if (key === 'exit.free' && parsed === 'open' && c.exit.free !== 'open' && !confirmOpen) {
    throw new Error(`${OPEN_EXIT_WARNING} To open it anyway, run: tracvpn config exit.free open --confirm-open`);
  }
  const [head, mid, tail] = key.split('.');
  if (key.startsWith('exit.prices.') || key.startsWith('exit.pricesUsd.')) {
    if (parsed === undefined) delete c.exit[mid][tail]; else c.exit[mid][tail] = parsed;
  } else if (mid !== undefined) c[head][mid] = parsed;
  else c[key] = parsed;
  privateDir(home);
  writeJsonPrivate(join(home, 'config.json'), c);
  return { config: c, key, value: parsed };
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

export async function loadWallet(network, home = dataDir()) {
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
    const release = this.#lock();
    try {
      const all = this.all();
      const next = fn(all) ?? all;
      if (existsSync(this.file)) { copyFileSync(this.file, this.bak); chmodSync(this.bak, 0o600); }
      writeJsonPrivate(this.file, encryptJson(next, this.key));
      return next;
    } finally { release(); }
  }

  put(id, record) { return this.update(all => { all[id] = record; }); }

  #lock() {
    const until = Date.now() + 10_000;
    for (;;) {
      try {
        const fd = openSync(this.lockFile, 'wx', 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return () => rmSync(this.lockFile, { force: true });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        // A lock left by a crashed process (its PID is gone, or it is old) is taken over.
        try {
          const pid = Number(readFileSync(this.lockFile, 'utf8'));
          const old = Date.now() - statSync(this.lockFile).mtimeMs > 60_000;
          let alive = false;
          try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch {}
          if (!alive || old) { rmSync(this.lockFile, { force: true }); continue; }
        } catch { continue; }
        if (Date.now() > until) throw new Error('The plan store is busy (another tracvpn is writing it). Try again.');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  }
}
