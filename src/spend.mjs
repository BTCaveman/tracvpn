// trac-kit 1.0.0 src/spend.mjs sha256:fca7dbef875e4544 (shared code: edit it in trac-kit, then run its sync.mjs)
// Spending limits for agents: how much TNK agent calls (MCP tools and the CLI, through the app's control API) may
// send in a rolling day and week, in total and per agent. The owner's own dashboard is not limited.
//
// Limits are TNK amounts (dailyTnk, weeklyTnk) and, optionally, dollar amounts (dailyUsd, weeklyUsd) checked at the
// confirmed Gator price; a dollar limit with no confirmed price blocks agent spending rather than guess. Per-agent
// limits sit under agents.<name>, where the name is what the MCP client calls itself (for example "claude-code"), or
// "cli". null means no limit. The ledger keeps 8 days in {data}/spend.json (0600).
//
// These are guardrails for well-behaved agents, not a security boundary: anything that can edit config.json or the
// ledger can change them.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { unitsToUsd } from './price.mjs';

const DAY = 24 * 3600_000;
const WEEK = 7 * DAY;
const KEEP = 8 * DAY;
const TNK = 10n ** 18n;

/** Defaults per network: mainnet TNK is real money, testnet TNK is not. */
export const SPEND_DEFAULTS = Object.freeze({
  mainnet: Object.freeze({ dailyTnk: '10', weeklyTnk: '30', dailyUsd: null, weeklyUsd: null, agents: Object.freeze({}) }),
  testnet: Object.freeze({ dailyTnk: null, weeklyTnk: null, dailyUsd: null, weeklyUsd: null, agents: Object.freeze({}) }),
});

export const AGENT_NAME = /^[A-Za-z0-9._ -]{1,40}$/;
export const cleanAgent = name => (typeof name === 'string' && AGENT_NAME.test(name.trim()) ? name.trim() : 'agent');

const toUnits = s => {
  const [w, f = ''] = String(s).split('.');
  return BigInt(w) * TNK + BigInt((f + '0'.repeat(18)).slice(0, 18) || '0');
};
const toTnk = u => {
  const w = u / TNK, f = (u % TNK).toString().padStart(18, '0').replace(/0+$/, '');
  return f ? `${w}.${f}` : `${w}`;
};
const AMOUNT = /^\d{1,12}(\.\d{1,18})?$/;
const valid = v => v === null || v === undefined || AMOUNT.test(String(v));

/** Merge saved limits over a network's defaults, keeping only well-formed values. */
export function spendLimits(saved = {}, network = 'testnet') {
  const base = SPEND_DEFAULTS[network === 'mainnet' ? 'mainnet' : 'testnet'];
  const pick = (src, d) => Object.fromEntries(['dailyTnk', 'weeklyTnk', 'dailyUsd', 'weeklyUsd']
    .map(k => [k, Object.hasOwn(src ?? {}, k) && valid(src[k]) ? (src[k] === null ? null : String(src[k])) : d[k] ?? null]));
  const agents = {};
  for (const [name, v] of Object.entries(saved?.agents ?? {})) if (AGENT_NAME.test(name) && v && typeof v === 'object') agents[name] = pick(v, {});
  return { ...pick(saved, base), agents };
}

export class SpendLedger {
  /** file: the ledger path. limits(): current limits (spendLimits shape). price(): a UsdPrice-style get(). */
  constructor({ file, limits, price = async () => null, now = Date.now }) {
    Object.assign(this, { file, limits, price, now, queue: Promise.resolve() });
  }

  #load() {
    if (!existsSync(this.file)) return [];
    try {
      const list = JSON.parse(readFileSync(this.file, 'utf8'))?.entries;
      return Array.isArray(list) ? list.filter(e => Number.isFinite(e?.at) && AMOUNT.test(String(e?.tnk)) && typeof e?.agent === 'string') : [];
    } catch { return []; }
  }

  #save(entries) {
    const cutoff = this.now() - KEEP;
    writeFileSync(this.file + '.tmp', JSON.stringify({ v: 1, entries: entries.filter(e => e.at >= cutoff) }), { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
  }

  #sum(entries, since, agent = null) {
    return entries.filter(e => e.at >= since && (agent === null || e.agent === agent)).reduce((n, e) => n + toUnits(e.tnk), 0n);
  }

  /** What the agent has spent and may still spend. */
  async summary(agent = null) {
    const entries = this.#load(), now = this.now(), limits = this.limits(), price = await this.price();
    const row = (spentDay, spentWeek, l) => ({
      spent24hTnk: toTnk(spentDay), spent7dTnk: toTnk(spentWeek),
      ...(unitsToUsd(spentDay, price) !== null && { spent24hUsd: unitsToUsd(spentDay, price), spent7dUsd: unitsToUsd(spentWeek, price) }),
      dailyTnk: l.dailyTnk ?? null, weeklyTnk: l.weeklyTnk ?? null, dailyUsd: l.dailyUsd ?? null, weeklyUsd: l.weeklyUsd ?? null,
    });
    const out = { all: row(this.#sum(entries, now - DAY), this.#sum(entries, now - WEEK), limits), agents: {} };
    const names = new Set([...entries.map(e => e.agent), ...Object.keys(limits.agents ?? {}), ...(agent ? [agent] : [])]);
    for (const name of names) out.agents[name] = row(this.#sum(entries, now - DAY, name), this.#sum(entries, now - WEEK, name), limits.agents?.[name] ?? {});
    return out;
  }

  /** Problems that stop `agent` sending `units` more (empty when allowed). */
  async #problems(entries, agent, units) {
    const now = this.now(), limits = this.limits(), problems = [];
    let price = null;
    const check = async (scope, l, who) => {
      for (const [key, window, word] of [['daily', DAY, 'day'], ['weekly', WEEK, 'week']]) {
        const spent = this.#sum(entries, now - window, who);
        const capTnk = l[key + 'Tnk'];
        if (capTnk != null && spent + units > toUnits(capTnk)) {
          problems.push(`${scope} limit is ${capTnk} TNK a ${word}; ${toTnk(spent)} TNK already sent in the last ${word === 'day' ? '24 hours' : '7 days'}.`);
        }
        const capUsd = l[key + 'Usd'];
        if (capUsd != null) {
          price ??= await this.price();
          const spentUsd = unitsToUsd(spent + units, price);
          if (spentUsd === null) problems.push(`${scope} limit is $${capUsd} a ${word}, and there is no confirmed dollar price to check it (${price?.reason ?? 'no price'}).`);
          else if (Number(spentUsd) > Number(capUsd)) problems.push(`${scope} limit is $${capUsd} a ${word}; this would bring it to $${spentUsd}.`);
        }
      }
    };
    await check('The agents\'', limits, null);
    if (limits.agents?.[agent]) await check(`${agent}'s`, limits.agents[agent], agent);
    return problems;
  }

  /**
   * Run `send` (which moves `amountTnk`) for `agent`, only if the limits allow it, and record it. Calls are serialized,
   * so two agents cannot both pass the check and together overspend. A failed send is not counted.
   */
  run({ agent, amountTnk, kind, ref = null }, send) {
    const task = this.queue.then(async () => {
      const units = toUnits(amountTnk);
      if (units === 0n) return send();
      const entries = this.#load();
      const problems = await this.#problems(entries, agent, units);
      if (problems.length) {
        throw Object.assign(new Error(`Over the agent spending limit: ${problems.join(' ')} Nothing was sent. Only the owner can raise it (config limits.agentSpend).`), { code: 'over_spend_limit' });
      }
      const result = await send();
      this.#save([...this.#load(), { at: this.now(), agent, tnk: toTnk(units), kind, ...(ref && { ref: String(ref).slice(0, 80) }) }]);
      return result;
    });
    this.queue = task.catch(() => {});
    return task;
  }
}
