// What TracVPN does, as plain operations returning data. The CLI formats these for people; the daemon serves them to
// the MCP tools. Nothing here prints.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import DHT from 'hyperdht';
import { dataDir, privateDir, loadConfig, loadWallet, ensureWallet, PlanStore, walletNeedsPassword } from './store.mjs';
import { loadOrCreateKeyPair, readKeyPair, keyPairFromHex, newKeyPairHex } from './keys.mjs';
import { HtlcRail, tracConfig } from './rails/htlc.mjs';
import { Client } from './client.mjs';
import { FreeSession } from './session.mjs';
import { acceptQuote, buildPlanLocks, normalizeDevices } from './subscription.mjs';
import { Exit } from './exit.mjs';
import { ExitPolicy } from './policy.mjs';
import { PLANS, quote as priceQuote, trancheWindow, epochsToText, epochsFromNowText, REVEAL_LEAD_EPOCHS } from './plans.mjs';
import { units, tnk, parseUnits } from './units.mjs';
import { isAddress, prefixOf, FEE_RECIPIENTS } from './fee.mjs';
import { lookupExits, directoryTopic, signBond, verifyBond } from './directory.mjs';
import { UsdPrice, usdLabel, usdToTnk } from './price.mjs';
import { SpendLedger, spendLimits, cleanAgent } from './spend.mjs';
import { Tipper, PUBLIC_RPC, TIP_DEFAULTS } from './tip.mjs';
import { clean } from './text.mjs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HEX32 = /^[0-9a-f]{64}$/;
const AMOUNT = /^\d{1,21}(\.\d{1,18})?$/;

/** An error with a stable code for scripts and agents. */
export class AppError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

export class App {
  constructor({ home = dataDir(), makeDht = null, fetchImpl = undefined, clientOptions = {}, usdPrice = null } = {}) {
    this.home = home;
    this.usdOverride = usdPrice; // tests: a fixed dollar price source
    this.usdSources = new Map();
    this.ledgers = new Map();
    this.makeDhtImpl = makeDht;
    this.fetchImpl = fetchImpl;
    this.clientOptions = clientOptions;
    this._wallet = null;
  }

  config() { return loadConfig(this.home); }

  makeDht() {
    if (this.makeDhtImpl) return this.makeDhtImpl();
    const c = this.config();
    return new DHT(c.dhtBootstrap ? { bootstrap: c.dhtBootstrap } : {});
  }

  async withDht(fn) {
    const dht = this.makeDht();
    try { return await fn(dht); } finally { await dht.destroy({ force: true }); }
  }

  async wallet() {
    const network = this.config().network;
    if (!this._wallet || this._wallet.network !== network) this._wallet = { network, wallet: await loadWallet(network, this.home) };
    return this._wallet.wallet;
  }

  rail(wallet = null, rpcUrl = this.config().rpcUrl, opts = {}) {
    const c = this.config();
    return new HtlcRail({ rpcUrl, wallet, config: tracConfig(c.network), ...(this.fetchImpl && { fetchImpl: this.fetchImpl }), ...opts });
  }

  store(wallet) { return new PlanStore(wallet, this.home); }
  deviceKeyFile() { return join(this.home, 'device-key.json'); }
  exitKeyFile() { return join(this.home, 'exit-key.json'); }
  deviceKey() { return loadOrCreateKeyPair(this.deviceKeyFile()); }

  /** Resolve an exit given as a key or a saved name. */
  exitKeyOf(value) {
    const v = String(value ?? '').trim();
    if (HEX32.test(v.toLowerCase())) return v.toLowerCase();
    const saved = this.config().saved?.[v];
    if (saved) return saved;
    throw new AppError('bad_request', 'Give the exit as its key (64 hex characters, shown by "tracvpn exit" on the exit machine) or a name saved with "tracvpn exits add".');
  }

  limitFor(network) {
    const l = this.config().limits;
    return units(String(network === 'mainnet' ? l.mainnetMaxPlanTnk : l.maxPlanTnk));
  }

  // ---- dollars and agent spending ----

  /** The dollar price source for the current network (Gator, confirmed prices only), or the test override. */
  usdSource(network = this.config().network) {
    if (this.usdOverride) return this.usdOverride;
    const c = this.config();
    const key = `${network}|${c.usd?.source}|${c.usd?.gatorPort ?? ''}`;
    if (!this.usdSources.has(key)) {
      this.usdSources.set(key, new UsdPrice({ network, enabled: c.usd?.source !== 'off', port: Number(c.usd?.gatorPort) || undefined }));
    }
    return this.usdSources.get(key);
  }

  /** The TNK/USD price TracVPN uses: from your Gator node, confirmed (green) only. */
  async usd() {
    const p = await this.usdSource().get();
    return { ok: p.ok, usdPerTnk: p.ok ? p.usd : null, trust: p.trust, at: p.at ? new Date(p.at).toISOString() : null, source: p.source, ...(p.reason && { reason: p.reason.replace('<app>', 'tracvpn') }) };
  }

  /** Dollar labels ("$1.23") for TNK fields, at a confirmed price only. */
  #usdOf(obj, fields, price) {
    if (!price?.ok) return {};
    const out = { usdPerTnk: price.usd };
    for (const f of fields) if (typeof obj[f] === 'string' && AMOUNT.test(obj[f])) out[f.replace(/Tnk$/, 'Usd')] = usdLabel(units(obj[f]), price);
    return out;
  }

  spendLedger(network = this.config().network) {
    if (!this.ledgers.has(network)) {
      this.ledgers.set(network, new SpendLedger({ file: join(privateDir(this.home), `spend-${network}.json`),
        limits: () => spendLimits(this.config().agentSpend, network), price: () => this.usdSource(network).get() }));
    }
    return this.ledgers.get(network);
  }

  /** What agents have spent and may still spend on this network. */
  async agentSpend() {
    const network = this.config().network;
    return { network, ...(await this.spendLedger(network).summary()), note: 'Agents are the MCP tools. Only you can change the limits (tracvpn config agentSpend.*).' };
  }

  /** Run a money call for an agent within the agent spending limits. amountTnk: what it sends (0 for a refund). */
  agentMoney({ agent, amountTnk, kind, ref }, send) {
    const amount = typeof amountTnk === 'string' && AMOUNT.test(amountTnk) ? amountTnk : '0';
    return this.spendLedger().run({ agent: cleanAgent(agent), amountTnk: amount, kind, ref }, send);
  }

  // ---- tips ----

  tipper(wallet) {
    const c = this.config();
    const rpcUrl = c.tips?.rpcUrl ?? (c.network === 'mainnet' ? PUBLIC_RPC.mainnet : c.rpcUrl);
    return new Tipper({ network: c.network, rpcUrl, wallet, logFile: join(this.home, 'tips.json'), config: tracConfig(c.network),
      maxTnk: c.tips?.maxTnk ?? TIP_DEFAULTS.maxTnk[c.network], ...(this.fetchImpl && { fetchImpl: this.fetchImpl, pollMs: 10 }) });
  }

  /** Who a tip goes to: an exit's operator (asked from the exit itself), or TracVPN ("platform"). */
  async #tipTarget({ exitKey, to = 'operator' }, wallet) {
    if (to === 'platform') {
      const fr = FEE_RECIPIENTS[prefixOf(wallet.address)];
      if (!fr) throw new AppError('bad_request', 'TracVPN has no tip address on this network.');
      return { address: fr, label: 'TracVPN', exitKey: null };
    }
    if (to !== 'operator') throw new AppError('bad_request', 'Tip "operator" (the exit\'s operator) or "platform" (TracVPN).');
    if (!exitKey) throw new AppError('bad_request', 'Name the exit whose operator you want to tip.');
    const info = await this.exitInfo(exitKey);
    return { address: info.operator, label: 'the operator of exit ' + info.exitKey.slice(0, 12) + '…', exitKey: info.exitKey };
  }

  /** What a tip costs (tip + network fee). Moves nothing. */
  async tipQuote({ exitKey, to = 'operator', amount, amountUsd }) {
    const wallet = await this.wallet();
    const target = await this.#tipTarget({ exitKey, to }, wallet);
    try {
      const price = await this.usdSource().get();
      if (amountUsd !== undefined) {
        if (amount !== undefined) throw new Error('Give amount (TNK) or amountUsd, not both.');
        amount = usdToTnk(amountUsd, price);
      }
      const q = await this.tipper(wallet).quote({ to: target.address, amount });
      return { ...q, ...this.#usdOf(q, ['amountTnk', 'networkFeeTnk', 'totalTnk', 'balanceTnk'], price), recipient: target.label, platform: to === 'platform', exitKey: target.exitKey, real: this.config().network === 'mainnet' };
    } catch (error) { throw error instanceof AppError ? error : new AppError('bad_request', error.message); }
  }

  /** MONEY. Send a tip. confirmTnk must equal tipQuote's totalTnk. Sent at once; cannot be refunded. */
  async tip({ exitKey, to = 'operator', amount, confirmTnk, again = false }) {
    const wallet = await this.wallet();
    const target = await this.#tipTarget({ exitKey, to }, wallet);
    try {
      const r = await this.tipper(wallet).send({ to: target.address, amount, confirmTnk, again, memo: { platform: to === 'platform', ...(target.exitKey && { exitKey: target.exitKey }) } });
      return { tx: r.tx, confirmed: r.confirmed, amountTnk: r.amountTnk, networkFeeTnk: r.feeTnk, to: target.address, recipient: target.label };
    } catch (error) { throw error instanceof AppError ? error : new AppError('tip_failed', error.message); }
  }

  /** Tips you sent, newest first, with whether each confirmed. */
  async tips({ limit = 50 } = {}) {
    const wallet = await this.wallet();
    const t = this.tipper(wallet);
    await t.refresh().catch(() => {});
    return { tips: t.list({ limit }), maxTnk: t.max ? String(this.config().tips?.maxTnk ?? TIP_DEFAULTS.maxTnk[this.config().network]) : null };
  }

  // ---- setup and status ----

  async init() {
    privateDir(this.home);
    const network = this.config().network;
    const { wallet, created } = await ensureWallet(network, this.home);
    const device = this.deviceKey();
    return { created, network, address: wallet.address, deviceKey: device.publicKey.toString('hex'), data: this.home, walletFile: join(this.home, 'wallet', 'keypair.json'), plansFile: join(this.home, 'plans.json') };
  }

  async address() {
    const c = this.config();
    const wallet = await this.wallet();
    let deviceKey = null, exitKey = null;
    try { deviceKey = readKeyPair(this.deviceKeyFile()).publicKey.toString('hex'); } catch {}
    try { exitKey = readKeyPair(this.exitKeyFile()).publicKey.toString('hex'); } catch {}
    return { network: c.network, address: wallet.address, deviceKey, exitKey };
  }

  async balance() {
    const c = this.config();
    const wallet = await this.wallet();
    const units_ = await this.rail(wallet).balance();
    return { network: c.network, address: wallet.address, balance: tnk(units_), balanceUnits: units_.toString(), real: c.network === 'mainnet' };
  }

  /** RPC readiness: reachable, has native HTLC (MSB 0.3), current epoch. Never throws. */
  async rpcCheck(rpcUrl = this.config().rpcUrl) {
    try {
      const rail = this.rail(null, rpcUrl);
      const epoch = await rail.currentEpoch();
      await rail.get('00'.repeat(32)); // a 0.3 node answers "not found"; an older one has no such route
      return { ok: true, epoch: epoch.toString() };
    } catch (err) { return { ok: false, error: err.message }; }
  }

  async status() {
    const c = this.config();
    const out = { version: VERSION, network: c.network, real: c.network === 'mainnet', data: this.home, rpcUrlSet: !!c.rpcUrl, exitEnabled: c.exit.enabled === true, limitTnk: tnk(this.limitFor(c.network)) };
    try {
      const wallet = await this.wallet();
      out.address = wallet.address;
      out.plans = this.#summaries(Object.entries(this.store(wallet).all()).filter(([, r]) => r.network === c.network));
    } catch (err) { out.wallet = { ok: false, code: err.code ?? 'error', error: err.message }; }
    out.rpc = await this.rpcCheck();
    if (out.rpc.ok && out.address) {
      try { out.balance = tnk(await this.rail(await this.wallet()).balance()); } catch {}
    }
    return out;
  }

  #summaries(entries) {
    return entries.map(([id, r]) => ({ planId: id, plan: r.plan, exitKey: r.exitKey, tranches: r.tranches?.length ?? 0, of: r.n }));
  }

  /** Checks a new user can act on, each { check, ok, detail, fix? }. */
  async doctor() {
    const checks = [];
    const add = (check, ok, detail, fix) => checks.push({ check, ok, detail, ...(fix && !ok && { fix }) });
    const [maj, min] = process.versions.node.split('.').map(Number);
    add('Node.js 22.13 or newer', maj > 22 || (maj === 22 && min >= 13), process.versions.node, 'Install Node.js 22.13+ (or 24).');
    try { privateDir(this.home); add('Data folder is private', true, this.home); } catch (err) { add('Data folder is private', false, err.message); }
    const c = this.config();
    add('Network', true, c.network === 'mainnet' ? 'mainnet (real TNK)' : 'testnet (test TNK, no value)');
    let wallet = null;
    try { wallet = await this.wallet(); add('Wallet opens', true, wallet.address); } catch (err) { add('Wallet opens', false, err.message, err.code === 'no_wallet' ? 'Run: tracvpn init' : 'Set TRACVPN_WALLET_PASSWORD_FILE to a file holding the password.'); }
    try { add('Wallet has a password', await walletNeedsPassword(this.home), 'without one, anyone who can read the wallet file can spend from it', 'Recommended: create the wallet with a password (TRACVPN_WALLET_PASSWORD_FILE before "tracvpn init").'); } catch {}
    // The chain matters only for paid plans: free exits need no RPC and no TNK, so these do not fail the doctor.
    const paidOnly = [];
    const addPaid = (check, ok, detail, fix) => { add(check + ' (paid plans only)', ok, detail, fix); paidOnly.push(checks.at(-1)); };
    const rpc = await this.rpcCheck();
    addPaid('Trac RPC with native HTLC (MSB 0.3)', rpc.ok, rpc.ok ? `epoch ${rpc.epoch}` : rpc.error, 'Point rpcUrl at a synced MSB 0.3 node: tracvpn config rpcUrl https://<your-node>  (see README "Get a Trac node"). Free exits work without it.');
    if (wallet && rpc.ok) {
      try {
        const bal = await this.rail(wallet).balance();
        addPaid('Wallet has TNK', bal > 0n, `${tnk(bal)} TNK`, `Send ${c.network} TNK to ${wallet.address} (see README "Get test TNK").`);
      } catch (err) { addPaid('Wallet has TNK', false, err.message); }
    }
    if (c.exit.enabled) {
      const priced = Object.keys(c.exit.prices).filter(p => Object.hasOwn(PLANS, p));
      const freeOn = c.exit.free === 'open' || c.exit.free === 'invite';
      add('Exit has a price or free access', priced.length > 0 || freeOn, [priced.join(', '), freeOn ? `free (${c.exit.free})` : ''].filter(Boolean).join(', ') || 'none', 'tracvpn config exit.prices.day 1.5   or   tracvpn config exit.free open');
      if (c.exit.free === 'invite') add('Free exit has invites', (c.exit.invites ?? []).length > 0, `${(c.exit.invites ?? []).length} device(s)`, 'tracvpn config exit.invites <device key>[,<device key>...]');
      if (priced.length && freeOn && !rpc.ok) add('Exit can sell plans', false, 'no Trac RPC: the exit runs free access only', 'Set rpcUrl to sell plans too.');
      add('Exit payout address', !c.exit.payoutAddress || prefixOf(c.exit.payoutAddress) === tracConfig(c.network).addressPrefix, c.exit.payoutAddress ?? 'the exit wallet (consider a separate payout address)', 'tracvpn config exit.payoutAddress <address on this network>');
    }
    return { ok: checks.every(x => x.ok || paidOnly.includes(x)), paidReady: paidOnly.every(x => x.ok), checks };
  }

  // ---- exits and quotes ----

  /** An exit's public terms, validated and cleaned. Uses a throwaway key, so the exit cannot link it to you. */
  async exitInfo(exitKey) {
    const key = this.exitKeyOf(exitKey);
    const res = await this.withDht(dht => new Client({ dht, keyPair: DHT.keyPair(), exitKey: key, options: this.clientOptions }).info())
      .catch(err => { throw new AppError('unreachable', `The exit did not answer (${clean(err.message, 80)}). It may be offline, or the key may be wrong.`); });
    return this.#checkInfo(key, res);
  }

  #checkInfo(exitKey, res) {
    const c = this.config();
    if (res?.ok !== true) throw new AppError(typeof res?.code === 'string' ? clean(res.code, 32) : 'refused', `The exit refused: ${clean(res?.error) || 'no reason given'}`);
    const prefix = tracConfig(c.network).addressPrefix;
    if (!isAddress(res.operator, prefix)) throw new AppError('wrong_network', `This exit is not on ${c.network}, or sent a malformed operator address.`);
    const prices = {};
    for (const p of Object.keys(PLANS)) if (typeof res.prices?.[p] === 'string' && AMOUNT.test(res.prices[p])) prices[p] = res.prices[p];
    const access = ['open', 'invite'].includes(res.free?.access) ? res.free.access : null;
    const free = access && {
      access, sessionMinutes: Number.isInteger(res.free.sessionMinutes) && res.free.sessionMinutes > 0 ? res.free.sessionMinutes : null,
      dailyGb: Number.isFinite(res.free.dailyBytes) && res.free.dailyBytes > 0 ? Math.round(res.free.dailyBytes / 1e7) / 100 : null,
      howTo: access === 'open' ? `Free for anyone: tracvpn connect --exit ${exitKey}` : `Free by invitation: give the operator your device key (tracvpn address), then: tracvpn connect --exit ${exitKey}`,
    };
    const label = typeof res.label === 'string' ? clean(res.label, 40) || null : null;
    // The exit's own dollar prices (it converts them to TNK in each quote) and its deposit signature, if it gives them.
    const pricesUsd = {};
    for (const p of Object.keys(PLANS)) if (typeof res.pricesUsd?.[p] === 'string' && /^\d{1,7}(\.\d{1,2})?$/.test(res.pricesUsd[p])) pricesUsd[p] = res.pricesUsd[p];
    const bond = res.bond && verifyBond(res.bond, exitKey, res.operator) ? { address: res.operator, sig: res.bond.sig } : null;
    return { exitKey, operator: res.operator, label, prices, pricesUsd, bond, fee: { bps: Number(res.fee?.bps) || 0, recipient: isAddress(res.fee?.recipient) ? res.fee.recipient : null }, epoch: /^\d{1,19}$/.test(res.epoch ?? '') ? res.epoch : null, quotes: res.quotes ?? {}, free: free || null };
  }

  /**
   * What buying `plan` from `exitKey` would cost and do, without paying. Every number the user approves is here:
   * totalTnk is the full amount that leaves the wallet now.
   */
  async quote({ exitKey, plan, devices = [] }) {
    if (!Object.hasOwn(PLANS, plan)) throw new AppError('bad_request', `Choose a plan: ${Object.keys(PLANS).join(' or ')}.`);
    const c = this.config();
    const wallet = await this.wallet();
    const info = await this.exitInfo(exitKey);
    return this.#quoteFrom(info, { plan, devices, wallet, network: c.network });
  }

  async #quoteFrom(info, { plan, devices, wallet, network }) {
    let q;
    try { q = acceptQuote(info.quotes?.[plan], { plan, client: wallet.address }); } catch (err) { throw new AppError('quote_rejected', err.message); }
    if (q.ca !== info.operator) throw new AppError('quote_rejected', 'The exit\'s quote pays a different address than it names as operator.');
    const extra = normalizeExtraDevices(devices);
    const rail = this.rail(wallet);
    const [networkFee, epoch, balance] = await Promise.all([rail.networkFee(), rail.currentEpoch(), rail.balance()]);
    const priceText = tnk(q.priceUnits);
    const pq = priceQuote(plan, priceText, { networkFee, feeEnabled: !!q.fr, bps: BigInt(q.bps) });
    const p = q.p;
    const schedule = pq.tranches.map((t, k) => {
      const w = trancheWindow(epoch, p, k);
      return { k, amount: tnk(t.am), fee: tnk(t.fa), startsInEpochs: Number(w.start - epoch), startsAt: epochsFromNowText(Number(w.start - epoch)), refundableFromEpoch: w.refundEpoch.toString(), refundableAt: epochsFromNowText(Number(w.refundEpoch - epoch)) };
    });
    const cap = this.limitFor(network);
    const price = await this.usdSource(network).get();
    const shown = { priceTnk: priceText, networkFeeTnk: tnk(pq.networkFee), totalTnk: tnk(pq.outlay), balanceTnk: tnk(balance) };
    return {
      ...this.#usdOf(shown, Object.keys(shown), price),
      ...(info.pricesUsd?.[plan] && { exitPriceUsd: info.pricesUsd[plan] }),
      exitKey: info.exitKey, operator: info.operator, network, real: network === 'mainnet', plan, label: PLANS[plan].label,
      length: epochsToText(PLANS[plan].epochs), tranches: q.n, trancheLength: epochsToText(p),
      priceTnk: priceText, platformFeeTnk: tnk(pq.fa), platformFeeRecipient: q.fr, networkFeeTnk: tnk(pq.networkFee),
      totalTnk: tnk(pq.outlay), balanceTnk: tnk(balance), enough: balance >= pq.outlay,
      limitTnk: tnk(cap), withinLimit: pq.outlay <= cap, currentEpoch: epoch.toString(),
      quoteExpiresEpoch: String(q.exp), endsAt: epochsFromNowText(PLANS[plan].epochs), schedule,
      devices: extra, _signed: q,
      terms: [
        'The plan starts when you pay, not when you first connect.',
        q.n > 1
          ? `It is paid as ${q.n} locks of ${epochsToText(p)}. Each is released to the operator only when that part begins and you are connected; a part the exit never activates is refundable to you.`
          : 'If the exit never activates the plan, you can refund it after about an hour.',
        'Once a part is activated it is not refundable, even if the exit later stops serving.',
        `The network fee (${tnk(networkFee)} TNK per lock) is never returned.`,
      ],
    };
  }

  // ---- buying ----

  /**
   * Buy a plan. Without confirmTotal it only returns the quote. With confirmTotal it pays, provided the total still
   * equals confirmTotal, is within maxTotal (if given) and the configured limit, and the balance covers it.
   * onProgress({ step, k?, lockId? }) reports each stage. Returns { paid, planId, activated, ... }.
   */
  async buy({ exitKey, plan, maxTotal = null, confirmTotal = null, devices = [], onProgress = () => {} }) {
    if (!Object.hasOwn(PLANS, plan)) throw new AppError('bad_request', `Choose a plan: ${Object.keys(PLANS).join(' or ')}.`);
    if (maxTotal !== null && !AMOUNT.test(String(maxTotal))) throw new AppError('bad_request', '--max-total is a TNK amount like 2.5.');
    if (confirmTotal !== null && !AMOUNT.test(String(confirmTotal))) throw new AppError('bad_request', 'confirmTotal is a TNK amount like 2.5.');
    const c = this.config();
    const wallet = await this.wallet();
    const key = this.exitKeyOf(exitKey);
    const store = this.store(wallet);

    // An earlier purchase that may or may not have reached the chain: resolve it before paying again.
    const unfinished = Object.entries(store.all()).filter(([, r]) => r.network === c.network && r.exitKey === key && r.plan === plan && r.tranches?.some(t => t.state === 'locking'));
    if (unfinished.length) {
      throw new AppError('unfinished', `You have an unfinished ${plan} purchase from this exit (${unfinished[0][0]}). Check it first with: tracvpn plans --recover`, { planId: unfinished[0][0] });
    }

    onProgress({ step: 'quote' });
    const info = await this.exitInfo(key);
    const q = await this.#quoteFrom(info, { plan, devices, wallet, network: c.network });
    const total = units(q.totalTnk);
    const problems = [];
    if (maxTotal !== null && total > units(String(maxTotal))) problems.push(`The total is ${q.totalTnk} TNK, above your --max-total ${maxTotal}.`);
    if (!q.withinLimit) problems.push(`The total is ${q.totalTnk} TNK, above your limit of ${q.limitTnk} TNK (limits.${c.network === 'mainnet' ? 'mainnetMaxPlanTnk' : 'maxPlanTnk'}; only you can raise it).`);
    if (!q.enough) problems.push(`Not enough TNK: the plan needs ${q.totalTnk} and the wallet has ${q.balanceTnk}.`);
    if (confirmTotal === null) return { paid: false, quote: publicQuote(q), problems };
    if (units(String(confirmTotal)) !== total) throw new AppError('changed', `The total is now ${q.totalTnk} TNK, not the ${confirmTotal} you approved. Nothing was paid. Check the new quote.`, { quote: publicQuote(q) });
    if (problems.length) throw new AppError(q.enough ? 'over_limit' : 'insufficient', problems.join(' ') + ' Nothing was paid.', { quote: publicQuote(q) });

    const deviceKey = newKeyPairHex(); // a fresh key for this plan, so plans cannot be linked through device keys
    const built = buildPlanLocks({ quote: q._signed, client: wallet.address, devices: [deviceKey.publicKey, ...q.devices], currentEpoch: BigInt(q.currentEpoch) });
    const rail = this.rail(wallet);
    const base = {
      v: 2, network: c.network, exitKey: key, operator: info.operator, plan, start: built.start.toString(), p: q._signed.p, n: q._signed.n,
      salt: built.salt, devices: built.devices, deviceKey, quote: storedQuote(q._signed), tranches: [], createdAt: new Date().toISOString(),
    };
    let planId = null;
    const setTranche = (k, patch) => store.update(all => {
      const r = all[planId];
      const i = r.tranches.findIndex(t => t.k === k);
      if (i === -1) r.tranches.push({ k, ...patch }); else Object.assign(r.tranches[i], patch);
    });

    // Tranche 0 first: lock, confirm, activate, so the user is online as soon as possible.
    const t0 = built.tranches[0];
    try {
      onProgress({ step: 'lock', k: 0 });
      await rail.lock(t0.lock, {
        onPrepared: id => {
          // Saved before broadcast; only once it is saved can the payment have left (so planId marks "maybe sent").
          store.put(id, { ...base, tranches: [{ k: 0, lockId: id, secret: t0.secret, refundEpoch: t0.lock.refundEpoch.toString(), state: 'locking' }] });
          planId = id;
          onProgress({ step: 'signed', k: 0, lockId: id });
        },
        onBroadcast: id => onProgress({ step: 'broadcast', k: 0, lockId: id }),
      });
    } catch (err) {
      if (!planId) throw new AppError('lock_failed', `The payment was not sent: ${err.message} Nothing was paid.`);
      throw new AppError('unconfirmed', `The payment may or may not have reached the chain: ${err.message} Do not pay again. Check with: tracvpn plans --recover`, { planId });
    }
    setTranche(0, { state: 'locked' });
    onProgress({ step: 'confirmed', k: 0, lockId: planId });

    onProgress({ step: 'activate', k: 0 });
    const act = await this.#activate(store, planId, 0).catch(err => ({ ok: false, code: 'unreachable', error: err.message }));

    const later = [];
    for (const t of built.tranches.slice(1)) {
      const r = await this.#lockTranche({ store, rail, planId, t, onProgress });
      later.push(r);
      if (!r.ok) break;
    }
    const all = later.every(r => r.ok) && later.length === built.tranches.length - 1;
    return {
      paid: true, planId, plan, exitKey: key, totalTnk: q.totalTnk, quote: publicQuote(q),
      activated: act.ok === true, activation: act.ok ? { cutoffEpoch: act.cutoffEpoch, endsAt: epochsFromNowText(Number(BigInt(act.cutoffEpoch) - BigInt(q.currentEpoch))) } : { code: clean(act.code, 32), error: clean(act.error) },
      complete: all, missingTranches: all ? [] : built.tranches.slice(1 + later.filter(r => r.ok).length).map(t => t.k),
    };
  }

  async #lockTranche({ store, rail, planId, t, onProgress }) {
    let lockId = null;
    const update = patch => store.update(all => {
      const r = all[planId];
      const i = r.tranches.findIndex(x => x.k === t.k);
      if (i === -1) r.tranches.push({ k: t.k, ...patch }); else Object.assign(r.tranches[i], patch);
    });
    try {
      onProgress({ step: 'lock', k: t.k });
      await rail.lock(t.lock, {
        onPrepared: id => { lockId = id; update({ lockId: id, secret: t.secret, refundEpoch: t.lock.refundEpoch.toString(), state: 'locking' }); },
        onBroadcast: id => onProgress({ step: 'broadcast', k: t.k, lockId: id }),
      });
      update({ state: 'locked' });
      onProgress({ step: 'confirmed', k: t.k, lockId });
      return { ok: true, k: t.k, lockId };
    } catch (err) {
      return { ok: false, k: t.k, lockId, error: err.message };
    }
  }

  /** Lock any tranche a purchase did not finish (same signed terms). */
  async completePlan(planId, { onProgress = () => {} } = {}) {
    const wallet = await this.wallet();
    const store = this.store(wallet);
    const r = store.get(planId);
    if (!r || r.v !== 2) throw new AppError('not_found', 'That is not one of your plans.');
    const have = new Set(r.tranches.map(t => t.k));
    if (r.tranches.some(t => t.state === 'locking')) throw new AppError('unfinished', 'Resolve the unfinished payment first: tracvpn plans --recover');
    const secrets = Object.fromEntries(r.tranches.map(t => [t.k, t.secret]));
    const built = buildPlanLocks({ quote: r.quote, client: wallet.address, devices: r.devices, currentEpoch: BigInt(r.start), salt: r.salt, secrets });
    const now = await this.rail(wallet).currentEpoch();
    const results = [];
    for (const t of built.tranches) {
      if (have.has(t.k)) continue;
      if (t.lock.refundEpoch <= now + 1n) { results.push({ ok: false, k: t.k, error: 'too late for this part' }); continue; }
      const res = await this.#lockTranche({ store, rail: this.rail(wallet), planId, t, onProgress });
      results.push(res);
      if (!res.ok) break;
    }
    return { planId, results };
  }

  async #activate(store, planId, k) {
    const r = store.get(planId);
    const t = r.tranches.find(x => x.k === k);
    const res = await this.withDht(dht => {
      const client = new Client({ dht, keyPair: this.#planKey(r), exitKey: r.exitKey, options: this.clientOptions });
      return client.subscribe({ lockId: t.lockId, secret: t.secret, devices: r.devices, salt: r.salt });
    });
    if (res?.ok === true) {
      store.update(all => { const x = all[planId].tranches.find(y => y.k === k); x.state = 'active'; });
      return { ok: true, cutoffEpoch: /^\d{1,19}$/.test(res.cutoffEpoch ?? '') ? res.cutoffEpoch : '0' };
    }
    return { ok: false, code: res?.code, error: res?.error };
  }

  #planKey(r) {
    return r.deviceKey ? keyPairFromHex(r.deviceKey) : this.deviceKey();
  }

  planKeyFor(record) { return this.#planKey(record); }

  // ---- plans ----

  /** Your plans on this network with their state on chain. */
  async plans() {
    const c = this.config();
    const wallet = await this.wallet();
    const rail = this.rail(wallet);
    const entries = Object.entries(this.store(wallet).all()).filter(([, r]) => r.network === c.network && r.v === 2);
    let now = null;
    try { now = await rail.currentEpoch(); } catch {}
    const out = [];
    for (const [planId, r] of entries) {
      const tranches = [];
      for (const t of r.tranches) {
        const w = trancheWindow(r.start, r.p, t.k);
        let chain = 'unknown';
        if (t.lockId) {
          try {
            const e = await rail.get(t.lockId);
            chain = e ? e.status : 'not_found';
          } catch { chain = 'unknown'; }
        }
        tranches.push({ k: t.k, lockId: t.lockId ?? null, local: t.state, chain, ...describeTranche(chain, w, now) });
      }
      const current = now === null ? null : tranches.find(t => t.chain === 'CLAIMED' && BigInt(t.cutoffEpoch) > now);
      const end = trancheWindow(r.start, r.p, r.n - 1).cutoff;
      out.push({
        planId, plan: r.plan, label: PLANS[r.plan]?.label ?? r.plan, exitKey: r.exitKey, operator: r.operator,
        shared: !r.deviceKey && !r.tranches.some(t => t.secret), tranchesBought: r.tranches.length, tranches: r.n,
        state: now === null ? 'unknown' : now >= end ? 'ended' : current ? 'active' : tranches.some(t => t.state === 'activatable') ? 'ready' : 'inactive',
        ...(now !== null && { leftEpochs: now < end ? Number(end - now) : 0, left: now < end ? epochsToText(end - now) : '0 m', endsAt: now < end ? epochsFromNowText(Number(end - now)) : null }),
        detail: tranches,
      });
    }
    return { network: c.network, epoch: now?.toString() ?? null, plans: out };
  }

  /**
   * The plan to connect with. A given plan ID (or any of its lock IDs) is used as is. Otherwise: the plan in force,
   * else one that can be activated now; if several qualify the caller must choose, and nothing is guessed.
   */
  async selectPlan(planId = null) {
    const { plans, epoch } = await this.plans();
    if (planId) {
      const id = String(planId).toLowerCase();
      const p = plans.find(x => x.planId === id || x.detail.some(t => t.lockId === id));
      if (!p) throw new AppError('not_found', 'That is not one of your plans on this network. See: tracvpn plans');
      return p;
    }
    if (epoch === null) throw new AppError('rpc', 'Cannot read the chain to pick a plan. Check: tracvpn doctor');
    const active = plans.filter(p => p.state === 'active');
    const ready = plans.filter(p => p.state === 'ready');
    const pool = active.length ? active : ready;
    if (pool.length === 0) {
      throw new AppError('no_plan', plans.length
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
   * did once its signature can no longer be broadcast (the chain refuses stale payloads).
   */
  async recover() {
    const wallet = await this.wallet();
    const store = this.store(wallet);
    const rail = this.rail(wallet);
    const report = [];
    for (const [planId, r] of Object.entries(store.all())) {
      if (r.v !== 2) continue;
      for (const t of r.tranches.filter(x => x.state === 'locking')) {
        let e;
        try { e = await rail.get(t.lockId); } catch (err) { report.push({ planId, k: t.k, result: 'unknown', error: err.message }); continue; }
        if (e) {
          store.update(all => { all[planId].tranches.find(x => x.k === t.k).state = e.status === 'REFUNDED' ? 'refunded' : 'locked'; });
          report.push({ planId, k: t.k, result: 'on_chain', status: e.status });
        } else {
          report.push({ planId, k: t.k, result: 'not_found', note: 'Not on chain. If this stays so for a few minutes, the payment was never made; run --recover again later to clear it.' });
          if (Date.now() - Date.parse(r.createdAt) > 30 * 60_000) {
            store.update(all => {
              const x = all[planId];
              x.tranches = x.tranches.filter(y => y.k !== t.k);
              if (x.tranches.length === 0) delete all[planId];
            });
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
    const token = { v: 1, network: r.network, exitKey: r.exitKey, operator: r.operator, plan: r.plan, start: r.start, p: r.p, n: r.n, salt: r.salt, devices: r.devices, locks: r.tranches.filter(t => t.lockId).map(t => [t.k, t.lockId]) };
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
    const locks = t.locks.filter(([k, id]) => Number.isInteger(k) && HEX32.test(id));
    if (!locks.length) throw new AppError('bad_request', 'The token names no locks.');
    const wallet = await this.wallet();
    const planId = locks.find(([k]) => k === 0)?.[1] ?? locks[0][1];
    this.store(wallet).put(planId, {
      v: 2, network: t.network, exitKey: t.exitKey, operator: isAddress(t.operator) ? t.operator : null, plan: t.plan, start: t.start, p: t.p, n: t.n,
      salt: t.salt, devices, deviceKey: null, quote: null, tranches: locks.map(([k, lockId]) => ({ k, lockId, secret: null, state: 'shared' })), createdAt: new Date().toISOString(),
    });
    return { planId, plan: t.plan, exitKey: t.exitKey };
  }

  // ---- exit ----

  /**
   * Start this machine's exit from its settings. The wallet only submits claims (free, need no balance); earnings go
   * to exit.payoutAddress when set, so a compromised exit machine cannot spend them.
   */
  async startExit({ log = () => {} } = {}) {
    const c = this.config();
    if (c.exit.enabled !== true) {
      throw new AppError('exit_off', 'Running an exit sends other people\'s traffic out from this machine\'s internet connection, and it can be attributed to you. '
        + 'Only do this where you are allowed to (your ISP, host and local law). To turn it on: tracvpn config exit.enabled true');
    }
    let prices = Object.fromEntries(Object.entries(c.exit.prices).filter(([p]) => Object.hasOwn(PLANS, p)));
    // Dollar prices need a dollar value: mainnet only (test TNK has none).
    let pricesUsd = c.network === 'mainnet' ? Object.fromEntries(Object.entries(c.exit.pricesUsd ?? {}).filter(([p]) => Object.hasOwn(PLANS, p))) : {};
    if (c.network !== 'mainnet' && Object.keys(c.exit.pricesUsd ?? {}).length) log('exit.pricesUsd ignored: test TNK has no dollar value. Set TNK prices (exit.prices.*) on testnet.');
    const freeAccess = ['open', 'invite'].includes(c.exit.free) ? c.exit.free : 'off';
    if (Object.keys(prices).length === 0 && Object.keys(pricesUsd).length === 0 && freeAccess === 'off') {
      throw new AppError('no_price', 'Set a price (tracvpn config exit.prices.day 1.5) or offer free access (tracvpn config exit.free invite, then add device keys to exit.invites).');
    }
    const wallet = await this.wallet();
    const prefix = tracConfig(c.network).addressPrefix;
    const payout = c.exit.payoutAddress ?? wallet.address;
    if (!isAddress(payout, prefix)) throw new AppError('bad_config', `exit.payoutAddress is not a ${c.network} address.`);
    let rail = null, checkRail = null, paidOff = null;
    if (Object.keys(prices).length || Object.keys(pricesUsd).length) {
      rail = this.rail(wallet, c.rpcUrl, { confirmTimeoutMs: 150_000 });
      checkRail = c.checkRpcUrl ? this.rail(null, c.checkRpcUrl) : null;
      try { await rail.currentEpoch(); if (checkRail) await checkRail.currentEpoch(); } catch (err) {
        if (freeAccess === 'off') throw new AppError('rpc', `The Trac RPC (${c.network}) cannot serve plans: ${err.message}`);
        // Free access needs no chain: run free only, and say why plans are off.
        paidOff = `paid plans off: the Trac RPC (${c.network}) cannot serve them (${clean(err.message, 120)})`;
        log(paidOff);
        rail = null; checkRail = null; prices = {}; pricesUsd = {};
      }
    }
    const keyPair = loadOrCreateKeyPair(this.exitKeyFile());
    const dht = this.makeDht();
    const exit = new Exit({
      dht, keyPair, rail, checkRail, operator: payout, prices, quoteKeys: c.exit.quoteKeys ?? [],
      pricesUsd, usd: Object.keys(pricesUsd).length ? this.usdSource(c.network) : null,
      // The payout wallet signs this exit key, so the directory can show the TNK it holds (only when it is this wallet).
      bond: payout === wallet.address ? signBond(wallet, keyPair.publicKey.toString('hex')) : null,
      policy: new ExitPolicy({ ipv6: c.exit.ipv6 === true }), ledgerFile: join(this.home, 'exit-ledger.json'),
      options: { maxBytesPerPlanPerDay: c.exit.dailyGbCap ? Math.round(c.exit.dailyGbCap * 1e9) : 0, shareLocalAddress: c.exit.lanClients === true },
      free: { access: freeAccess, invites: c.exit.invites ?? [], maxDevices: Number(c.exit.freeMaxDevices) || 50,
        maxBytesPerDevicePerDay: c.exit.freeDailyGbCap === 0 ? 0 : Math.round((Number(c.exit.freeDailyGbCap) || 1) * 1e9) },
      listed: c.exit.listed === true, label: c.exit.label ?? null, log,
    });
    try { await exit.start(); } catch (err) { await dht.destroy({ force: true }).catch(() => {}); throw err; }
    return { exit, dht, exitKey: keyPair.publicKey.toString('hex'), payout, claimer: wallet.address, prices, ...(Object.keys(pricesUsd).length && { pricesUsd }), network: c.network, ipv6: c.exit.ipv6 === true,
      free: freeAccess, invites: (c.exit.invites ?? []).length, listed: c.exit.listed === true, ...(paidOff && { paidOff }) };
  }

  /**
   * The public directory: exits on this network that chose to be listed, each with the terms it gives itself (the
   * same checks as exitInfo). Exits that do not answer are left out. Labels are the operators' own text.
   */
  /**
   * How many exits are listed in the directory now (announced in the last ~20 minutes). Only a lookup: it announces
   * nothing, so it never shows this computer to anyone. Users who don't run a listed exit are not counted, by design.
   */
  async countListedExits({ max = 500, timeoutMs = 10_000 } = {}) {
    const prefix = tracConfig(this.config().network).addressPrefix;
    return (await this.withDht(dht => lookupExits(dht, directoryTopic(prefix), { max, timeoutMs }))).length;
  }

  async directory({ max = 30, timeoutMs = 10_000 } = {}) {
    const c = this.config();
    const prefix = tracConfig(c.network).addressPrefix;
    const price = await this.usdSource().get();
    const minBond = c.directory?.minBondTnk ? units(String(c.directory.minBondTnk)) : null;
    let tipper = null;
    try { tipper = this.tipper(await this.wallet()); } catch {}
    const held = async address => { try { return tipper ? await tipper.balance(address) : null; } catch { return null; } };
    const result = await this.withDht(async dht => {
      const keys = await lookupExits(dht, directoryTopic(prefix), { max, timeoutMs });
      const exits = [];
      const queue = [...keys];
      const worker = async () => {
        for (let key = queue.shift(); key; key = queue.shift()) {
          try {
            const res = await new Client({ dht, keyPair: DHT.keyPair(), exitKey: key, options: { ...this.clientOptions, connectTimeoutMs: 8000 } }).info();
            const info = this.#checkInfo(key, res);
            const bondUnits = info.bond ? await held(info.operator) : null;
            exits.push({ exitKey: key, label: info.label, operator: info.operator, prices: info.prices,
              ...(Object.keys(info.pricesUsd).length && { pricesUsd: info.pricesUsd }),
              ...(price.ok && { pricesShownUsd: Object.fromEntries(Object.entries(info.prices).map(([p, v]) => [p, usdLabel(units(v), price)])) }),
              free: info.free ? { access: info.free.access, dailyGb: info.free.dailyGb } : null, feeBps: info.fee.bps,
              bondTnk: bondUnits === null ? null : tnk(bondUnits), _bond: bondUnits });
          } catch { /* offline, refused or on another network: not shown */ }
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      exits.sort((a, b) => (b.free ? 1 : 0) - (a.free ? 1 : 0) || String(a.label ?? '~').localeCompare(String(b.label ?? '~')));
      return { network: c.network, found: keys.length, exits, note: 'Listings are self-published by exit operators. Labels are their own words, not checked.' };
    });
    // Exits below directory.minBondTnk (TNK held at the payout address they signed for) are hidden, not trusted more.
    const shown = minBond === null ? result.exits : result.exits.filter(e => e._bond !== null && e._bond >= minBond);
    return {
      ...result, exits: shown.map(({ _bond, ...e }) => e),
      ...(minBond !== null && { minBondTnk: tnk(minBond), hiddenBelowBond: result.exits.length - shown.length }),
      bondNote: 'bondTnk: TNK the operator holds at the payout address it signed for this exit (a deposit that stays in their wallet; it can move after this check). A deposit is no proof of honesty.',
    };
  }

  /** Connect to a free exit: checks it offers free access, then joins with this device's key. Returns the session. */
  async freeSession({ exitKey, port = 1080, auth = null, onEvent = () => {} }) {
    const info = await this.exitInfo(exitKey);
    if (!info.free) {
      throw new AppError('not_free', Object.keys(info.prices).length
        ? `This exit has no free access; it sells plans (${Object.entries(info.prices).map(([p, v]) => `${p} ${v} TNK`).join(', ')}). See: tracvpn info ${info.exitKey}`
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
    const wallet = await this.wallet();
    const rail = this.rail(wallet);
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
    for (const id of ids) {
      let e;
      try { e = await rail.get(id); } catch (err) { none.push({ lockId: id, reason: err.message }); continue; }
      if (!e) { none.push({ lockId: id, reason: 'not on chain' }); continue; }
      if (e.refundRecipientAddress !== wallet.address) { none.push({ lockId: id, reason: 'refunds go to another wallet' }); continue; }
      if (e.status !== 'PENDING') { none.push({ lockId: id, reason: e.status === 'CLAIMED' ? 'activated (not refundable)' : 'already refunded' }); continue; }
      const amount = (parseUnits(e.amount) ?? 0n) + (parseUnits(e.additionalFeeAmount) ?? 0n);
      const re = BigInt(e.refundEpoch);
      if (now >= re) { now_.push({ lockId: id, amountTnk: tnk(amount) }); total += amount; }
      else later.push({ lockId: id, amountTnk: tnk(amount), refundableFromEpoch: re.toString(), refundableAt: epochsFromNowText(Number(re - now)) });
    }
    return { refundTnk: tnk(total), refundable: now_, later, notRefundable: none, note: 'The network fee paid for each lock (0.03 TNK) is not returned.' };
  }

  async refund({ target = 'all', confirmTnk = null }) {
    const rq = await this.refundQuote(target);
    if (!rq.refundable.length) throw new AppError('nothing', 'Nothing is refundable right now.', { quote: rq });
    if (confirmTnk !== null && units(String(confirmTnk)) !== units(rq.refundTnk)) throw new AppError('changed', `The refund is ${rq.refundTnk} TNK, not ${confirmTnk}.`, { quote: rq });
    const wallet = await this.wallet();
    const rail = this.rail(wallet);
    const store = this.store(wallet);
    const done = [], failed = [];
    for (const r of rq.refundable) {
      try {
        await rail.refund({ lockId: r.lockId });
        done.push(r);
        store.update(all => { for (const p of Object.values(all)) for (const t of p.tranches ?? []) if (t.lockId === r.lockId) t.state = 'refunded'; });
      } catch (err) { failed.push({ ...r, error: err.message }); }
    }
    const sum = done.reduce((s, r) => s + units(r.amountTnk), 0n);
    return { refundedTnk: tnk(sum), to: wallet.address, refunded: done, failed, note: rq.note };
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
  if (chain === 'not_found') return { ...base, state: 'not_found', note: 'not found on chain yet (it may still confirm)' };
  return { ...base, state: 'unknown' };
}
