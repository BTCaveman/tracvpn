// What TracVPN does, as plain operations returning data. The CLI formats these for people; the daemon serves them to
// the MCP tools and the dashboard. Nothing here prints.
//
// Payment networks (networks.mjs): on Ethereum (the default) plans are paid in TAP through the TapEthHTLC escrow
// contract and the gas in ETH, from this machine's Ethereum wallet; on Trac networks in TNK through native HTLC, from
// the Trac wallet. The Trac wallet always exists: it is this install's root key (it encrypts the plan store).
// Amounts are reported as decimal strings in the network's token (`token`); on Trac networks the older *Tnk names are
// kept as well, so scripts written for 0.4 keep working.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import DHT from 'hyperdht';
import {
  dataDir, privateDir, loadConfig, loadWallet, ensureWallet, PlanStore, walletNeedsPassword, loadEthWallet, ensureEthWallet,
  limitKey, tracNetworkFor,
} from './store.mjs';
import { loadOrCreateKeyPair, readKeyPair, keyPairFromHex, newKeyPairHex } from './keys.mjs';
import { HtlcRail, tracConfig } from './rails/htlc.mjs';
import { EthTapRail, formatEth } from './rails/eth.mjs';
import { EthRpc } from './eth/rpc.mjs';
import { EthTipper, TAP_TIP_DEFAULT_MAX } from './eth/tipper.mjs';
import { checksumAddress } from './eth/core.mjs';
import { NETWORKS, networkOf, networkByNet, isEvmAddress, BLOCKS_PER_EPOCH } from './networks.mjs';
import { EscrowRecord } from './record.mjs';
import { Client } from './client.mjs';
import { FreeSession } from './session.mjs';
import { acceptQuote, buildPlanLocks, normalizeDevices } from './subscription.mjs';
import { Exit } from './exit.mjs';
import { ExitPolicy } from './policy.mjs';
import { PLANS, EPOCH_SECONDS, quote as priceQuote, trancheWindow, trancheShare, epochsToText, epochsFromNowText, REVEAL_LEAD_EPOCHS, MIN_CLAIM_MARGIN_EPOCHS } from './plans.mjs';
import { units, tnk, parseUnits } from './units.mjs';
import { isAddress, prefixOf, FEE_RECIPIENTS } from './fee.mjs';
import { lookupExits, directoryTopic, EXIT_LOADS, compareDirectoryExits } from './directory.mjs';
import { Relay, DEFAULT_RELAYS, lookupRelays } from './relay.mjs';
import { Tipper, PUBLIC_RPC, TIP_DEFAULTS } from './tip.mjs';
import { clean } from './text.mjs';
import { withheldPart, withheldReason } from './servicecheck.mjs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HEX32 = /^[0-9a-f]{64}$/;
const AMOUNT = /^\d{1,21}(\.\d{1,18})?$/;
const MAX_PAGE = 200;
const exitFull = (approved = false) => new AppError('exit_full', `This exit is full for paid devices. Nothing was locked.${approved ? ' The TAP approval used an ETH network fee.' : ''}`);
const noServiceTest = (approved = false) => new AppError('no_service_test', `This exit does not support a service test before payment. Nothing was locked.${approved ? ' The TAP approval used an ETH network fee.' : ''}`);

// TracVPN's own tip address on Ethereum networks ("tip --platform"), pinned here so no config or RPC can change it.
// One address on both: Sepolia TAP has no value.
export const PLATFORM_TIP_EVM = Object.freeze({
  ethereum: '0xE4a4AA10d8465c087c34E5E9c3e849C5cdfe2E6d',
  sepolia: '0xE4a4AA10d8465c087c34E5E9c3e849C5cdfe2E6d',
});

// The person's own Ethereum RPC from AgentHub's settings (an environment variable). Read once and removed from the
// environment, so no child process ever sees it (it often embeds an API key).
let ownEthRpcEnv;
function ownEthRpc() {
  if (ownEthRpcEnv === undefined) {
    ownEthRpcEnv = process.env.TRACVPN_ETH_RPC_URL?.trim() || null;
    delete process.env.TRACVPN_ETH_RPC_URL;
  }
  return ownEthRpcEnv;
}

/** An error with a stable code for scripts and agents. */
export class AppError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

/** Network facts for outputs: { id, label, token, gasToken, real, explorer }. */
export const networkView = net => ({ id: net.id, label: net.label, token: net.token.symbol, gasToken: net.gasToken, real: net.real, explorer: net.explorer });

export class App {
  constructor({ home = dataDir(), makeDht = null, fetchImpl = undefined, clientOptions = {}, railOptions = {}, log = () => {} } = {}) {
    this.home = home;
    this.railOptions = railOptions; // tests: shorter waits
    this.makeDhtImpl = makeDht;
    this.bindHost = null; // Everything mode: the physical address the P2P socket binds to (kept out of the tunnel)
    this.fetchImpl = fetchImpl;
    this._clientOptions = clientOptions;
    this.log = log;
    this._wallet = null;
    this._ethRpc = new Map(); // network id -> { key, rpc }: one client per network, shared by every call (rate limits)
    this._records = new Map(); // one local escrow cache per Ethereum network
  }

  config() { return loadConfig(this.home); }

  /** Options for every connection to an exit: the blind relays to fall back to, plus any given to the constructor. */
  get clientOptions() {
    let relays = DEFAULT_RELAYS;
    let testBeforePaying = true;
    try { const c = this.config(); relays = c.relays ?? DEFAULT_RELAYS; testBeforePaying = c.plans.testBeforePaying !== false; } catch {}
    return { relays, testBeforePaying, ...this._clientOptions };
  }
  network() { return networkOf(this.config().network); }
  evm() { return this.network().kind === 'evm'; }

  makeDht({ port = null } = {}) {
    if (this.makeDhtImpl) return this.makeDhtImpl();
    const c = this.config();
    return new DHT({ ...(c.dhtBootstrap && { bootstrap: c.dhtBootstrap }), ...(port && { port }), ...(this.bindHost && { host: this.bindHost }) });
  }

  async withDht(fn) {
    const dht = this.makeDht();
    try { return await fn(dht); } finally { await dht.destroy({ force: true }); }
  }

  /** The Trac wallet: the install's root key (encrypts the plan store); it pays on Trac networks. */
  async wallet() {
    const network = tracNetworkFor(this.config().network);
    if (!this._wallet || this._wallet.network !== network) this._wallet = { network, wallet: await loadWallet(network, this.home) };
    return this._wallet.wallet;
  }

  /** The Ethereum wallet { address, privateKey }: pays plans in TAP and their gas in ETH on Ethereum networks. */
  ethWallet() { return loadEthWallet(this.home); }

  /** The wallet that pays on the current network: the Ethereum wallet on Ethereum, the Trac wallet on Trac. */
  async payer() { return this.evm() ? this.ethWallet() : this.wallet(); }

  ethRpc(net = this.network()) {
    const c = this.config();
    const own = ownEthRpc() ?? c.ethRpcUrl ?? null;
    const publicUrls = c.ethPublicRpcs ?? net.publicRpcs;
    const key = JSON.stringify([own, publicUrls]);
    const hit = this._ethRpc.get(net.id);
    if (hit?.key === key) return hit.rpc;
    const rpc = new EthRpc({ own, publicUrls, chainId: net.chainId, ...(this.fetchImpl && { fetchImpl: this.fetchImpl, minIntervalMs: 0 }), log: m => this.log(m) });
    this._ethRpc.set(net.id, { key, rpc });
    return rpc;
  }

  #recordStore(network) {
    if (!this._records.has(network.id)) this._records.set(network.id, new EscrowRecord({ home: this.home, network, log: this.log }));
    return this._records.get(network.id);
  }

  /** Called by the daemon's background timer. No wallet is needed for either Ethereum network. */
  async syncRecord({ signal } = {}) {
    const network = this.network();
    if (network.kind !== 'evm') return false;
    const rail = new EthTapRail({ network, rpc: this.ethRpc(network) });
    return this.#recordStore(network).sync(rail, { signal });
  }

  /** Whether the escrow record of the selected network is still catching up with the chain. */
  recordCatchingUp() {
    const network = this.network();
    return network.kind === 'evm' && this.#recordStore(network).catchingUp();
  }

  async #withRecords(exits, network) {
    const records = network.kind === 'evm' ? await this.#recordStore(network).lookup(exits.map(exit => exit.operator)) : null;
    for (const exit of exits) {
      if (!records || networkByNet(exit.otherNetwork)?.kind === 'trac') {
        exit.record = null;
        exit.recordReason = 'Escrow records are available on Ethereum networks.';
      } else if (!exit.operator) {
        exit.record = null;
        exit.recordReason = 'This exit has no payout address on the selected network.';
      } else {
        exit.record = records.get(exit.operator);
      }
    }
    return exits;
  }

  /** The payment rail of the current network. `wallet` signs (the payer), or null to read only. */
  rail(wallet = null, rpcUrl = this.config().rpcUrl, opts = {}) {
    const c = this.config();
    const net = networkOf(c.network);
    if (net.kind === 'evm') {
      return new EthTapRail({
        network: net, rpc: this.ethRpc(net), wallet: wallet?.privateKey ? wallet : null, maxGasWei: units(String(c.limits.maxGasEth)),
        ...(this.fetchImpl && { pollMs: 20 }), log: m => this.log(m), ...this.railOptions, ...opts,
      });
    }
    return new HtlcRail({ rpcUrl, wallet, config: tracConfig(c.network), ...(this.fetchImpl && { fetchImpl: this.fetchImpl }), ...opts });
  }

  store(wallet) { return new PlanStore(wallet, this.home); }
  deviceKeyFile() { return join(this.home, 'device-key.json'); }
  exitKeyFile() { return join(this.home, 'exit-key.json'); }
  deviceKey() { return loadOrCreateKeyPair(this.deviceKeyFile()); }
  /** Public keys this machine already has (none is created here): device (clients), exit (operators), relay. */
  publicKeys() {
    const read = f => { try { return readKeyPair(f).publicKey.toString('hex'); } catch { return null; } };
    return { device: read(this.deviceKeyFile()), exit: read(this.exitKeyFile()), relay: read(this.relayKeyFile()) };
  }

  /** Resolve an exit given as a key or a saved name. */
  exitKeyOf(value) {
    const v = String(value ?? '').trim();
    if (HEX32.test(v.toLowerCase())) return v.toLowerCase();
    const saved = this.config().saved?.[v];
    if (saved) return saved;
    throw new AppError('bad_request', 'Give the exit as its key (64 hex characters, shown by "tracvpn exit" on the exit machine) or a name saved with "tracvpn exits add".');
  }

  /** The spending limit per plan purchase on a network, in base units. */
  limitFor(network) {
    const c = this.config();
    return units(String(c.limits[limitKey(network).split('.')[1]] ?? '0'));
  }

  // ---- tips ----

  tipper(wallet) {
    const c = this.config();
    const rpcUrl = c.tips?.rpcUrl ?? (c.network === 'mainnet' ? PUBLIC_RPC.mainnet : c.rpcUrl);
    return new Tipper({ network: c.network, rpcUrl, wallet, logFile: join(this.home, 'tips.json'), config: tracConfig(c.network),
      maxTnk: c.tips?.maxTnk ?? TIP_DEFAULTS.maxTnk[c.network], ...(this.fetchImpl && { fetchImpl: this.fetchImpl, pollMs: 10 }) });
  }

  ethTipper() {
    const c = this.config();
    return new EthTipper({ rail: this.rail(this.ethWallet()), logFile: join(this.home, 'eth-tips.json'), maxTap: c.tips?.maxTap ?? TAP_TIP_DEFAULT_MAX });
  }

  /** Who a tip goes to: an exit's operator (asked from the exit itself), or TracVPN ("platform"). */
  async #tipTarget({ exitKey, to = 'operator' }, payer) {
    const net = this.network();
    if (to === 'platform') {
      const fr = net.kind === 'evm' ? PLATFORM_TIP_EVM[net.id] : FEE_RECIPIENTS[prefixOf(payer.address)];
      if (!fr) throw new AppError('bad_request', `TracVPN has no tip address on ${net.label} yet. You can tip an exit's operator.`);
      return { address: fr, label: 'TracVPN', exitKey: null };
    }
    if (to !== 'operator') throw new AppError('bad_request', 'Tip "operator" (the exit\'s operator) or "platform" (TracVPN).');
    if (!exitKey) throw new AppError('bad_request', 'Name the exit whose operator you want to tip.');
    const info = await this.exitInfo(exitKey);
    if (!info.paid && info.otherNetwork) throw new AppError('wrong_network', `That exit's operator is paid on another network (${info.otherNetwork}).`);
    return { address: info.operator, label: 'the operator of exit ' + info.exitKey.slice(0, 12) + '…', exitKey: info.exitKey };
  }

  /** What a tip costs. Moves nothing. `total` (in `token`) is what to confirm. */
  async tipQuote({ exitKey, to = 'operator', amount }) {
    const payer = await this.payer();
    const target = await this.#tipTarget({ exitKey, to }, payer);
    const net = this.network();
    try {
      if (net.kind === 'evm') {
        const q = await this.ethTipper().quote({ to: target.address, amount });
        return { ...q, recipient: target.label, platform: to === 'platform', exitKey: target.exitKey, real: net.real };
      }
      const q = await this.tipper(payer).quote({ to: target.address, amount });
      return { ...q, token: 'TNK', amount: q.amountTnk, total: q.totalTnk, balance: q.balanceTnk, recipient: target.label, platform: to === 'platform', exitKey: target.exitKey, real: net.real };
    } catch (error) { throw error instanceof AppError ? error : new AppError('bad_request', error.message); }
  }

  /** MONEY. Send a tip. confirmTotal (or confirmTnk) must equal tipQuote's total. Sent at once; cannot be refunded. */
  async tip({ exitKey, to = 'operator', amount, confirmTotal = null, confirmTnk = null, again = false }) {
    const confirm = confirmTotal ?? confirmTnk;
    const payer = await this.payer();
    const target = await this.#tipTarget({ exitKey, to }, payer);
    const memo = { platform: to === 'platform', ...(target.exitKey && { exitKey: target.exitKey }) };
    try {
      if (this.evm()) {
        const r = await this.ethTipper().send({ to: target.address, amount, confirmTotal: confirm, again, memo });
        return { tx: r.tx, confirmed: r.confirmed, token: r.token, amount: r.amount, to: target.address, recipient: target.label };
      }
      const r = await this.tipper(payer).send({ to: target.address, amount, confirmTnk: confirm, again, memo });
      return { tx: r.tx, confirmed: r.confirmed, token: 'TNK', amount: r.amountTnk, amountTnk: r.amountTnk, networkFeeTnk: r.feeTnk, to: target.address, recipient: target.label };
    } catch (error) { throw error instanceof AppError ? error : new AppError('tip_failed', error.message); }
  }

  /** Tips you sent on this network, newest first, with whether each confirmed. */
  async tips({ limit = 50, offset = 0 } = {}) {
    limit = Math.max(1, Math.min(MAX_PAGE, Number(limit) || 50));
    offset = Math.max(0, Number(offset) || 0);
    if (this.evm()) {
      const t = this.ethTipper();
      await t.refresh().catch(() => {});
      const { total, tips } = t.list({ offset, limit });
      return { total, tips: tips.map(x => ({ tx: x.tx, to: x.to, amount: x.amountText, token: x.token, status: x.status, confirmed: x.status === 'confirmed', platform: x.platform === true, exitKey: x.exitKey ?? null, recipient: x.platform ? 'TracVPN' : x.exitKey ? `the operator of exit ${x.exitKey.slice(0, 12)}…` : x.to, at: new Date(x.at).toISOString() })), maxTap: String(this.config().tips?.maxTap ?? TAP_TIP_DEFAULT_MAX) };
    }
    const wallet = await this.wallet();
    const t = this.tipper(wallet);
    await t.refresh().catch(() => {});
    const all = t.list({ limit: 1000 });
    const tips = all.slice(offset, offset + limit).map(x => ({ ...x, token: 'TNK', amount: x.amountTnk, confirmed: x.status === 'confirmed', recipient: x.platform ? 'TracVPN' : x.exitKey ? `the operator of exit ${x.exitKey.slice(0, 12)}…` : x.to, at: new Date(x.at).toISOString() }));
    return { total: all.length, tips, maxTnk: t.max ? String(this.config().tips?.maxTnk ?? TIP_DEFAULTS.maxTnk[this.config().network]) : null };
  }

  // ---- setup and status ----

  async init() {
    privateDir(this.home);
    const c = this.config();
    const { wallet, created } = await ensureWallet(c.network, this.home);
    const eth = ensureEthWallet(this.home);
    const device = this.deviceKey();
    const net = networkOf(c.network);
    return {
      created: created || eth.created, network: c.network, token: net.token.symbol, real: net.real,
      address: net.kind === 'evm' ? eth.wallet.address : wallet.address, ethAddress: eth.wallet.address, tracAddress: wallet.address,
      deviceKey: device.publicKey.toString('hex'), data: this.home,
      walletFile: join(this.home, 'wallet', 'keypair.json'), ethWalletFile: join(this.home, 'eth-wallet.json'), plansFile: join(this.home, 'plans.json'),
    };
  }

  async address() {
    const c = this.config();
    const wallet = await this.wallet();
    let eth = null;
    try { eth = this.ethWallet().address; } catch {}
    let deviceKey = null, exitKey = null;
    try { deviceKey = readKeyPair(this.deviceKeyFile()).publicKey.toString('hex'); } catch {}
    try { exitKey = readKeyPair(this.exitKeyFile()).publicKey.toString('hex'); } catch {}
    return { network: c.network, address: this.evm() ? eth : wallet.address, ethAddress: eth, tracAddress: wallet.address, deviceKey, exitKey };
  }

  async balance() {
    const net = this.network();
    const payer = await this.payer();
    const rail = this.rail(payer);
    const units_ = await rail.balance();
    const out = { network: net.id, token: net.token.symbol, address: payer.address, balance: tnk(units_), balanceUnits: units_.toString(), real: net.real };
    if (net.kind === 'evm') out.gasBalance = formatEth(await rail.gasBalance());
    else out.balanceTnk = out.balance;
    return out;
  }

  /** Chain readiness. Trac: reachable, native HTLC (MSB 0.3), epoch. Ethereum: an RPC answers. Never throws. */
  async rpcCheck(rpcUrl = this.config().rpcUrl) {
    try {
      if (this.evm()) {
        const rail = this.rail();
        const block = await rail.block();
        const cur = rail.rpc.current();
        return { ok: true, epoch: (block / BLOCKS_PER_EPOCH).toString(), block: block.toString(), host: cur.host, own: cur.own };
      }
      const rail = this.rail(null, rpcUrl);
      const epoch = await rail.currentEpoch();
      await rail.get('00'.repeat(32)); // a 0.3 node answers "not found"; an older one has no such route
      return { ok: true, epoch: epoch.toString() };
    } catch (err) { return { ok: false, error: err.message }; }
  }

  async status() {
    const c = this.config();
    const net = networkOf(c.network);
    const limit = tnk(this.limitFor(c.network));
    const out = {
      version: VERSION, network: c.network, networkInfo: networkView(net), token: net.token.symbol, real: net.real, data: this.home,
      rpcUrlSet: net.kind === 'evm' ? true : !!c.rpcUrl, exitEnabled: c.exit.enabled === true, limit, ...(net.kind === 'trac' && { limitTnk: limit }),
    };
    let payer = null;
    let entries = null;
    try {
      const wallet = await this.wallet();
      payer = await this.payer();
      out.address = payer.address;
      entries = this.#entries(this.store(wallet));
    } catch (err) { out.wallet = { ok: false, code: err.code ?? 'error', error: err.message }; }
    out.rpc = await this.rpcCheck();
    if (entries) out.plans = this.#summaries(entries, out.rpc.ok ? BigInt(out.rpc.epoch) : null);
    if (out.rpc.ok && payer) {
      try {
        const rail = this.rail(payer);
        out.balance = tnk(await rail.balance());
        if (net.kind === 'evm') out.gasBalance = formatEth(await rail.gasBalance());
      } catch {}
    }
    return out;
  }

  // This network's plans, newest first.
  #entries(store) {
    const network = this.config().network;
    return Object.entries(store.all()).filter(([, r]) => r.network === network && r.v === 2)
      .sort((a, b) => String(b[1].createdAt ?? '').localeCompare(String(a[1].createdAt ?? '')));
  }

  #summaries(entries, epoch) {
    return entries.slice(0, MAX_PAGE).map(([id, r]) => ({
      planId: id, plan: r.plan, exitKey: r.exitKey, tranches: r.tranches?.length ?? 0, of: r.n,
      withheld: (r.tranches ?? []).map(t => withheldPart(t, epoch)).filter(Boolean),
    }));
  }

  /** Checks a new user can act on, each { check, ok, detail, fix? }. */
  async doctor() {
    const checks = [];
    const add = (check, ok, detail, fix) => checks.push({ check, ok, detail, ...(fix && !ok && { fix }) });
    const [maj, min] = process.versions.node.split('.').map(Number);
    add('Node.js 22.13 or newer', maj > 22 || (maj === 22 && min >= 13), process.versions.node, 'Install Node.js 22.13+ (or 24).');
    try {
      privateDir(this.home);
      if (process.platform === 'win32') {
        // Others must not be on the folder's ACL: Everyone, Authenticated Users, Users (by SID; names are localized).
        const open = ['*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545'].some(sid => {
          try { return execFileSync('icacls', [this.home, '/findsid', sid], { encoding: 'utf8', windowsHide: true, timeout: 15_000 }).includes(this.home); } catch { return false; }
        });
        add('Data folder is private', !open, open ? `${this.home} can be read by other users` : this.home, `Run: icacls "${this.home}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`);
      } else add('Data folder is private', true, this.home);
    } catch (err) { add('Data folder is private', false, err.message); }
    const c = this.config();
    const net = networkOf(c.network);
    const sym = net.token.symbol;
    add('Network', true, `${net.label}${net.real ? ` (real ${sym})` : ` (test ${sym}, no value)`}`);
    let wallet = null, payer = null;
    try { wallet = await this.wallet(); add('Wallet opens', true, wallet.address); } catch (err) { add('Wallet opens', false, err.message, err.code === 'no_wallet' ? 'Run: tracvpn init' : 'Set TRACVPN_WALLET_PASSWORD_FILE to a file holding the password.'); }
    if (net.kind === 'evm') {
      try { payer = this.ethWallet(); add('Ethereum wallet opens', true, checksumAddress(payer.address)); } catch (err) { add('Ethereum wallet opens', false, err.message, err.code === 'no_wallet' ? 'Run: tracvpn init' : 'Set TRACVPN_WALLET_PASSWORD_FILE to a file holding the password.'); }
    } else payer = wallet;
    try { add('Wallet has a password', await walletNeedsPassword(this.home), 'without one, anyone who can read the wallet files can spend from them', 'Recommended: create the wallets with a password (TRACVPN_WALLET_PASSWORD_FILE before "tracvpn init").'); } catch {}
    // The chain matters only for paid plans: free exits need no RPC and no tokens, so these do not fail the doctor.
    const paidOnly = [];
    const addPaid = (check, ok, detail, fix) => { add(check + ' (paid plans only)', ok, detail, fix); paidOnly.push(checks.at(-1)); };
    const rpc = await this.rpcCheck();
    if (net.kind === 'evm') {
      addPaid('Ethereum RPC', rpc.ok, rpc.ok ? `${rpc.host}${rpc.own ? ' (your own)' : ' (free public RPC)'}, block ${rpc.block}` : rpc.error, 'Check your internet connection, or set your own Ethereum RPC (TRACVPN_ETH_RPC_URL, or: tracvpn config ethRpcUrl https://…).');
    } else {
      addPaid('Trac RPC with native HTLC (MSB 0.3)', rpc.ok, rpc.ok ? `epoch ${rpc.epoch}` : rpc.error, 'Point rpcUrl at a synced MSB 0.3 node: tracvpn config rpcUrl https://<your-node>  (see README "Get a Trac node"). Free exits work without it.');
    }
    if (payer && rpc.ok) {
      const rail = this.rail(payer);
      try {
        const bal = await rail.balance();
        addPaid(`Wallet has ${sym}`, bal > 0n, `${tnk(bal)} ${sym}`, `Send ${sym} on ${net.label} to ${net.kind === 'evm' ? checksumAddress(payer.address) : payer.address}${net.kind === 'trac' ? ' (see README "Get test TNK")' : ''}.`);
      } catch (err) { addPaid(`Wallet has ${sym}`, false, err.message); }
      if (net.kind === 'evm') {
        try {
          const [have, gq] = await Promise.all([rail.gasBalance(), rail.gasQuote({ approve: 1, locks: 1 })]);
          addPaid(`Wallet has ${net.gasToken} for network fees`, have >= gq.max, `${formatEth(have)} ${net.gasToken} (a day pass needs up to ${formatEth(gq.max)} now)`, `Send a little ${net.gasToken} on ${net.label} to ${checksumAddress(payer.address)}.`);
        } catch (err) { addPaid(`Wallet has ${net.gasToken} for network fees`, false, err.message); }
      }
    }
    const limit = this.limitFor(c.network);
    addPaid('Spending limit', limit > 0n, limit > 0n ? `${tnk(limit)} ${sym} per plan` : `0 ${sym}: buying is off`, `Raise it yourself when you want to buy: tracvpn config ${limitKey(c.network)} 25`);
    if (c.exit.enabled) {
      const priced = Object.keys(c.exit.prices).filter(p => Object.hasOwn(PLANS, p));
      const freeOn = c.exit.free === 'open' || c.exit.free === 'invite';
      add('Exit has a price or free access', priced.length > 0 || freeOn, [priced.join(', '), freeOn ? `free (${c.exit.free})` : ''].filter(Boolean).join(', ') || 'none', `tracvpn config exit.prices.day 5   or   tracvpn config exit.free open`);
      if (c.exit.free === 'invite') add('Free exit has invites', (c.exit.invites ?? []).length > 0, `${(c.exit.invites ?? []).length} device(s)`, 'tracvpn config exit.invites <device key>[,<device key>...]');
      if (priced.length && freeOn && !rpc.ok) add('Exit can sell plans', false, 'no chain RPC: the exit runs free access only', net.kind === 'evm' ? 'Check the Ethereum RPC.' : 'Set rpcUrl to sell plans too.');
      const payoutOk = !c.exit.payoutAddress || (net.kind === 'evm' ? isEvmAddress(c.exit.payoutAddress) : prefixOf(c.exit.payoutAddress) === tracConfig(c.network).addressPrefix);
      add('Exit payout address', payoutOk, c.exit.payoutAddress ?? 'the exit wallet (consider a separate payout address)', `tracvpn config exit.payoutAddress <address on ${net.label}>`);
      if (priced.length && net.kind === 'evm' && payer && rpc.ok) {
        try {
          const rail = this.rail(payer);
          const [have, gq] = await Promise.all([rail.gasBalance(), rail.gasQuote({ claims: 10 })]);
          add(`Exit wallet has ${net.gasToken} to activate plans`, have >= gq.max / 10n, `${formatEth(have)} ${net.gasToken} (one activation costs up to ${formatEth(gq.max / 10n)})`, `Send ${net.gasToken} to ${checksumAddress(payer.address)}: the exit pays the network fee of each activation (the ${sym} goes to the payout address).`);
        } catch {}
      }
    }
    return { ok: checks.every(x => x.ok || paidOnly.includes(x)), paidReady: paidOnly.every(x => x.ok), checks };
  }

  // ---- exits and quotes ----

  /** An exit's public terms, validated and cleaned. Uses a throwaway key, so the exit cannot link it to you. */
  async exitInfo(exitKey) {
    const key = this.exitKeyOf(exitKey);
    const net = this.network();
    const res = await this.withDht(dht => new Client({ dht, keyPair: DHT.keyPair(), exitKey: key, options: this.clientOptions }).info())
      .catch(err => { throw new AppError('unreachable', `The exit did not answer (${clean(err.message, 80)}). It may be offline, or the key may be wrong.`); });
    const [info] = await this.#withRecords([this.#checkInfo(key, res, net)], net);
    return info;
  }

  #checkInfo(exitKey, res, net) {
    if (res?.ok !== true) throw new AppError(typeof res?.code === 'string' ? clean(res.code, 32) : 'refused', `The exit refused: ${clean(res?.error) || 'no reason given'}`);
    const access = ['open', 'invite'].includes(res.free?.access) ? res.free.access : null;
    const free = access && {
      access, sessionMinutes: Number.isInteger(res.free.sessionMinutes) && res.free.sessionMinutes > 0 ? res.free.sessionMinutes : null,
      dailyGb: Number.isFinite(res.free.dailyBytes) && res.free.dailyBytes > 0 ? Math.round(res.free.dailyBytes / 1e7) / 100 : null,
      howTo: access === 'open' ? `Free for anyone: tracvpn connect --exit ${exitKey}` : `Free by invitation: give the operator your device key (tracvpn address), then: tracvpn connect --exit ${exitKey}`,
    };
    const label = typeof res.label === 'string' ? clean(res.label, 40) || null : null;
    const load = EXIT_LOADS.includes(res.load) ? res.load : 'unknown';
    const full = typeof res.full?.paid === 'boolean' || typeof res.full?.free === 'boolean'
      ? { paid: res.full.paid === true, free: res.full.free === true } : null;
    const features = ['session', 'trial', 'udp', 'udp-free'].filter(feature => Array.isArray(res.features) && res.features.includes(feature));
    const serviceTest = features.includes('trial');
    const sameNetwork = net.kind === 'evm'
      ? isEvmAddress(res.operator) && (res.network === undefined || res.network === net.net)
      : isAddress(res.operator, tracConfig(net.id).addressPrefix);
    if (!sameNetwork) {
      // An exit that sells on another network can still be used for free: show only its free terms.
      if (!free) throw new AppError('wrong_network', `This exit is not on ${net.label}, or sent a malformed operator address.`);
      const other = typeof res.network === 'string' ? clean(res.network, 16) : prefixOf(res.operator) ?? 'another network';
      return { exitKey, operator: null, label, prices: {}, paid: false, otherNetwork: other, fee: { bps: 0, recipient: null }, epoch: null, quotes: {}, free, load, full, features, serviceTest };
    }
    const prices = {};
    for (const p of Object.keys(PLANS)) if (typeof res.prices?.[p] === 'string' && AMOUNT.test(res.prices[p])) prices[p] = res.prices[p];
    const operator = net.kind === 'evm' ? res.operator.toLowerCase() : res.operator;
    return {
      exitKey, operator, label, prices, paid: Object.keys(prices).length > 0, token: net.token.symbol,
      fee: { bps: Number(res.fee?.bps) || 0, recipient: isAddress(res.fee?.recipient) ? res.fee.recipient : null },
      epoch: /^\d{1,19}$/.test(res.epoch ?? '') ? res.epoch : null, quotes: res.quotes ?? {}, free: free || null, load, full, features, serviceTest,
    };
  }

  /**
   * What buying `plan` from `exitKey` would cost and do, without paying. Every number the user approves is here:
   * `total` is the full amount of `token` that leaves the wallet now (on Ethereum, gas is paid in ETH on top: `gas`).
   */
  async quote({ exitKey, plan, devices = [] }) {
    if (!Object.hasOwn(PLANS, plan)) throw new AppError('bad_request', `Choose a plan: ${Object.keys(PLANS).join(' or ')}.`);
    const c = this.config();
    const payer = await this.payer();
    const info = await this.exitInfo(exitKey);
    return publicQuote(await this.#quoteFrom(info, { plan, devices, payer, network: c.network }));
  }

  async #quoteFrom(info, { plan, devices, payer, network }) {
    const net = networkOf(network);
    const evm = net.kind === 'evm';
    const sym = net.token.symbol;
    const testBeforePaying = this.config().plans.testBeforePaying !== false;
    if (!info.paid && info.otherNetwork) throw new AppError('wrong_network', `This exit sells plans on another network (${info.otherNetwork}), not on ${net.label}. It is free to use: tracvpn connect --exit ${info.exitKey}`);
    if (info.full?.paid) throw exitFull();
    let q;
    try { q = acceptQuote(info.quotes?.[plan], { plan, client: payer.address, network: evm ? net : null }); } catch (err) { throw new AppError('quote_rejected', err.message); }
    if (q.ca !== info.operator) throw new AppError('quote_rejected', 'The exit\'s quote pays a different address than it names as operator.');
    const extra = normalizeExtraDevices(devices);
    const rail = this.rail(payer);
    const [networkFee, epoch, balance] = await Promise.all([rail.networkFee(), rail.currentEpoch(), rail.balance()]);
    const priceText = tnk(q.priceUnits);
    const pq = priceQuote(plan, priceText, { networkFee, feeEnabled: !!q.fr, bps: BigInt(q.bps) });
    let gas = null;
    if (evm) {
      const [allowance, gasBalance] = await Promise.all([rail.allowance(), rail.gasBalance()]);
      const g = await rail.gasQuote({ approve: allowance >= pq.outlay ? 0 : 1, locks: q.n });
      const cap = units(String(this.config().limits.maxGasEth));
      gas = { token: net.gasToken, estimate: formatEth(g.estimate), max: formatEth(g.max), balance: formatEth(gasBalance), enough: gasBalance >= g.max, transactions: (allowance >= pq.outlay ? 0 : 1) + q.n, withinCap: g.max <= cap * BigInt((allowance >= pq.outlay ? 0 : 1) + q.n) };
    }
    const p = q.p;
    const nowMs = Date.now();
    const schedule = pq.tranches.map((t, k) => {
      const w = trancheWindow(epoch, p, k);
      return {
        k, amount: tnk(t.am), fee: tnk(t.fa), startsInEpochs: Number(w.start - epoch), startsAt: epochsFromNowText(Number(w.start - epoch)), startsAtMs: nowMs + Number(w.start - epoch) * EPOCH_SECONDS * 1000,
        refundableFromEpoch: w.refundEpoch.toString(), refundableAt: epochsFromNowText(Number(w.refundEpoch - epoch)), refundableAtMs: nowMs + Number(w.refundEpoch - epoch) * EPOCH_SECONDS * 1000,
      };
    });
    const cap = this.limitFor(network);
    const out = {
      exitKey: info.exitKey, operator: info.operator, network, networkInfo: networkView(net), real: net.real, plan, label: PLANS[plan].label,
      length: epochsToText(PLANS[plan].epochs), tranches: q.n, trancheLength: epochsToText(p), token: sym,
      price: priceText, platformFee: tnk(pq.fa), platformFeeRecipient: q.fr ?? null, networkFee: tnk(pq.networkFee),
      total: tnk(pq.outlay), balance: tnk(balance), enough: balance >= pq.outlay && (gas?.enough ?? true),
      ...(gas && { gas }),
      limit: tnk(cap), withinLimit: pq.outlay <= cap, currentEpoch: epoch.toString(),
      quoteExpiresEpoch: String(q.exp), endsAt: epochsFromNowText(PLANS[plan].epochs), endsAtMs: nowMs + PLANS[plan].epochs * EPOCH_SECONDS * 1000, schedule,
      devices: extra, load: info.load, full: info.full, serviceTest: info.serviceTest, testBeforePaying, _signed: q,
      terms: [
        'The plan starts when you fund its first lock.',
        q.n > 1
          ? `It is funded as ${q.n} escrow locks of ${epochsToText(p)}. A part the exit never activates is refundable to you.`
          : 'If the exit never activates the plan, you can refund it after about an hour.',
        testBeforePaying
          ? 'Before releasing each part, TracVPN checks that the exit carries HTTPS traffic. Buying requires an exit that supports the test.'
          : 'TracVPN tests service before releasing each part when possible. This setting allows paying older exits before they can carry the test.',
        'Once a part is activated it is not refundable, even if the exit later stops serving.',
        evm ? `Network fees are paid in ${net.gasToken} (about ${gas.estimate} ${net.gasToken} now) and are never returned.` : `The network fee (${tnk(networkFee)} TNK per lock) is never returned.`,
      ],
    };
    if (!evm) Object.assign(out, { priceTnk: out.price, platformFeeTnk: out.platformFee, networkFeeTnk: out.networkFee, totalTnk: out.total, balanceTnk: out.balance, limitTnk: out.limit });
    return out;
  }

  // ---- buying ----

  /**
   * Buy a plan. Without confirmTotal it only returns the quote. With confirmTotal it pays, provided the total still
   * equals confirmTotal, is within maxTotal (if given) and the configured limit, and the balance covers it.
   * onProgress({ step, k?, lockId?, tx? }) reports each stage. Returns { paid, planId, activated, ... }.
   */
  async buy({ exitKey, plan, maxTotal = null, confirmTotal = null, devices = [], onProgress = () => {} }) {
    if (!Object.hasOwn(PLANS, plan)) throw new AppError('bad_request', `Choose a plan: ${Object.keys(PLANS).join(' or ')}.`);
    const c = this.config();
    const net = networkOf(c.network);
    const evm = net.kind === 'evm';
    const sym = net.token.symbol;
    if (maxTotal !== null && !AMOUNT.test(String(maxTotal))) throw new AppError('bad_request', `--max-total is a ${sym} amount like 2.5.`);
    if (confirmTotal !== null && !AMOUNT.test(String(confirmTotal))) throw new AppError('bad_request', `confirmTotal is a ${sym} amount like 2.5.`);
    const wallet = await this.wallet();
    const payer = await this.payer();
    const key = this.exitKeyOf(exitKey);
    const store = this.store(wallet);

    // An earlier purchase that may or may not have reached the chain: resolve it before paying again.
    const unfinished = Object.entries(store.all()).filter(([, r]) => r.network === c.network && r.exitKey === key && r.plan === plan && r.tranches?.some(t => t.state === 'locking'));
    if (unfinished.length) {
      throw new AppError('unfinished', `You have an unfinished ${plan} purchase from this exit (${unfinished[0][0]}). Check it first with: tracvpn plans --recover`, { planId: unfinished[0][0] });
    }

    onProgress({ step: 'quote' });
    const info = await this.exitInfo(key);
    this.#checkPurchaseExit(info);
    const q = await this.#quoteFrom(info, { plan, devices, payer, network: c.network });
    const total = units(q.total);
    const problems = [];
    if (maxTotal !== null && total > units(String(maxTotal))) problems.push(`The total is ${q.total} ${sym}, above your --max-total ${maxTotal}.`);
    if (!q.withinLimit) problems.push(`The total is ${q.total} ${sym}, above your limit of ${q.limit} ${sym} (${limitKey(c.network)}; only you can raise it).`);
    if (units(q.balance) < total) problems.push(`Not enough ${sym}: the plan needs ${q.total} and the wallet has ${q.balance}.`);
    if (evm && !q.gas.enough) problems.push(`Not enough ${q.gas.token} for network fees: up to ${q.gas.max} ${q.gas.token} may be needed and the wallet has ${q.gas.balance}.`);
    if (confirmTotal === null) return { paid: false, quote: publicQuote(q), problems };
    if (units(String(confirmTotal)) !== total) throw new AppError('changed', `The total is now ${q.total} ${sym}, not the ${confirmTotal} you approved. Nothing was paid. Check the new quote.`, { quote: publicQuote(q) });
    if (problems.length) throw new AppError(q.enough ? 'over_limit' : 'insufficient', problems.join(' ') + ' Nothing was paid.', { quote: publicQuote(q) });

    const deviceKey = newKeyPairHex(); // a fresh key for this plan, so plans cannot be linked through device keys
    const built = buildPlanLocks({ quote: q._signed, client: payer.address, devices: [deviceKey.publicKey, ...q.devices], currentEpoch: BigInt(q.currentEpoch), network: evm ? net : null });
    const rail = this.rail(payer);
    const base = {
      v: 2, network: c.network, exitKey: key, operator: info.operator, exitLabel: info.label ?? null, plan, start: built.start.toString(), p: q._signed.p, n: q._signed.n,
      salt: built.salt, devices: built.devices, deviceKey, quote: storedQuote(q._signed), tranches: [], createdAt: new Date().toISOString(),
    };

    let approved = false;
    if (evm) {
      // Avoid paying for an approval if the exit filled during the quote and wallet checks.
      this.#checkPurchaseExit(await this.exitInfo(key));
      // One approval for the whole plan: the escrow may then take exactly the plan's TAP, lock by lock.
      onProgress({ step: 'approve' });
      try {
        ({ approved } = await rail.approveIfNeeded(total, { onBroadcast: tx => onProgress({ step: 'approve_sent', tx }) }));
      } catch (err) {
        throw new AppError('lock_failed', `The escrow could not be allowed to take ${sym}: ${err.message} Nothing was locked.`);
      }
    }

    let planId = null;
    const setTranche = (k, patch) => store.update(all => {
      const r = all[planId];
      const i = r.tranches.findIndex(t => t.k === k);
      if (i === -1) r.tranches.push({ k, ...patch }); else Object.assign(r.tranches[i], patch);
    });

    // Tranche 0 first: lock, confirm, activate, so the user is online as soon as possible.
    const t0 = built.tranches[0];
    const md0 = evm ? t0.lock.metadata.toString('hex') : undefined;
    let lock0;
    this.#checkPurchaseExit(await this.exitInfo(key), approved);
    try {
      onProgress({ step: 'lock', k: 0 });
      lock0 = await rail.lock(t0.lock, {
        onPrepared: ref => {
          // Saved before broadcast; only once it is saved can the payment have left (so planId marks "maybe sent").
          // Trac: the lock ID is known now. Ethereum: only the signed transaction is; the lock ID comes when mined.
          const first = evm
            ? { k: 0, lockId: null, tx: ref.tx, raw: ref.raw, nonce: ref.nonce, md: md0, secret: t0.secret, revealed: false, refundEpoch: t0.lock.refundEpoch.toString(), state: 'locking' }
            : { k: 0, lockId: ref, secret: t0.secret, revealed: false, refundEpoch: t0.lock.refundEpoch.toString(), state: 'locking' };
          const id = evm ? ref.tx.slice(2) : ref;
          store.put(id, { ...base, tranches: [first] });
          planId = id;
          onProgress({ step: 'signed', k: 0, ...(evm ? { tx: ref.tx } : { lockId: ref }) });
        },
        onBroadcast: ref => onProgress({ step: 'broadcast', k: 0, ...(evm ? { tx: ref } : { lockId: ref }) }),
      });
    } catch (err) {
      if (!planId) throw new AppError('lock_failed', `The payment was not sent: ${err.message} Nothing was paid.`);
      if (err.code === 'reverted') {
        store.update(all => { delete all[planId]; });
        throw new AppError('lock_failed', `${err.message} Nothing was locked.`);
      }
      throw new AppError('unconfirmed', `The payment may or may not have reached the chain: ${err.message} Do not pay again. Check with: tracvpn plans --recover`, { planId });
    }
    setTranche(0, { state: 'locked', lockId: lock0.lockId, raw: undefined });
    onProgress({ step: 'confirmed', k: 0, lockId: lock0.lockId, ...(lock0.tx && { tx: lock0.tx }) });

    onProgress({ step: 'activate', k: 0 });
    const act = await this.#activate(store, planId, 0).catch(err => ({ ok: false, code: 'unreachable', error: err.message }));
    if (act.ok) onProgress({ step: 'activated', k: 0 });

    const later = [];
    const stopped = act.code === 'full' || !!act.withheld;
    if (!stopped) {
      for (const t of built.tranches.slice(1)) {
        const r = await this.#lockTranche({ store, rail, planId, t, evm, onProgress });
        later.push(r);
        if (!r.ok) break;
      }
    }
    const all = later.length === built.tranches.length - 1 && later.every(r => r.ok);
    const activation = act.ok ? { cutoffEpoch: act.cutoffEpoch, endsAt: epochsFromNowText(Number(BigInt(act.cutoffEpoch) - BigInt(q.currentEpoch))) }
      : { code: clean(act.code, 32), error: clean(act.error), ...(act.refundableFromEpoch && { refundableFromEpoch: act.refundableFromEpoch }), ...(act.withheld && { withheld: act.withheld }) };
    return {
      paid: true, planId, plan, exitKey: key, token: sym, total: q.total, ...(!evm && { totalTnk: q.total }), quote: publicQuote(q),
      activated: act.ok === true, activation, ...(stopped && { lockedAmount: q.schedule[0].amount, refundableFromEpoch: act.refundableFromEpoch }),
      complete: all, missingTranches: all ? [] : built.tranches.slice(1 + later.filter(r => r.ok).length).map(t => t.k),
    };
  }

  #checkPurchaseExit(info, approved = false) {
    if (info.full?.paid) throw exitFull(approved);
    if (info.paid && !info.serviceTest && this.config().plans.testBeforePaying !== false) throw noServiceTest(approved);
  }

  async #lockTranche({ store, rail, planId, t, evm, onProgress }) {
    let ref = null;
    const update = patch => store.update(all => {
      const r = all[planId];
      const i = r.tranches.findIndex(x => x.k === t.k);
      if (i === -1) r.tranches.push({ k: t.k, ...patch }); else Object.assign(r.tranches[i], patch);
    });
    try {
      onProgress({ step: 'lock', k: t.k });
      const res = await rail.lock(t.lock, {
        onPrepared: r => {
          ref = r;
          update(evm
            ? { lockId: null, tx: r.tx, raw: r.raw, nonce: r.nonce, md: t.lock.metadata.toString('hex'), secret: t.secret, revealed: false, refundEpoch: t.lock.refundEpoch.toString(), state: 'locking' }
            : { lockId: r, secret: t.secret, revealed: false, refundEpoch: t.lock.refundEpoch.toString(), state: 'locking' });
        },
        onBroadcast: r => onProgress({ step: 'broadcast', k: t.k, ...(evm ? { tx: r } : { lockId: r }) }),
      });
      update({ state: 'locked', lockId: res.lockId, raw: undefined });
      onProgress({ step: 'confirmed', k: t.k, lockId: res.lockId, ...(res.tx && { tx: res.tx }) });
      return { ok: true, k: t.k, lockId: res.lockId };
    } catch (err) {
      if (evm && ref && err.code === 'reverted') store.update(all => { all[planId].tranches = all[planId].tranches.filter(x => x.k !== t.k); });
      return { ok: false, k: t.k, lockId: evm ? null : ref, error: err.message };
    }
  }

  /** Lock any tranche a purchase did not finish (same signed terms). */
  // The parts of a plan that were never locked (a purchase stopped after its first part, e.g. a failed service test
  // that a later retry passed). Locking them is only offered once the first part is active.
  async #completion(planId) {
    const wallet = await this.wallet();
    const payer = await this.payer();
    const store = this.store(wallet);
    const r = store.get(planId);
    if (!r || r.v !== 2) throw new AppError('not_found', 'That is not one of your plans.');
    if (r.network !== this.config().network) throw new AppError('wrong_network', `That plan is on ${r.network}; switch the network first.`);
    const net = networkOf(r.network);
    const evm = net.kind === 'evm';
    const have = new Set(r.tranches.map(t => t.k));
    if (r.tranches.some(t => t.state === 'locking')) throw new AppError('unfinished', 'Resolve the unfinished payment first: tracvpn plans --recover');
    const secrets = Object.fromEntries(r.tranches.map(t => [t.k, t.secret]));
    const built = buildPlanLocks({ quote: r.quote, client: payer.address, devices: r.devices, currentEpoch: BigInt(r.start), salt: r.salt, secrets, network: evm ? net : null });
    const rail = this.rail(payer);
    const now = await rail.currentEpoch();
    const missing = built.tranches.filter(t => !have.has(t.k));
    const todo = missing.filter(t => t.lock.refundEpoch > now + 1n);
    const first = r.tranches.find(t => t.k === 0) ?? {};
    let blocked = null;
    if (todo.length && withheldPart(first, now)) blocked = new AppError('service_test_failed', 'Activate the first part after a successful service test before locking later parts.');
    else if (todo.length && first.state !== 'active') blocked = new AppError('not_active', 'The first part is not active yet. Connect to the plan first; the remaining parts can be paid once it is active.');
    return { r, net, evm, rail, now, missing, todo, blocked };
  }

  /** What locking a plan's missing parts costs. Moves nothing. */
  async completeQuote(planId) {
    const { r, net, evm, rail, now, missing, todo, blocked } = await this.#completion(planId);
    const networkFee = evm ? 0n : await rail.networkFee();
    const sum = todo.reduce((s, t) => s + t.lock.amount + (t.lock.fee ?? 0n), 0n);
    const total = sum + networkFee * BigInt(todo.length);
    let gas = null;
    if (evm && todo.length) {
      const [allowance, gasBalance] = await Promise.all([rail.allowance(), rail.gasBalance()]);
      const approve = allowance >= sum ? 0 : 1;
      const g = await rail.gasQuote({ approve, locks: todo.length });
      gas = { token: net.gasToken, estimate: formatEth(g.estimate), max: formatEth(g.max), balance: formatEth(gasBalance), enough: gasBalance >= g.max, transactions: approve + todo.length };
    }
    const nowMs = Date.now();
    const p = BigInt(r.p);
    return {
      planId, exitKey: r.exitKey, exitLabel: r.exitLabel ?? null, plan: r.plan, token: net.token.symbol, total: tnk(total),
      ...(!evm && { networkFee: tnk(networkFee * BigInt(todo.length)) }), gas,
      parts: todo.map(t => {
        const w = trancheWindow(BigInt(r.start), p, t.k);
        return { k: t.k, amount: tnk(t.lock.amount + (t.lock.fee ?? 0n)), startsAt: epochsFromNowText(Number(w.start - now)), startsAtMs: nowMs + Number(w.start - now) * EPOCH_SECONDS * 1000 };
      }),
      tooLate: missing.filter(t => !todo.includes(t)).map(t => t.k),
      canComplete: todo.length > 0 && !blocked, ...(blocked && { reason: blocked.message, code: blocked.code }),
    };
  }

  async completePlan(planId, { onProgress = () => {}, confirmTotal = null } = {}) {
    const { r, net, evm, rail, now, todo, blocked } = await this.#completion(planId);
    const store = this.store(await this.wallet());
    const results = [];
    if (blocked) throw blocked;
    if (confirmTotal !== null) {
      const q = await this.completeQuote(planId);
      if (units(String(confirmTotal)) !== units(q.total)) throw new AppError('changed', `The remaining parts cost ${q.total} ${q.token}, not ${confirmTotal}.`, { quote: q });
    }
    if (evm && todo.length) {
      const sum = todo.reduce((s, t) => s + t.lock.amount, 0n);
      try { await rail.approveIfNeeded(sum, { onBroadcast: tx => onProgress({ step: 'approve_sent', tx }) }); } catch (err) { return { planId, results: [{ ok: false, k: todo[0].k, error: err.message }] }; }
    }
    for (const t of todo) {
      if (t.lock.refundEpoch <= now + 1n) { results.push({ ok: false, k: t.k, error: 'too late for this part' }); continue; }
      const res = await this.#lockTranche({ store, rail, planId, t, evm, onProgress });
      results.push(res);
      if (!res.ok) break;
    }
    return { planId, results };
  }

  async #activate(store, planId, k) {
    const r = store.get(planId);
    const t = r.tranches.find(x => x.k === k);
    const update = change => store.update(all => change(all[planId].tranches.find(x => x.k === k)));
    const rail = this.rail();
    const res = await this.withDht(dht => {
      const client = new Client({ dht, keyPair: this.#planKey(r), exitKey: r.exitKey, options: this.clientOptions });
      return client.subscribe({ lockId: t.lockId, secret: t.secret, devices: r.devices, salt: r.salt, ...(t.md && { md: t.md }) }, {
        beforeReveal: async () => {
          if (await rail.currentEpoch() + BigInt(MIN_CLAIM_MARGIN_EPOCHS) > BigInt(t.refundEpoch)) {
            return { ok: false, code: 'rejected', error: 'Too little time left to claim this part.' };
          }
          update(x => { x.revealed = true; delete x.withheld; });
          return null;
        },
      });
    });
    if (res?.ok === true) {
      update(x => { x.state = 'active'; delete x.withheld; });
      return { ok: true, cutoffEpoch: /^\d{1,19}$/.test(res.cutoffEpoch ?? '') ? res.cutoffEpoch : '0' };
    }
    if (res?.withheld === true) {
      update(x => { if (!x.revealed && x.state === 'locked') x.withheld = res.code; });
      const current = store.get(planId).tranches.find(x => x.k === k);
      const withheld = withheldPart(current, await rail.currentEpoch().catch(() => null));
      if (withheld) return {
        ok: false, code: res.code, withheld, refundableFromEpoch: withheld.refundableFromEpoch,
        error: `${withheldReason} Nothing was paid to the exit. Refund this lock from epoch ${withheld.refundableFromEpoch}${withheld.refundableAt ? ` (about ${withheld.refundableAt})` : ''}.`,
      };
    }
    if (res?.code === 'full') {
      return { ok: false, code: 'full', refundableFromEpoch: t.refundEpoch,
        error: `The exit filled before activation. You can refund this lock with "tracvpn refund" from epoch ${t.refundEpoch} if it stays unactivated.` };
    }
    return { ok: false, code: res?.code, error: res?.error };
  }

  #planKey(r) {
    return r.deviceKey ? keyPairFromHex(r.deviceKey) : this.deviceKey();
  }

  planKeyFor(record) { return this.#planKey(record); }

  // ---- plans ----

  /**
   * Your plans on this network with their state on chain, newest first, a page at a time ({ offset, limit }; at
   * most 200). `total` counts them all. A plan that ended is not read from chain again, except for parts that were
   * never activated (they may be refundable).
   */
  async plans({ offset = 0, limit = 50, ids = null } = {}) {
    const c = this.config();
    const net = networkOf(c.network);
    const wallet = await this.wallet();
    const rail = this.rail();
    let entries = this.#entries(this.store(wallet));
    if (ids) entries = entries.filter(([id]) => ids.includes(id));
    const total = entries.length;
    limit = Math.max(1, Math.min(MAX_PAGE, Number(limit) || 50));
    offset = Math.max(0, Number(offset) || 0);
    let now = null;
    try { now = await rail.currentEpoch(); } catch {}
    const nowMs = Date.now();
    const out = [];
    for (const [planId, r] of entries.slice(offset, offset + limit)) {
      const tranches = [];
      const end = trancheWindow(r.start, r.p, r.n - 1).cutoff;
      for (const t of r.tranches) {
        const w = trancheWindow(r.start, r.p, t.k);
        let chain = 'unknown';
        const settled = t.state === 'refunded' || (t.state === 'active' && now !== null && now >= w.cutoff);
        if (settled) chain = t.state === 'refunded' ? 'REFUNDED' : 'CLAIMED';
        else if (t.lockId) {
          try {
            const e = await rail.get(t.lockId);
            chain = e ? e.status : 'not_found';
          } catch { chain = 'unknown'; }
        } else if (t.tx) chain = 'not_found';
        const withheld = chain === 'PENDING' || chain === 'unknown' ? withheldPart(t, now, nowMs) : null;
        tranches.push({ k: t.k, lockId: t.lockId ?? null, tx: t.tx ?? null, local: t.state, chain, ...describeTranche(chain, w, now), ...(withheld && { withheld }) });
      }
      const current = now === null ? null : tranches.find(t => t.chain === 'CLAIMED' && BigInt(t.cutoffEpoch) > now);
      const refundable = tranches.filter(t => t.state === 'refundable').length;
      const share = k => { try { return r.quote ? trancheShare(BigInt(r.quote.price), r.n, k) : 0n; } catch { return 0n; } };
      const refundableAmount = tranches.filter(t => t.state === 'refundable').reduce((sum, t) => sum + share(t.k), 0n);
      const startMs = Date.parse(r.createdAt) || nowMs;
      out.push({
        planId, plan: r.plan, label: PLANS[r.plan]?.label ?? r.plan, exitKey: r.exitKey, exitLabel: r.exitLabel ?? null, operator: r.operator,
        shared: !r.deviceKey && !r.tranches.some(t => t.secret), tranchesBought: r.tranches.length, tranches: r.n,
        state: now === null ? 'unknown' : now >= end ? 'ended' : current ? 'active' : tranches.some(t => t.state === 'activatable') ? 'ready' : 'inactive',
        refundableParts: refundable, refundable: tnk(refundableAmount), startedMs: startMs,
        withheld: tranches.flatMap(t => t.withheld ? [t.withheld] : []),
        ...(now !== null && {
          leftEpochs: now < end ? Number(end - now) : 0, left: now < end ? epochsToText(end - now) : '0 m', endsAt: now < end ? epochsFromNowText(Number(end - now)) : null,
          endsAtMs: nowMs + (now < end ? Number(end - now) : 0) * EPOCH_SECONDS * 1000,
        }),
        detail: tranches,
      });
    }
    return { network: c.network, networkInfo: networkView(net), epoch: now?.toString() ?? null, total, offset, plans: out };
  }

  /**
   * The plan to connect with. A given plan ID (or any of its lock IDs) is used as is. Otherwise: the plan in force,
   * else one that can be activated now; if several qualify the caller must choose, and nothing is guessed.
   */
  async selectPlan(planId = null) {
    if (planId) {
      const id = String(planId).toLowerCase().replace(/^0x/, '');
      const wallet = await this.wallet();
      const found = this.#entries(this.store(wallet)).find(([pid, r]) => pid === id || r.tranches.some(t => t.lockId === id || t.tx === '0x' + id));
      if (!found) throw new AppError('not_found', 'That is not one of your plans on this network. See: tracvpn plans');
      return (await this.plans({ ids: [found[0]] })).plans[0];
    }
    // Only plans that have not ended can be used: look at those (newest first), not at the whole history.
    const wallet = await this.wallet();
    let now = null;
    try { now = await this.rail().currentEpoch(); } catch {}
    if (now === null) throw new AppError('rpc', 'Cannot read the chain to pick a plan. Check: tracvpn doctor');
    const live = this.#entries(this.store(wallet)).filter(([, r]) => now < trancheWindow(r.start, r.p, r.n - 1).cutoff).slice(0, MAX_PAGE).map(([id]) => id);
    const { plans } = live.length ? await this.plans({ ids: live, limit: MAX_PAGE }) : { plans: [] };
    const active = plans.filter(p => p.state === 'active');
    const ready = plans.filter(p => p.state === 'ready');
    const pool = active.length ? active : ready;
    if (pool.length === 0) {
      throw new AppError('no_plan', this.#entries(this.store(wallet)).length
        ? 'None of your plans can be used now (see: tracvpn plans). Buy one with: tracvpn buy <exit> --plan day'
        : 'You have no plan. Buy one with: tracvpn buy <exit> --plan day, or use a free exit: tracvpn connect --exit <exit>');
    }
    if (pool.length > 1) {
      throw new AppError('ambiguous', `Several plans can be used; choose one with --plan-id: ${pool.map(p => `${p.planId} (${p.plan}, ${p.state})`).join(', ')}`, { choices: pool.map(p => p.planId) });
    }
    return pool[0];
  }

  /**
   * Check plans whose payment was interrupted ('locking'): mark what reached the chain as locked, and drop what never
   * did once it can no longer be sent (Trac: the chain refuses stale payloads; Ethereum: the nonce was used by another
   * transaction). On Ethereum a signed lock that is nowhere to be seen is sent again (it can only ever land once).
   */
  async recover() {
    const wallet = await this.wallet();
    const payer = await this.payer();
    const store = this.store(wallet);
    const rail = this.rail(payer);
    const network = this.config().network;
    const evm = this.evm();
    const report = [];
    const drop = (planId, k) => store.update(all => {
      const x = all[planId];
      x.tranches = x.tranches.filter(y => y.k !== k);
      if (x.tranches.length === 0) delete all[planId];
    });
    for (const [planId, r] of Object.entries(store.all())) {
      if (r.v !== 2 || (evm && r.network !== network)) continue;
      for (const t of r.tranches.filter(x => x.state === 'locking')) {
        if (evm) {
          let s;
          try { s = await rail.txState(t.tx, { nonce: t.nonce ?? null, from: payer.address }); } catch (err) { report.push({ planId, k: t.k, result: 'unknown', error: err.message }); continue; }
          if (s.state === 'mined') {
            const lockId = rail.lockIdFromReceipt(s.receipt);
            store.update(all => { const y = all[planId].tranches.find(z => z.k === t.k); y.state = 'locked'; y.lockId = lockId; delete y.raw; });
            report.push({ planId, k: t.k, result: 'on_chain', status: 'PENDING', lockId, tx: t.tx });
          } else if (s.state === 'reverted' || s.state === 'dropped') {
            drop(planId, t.k);
            report.push({ planId, k: t.k, result: 'cleared', note: s.state === 'reverted' ? 'The lock failed on chain; nothing was locked (only the network fee was spent).' : 'It was never mined; nothing was locked.', tx: t.tx });
          } else if (s.state === 'pending') {
            report.push({ planId, k: t.k, result: 'pending', note: 'Sent and waiting to be mined. Check again in a few minutes.', tx: t.tx });
          } else {
            try { if (t.raw) await rail.broadcast(t.raw, t.tx); } catch {}
            report.push({ planId, k: t.k, result: 'resent', note: 'Not seen on the network: sent again (it can only land once). Check again in a few minutes.', tx: t.tx });
          }
          continue;
        }
        let e;
        try { e = await rail.get(t.lockId); } catch (err) { report.push({ planId, k: t.k, result: 'unknown', error: err.message }); continue; }
        if (e) {
          store.update(all => { all[planId].tranches.find(x => x.k === t.k).state = e.status === 'REFUNDED' ? 'refunded' : 'locked'; });
          report.push({ planId, k: t.k, result: 'on_chain', status: e.status });
        } else {
          report.push({ planId, k: t.k, result: 'not_found', note: 'Not on chain. If this stays so for a few minutes, the payment was never made; run --recover again later to clear it.' });
          if (Date.now() - Date.parse(r.createdAt) > 30 * 60_000) {
            drop(planId, t.k);
            report[report.length - 1].result = 'cleared';
          }
        }
      }
    }
    return { report };
  }

  /** A token another of your devices can import to join a plan it was bought for (tracvpn buy --device <key>). */
  async sharePlan(planId) {
    const wallet = await this.wallet();
    const r = this.store(wallet).get(planId);
    if (!r || r.v !== 2) throw new AppError('not_found', 'That is not one of your plans.');
    const token = { v: 1, network: r.network, exitKey: r.exitKey, operator: r.operator, plan: r.plan, start: r.start, p: r.p, n: r.n, salt: r.salt, devices: r.devices, locks: r.tranches.filter(t => t.lockId).map(t => (t.md ? [t.k, t.lockId, t.md] : [t.k, t.lockId])) };
    return { planId, token: Buffer.from(JSON.stringify(token)).toString('base64url'), devices: r.devices };
  }

  /** Import a plan shared from another device. This device's key must be on the plan. */
  async addSharedPlan(tokenText) {
    let t;
    try { t = JSON.parse(Buffer.from(String(tokenText), 'base64url').toString('utf8')); } catch { throw new AppError('bad_request', 'That is not a TracVPN plan token.'); }
    const c = this.config();
    if (t?.v !== 1 || t.network !== c.network || !HEX32.test(t.exitKey ?? '') || !Object.hasOwn(PLANS, t.plan) || !/^\d{1,19}$/.test(t.start ?? '') || !Number.isInteger(t.p) || !Number.isInteger(t.n) || !HEX32.test(t.salt ?? '') || !Array.isArray(t.locks)) {
      throw new AppError('bad_request', `That token is malformed or for another network (this machine is on ${c.network}).`);
    }
    const devices = normalizeDevices(t.devices);
    const me = this.deviceKey().publicKey.toString('hex');
    if (!devices.includes(me)) throw new AppError('not_on_plan', `This device (${me}) is not on that plan. Buy with --device ${me} on the other machine.`);
    const locks = t.locks.filter(([k, id, md]) => Number.isInteger(k) && HEX32.test(id) && (md === undefined || /^([0-9a-f]{2}){1,1024}$/.test(md)));
    if (!locks.length) throw new AppError('bad_request', 'The token names no locks.');
    if (this.evm() && locks.some(l => l[2] === undefined)) throw new AppError('bad_request', 'The token is missing plan records (share it again from an updated TracVPN).');
    const wallet = await this.wallet();
    const planId = locks.find(([k]) => k === 0)?.[1] ?? locks[0][1];
    const operator = this.evm() ? (isEvmAddress(t.operator) ? t.operator.toLowerCase() : null) : (isAddress(t.operator) ? t.operator : null);
    this.store(wallet).put(planId, {
      v: 2, network: t.network, exitKey: t.exitKey, operator, plan: t.plan, start: t.start, p: t.p, n: t.n,
      salt: t.salt, devices, deviceKey: null, quote: null, tranches: locks.map(([k, lockId, md]) => ({ k, lockId, secret: null, state: 'shared', ...(md && { md }) })), createdAt: new Date().toISOString(),
    });
    return { planId, plan: t.plan, exitKey: t.exitKey };
  }

  // ---- exit ----

  /**
   * Start this machine's exit from its settings. The wallet only submits claims; earnings go to exit.payoutAddress
   * when set, so a compromised exit machine cannot spend them. On Trac claims are free; on Ethereum the exit wallet
   * pays each claim's gas in ETH (the TAP goes to the payout address).
   */
  async startExit({ log = () => {}, force = false } = {}) {
    const c = this.config();
    const net = networkOf(c.network);
    const evm = net.kind === 'evm';
    if (c.exit.enabled !== true && !force) { // force: the person turned on AgentHub's "Run an exit" switch
      throw new AppError('exit_off', 'Running an exit sends other people\'s traffic out from this machine\'s internet connection, and it can be attributed to you. '
        + 'Only do this where you are allowed to (your ISP, host and local law). To turn it on: tracvpn config exit.enabled true');
    }
    let prices = Object.fromEntries(Object.entries(c.exit.prices).filter(([p]) => Object.hasOwn(PLANS, p)));
    const freeAccess = ['open', 'invite'].includes(c.exit.free) ? c.exit.free : 'off';
    if (Object.keys(prices).length === 0 && freeAccess === 'off') {
      throw new AppError('no_price', `Set a price (tracvpn config exit.prices.day 5) or offer free access (tracvpn config exit.free invite, then add device keys to exit.invites).`);
    }
    const wallet = evm ? this.ethWallet() : await this.wallet();
    const payout = c.exit.payoutAddress ?? wallet.address;
    if (evm ? !isEvmAddress(payout) : !isAddress(payout, tracConfig(c.network).addressPrefix)) throw new AppError('bad_config', `exit.payoutAddress is not a ${net.label} address.`);
    let rail = null, checkRail = null, paidOff = null;
    if (Object.keys(prices).length) {
      rail = this.rail(wallet, c.rpcUrl, { confirmTimeoutMs: 150_000 });
      checkRail = !evm && c.checkRpcUrl ? this.rail(null, c.checkRpcUrl) : null;
      try {
        await rail.currentEpoch();
        if (checkRail) await checkRail.currentEpoch();
        if (evm) {
          const [have, gq] = await Promise.all([rail.gasBalance(), rail.gasQuote({ claims: 1 })]);
          if (have < gq.max) throw new Error(`the exit wallet ${checksumAddress(wallet.address)} has ${formatEth(have)} ${net.gasToken}; each activation needs up to ${formatEth(gq.max)} for its network fee`);
        }
      } catch (err) {
        if (freeAccess === 'off') throw new AppError('rpc', `The exit cannot serve plans on ${net.label}: ${err.message}`);
        // Free access needs no chain: run free only, and say why plans are off.
        paidOff = `paid plans off: ${clean(err.message, 160)}`;
        log(paidOff);
        rail = null; checkRail = null; prices = {};
      }
    }
    const keyPair = loadOrCreateKeyPair(this.exitKeyFile());
    const dht = this.makeDht();
    const exit = new Exit({
      dht, keyPair, rail, checkRail, operator: evm ? payout.toLowerCase() : payout, prices, quoteKeys: c.exit.quoteKeys ?? [], network: net,
      policy: new ExitPolicy({ ipv6: c.exit.ipv6 === true }), ledgerFile: join(this.home, 'exit-ledger.json'),
      options: { maxBytesPerPlanPerDay: c.exit.dailyGbCap ? Math.round(c.exit.dailyGbCap * 1e9) : 0, shareLocalAddress: c.exit.lanClients === true,
        maxPaidDevices: c.exit.maxPaidDevices, capacityMbps: c.exit.capacityMbps },
      free: { access: freeAccess, invites: c.exit.invites ?? [], maxDevices: Number(c.exit.freeMaxDevices) || 50,
        maxBytesPerDevicePerDay: c.exit.freeDailyGbCap === 0 ? 0 : Math.round((Number(c.exit.freeDailyGbCap) || 1) * 1e9) },
      listed: c.exit.listed === true, label: c.exit.label ?? null, udp: c.exit.udp ?? 'paid', log,
    });
    try { await exit.start(); } catch (err) { await dht.destroy({ force: true }).catch(() => {}); throw err; }
    return { exit, dht, exitKey: keyPair.publicKey.toString('hex'), payout, claimer: wallet.address, prices, network: c.network, token: net.token.symbol, ipv6: c.exit.ipv6 === true,
      free: freeAccess, invites: (c.exit.invites ?? []).length, listed: c.exit.listed === true, ...(paidOff && { paidOff }) };
  }

  // ---- blind relay ----

  relayKeyFile() { return join(this.home, 'relay-key.json'); }

  /** Run a blind relay on this machine (it forwards encrypted connections it cannot read). */
  async startRelay({ log = () => {} } = {}) {
    const c = this.config();
    const keyPair = loadOrCreateKeyPair(this.relayKeyFile());
    const dht = this.makeDht({ port: c.relay.port ?? null });
    const relay = new Relay({ dht, keyPair, listed: c.relay.listed === true, options: { maxSessions: Number(c.relay.maxSessions) || 512 }, log });
    try { await relay.start(); } catch (err) { await dht.destroy({ force: true }).catch(() => {}); throw err; }
    return { relay, dht, relayKey: keyPair.publicKey.toString('hex'), listed: relay.listed };
  }

  /** Relays this machine falls back to, and relays announced in the public relay directory. */
  async relays({ max = 20, timeoutMs = 10_000 } = {}) {
    const c = this.config();
    const listed = await this.withDht(dht => lookupRelays(dht, { max: Math.max(1, Math.min(MAX_PAGE, Number(max) || 20)), timeoutMs }));
    return { using: c.relays ?? DEFAULT_RELAYS, default: c.relays === null, listed, note: 'A relay forwards encrypted connections only when a direct one fails. It cannot read them, but it sees which two peers connect, when, and how much.' };
  }

  /**
   * The public directory: exits on this network that chose to be listed, each with the terms it gives itself (the
   * same checks as exitInfo). Exits that do not answer are left out. Labels are the operators' own text. On Ethereum
   * the Trac mainnet directory is read too, for its free exits (they need no payment, so any network can use them).
   */
  async directory({ max = 30, timeoutMs = 10_000 } = {}) {
    const net = this.network();
    max = Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(max) || 30)));
    const topics = [net.net, ...(net.id === 'ethereum' ? [NETWORKS.mainnet.net] : [])];
    return this.withDht(async dht => {
      const keys = new Set();
      for (const topic of topics) {
        if (keys.size >= max) break;
        for (const k of await lookupExits(dht, directoryTopic(topic), { max: max - keys.size, timeoutMs })) keys.add(k);
      }
      const exits = [];
      const queue = [...keys];
      const worker = async () => {
        for (let key = queue.shift(); key; key = queue.shift()) {
          try {
            const client = new Client({ dht, keyPair: DHT.keyPair(), exitKey: key, options: { ...this.clientOptions, connectTimeoutMs: 8000 } });
            const res = await client.info();
            const rttMs = client.lastRttMs; // the request on the open connection (not the connection setup)
            const info = this.#checkInfo(key, res, net);
            exits.push({ exitKey: key, label: info.label, operator: info.operator, prices: info.prices, free: info.free ? { access: info.free.access, dailyGb: info.free.dailyGb } : null, feeBps: info.fee.bps,
              load: info.load, full: info.full, serviceTest: info.serviceTest, rttMs, ...(info.otherNetwork && { otherNetwork: info.otherNetwork }) });
          } catch { /* offline, refused or on another network without free access: not shown */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(16, Math.max(6, Math.ceil(queue.length / 8))) }, worker));
      exits.sort(compareDirectoryExits);
      await this.#withRecords(exits, net);
      return { network: net.id, token: net.token.symbol, found: keys.size, exits, note: 'Listings are self-published by exit operators. Labels are their own words, not checked.' };
    });
  }

  /** Connect to a free exit: checks it offers free access, then joins with this device's key. Returns the session. */
  async freeSession({ exitKey, port = 1080, auth = null, onEvent = () => {} }) {
    const info = await this.exitInfo(exitKey);
    if (!info.free) {
      throw new AppError('not_free', Object.keys(info.prices).length
        ? `This exit has no free access; it sells plans (${Object.entries(info.prices).map(([p, v]) => `${p} ${v} ${info.token}`).join(', ')}). See: tracvpn info ${info.exitKey}`
        : 'This exit offers no free access.');
    }
    const session = new FreeSession({ app: this, exitKey: info.exitKey, port, auth, onEvent });
    try { await session.start(); } catch (err) {
      const code = err.code === 'not_invited' ? 'not_invited' : err.code === 'full' ? 'full' : 'refused';
      throw new AppError(code, code === 'not_invited'
        ? `${err.message} Your device key: ${this.deviceKey().publicKey.toString('hex')}` : err.message);
    }
    return { session, info };
  }

  // ---- refunds ----

  /**
   * What can be refunded: locks you paid that no exit activated, past their refund epoch. `target` is a plan ID, a
   * lock ID (yours even if this machine has no record of it) or 'all'.
   */
  async refundQuote(target = 'all') {
    const net = this.network();
    const evm = net.kind === 'evm';
    const sym = net.token.symbol;
    const wallet = await this.wallet();
    const payer = await this.payer();
    const rail = this.rail(payer);
    const now = await rail.currentEpoch();
    const all = this.store(wallet).all();
    const ids = new Set();
    if (target === 'all') {
      for (const r of Object.values(all)) if (r.v === 2 && r.network === this.config().network) for (const t of r.tranches) if (t.lockId && t.secret && t.state !== 'refunded' && t.state !== 'active') ids.add(t.lockId);
    } else if (HEX32.test(String(target))) {
      const r = all[target];
      if (r?.v === 2) for (const t of r.tranches) { if (t.lockId) ids.add(t.lockId); }
      else ids.add(target);
    } else throw new AppError('bad_request', 'Give a plan ID or lock ID (64 hex characters), or "all".');
    const now_ = [], later = [], none = [];
    let total = 0n;
    const nowMs = Date.now();
    const me = evm ? payer.address.toLowerCase() : payer.address;
    for (const id of [...ids].slice(0, MAX_PAGE)) {
      let e;
      try { e = await rail.get(id); } catch (err) { none.push({ lockId: id, reason: err.message }); continue; }
      if (!e) { none.push({ lockId: id, reason: 'not on chain' }); continue; }
      if ((evm ? String(e.refundRecipientAddress).toLowerCase() : e.refundRecipientAddress) !== me) { none.push({ lockId: id, reason: 'refunds go to another wallet' }); continue; }
      if (e.status !== 'PENDING') { none.push({ lockId: id, reason: e.status === 'CLAIMED' ? 'activated (not refundable)' : 'already refunded' }); continue; }
      const amount = (parseUnits(e.amount) ?? 0n) + (parseUnits(e.additionalFeeAmount) ?? 0n);
      const re = BigInt(e.refundEpoch);
      const row = { lockId: id, amount: tnk(amount), ...(!evm && { amountTnk: tnk(amount) }) };
      if (now >= re) { now_.push(row); total += amount; }
      else later.push({ ...row, refundableFromEpoch: re.toString(), refundableAt: epochsFromNowText(Number(re - now)), refundableAtMs: nowMs + Number(re - now) * EPOCH_SECONDS * 1000 });
    }
    const out = {
      token: sym, refund: tnk(total), refundable: now_, later, notRefundable: none,
      note: evm ? `Network fees (${net.gasToken}) are not returned.` : 'The network fee paid for each lock (0.03 TNK) is not returned.',
    };
    if (evm && now_.length) {
      const [have, g] = await Promise.all([rail.gasBalance(), rail.gasQuote({ refunds: now_.length })]);
      out.gas = { token: net.gasToken, estimate: formatEth(g.estimate), max: formatEth(g.max), balance: formatEth(have), enough: have >= g.max };
    }
    if (!evm) out.refundTnk = out.refund;
    return out;
  }

  async refund({ target = 'all', confirmTotal = null, confirmTnk = null }) {
    const confirm = confirmTotal ?? confirmTnk;
    const rq = await this.refundQuote(target);
    if (!rq.refundable.length) throw new AppError('nothing', 'Nothing is refundable right now.', { quote: rq });
    if (confirm !== null && units(String(confirm)) !== units(rq.refund)) throw new AppError('changed', `The refund is ${rq.refund} ${rq.token}, not ${confirm}.`, { quote: rq });
    if (rq.gas && !rq.gas.enough) throw new AppError('insufficient', `Not enough ${rq.gas.token} for the network fees: up to ${rq.gas.max} ${rq.gas.token} may be needed and the wallet has ${rq.gas.balance}. Nothing was done.`, { quote: rq });
    const wallet = await this.wallet();
    const payer = await this.payer();
    const rail = this.rail(payer);
    const store = this.store(wallet);
    const done = [], failed = [];
    for (const r of rq.refundable) {
      try {
        const res = await rail.refund({ lockId: r.lockId });
        done.push({ ...r, ...(res?.tx && { tx: res.tx }) });
        store.update(all => { for (const p of Object.values(all)) for (const t of p.tranches ?? []) if (t.lockId === r.lockId) t.state = 'refunded'; });
      } catch (err) { failed.push({ ...r, error: err.message }); }
    }
    const sum = done.reduce((s, r) => s + units(r.amount), 0n);
    return { token: rq.token, refundedTotal: tnk(sum), ...(rq.token === 'TNK' && { refundedTnk: tnk(sum) }), to: payer.address, refunded: done, failed, note: rq.note };
  }
}

function normalizeExtraDevices(devices) {
  if (!devices?.length) return [];
  if (devices.length > 2) throw new AppError('bad_request', 'A plan can have at most 2 extra devices (3 in all).');
  const list = devices.map(d => String(d).toLowerCase());
  if (!list.every(d => HEX32.test(d))) throw new AppError('bad_request', 'A device key is 64 hex characters (run "tracvpn address" on that device).');
  return list;
}

/** The signed quote as kept in the plan store (plain JSON, no BigInt). */
function storedQuote(q) {
  const { priceUnits, ...rest } = q;
  return rest;
}

function publicQuote(q) {
  const { _signed, ...rest } = q;
  return rest;
}

/** Plain-language state of one tranche given its chain status and window. */
function describeTranche(chain, w, now) {
  const base = { startEpoch: w.start.toString(), endEpoch: w.end.toString(), cutoffEpoch: w.cutoff.toString(), refundEpoch: w.refundEpoch.toString() };
  if (now === null) return { ...base, state: 'unknown' };
  if (chain === 'CLAIMED') return { ...base, state: now < w.cutoff ? (now < w.start ? 'active_next' : 'active') : 'ended' };
  if (chain === 'REFUNDED') return { ...base, state: 'refunded' };
  if (chain === 'PENDING') {
    if (now >= w.refundEpoch) return { ...base, state: 'refundable' };
    if (now >= w.start - BigInt(REVEAL_LEAD_EPOCHS)) return { ...base, state: 'activatable', note: `activate before epoch ${w.refundEpoch} (≈ ${epochsFromNowText(Number(w.refundEpoch - now))})` };
    return { ...base, state: 'waiting', note: `starts ≈ ${epochsFromNowText(Number(w.start - now))}` };
  }
  if (chain === 'not_found') return { ...base, state: 'not_found', note: 'not found on chain yet (it may still confirm; tracvpn plans --recover)' };
  return { ...base, state: 'unknown' };
}
