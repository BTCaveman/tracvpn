// Calls the owner dashboard may make. The dashboard is the owner's own page (signed in with a one-time link from
// AgentHub or `tracvpn open`), so it can do what the owner can at the command line. Money calls still need the exact
// amount typed back (confirmTnk), checked against what the call would move now, the same rule the MCP tools follow.
// The owner's own payments here are not counted against the agent spending limits, which are for agents.
import { checkConsent } from './consent.mjs';
import { setConfig } from './store.mjs';
import { spendLimits } from './spend.mjs';
import { tnk } from './units.mjs';

const READ = ['status', 'doctor', 'exits', 'exitInfo', 'quote', 'plans', 'refundQuote', 'tipQuote', 'tips', 'usd', 'agentSpend', 'checkIp'];
const WRITE = ['connect', 'disconnect', 'saveExit', 'recover'];
const MONEY = ['buy', 'renew', 'refund', 'tip'];
const DIRECTORY_MS = 120_000; // a directory search takes seconds (it asks every listed exit), so keep it for 2 minutes
const DOCTOR_MS = 60_000;

export function dashboardApi(daemon) {
  const app = daemon.app;
  const call = (method, params) => daemon[method](params ?? {});
  const api = {};
  for (const m of [...READ, ...WRITE]) api[m] = params => call(m, params);
  for (const m of MONEY) {
    api[m] = async params => {
      const args = { ...params };
      await checkConsent(call, m, args);
      return call(m, args);
    };
  }

  let dir = null, dirAt = 0, dirPending = null;
  api.directory = async ({ fresh = false } = {}) => {
    if (!fresh && dir && Date.now() - dirAt < DIRECTORY_MS) return { ...dir, cachedAt: new Date(dirAt).toISOString() };
    dirPending ??= call('directory').then(r => { dir = r; dirAt = Date.now(); return r; }).finally(() => { dirPending = null; });
    const r = await dirPending;
    return { ...r, cachedAt: new Date(dirAt).toISOString() };
  };

  let doc = null, docAt = 0;
  const doctor = async () => {
    if (!doc || Date.now() - docAt > DOCTOR_MS) { doc = await call('doctor'); docAt = Date.now(); }
    return doc;
  };

  // Without a chain node the balance comes from the public RPC tips use; asked at most every 30 seconds.
  let bal = null, balAt = 0;
  const publicBalance = async () => {
    if (Date.now() - balAt > 30_000) {
      balAt = Date.now();
      try { bal = tnk(await app.tipper(await app.wallet()).balance()); } catch { bal = null; }
    }
    return bal;
  };
  let keys = null;

  /** Everything the home page shows, in one call. */
  api.overview = async () => {
    const [status, plans, usd, spend, checks] = await Promise.all([
      call('status'),
      call('plans').catch(e => ({ plans: [], error: e.message })),
      call('usd').catch(() => ({ ok: false })),
      call('agentSpend').catch(() => null),
      doctor().catch(() => null),
    ]);
    const c = app.config();
    if (!status.balance && status.address) {
      const b = await publicBalance();
      if (b !== null) Object.assign(status, { balance: b, balanceVia: 'public RPC' });
    }
    keys ??= await app.address().catch(() => null);
    return { status, plans, usd, spend, doctor: checks, saved: c.saved, deviceKey: keys?.deviceKey ?? null, features: [...daemon.features] };
  };

  api.settings = () => {
    const c = app.config();
    return {
      network: c.network, real: c.network === 'mainnet', rpcUrlSet: !!c.rpcUrl, limits: c.limits,
      tips: { maxTnk: c.tips?.maxTnk ?? null }, usd: { source: c.usd?.source ?? 'gator' },
      agentSpend: spendLimits(c.agentSpend, c.network), directory: { minBondTnk: c.directory?.minBondTnk ?? null },
      exit: { enabled: c.exit.enabled === true, feature: daemon.features.has('exit') }, dashboardPort: c.dashboard?.port,
    };
  };

  // The few settings the page changes. Everything else (network, chain RPC, spending limits, the exit) stays at the
  // command line, where its warnings are.
  const SETTABLE = { minBondTnk: 'directory.minBondTnk', usdSource: 'usd.source' };
  api.setSetting = ({ key, value }) => {
    if (!Object.hasOwn(SETTABLE, key)) throw new Error('That setting is changed at the command line (tracvpn config).');
    const v = value === null || value === '' ? (key === 'minBondTnk' ? 'off' : value) : String(value);
    setConfig(SETTABLE[key], v, app.home);
    if (key === 'minBondTnk') dir = null; // the filter applies to the next search
    return api.settings();
  };
  return api;
}
