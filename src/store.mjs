// Local data: ~/.tracvpn (or $TRACVPN_HOME). Everything is owner-only: the folder is 0700, files are 0600 and written
// atomically. Plan secrets (lock preimages) are encrypted at rest with a key derived from the wallet, like Gib Job's
// escrow vault, so they are not left in plain text even when the wallet file has no password.
import { mkdirSync, chmodSync, readFileSync, writeFileSync, renameSync, existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import sodium from 'sodium-native';
import { exportWallet, importFromFile, WalletProvider } from 'trac-wallet';
import { tracConfig } from './rails/htlc.mjs';

export const dataDir = () => process.env.TRACVPN_HOME || join(homedir(), '.tracvpn');

export function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch {}
  return path;
}

export function writeJsonPrivate(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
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
  rpcUrl: 'http://127.0.0.1:5170',  // a local MSB 0.3 node; the public mainnet RPC has no HTLC yet
  dhtBootstrap: null,               // null = the public HyperDHT bootstrap; a list only for private test networks
  exit: { enabled: false, prices: {} },
});

// Settable keys and their validators. Anything else is refused.
const SETTERS = {
  network: v => { if (v !== 'testnet' && v !== 'mainnet') throw new Error('network must be testnet or mainnet.'); return v; },
  rpcUrl: v => String(v),
  'exit.enabled': v => { if (v !== 'true' && v !== 'false') throw new Error('exit.enabled must be true or false.'); return v === 'true'; },
  'exit.prices.day': v => price(v),
  'exit.prices.month': v => price(v),
  dhtBootstrap: v => {
    if (v === 'default') return null;
    const list = String(v).split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length || !list.every(s => /^[\w.-]+:\d{1,5}$/.test(s))) throw new Error('dhtBootstrap must be host:port[,host:port] or "default".');
    return list;
  },
};

function price(v) {
  if (v === 'off') return undefined;
  if (!/^\d{1,9}(\.\d{1,18})?$/.test(String(v)) || /^0+(\.0+)?$/.test(String(v))) throw new Error('A price is a positive TNK amount like 1.5 (or "off").');
  return String(v);
}

export function loadConfig(home = dataDir()) {
  const c = readJson(join(home, 'config.json'), {});
  return { ...DEFAULT_CONFIG, ...c, exit: { ...DEFAULT_CONFIG.exit, ...(c.exit ?? {}), prices: { ...(c.exit?.prices ?? {}) } } };
}

export function setConfig(key, value, home = dataDir()) {
  if (!Object.hasOwn(SETTERS, key)) throw new Error(`Unknown setting "${key}". Settings: ${Object.keys(SETTERS).join(', ')}.`);
  const parsed = SETTERS[key](value);
  const c = loadConfig(home);
  if (key === 'exit.enabled') c.exit.enabled = parsed;
  else if (key.startsWith('exit.prices.')) {
    const plan = key.slice('exit.prices.'.length);
    if (parsed === undefined) delete c.exit.prices[plan]; else c.exit.prices[plan] = parsed;
  } else c[key] = parsed;
  privateDir(home);
  writeJsonPrivate(join(home, 'config.json'), c);
  return c;
}

// ---- wallet (same key on testnet as testtrac1… and on mainnet as trac1…) ----

const walletFile = home => join(home, 'wallet', 'keypair.json');
const walletPassword = () => Buffer.from(process.env.TRACVPN_WALLET_PASSWORD ?? '');

async function onNetwork(wallet, network) {
  const { addressPrefix } = tracConfig(network);
  if (wallet.address?.startsWith(addressPrefix + '1')) return wallet;
  return new WalletProvider({ addressPrefix }).fromSecretKey(Buffer.from(wallet.secretKey).toString('hex'));
}

export async function loadWallet(network, home = dataDir()) {
  const { addressPrefix } = tracConfig(network);
  try {
    return await onNetwork(await importFromFile(walletFile(home), walletPassword(), addressPrefix), network);
  } catch {
    throw new Error('Could not open the wallet. Run "tracvpn init" first, and set TRACVPN_WALLET_PASSWORD if the wallet has one.');
  }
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

export function decryptJson(parsed, key) {
  if (!parsed || parsed.v !== 1 || typeof parsed.enc !== 'string') throw new Error('The plan store is not in a known format.');
  const packet = Buffer.from(parsed.enc, 'base64url');
  if (packet.length < NONCE + ABYTES) throw new Error('The plan store is corrupt.');
  const message = Buffer.alloc(packet.length - NONCE - ABYTES);
  let ok;
  try { ok = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(message, null, packet.subarray(NONCE), null, packet.subarray(0, NONCE), key); } catch { ok = false; }
  if (ok === false || ok === 0) throw new Error('Could not decrypt the plan store: wrong wallet, or the file was changed.');
  try { return JSON.parse(message.toString()); } finally { message.fill(0); }
}

/** Plans bought by this wallet, keyed by lock ID: { network, exitKey, operator, plan, secret, devices, lockedAt }. */
export class PlanStore {
  constructor(wallet, home = dataDir()) {
    this.file = join(privateDir(home), 'plans.json');
    this.key = storeKey(wallet);
  }
  all() {
    if (!existsSync(this.file)) return {};
    return decryptJson(readJson(this.file, null), this.key);
  }
  put(lockId, record) {
    const all = this.all();
    all[lockId] = record;
    writeJsonPrivate(this.file, encryptJson(all, this.key));
  }
  get(lockId) { return this.all()[lockId] ?? null; }
}
