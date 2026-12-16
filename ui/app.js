// TracVPN dashboard: connect, find exits, buy and manage plans, tip. The owner's own page, on 127.0.0.1.
//
// Design rules (see README "Dashboard"):
// - One clear connection state, always in words and an icon as well as color, announced to screen readers.
// - Honest scope: only apps set to use the proxy are covered, so the page says so next to every "Connected".
// - Money: one review screen with every line (price, fees, total, schedule, refund rules), then the total typed back.
//   The app checks the typed total against what the payment would move at that moment.
// - Exit operators' words (labels, error text) are data: shown as text, never as HTML, and marked as theirs.
import {
  h, clear, api, boot, prefs, setPref, getPref, fmt, btn, seg, field, row, card, stat, chip, table, modal, toast,
  copyText, go, rerender, drawer, icon, addr,
} from './core.js';

// ---------- state ----------
let ov = null;            // the overview: status, plans, usd, spend, doctor, saved exits
let busy = null;          // 'connecting' | 'disconnecting' while a proxy change runs
let dir = null;           // the last directory search
let dirLoading = null;    // the search in progress
let lastIp = null;        // { ip, at, port } from "Check what websites see"

async function poll() { ov = await api('overview'); }
async function overview(force) { if (force || !ov) await poll(); return ov; }

const st = () => ov?.status ?? {};
const real = () => st().real === true;
const usdOk = () => ov?.usd?.ok === true;
const proxy = () => st().proxy ?? { listening: false };
const chainOk = () => st().rpc?.ok === true;
const port = () => Number(getPref('proxyPort', 1080)) || 1080;
const HEX64 = /^[0-9a-f]{64}$/i;
const put = (el, ...kids) => { el.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false)); return el; };

// ---------- words ----------
const PLAN_STATE = {
  active: ['In use', 'ok'], ready: ['Ready to start', 'info'], inactive: ['Waiting', ''], ended: ['Ended', ''],
  unknown: ['Can’t check without a chain node', 'warn'],
};
const PART_STATE = {
  active: 'Active', active_next: 'Activated (starts soon)', ended: 'Used', refunded: 'Refunded', refundable: 'Refundable now',
  activatable: 'Can be activated', waiting: 'Waiting for its turn', not_found: 'Not on chain yet', unknown: 'Unknown',
};
const usdOf = tnk => (usdOk() && tnk != null && Number.isFinite(Number(tnk)) ? `≈ $${(Number(tnk) * Number(ov.usd.usdPerTnk)).toFixed(2)}` : null);
const tnkText = v => (v == null ? '—' : `${fmt.num(v)} TNK`);
function money(v, { strong = true } = {}) {
  const u = usdOf(v);
  return h('span', { class: 'amt' }, h(strong ? 'b' : 'span', { text: tnkText(v) }), u ? h('small', { class: 'muted', text: ' ' + u }) : null);
}
function savedNameOf(key) {
  for (const [n, k] of Object.entries(ov?.saved ?? {})) if (k === key) return n;
  return null;
}
const labelOf = key => dir?.exits?.find(e => e.exitKey === key)?.label ?? null;
const exitName = key => savedNameOf(key) ?? labelOf(key) ?? (key ? key.slice(0, 8) + '…' + key.slice(-4) : 'Unknown exit');
const planWord = p => (p === 'day' ? 'Day pass' : p === 'month' ? 'Month' : p);

// ---------- connection ----------
async function connectTo(target) {
  busy = 'connecting';
  rerender();
  try {
    const r = await api('connect', { ...target, port: port() });
    lastIp = null;
    toast(r.already ? 'Already connected.' : `Connected. Proxy: 127.0.0.1:${r.port ?? port()}`, 'ok');
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    busy = null;
    await poll().catch(() => {});
    rerender();
  }
}
async function disconnect() {
  busy = 'disconnecting';
  rerender();
  try { await api('disconnect'); lastIp = null; toast('Disconnected. Your apps use your normal connection again.'); } catch (e) { toast(e.message, 'bad'); }
  busy = null;
  await poll().catch(() => {});
  rerender();
}
async function checkIp(btnEl) {
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = 'Checking…'; }
  try { const r = await api('checkIp'); lastIp = { ip: r.ip, at: Date.now(), port: r.port }; } catch (e) { toast(e.message, 'bad'); }
  rerender();
}

/** Plans that can carry traffic now, and saved exits: the choices for "Connect". */
function connectChoices() {
  const plans = (ov?.plans?.plans ?? []).filter(p => p.state === 'active' || p.state === 'ready');
  const saved = Object.entries(ov?.saved ?? {});
  return { plans, saved };
}
async function connectDialog() {
  const { plans, saved } = connectChoices();
  if (plans.length === 1 && !saved.length) return connectTo({ planId: plans[0].planId });
  const options = [
    ...plans.map(p => ({ value: 'plan:' + p.planId, ico: 'ticket', title: `${planWord(p.plan)} · ${exitName(p.exitKey)}`, sub: `${PLAN_STATE[p.state]?.[0] ?? p.state}${p.left ? ` · ${p.left} left` : ''}`, group: 'Your plans' })),
    ...saved.map(([n, k]) => ({ value: 'exit:' + k, ico: 'globe', title: n, sub: 'Saved exit · free access', group: 'Saved exits' })),
  ];
  const lastUsed = getPref('lastConnect', '');
  const pickValue = options.some(o => o.value === lastUsed) ? lastUsed : options[0]?.value;
  const list = h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Connect with' }, options.map(o => h('label', { class: 'choice' },
    h('input', { type: 'radio', name: 'connect-with', value: o.value, checked: o.value === pickValue }), icon(o.ico),
    h('span', null, h('strong', { text: o.title }), h('small', { text: o.sub })))));
  const choice = await modal('Connect', h('div', { class: 'form' },
    options.length ? list : h('p', { class: 'empty', text: 'No plan or saved exit yet. Find an exit first: free ones need no payment.' }),
    h('p', { class: 'muted small', text: `The proxy listens on 127.0.0.1:${port()} (change the port in Settings).` })), [
    { label: 'Find exits', value: 'find' },
    ...(options.length ? [{ label: 'Connect', kind: 'primary', run: () => list.querySelector('input:checked')?.value ?? false }] : []),
  ]);
  if (choice === 'find') return go('exits');
  if (!choice) return;
  setPref('lastConnect', choice, { render: false });
  const [kind, id] = choice.split(':');
  return connectTo(kind === 'plan' ? { planId: id } : { exit: id });
}

function heroCard() {
  const p = proxy();
  const on = p.listening === true;
  const state = busy ?? (on ? 'on' : 'off');
  const words = {
    off: ['Not connected', 'Your apps use your normal internet connection.'],
    connecting: ['Connecting…', 'Reaching the exit over the peer-to-peer network. This can take a few seconds.'],
    disconnecting: ['Disconnecting…', 'Closing the proxy.'],
    on: [`Connected through ${exitName(p.exitKey ?? (ov?.plans?.plans ?? []).find(x => x.planId === p.planId)?.exitKey)}`,
      p.free ? 'Free access: no payment. The admission renews by itself while you stay connected.' : 'Using your plan.'],
  }[state];
  const plan = p.planId ? (ov?.plans?.plans ?? []).find(x => x.planId === p.planId) : null;
  const proxyUrl = `socks5h://127.0.0.1:${p.port ?? port()}`;
  const hero = h('section', { class: `card hero hero-${state}` },
    h('div', { class: 'hero-main' },
      h('div', { class: 'hero-mark', 'aria-hidden': 'true' }, icon(state === 'on' ? 'shieldCheck' : 'shield')),
      h('div', { class: 'hero-text', role: 'status', 'aria-live': 'polite' },
        h('div', { class: 'hero-kicker', text: state === 'on' ? (p.free ? 'Free exit' : 'Paid plan') : 'TracVPN' }),
        h('h2', { text: words[0] }), h('p', { text: words[1] })),
      h('div', { class: 'hero-actions' },
        state === 'on' ? btn('Disconnect', disconnect, { kind: 'big' })
          : btn(state === 'off' ? 'Connect' : words[0], connectDialog, { kind: 'primary big', disabled: state !== 'off' }))),
    state === 'on' ? h('div', { class: 'hero-detail' },
      h('div', { class: 'hero-proxy' }, h('span', { class: 'muted small', text: 'Proxy address for your apps' }),
        h('button', { type: 'button', class: 'proxy-addr mono', title: 'Copy', onclick: () => copyText(proxyUrl) }, proxyUrl, h('span', { class: 'copy-hint', text: 'Copy' }))),
      h('div', null, h('span', { class: 'muted small', text: plan ? 'Plan time left' : p.until ? 'Admitted until' : '' }),
        h('div', null, plan ? `${plan.left ?? '—'}${plan.endsAt ? ` (ends ${plan.endsAt})` : ''}` : p.until ? fmt.time(p.until) : '')),
      h('div', null, h('span', { class: 'muted small', text: 'What websites see' }),
        h('div', null, lastIp ? h('b', { class: 'mono', text: lastIp.ip }) : null, ' ',
          btn(lastIp ? 'Check again' : 'Check my IP', e => checkIp(e.currentTarget), { kind: 'sm' })))) : null,
    h('p', { class: 'hero-scope small' }, icon('plug'),
      ' Only apps set to use the proxy go through TracVPN. ', h('a', { href: '#/apps', text: 'Set up your apps' }), '.'));
  return hero;
}

// ---------- home ----------
async function homePage(page) {
  await overview();
  const s = st();
  const checks = (ov.doctor?.checks ?? []).filter(c => !c.ok);
  const plans = ov.plans?.plans ?? [];
  const live = plans.filter(p => p.state === 'active' || p.state === 'ready');
  const spend = ov.spend?.all;
  put(page, heroCard());
  put(page, h('div', { class: 'stats' },
    stat('Network', s.real ? 'Mainnet' : 'Testnet', { sub: s.real ? 'Real TNK' : 'Test TNK, no value', tone: s.real ? 'warn' : '' }),
    stat('Balance', s.balance != null ? fmt.num(s.balance) : '—', { unit: s.balance != null ? 'TNK' : null,
      sub: s.balance != null ? (usdOf(s.balance) ?? (s.balanceVia ? `via the ${s.balanceVia}` : '')) : 'Needs a chain connection' }),
    stat('Plans in use', String(live.length), { sub: plans.length ? `${plans.length} in all` : 'Free exits need none' }),
    stat('Exits online', s.exitsOnline == null ? '…' : String(s.exitsOnline), { sub: s.exitsOnline == null ? 'Counting listed exits' : 'Listed in the directory' }),
    stat('Agents spent today', spend ? fmt.num(spend.spent24hTnk) : '—', { unit: spend ? 'TNK' : null,
      sub: spend?.dailyTnk != null ? `limit ${spend.dailyTnk} TNK a day` : 'No daily limit' })));

  const grid = h('div', { class: 'grid' });
  if (checks.length) {
    grid.append(card('Setup', h('ul', { class: 'checks' }, checks.map(c => h('li', { class: c.check.includes('paid plans only') ? 'paid' : 'todo' },
      h('span', { class: 'check-mark', 'aria-hidden': 'true', text: c.check.includes('paid plans only') ? '○' : '!' }),
      h('div', null, h('strong', { text: c.check.replace(' (paid plans only)', '') }),
        c.check.includes('paid plans only') ? chip('Paid plans only') : null,
        h('div', { class: 'muted small', text: c.detail }), c.fix ? h('div', { class: 'small fix', text: c.fix }) : null)))),
    { cls: 'span-6', sub: ov.doctor?.ok ? 'Free exits work now' : 'Needs attention' }));
  }
  grid.append(card('Your plans', plans.length ? h('div', { class: 'list' }, plans.slice(0, 5).map(p => h('a', { class: 'click plan-row', href: '#/plans' },
    h('span', null, h('strong', { text: `${planWord(p.plan)} · ${exitName(p.exitKey)}` }), h('small', { class: 'muted', text: p.left && p.state !== 'ended' ? ` ${p.left} left` : '' })),
    planChip(p.state))))
    : h('div', { class: 'empty' }, h('p', { text: 'No plans. Free exits need none.' }), btn('Find exits', () => go('exits'), { kind: 'sm' })),
  { cls: 'span-6', actions: plans.length ? h('a', { href: '#/plans', class: 'small', text: 'All plans' }) : null }));
  grid.append(card('Wallet', h('dl', { class: 'facts' },
    h('dt', { text: 'Address' }), h('dd', null, s.address ? addr(s.address) : '—'),
    h('dt', { text: 'This device' }), h('dd', null, ov.deviceKey ? h('span', { class: 'addr copyable mono', title: 'Your device key: give it to an operator for invite-only free access. Click to copy.', onclick: () => copyText(ov.deviceKey), text: ov.deviceKey.slice(0, 16) + '…' }) : '—'),
    h('dt', { text: 'Chain' }), h('dd', null, chainOk() ? `Connected (epoch ${s.rpc.epoch})` : h('span', { class: 'muted', text: 'Not connected: needed for paid plans only' })),
    h('dt', { text: 'Dollar values' }), h('dd', null, usdOk() ? `$${ov.usd.usdPerTnk} per TNK, from your Gator node` : h('span', { class: 'muted', text: s.real ? 'Off (see Settings)' : 'Test TNK has no dollar value' }))),
  { cls: 'span-6' }));
  if (s.exit?.running) {
    const x = s.exit;
    grid.append(card('Your exit', h('dl', { class: 'facts' },
      h('dt', { text: 'Exit key' }), h('dd', null, h('span', { class: 'addr copyable mono', onclick: () => copyText(x.exitKey), text: x.exitKey.slice(0, 16) + '…' })),
      h('dt', { text: 'Devices' }), h('dd', { text: `${x.subscribedDevices ?? 0} paid, ${x.freeDevices ?? 0} free` }),
      h('dt', { text: 'Free access' }), h('dd', { text: x.free === 'off' ? 'Off' : x.free }),
      h('dt', { text: 'Earned' }), h('dd', { text: x.earnedUnits ? `${fmt.num(Number(BigInt(x.earnedUnits)) / 1e18)} TNK` : '—' })), { cls: 'span-6', sub: 'Running on this computer' }));
  }
  page.append(grid);
}
function planChip(state) {
  const [label, tone] = PLAN_STATE[state] ?? [state, ''];
  return chip(label, tone);
}

// ---------- find exits ----------
async function loadDirectory(fresh) {
  if (!dirLoading) {
    dirLoading = api('directory', { fresh }).then(r => { dir = r; }).catch(e => { toast(e.message, 'bad'); }).finally(() => { dirLoading = null; rerender(); });
  }
  return dirLoading;
}
function exitPrices(e) {
  const plans = Object.entries(e.prices ?? {});
  if (!plans.length) return null;
  return h('div', { class: 'prices' }, plans.map(([p, v]) => h('div', { class: 'price-row' },
    h('span', { class: 'muted', text: planWord(p) }), h('b', { text: `${fmt.num(v)} TNK` }),
    e.pricesShownUsd?.[p] ? h('small', { class: 'muted', text: ' ≈ ' + e.pricesShownUsd[p] }) : null)));
}
function freeChip(free) {
  if (!free) return null;
  return chip(free.access === 'open' ? `Free${free.dailyGb ? ` · ${free.dailyGb} GB a day` : ''}` : 'Free by invitation', 'ok');
}
function exitCard(e) {
  const name = savedNameOf(e.exitKey) ?? e.label;
  const canFree = e.free?.access === 'open';
  return h('article', { class: 'card exit-card' },
    h('div', { class: 'body' },
      h('div', { class: 'exit-head' },
        h('div', null, h('h3', { text: name ?? 'Unnamed exit' }), h('span', { class: 'mono small muted', text: e.exitKey.slice(0, 12) + '…' })),
        freeChip(e.free)),
      exitPrices(e) ?? (e.free ? null : h('p', { class: 'muted small', text: 'No prices given.' })),
      h('div', { class: 'exit-meta small' },
        e.bondTnk != null ? h('span', { title: 'TNK the operator holds at the payout address they signed for. A deposit is no proof of honesty, and it can move.' }, 'Deposit ', h('b', { text: `${fmt.num(e.bondTnk)} TNK` })) : h('span', { class: 'muted', text: 'No deposit' }),
        e.feeBps ? h('span', { class: 'muted', text: `Platform fee ${e.feeBps / 100}%` }) : null),
      h('div', { class: 'toolbar' },
        canFree ? btn('Connect free', () => connectTo({ exit: e.exitKey }), { kind: 'primary sm', disabled: !!busy }) : null,
        btn('Details', () => go('exit', e.exitKey), { kind: 'sm' }))));
}
async function exitsPage(page) {
  await overview();
  if (!dir && !dirLoading) loadDirectory(false);
  const view = getPref('exitFilter', 'all');
  const sort = getPref('exitSort', 'free');
  const keyInput = h('input', { type: 'text', class: 'mono', placeholder: 'Paste an exit key (64 characters)', 'aria-label': 'Exit key', autocomplete: 'off' });
  const openKey = () => {
    const k = keyInput.value.trim().toLowerCase();
    if (!HEX64.test(k)) return toast('An exit key is 64 characters, 0-9 and a-f. Ask the operator for it.', 'bad');
    go('exit', k);
  };
  keyInput.addEventListener('keydown', ev => { if (ev.key === 'Enter') openKey(); });
  put(page, h('div', { class: 'toolbar find-bar' }, keyInput, btn('Open', openKey, { kind: 'sm' })));

  const saved = Object.entries(ov.saved ?? {});
  if (saved.length) {
    put(page, card('Saved exits', h('div', { class: 'list' }, saved.map(([n, k]) => h('div', { class: 'toolbar' },
      h('strong', { text: n }), h('span', { class: 'mono small muted grow', text: k.slice(0, 16) + '…' }),
      btn('Connect', () => connectTo({ exit: k }), { kind: 'sm', disabled: !!busy }), btn('Details', () => go('exit', k), { kind: 'sm' }))))));
  }

  const head = h('div', { class: 'toolbar' },
    h('h2', { class: 'section-title', text: 'Listed exits' }),
    seg([['all', 'All'], ['free', 'Free'], ['paid', 'Paid']], view, v => setPref('exitFilter', v)),
    h('select', { 'aria-label': 'Sort exits', onchange: ev => setPref('exitSort', ev.target.value) },
      [['free', 'Free first'], ['price', 'Lowest day price'], ['bond', 'Largest deposit'], ['name', 'Name']].map(([v, l]) => h('option', { value: v, selected: v === sort, text: l }))),
    h('span', { class: 'grow' }),
    dir?.cachedAt ? h('span', { class: 'muted small' }, 'Searched ', fmt.time(dir.cachedAt)) : null,
    btn(dirLoading ? 'Searching…' : 'Search again', () => loadDirectory(true), { kind: 'sm', disabled: !!dirLoading }));
  put(page, head);
  put(page, h('p', { class: 'note small' }, 'Exits list themselves. Names are the operators’ own words, not checked. ',
    'Traffic through an exit leaves from the operator’s internet connection, and they can see which sites you reach (not the content of encrypted pages).'));
  if (!dir) {
    put(page, h('div', { class: 'searching', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Asking listed exits for their terms… this takes up to 15 seconds.'));
    return;
  }
  let exits = [...(dir.exits ?? [])];
  if (view === 'free') exits = exits.filter(e => e.free);
  if (view === 'paid') exits = exits.filter(e => Object.keys(e.prices ?? {}).length);
  const dayPrice = e => (e.prices?.day != null ? Number(e.prices.day) : Infinity);
  exits.sort(sort === 'price' ? (a, b) => dayPrice(a) - dayPrice(b)
    : sort === 'bond' ? (a, b) => Number(b.bondTnk ?? -1) - Number(a.bondTnk ?? -1)
      : sort === 'name' ? (a, b) => String(a.label ?? '~').localeCompare(String(b.label ?? '~'))
        : (a, b) => (b.free ? 1 : 0) - (a.free ? 1 : 0));
  if (dir.hiddenBelowBond) put(page, h('p', { class: 'muted small', text: `${dir.hiddenBelowBond} exit(s) hidden: they hold less than your minimum deposit of ${dir.minBondTnk} TNK (Settings).` }));
  put(page, exits.length ? h('div', { class: 'exit-grid' }, exits.map(exitCard))
    : h('div', { class: 'empty' }, h('p', { text: dir.exits?.length ? 'No exits match this filter.' : `No listed exits answered on ${dir.network}. Try again in a minute, or paste an exit key you got from an operator.` })));
}

// ---------- one exit ----------
async function exitPage(page, key) {
  await overview();
  if (!HEX64.test(key ?? '')) { put(page, h('div', { class: 'note bad', text: 'That is not an exit key.' })); return; }
  put(page, h('div', { class: 'searching', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Asking the exit for its terms…'));
  let info;
  try { info = await api('exitInfo', { exit: key }); } catch (e) { clear(page); put(page, h('div', { class: 'note bad', text: e.message }), h('div', { class: 'toolbar' }, btn('Back to exits', () => go('exits')), btn('Try again', () => rerender(), { kind: 'ghost' }))); return; }
  clear(page);
  const name = savedNameOf(key) ?? info.label;
  const priced = Object.keys(info.prices ?? {});
  const connected = proxy().listening && proxy().exitKey === key;
  put(page, h('div', { class: 'exit-title' },
    h('div', null, h('h2', { text: name ?? 'Unnamed exit' }), info.label && savedNameOf(key) ? h('div', { class: 'muted small', text: `Listed as “${info.label}” (the operator’s words)` }) : info.label ? h('div', { class: 'muted small', text: 'Name given by the operator, not checked' }) : null),
    freeChip(info.free), connected ? chip('Connected', 'ok') : null));
  const grid = h('div', { class: 'grid' });
  grid.append(card('Terms', h('dl', { class: 'facts' },
    h('dt', { text: 'Exit key' }), h('dd', null, h('span', { class: 'addr copyable mono', onclick: () => copyText(key), title: key, text: key.slice(0, 20) + '…' })),
    h('dt', { text: 'Operator' }), h('dd', null, addr(info.operator)),
    h('dt', { text: 'Free access' }), h('dd', { text: info.free ? `${info.free.access === 'open' ? 'Anyone' : 'By invitation'}${info.free.dailyGb ? `, ${info.free.dailyGb} GB a day` : ''}${info.free.sessionMinutes ? `, renews every ${info.free.sessionMinutes} min` : ''}` : 'None' }),
    ...priced.flatMap(p => [h('dt', { text: planWord(p) }), h('dd', null, money(info.prices[p]), info.pricesUsd?.[p] ? h('small', { class: 'muted', text: ` (set as $${info.pricesUsd[p]})` }) : null)]),
    h('dt', { text: 'Platform fee' }), h('dd', { text: info.fee?.bps ? `${info.fee.bps / 100}%` : 'None' }),
    h('dt', { text: 'Deposit' }), h('dd', { text: info.bond ? 'Signed by the operator (see Find exits for the amount held)' : 'None' })), { cls: 'span-6' }));

  const actions = h('div', { class: 'form' });
  if (info.free?.access === 'open') actions.append(btn(connected ? 'Connected' : 'Connect free', () => connectTo({ exit: key }), { kind: 'primary', disabled: connected || !!busy }));
  if (info.free?.access === 'invite') {
    actions.append(h('p', { class: 'small', text: 'Free by invitation: give the operator your device key, then connect.' }),
      h('div', { class: 'toolbar' }, btn('Copy my device key', () => copyText(ov.deviceKey ?? ''), { kind: 'sm', disabled: !ov.deviceKey }),
        btn('Connect', () => connectTo({ exit: key }), { kind: 'sm', disabled: connected || !!busy })));
  }
  for (const p of priced) {
    actions.append(btn(`Buy ${planWord(p).toLowerCase()}`, () => buyFlow(key, p), { kind: 'money', disabled: !chainOk(),
      title: chainOk() ? null : 'Paid plans need a Trac node with escrow (see Setup on the Connection page).' }));
  }
  if (priced.length && !chainOk()) actions.append(h('p', { class: 'muted small', text: 'Buying needs a Trac node with escrow, which isn’t set up. Free access works without one.' }));
  actions.append(h('div', { class: 'toolbar' },
    btn(savedNameOf(key) ? 'Rename' : 'Save', () => saveFlow(key, name), { kind: 'sm' }),
    savedNameOf(key) ? btn('Forget', () => forgetExit(key), { kind: 'sm ghost' }) : null,
    btn('Tip the operator', () => tipFlow({ exit: key, who: name ?? 'this operator' }), { kind: 'sm' })));
  grid.append(card('Use this exit', actions, { cls: 'span-6' }));
  page.append(grid);
}
async function saveFlow(key, suggested) {
  const input = h('input', { type: 'text', maxLength: 32, value: savedNameOf(key) ?? (suggested ?? '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 32), placeholder: 'e.g. home-exit' });
  const name = await modal('Save this exit', h('div', { class: 'form' }, field('Name', input, 'Letters, numbers, - and _. Only you see it.')), [
    { label: 'Cancel', value: null },
    { label: 'Save', kind: 'primary', run: () => {
      const v = input.value.trim();
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(v)) throw new Error('Use letters, numbers, - and _ (up to 32).');
      return v;
    } }]);
  if (!name) return;
  try {
    const old = savedNameOf(key);
    if (old && old !== name) await api('saveExit', { name: old, exit: null });
    await api('saveExit', { name, exit: key });
    toast('Saved');
  } catch (e) { toast(e.message, 'bad'); }
  await poll();
  rerender();
}
async function forgetExit(key) {
  try { await api('saveExit', { name: savedNameOf(key), exit: null }); toast('Removed from saved exits'); } catch (e) { toast(e.message, 'bad'); }
  await poll();
  rerender();
}

// ---------- money ----------
function typeBack(total) {
  const input = h('input', { type: 'text', inputMode: 'decimal', placeholder: String(total), class: 'mono amount-input', autocomplete: 'off', 'aria-label': `Type ${total} to confirm` });
  return { input, el: field(`To confirm, type ${total}`, input, real() ? 'This is real TNK on Trac mainnet.' : 'This is testnet TNK, with no value.') };
}
function facts(rows) {
  return h('dl', { class: 'facts fee-breakdown' }, rows.filter(Boolean).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', null, v)]));
}
const withUsd = (q, key) => `${q[key + 'Tnk']} TNK${q[key + 'Usd'] ? ` (≈ ${q[key + 'Usd']})` : ''}`;

/** Buy a plan: one review screen with every line, then the total typed back. */
async function buyFlow(exitKey, plan, { renewOf } = {}) {
  let q;
  try { q = await api('quote', { exit: exitKey, plan }); } catch (e) { return toast(e.message, 'bad'); }
  const c = typeBack(q.totalTnk);
  const blocked = !q.enough ? `Your balance (${q.balanceTnk} TNK) is not enough for ${q.totalTnk} TNK.`
    : !q.withinLimit ? `This is over your limit of ${q.limitTnk} TNK per plan. Raise it at the command line: tracvpn config limits.${real() ? 'mainnetMaxPlanTnk' : 'maxPlanTnk'} <TNK>` : null;
  const schedule = h('table', { class: 't schedule' },
    h('thead', null, h('tr', null, ['Part', 'Amount', 'Starts', 'Refundable if not activated'].map(t => h('th', { text: t })))),
    h('tbody', null, q.schedule.map(t => h('tr', null, h('td', { text: String(t.k + 1) }), h('td', { class: 'mono', text: `${t.amount} TNK` }),
      h('td', { text: t.startsInEpochs <= 0 ? 'Now' : t.startsAt }), h('td', { text: t.refundableAt })))));
  const done = await modal(`${renewOf ? 'Renew' : 'Buy'}: ${q.label} from ${exitName(exitKey)}`, h('div', { class: 'form' },
    h('div', { class: 'money-summary' }, h('span', { text: 'You pay now' }), h('span', { class: 'price' }, h('b', { text: q.totalTnk }), ' TNK'),
      q.totalUsd ? h('span', { class: 'muted', text: `≈ ${q.totalUsd}` }) : null, h('span', null, 'for ', h('strong', { text: `${q.length} of VPN` }))),
    facts([
      ['Plan price', withUsd(q, 'price') + (q.exitPriceUsd ? ` (the exit asks $${q.exitPriceUsd})` : '')],
      Number(q.platformFeeTnk) > 0 ? ['Platform fee', `${q.platformFeeTnk} TNK`] : null,
      ['Trac network fees', `${withUsd(q, 'networkFee')} (never returned)`],
      ['Total', h('b', { text: withUsd(q, 'total') })],
      ['Your balance', withUsd(q, 'balance')],
      ['Paid as', q.tranches > 1 ? `${q.tranches} locks of ${q.trancheLength}` : 'One lock'],
      ['Operator', addr(q.operator)],
    ]),
    q.tranches > 1 ? schedule : null,
    h('ul', { class: 'terms' }, q.terms.map(t => h('li', { text: t }))),
    blocked ? h('p', { class: 'note bad', text: blocked }) : null,
    h('p', { class: 'note warn', text: 'Paying locks TNK in escrow on the Trac network. Keep this page open until it finishes: it can take a few minutes.' }),
    blocked ? null : c.el), [
    { label: 'Cancel', value: false },
    ...(blocked ? [] : [{ label: `Pay ${q.totalTnk} TNK`, kind: 'money', run: async () => {
      if (c.input.value.trim() !== String(q.totalTnk)) throw new Error(`Type exactly ${q.totalTnk} to confirm.`);
      const r = renewOf ? await api('renew', { planId: renewOf, confirmTnk: c.input.value.trim() })
        : await api('buy', { exit: exitKey, plan, confirmTnk: c.input.value.trim() });
      toast(r.activation?.untrustedError ? `Paid. The exit has not activated it yet (it said: ${r.activation.untrustedError}). See Plans.` : 'Paid. Your plan is ready: connect from the Connection page.', r.activation?.untrustedError ? '' : 'ok');
      return true;
    } }]),
  ], { wide: true });
  if (done) { await poll(); go('plans'); }
}

/** Refund locks no exit activated. */
async function refundFlow(target = 'all') {
  let q;
  try { q = await api('refundQuote', { target }); } catch (e) { return toast(e.message, 'bad'); }
  if (!q.refundable.length) {
    return modal('Nothing to refund right now', h('div', { class: 'form' },
      h('p', { text: 'Only parts no exit activated can be refunded, after their refund time.' }),
      q.later.length ? facts(q.later.map(l => [`${l.amountTnk} TNK`, `refundable ${l.refundableAt}`])) : null,
      q.notRefundable.length ? h('p', { class: 'muted small', text: `${q.notRefundable.length} part(s) can’t be refunded (activated or already refunded).` }) : null));
  }
  const c = typeBack(q.refundTnk);
  const done = await modal('Refund unused parts', h('div', { class: 'form' },
    h('div', { class: 'money-summary' }, h('span', { text: 'You get back' }), h('span', { class: 'price' }, h('b', { text: q.refundTnk }), ' TNK'),
      h('span', { text: `from ${q.refundable.length} part(s) no exit activated` })),
    h('p', { class: 'muted small', text: q.note }), c.el), [
    { label: 'Cancel', value: false },
    { label: `Refund ${q.refundTnk} TNK`, kind: 'money', run: async () => {
      if (c.input.value.trim() !== String(q.refundTnk)) throw new Error(`Type exactly ${q.refundTnk} to confirm.`);
      const r = await api('refund', { target, confirmTnk: c.input.value.trim() });
      toast(r.failed?.length ? `Refunded ${r.refundedTnk} TNK; ${r.failed.length} part(s) failed. Try again later.` : `Refunded ${r.refundedTnk} TNK to your wallet.`, r.failed?.length ? 'bad' : 'ok');
      return true;
    } }]);
  if (done) { await poll(); rerender(); }
}

/** Tip an exit's operator, or TracVPN itself: a transfer sent at once. Amount first, then the total typed back. */
async function tipFlow({ exit = null, who }) {
  const platform = !exit;
  const amount = h('input', { type: 'text', inputMode: 'decimal', class: 'mono amount-input', value: getPref('tipLast', '1'), autocomplete: 'off', 'aria-label': 'Tip in TNK, or dollars with a $' });
  // 1 TNK by default: the 0.03 TNK network fee is then a small share of the tip.
  const presets = h('div', { class: 'pills' }, ['1', '2', '5'].map(v => h('button', { type: 'button', class: 'pillbtn', text: v + ' TNK', onclick: () => { amount.value = v; } })));
  const pick = await modal(platform ? 'Support TracVPN' : `Tip ${who}`, h('div', { class: 'form' },
    h('p', { text: platform ? 'A thank-you to the people who build TracVPN. It goes straight to TracVPN’s address.' : 'A thank-you to the operator who runs this exit. It goes straight to their wallet.' }),
    presets, field('Tip (TNK)', amount, usdOk() ? 'Or type a dollar amount, like $2: it is converted at your Gator node’s confirmed price.' : null)), [
    { label: 'Cancel', value: null },
    { label: 'Next', kind: 'primary', run: () => {
      const v = amount.value.trim();
      const usd = /^\$\s*(\d+(\.\d{1,2})?)$/.exec(v);
      if (usd && Number(usd[1]) > 0) {
        if (!usdOk()) throw new Error('Dollar amounts need a confirmed price from your Gator node.');
        return { amountUsd: usd[1] };
      }
      if (!/^\d+(\.\d+)?$/.test(v) || Number(v) <= 0) throw new Error('Give a tip in TNK, like 1 or 2.');
      return { amount: v };
    } }]);
  if (!pick) return;
  let q;
  try { q = await api('tipQuote', { ...(exit && { exit }), to: platform ? 'platform' : 'operator', ...pick }); } catch (e) { return toast(e.message, 'bad'); }
  const c = typeBack(q.totalTnk);
  const done = await modal(`Send ${q.amountTnk} TNK to ${who}`, h('div', { class: 'form' },
    h('div', { class: 'money-summary' }, h('span', { text: 'You send' }), h('span', { class: 'price' }, h('b', { text: q.totalTnk }), ' TNK'), h('span', null, 'to ', h('strong', { text: who }))),
    facts([['Tip', withUsd(q, 'amount')], ['Trac network fee', withUsd(q, 'networkFee')], ['Total', h('b', { text: withUsd(q, 'total') })],
      ['Your balance', withUsd(q, 'balance')], q.usdPerTnk ? ['Dollar price', `$${q.usdPerTnk} per TNK, confirmed by your Gator node`] : null]),
    q.enough === false ? h('p', { class: 'note bad', text: `Your balance (${q.balanceTnk} TNK) is not enough.` }) : null,
    h('p', { class: 'note warn', text: 'A tip is sent right away and can’t be refunded or undone.' }), c.el), [
    { label: 'Cancel', value: false },
    { label: `Send ${q.totalTnk} TNK`, kind: 'money', run: async () => {
      if (c.input.value.trim() !== String(q.totalTnk)) throw new Error(`Type exactly ${q.totalTnk} to confirm.`);
      const r = await api('tip', { ...(exit && { exit }), to: platform ? 'platform' : 'operator', amount: q.amountTnk, confirmTnk: c.input.value.trim() });
      setPref('tipLast', q.amountTnk, { render: false });
      toast(r.confirmed ? `Thank you! ${q.amountTnk} TNK sent.` : `Sent to the network; not confirmed yet. Transaction ${String(r.tx).slice(0, 10)}…`, r.confirmed ? 'ok' : '');
      return true;
    } }], { wide: true });
  if (done) rerender();
}

// ---------- plans ----------
async function plansPage(page) {
  await overview(true);
  const plans = ov.plans?.plans ?? [];
  if (ov.plans?.error) put(page, h('div', { class: 'note bad', text: ov.plans.error }));
  if (!chainOk() && plans.length) put(page, h('div', { class: 'note warn', text: 'No chain connection: plan states and time left can’t be checked right now.' }));
  if (!plans.length) {
    put(page, h('div', { class: 'empty big-empty' }, icon('ticket'), h('h2', { text: 'No plans' }),
      h('p', { text: 'A plan pays an exit for a day or a month of VPN. Free exits need none.' }), btn('Find exits', () => go('exits'), { kind: 'primary' })));
    return;
  }
  put(page, table({
    id: 'plans', rowKey: p => p.planId, rows: plans, onRow: p => planDrawer(p.planId),
    columns: [
      { key: 'plan', label: 'Plan', value: p => p.plan, render: p => h('strong', { text: planWord(p.plan) }) },
      { key: 'exit', label: 'Exit', value: p => exitName(p.exitKey), render: p => exitName(p.exitKey) },
      { key: 'state', label: 'State', value: p => p.state, render: p => planChip(p.state) },
      { key: 'left', label: 'Time left', value: p => p.leftEpochs ?? -1, render: p => (p.state === 'ended' ? '—' : p.left ?? '—') },
      { key: 'ends', label: 'Ends', value: p => p.leftEpochs ?? -1, render: p => p.endsAt ?? '—' },
      { key: 'parts', label: 'Paid parts', align: 'end', value: p => p.tranchesBought, render: p => `${p.tranchesBought} of ${p.tranches}` },
    ],
  }));
}
function planDrawer(planId) {
  drawer('Plan', async (body, setTitle) => {
    const p = (ov.plans?.plans ?? []).find(x => x.planId === planId);
    clear(body);
    if (!p) { body.append(h('p', { class: 'empty', text: 'This plan is gone.' })); return; }
    setTitle(`${planWord(p.plan)} · ${exitName(p.exitKey)}`);
    const connected = proxy().planId === p.planId;
    put(body,
      h('div', { class: 'toolbar' }, planChip(p.state), connected ? chip('Connected', 'ok') : null, p.shared ? chip('Shared to this device') : null),
      facts([['Time left', p.state === 'ended' ? 'Ended' : p.left ?? '—'], ['Ends', p.endsAt ?? '—'], ['Paid parts', `${p.tranchesBought} of ${p.tranches}`],
        ['Exit', h('a', { href: '#/exit/' + p.exitKey, text: exitName(p.exitKey) })], ['Plan ID', h('span', { class: 'addr copyable mono', onclick: () => copyText(p.planId), text: p.planId.slice(0, 16) + '…' })]]),
      h('h3', { text: 'Parts' }),
      h('div', { class: 'list parts' }, p.detail.map(t => h('div', null,
        h('div', { class: 'toolbar' }, h('strong', { text: `Part ${t.k + 1}` }), h('span', { class: 'grow' }), chip(PART_STATE[t.state] ?? t.state, t.state === 'refundable' ? 'warn' : t.state === 'active' ? 'ok' : '')),
        t.note ? h('div', { class: 'muted small', text: t.note }) : null,
        t.lockId ? h('div', { class: 'mono small muted copyable', title: 'Lock ID: click to copy', onclick: () => copyText(t.lockId), text: 'Lock ' + t.lockId.slice(0, 16) + '…' }) : null))),
      h('div', { class: 'toolbar drawer-actions' },
        (p.state === 'active' || p.state === 'ready') && !connected ? btn('Connect', () => connectTo({ planId: p.planId }), { kind: 'primary', disabled: !!busy }) : null,
        connected ? btn('Disconnect', disconnect) : null,
        btn('Renew', () => buyFlow(p.exitKey, p.plan, { renewOf: p.planId }), { kind: 'money', disabled: !chainOk() }),
        p.detail.some(t => t.state === 'refundable') ? btn('Refund unused parts', () => refundFlow(p.planId), { kind: 'money' }) : null));
  });
}
async function recoverFlow() {
  try {
    const r = await api('recover');
    toast(r.report?.length ? `Checked ${r.report.length} interrupted purchase(s). See the plan list.` : 'No interrupted purchases.', 'ok');
  } catch (e) { toast(e.message, 'bad'); }
  await poll();
  rerender();
}

// ---------- tips ----------
async function tipsPage(page) {
  await overview();
  let r = { tips: [] };
  try { r = await api('tips', { limit: 100 }); } catch (e) { put(page, h('div', { class: 'note bad', text: e.message })); }
  put(page, card('Say thanks', h('div', { class: 'form' },
    h('p', { text: 'Tips are plain TNK transfers, sent right away. Tip an exit’s operator from its page (Find exits → Details), or support TracVPN here.' }),
    h('div', { class: 'toolbar' }, btn('Support TracVPN', () => tipFlow({ who: 'TracVPN' }), { kind: 'primary' }),
      r.maxTnk ? h('span', { class: 'muted small', text: `Up to ${r.maxTnk} TNK per tip.` }) : null))));
  const STATUS = { confirmed: ['Confirmed', 'ok'], sent: ['Sent, not confirmed yet', 'info'], sending: ['Sending', 'info'], unknown: ['Unknown: check before sending again', 'warn'] };
  put(page, card('Tips you sent', r.tips.length ? table({
    id: 'tips', rowKey: t => t.tx, rows: r.tips,
    columns: [
      { key: 'at', label: 'When', value: t => t.at, render: t => fmt.time(t.at) },
      { key: 'to', label: 'To', value: t => (t.platform ? 'TracVPN' : t.exitKey ? exitName(t.exitKey) : t.to), render: t => (t.platform ? 'TracVPN' : t.exitKey ? exitName(t.exitKey) : addr(t.to)) },
      { key: 'amount', label: 'Amount', align: 'end', value: t => Number(t.amountTnk), render: t => `${t.amountTnk} TNK` },
      { key: 'status', label: 'Status', value: t => t.status, render: t => chip(...(STATUS[t.status] ?? [t.status])) },
      { key: 'tx', label: 'Transaction', value: t => t.tx, render: t => h('span', { class: 'mono small copyable', title: 'Click to copy', onclick: ev => { ev.stopPropagation(); copyText(t.tx); }, text: String(t.tx).slice(0, 12) + '…' }) },
    ],
  }) : h('div', { class: 'empty', text: 'No tips yet.' }), { flush: !!r.tips.length }));
}

// ---------- set up apps ----------
const GUIDES = {
  firefox: ['Firefox', 'Easiest: Firefox has its own proxy setting and can send DNS through it.', [
    'Open Settings, search for “proxy”, and click Settings… under Network Settings.',
    'Choose Manual proxy configuration.',
    'SOCKS Host: 127.0.0.1, Port: {port}. Leave HTTP Proxy empty.',
    'Choose SOCKS v5, and tick “Proxy DNS when using SOCKS v5”, so the sites you look up go through TracVPN too.',
    'Click OK, then use “Check my IP” on the Connection page.',
  ], 'To stop, choose “No proxy” again. Firefox can’t reach the internet through the proxy while TracVPN is disconnected.'],
  chrome: ['Chrome, Edge, Brave', 'These browsers use the computer’s proxy setting, so the simplest way is a separate window started with the proxy.', [
    'Quit the browser first, or use the separate profile below (a browser that is already running ignores these options).',
    'macOS, in Terminal: {chromeMac}',
    'Windows, in the Run box (Win+R): {chromeWin}',
    'The --host-resolver-rules part stops the browser looking up sites outside the proxy.',
  ], 'Browser extensions that switch proxies also work: give them SOCKS5, 127.0.0.1, port {port}.'],
  mac: ['Safari and macOS', 'A system setting: Safari and most Mac apps follow it.', [
    'Open System Settings → Network, pick your connection (Wi-Fi), and click Details….',
    'Open Proxies and turn on SOCKS proxy.',
    'Server: 127.0.0.1, port {port}. Click OK.',
  ], 'Turn it off again when you disconnect, or those apps lose their connection. Some apps still look up names outside the proxy.'],
  terminal: ['Terminal', 'For command-line tools and scripts.', [
    'One command: add the proxy option. This one shows the address websites see. {curl}',
    'A whole shell session: set ALL_PROXY, and tools that read it use the proxy. {allproxy}',
    'socks5h (with the h) sends name lookups through the proxy too.',
  ], 'Tools that ignore ALL_PROXY need their own proxy option.'],
};
function appsPage(page) {
  const p = proxy();
  const portNow = p.listening ? p.port : port();
  const url = `socks5h://127.0.0.1:${portNow}`;
  const mac = /Mac/.test(navigator.platform || navigator.userAgent);
  const tab = getPref('guide', 'firefox');
  const chromeMac = `open -na "Google Chrome" --args --user-data-dir="$HOME/tracvpn-chrome" --proxy-server="socks5://127.0.0.1:${portNow}" --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"`;
  const chromeWin = `chrome.exe --user-data-dir=%USERPROFILE%\\tracvpn-chrome --proxy-server="socks5://127.0.0.1:${portNow}" --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"`;
  put(page, card('Your proxy', h('div', { class: 'form' },
    h('div', { class: 'toolbar' },
      h('button', { type: 'button', class: 'proxy-addr mono', onclick: () => copyText(url) }, url, h('span', { class: 'copy-hint', text: 'Copy' })),
      p.listening ? chip('On', 'ok') : chip('Off: connect first', 'warn')),
    h('dl', { class: 'facts' }, h('dt', { text: 'Type' }), h('dd', { text: 'SOCKS5' }), h('dt', { text: 'Host' }), h('dd', { class: 'mono', text: '127.0.0.1' }),
      h('dt', { text: 'Port' }), h('dd', { class: 'mono', text: String(portNow) }), h('dt', { text: 'User name / password' }), h('dd', { text: 'None' })),
    h('p', { class: 'note small', text: 'TracVPN is a proxy, not a full-device VPN: only apps you point at it go through the exit. Everything else, and name lookups in apps that do them on their own, use your normal connection.' }))));
  const order = mac ? ['firefox', 'chrome', 'mac', 'terminal'] : ['firefox', 'chrome', 'terminal', 'mac'];
  const [title, intro, steps, after] = GUIDES[tab] ?? GUIDES.firefox;
  const CODE = { '{chromeMac}': chromeMac, '{chromeWin}': chromeWin, '{curl}': `curl --proxy ${url} https://api.ipify.org`, '{allproxy}': `export ALL_PROXY=${url}` };
  const fill = s => Object.keys(CODE).reduce((t, k) => t.replace(k, ''), s.replaceAll('{port}', String(portNow))).trim();
  put(page, card('Set up an app', h('div', { class: 'form' },
    seg(order.map(k => [k, GUIDES[k][0]]), tab, v => setPref('guide', v)),
    h('p', { text: intro }),
    h('ol', { class: 'steps' }, steps.map(s => h('li', null, fill(s), Object.keys(CODE).filter(k => s.includes(k)).map(k => codeLine(CODE[k]))))),
    h('p', { class: 'muted small', text: fill(after) }),
    h('p', { class: 'small', text: `${title}: when it’s set, check it from the Connection page (“Check my IP”): it should show the exit’s address, not yours.` }))));
}
function codeLine(text) {
  return h('div', { class: 'code-line' }, h('code', { class: 'mono', text }), btn('Copy', () => copyText(text), { kind: 'sm ghost' }));
}

// ---------- settings ----------
async function settings() {
  const s = await api('settings');
  await overview();
  const portInput = h('input', { type: 'number', min: 1024, max: 65535, value: port(), class: 'w80', 'aria-label': 'Proxy port',
    onchange: e => { const v = Number(e.target.value); if (v >= 1024 && v <= 65535) setPref('proxyPort', v, { render: false }); else toast('A port is 1024-65535.', 'bad'); } });
  const bond = h('input', { type: 'text', inputMode: 'decimal', value: s.directory.minBondTnk ?? '', placeholder: 'off', class: 'w80', 'aria-label': 'Minimum deposit in TNK' });
  const saveBond = async () => {
    try { await api('setSetting', { key: 'minBondTnk', value: bond.value.trim() || null }); dir = null; toast('Saved. Applies to the next search.'); } catch (e) { toast(e.message, 'bad'); }
  };
  const l = s.agentSpend ?? {};
  const limitText = ['dailyTnk', 'weeklyTnk'].filter(k => l[k] != null).map(k => `${l[k]} TNK a ${k === 'dailyTnk' ? 'day' : 'week'}`).concat(
    ['dailyUsd', 'weeklyUsd'].filter(k => l[k] != null).map(k => `$${l[k]} a ${k === 'dailyUsd' ? 'day' : 'week'}`)).join(', ') || 'No limit';
  const spent = ov.spend?.all;
  return h('div', null,
    row('Network', s.real ? 'Real TNK. Change it at the command line: tracvpn config network …' : 'Test TNK with no value. Change it at the command line: tracvpn config network …', chip(s.real ? 'Mainnet' : 'Testnet', s.real ? 'warn' : '')),
    row('Proxy port', 'Where the local proxy listens when you connect from this page. Takes effect on the next connect.', portInput),
    row('Plan limit', `The most one plan may cost, all in. Change it at the command line: tracvpn config limits.${s.real ? 'mainnetMaxPlanTnk' : 'maxPlanTnk'} <TNK>`,
      h('span', { class: 'mono', text: `${s.real ? s.limits.mainnetMaxPlanTnk : s.limits.maxPlanTnk} TNK` })),
    row('Agent spending limit', `What agents (the MCP tools) may spend on plans and tips. Your payments here don’t count. ${spent ? `Agents spent ${spent.spent24hTnk} TNK in the last day.` : ''} Change it at the command line: tracvpn config agentSpend.dailyTnk 20`,
      h('span', { class: 'nowrap', text: limitText })),
    row('Minimum deposit', 'Hide listed exits whose operator holds less than this at their payout address. Empty shows every exit.',
      h('div', { class: 'toolbar' }, bond, btn('Save', saveBond, { kind: 'sm' }))),
    row('Dollar values', usdOk() ? `$${ov.usd.usdPerTnk} per TNK, confirmed by your Gator node.` : (ov.usd?.reason ?? 'Shown when your Gator node confirms the TNK price.'),
      seg([['gator', 'From Gator'], ['off', 'Off']], s.usd.source, async v => {
        try { await api('setSetting', { key: 'usdSource', value: v }); await poll(); rerender(); } catch (e) { toast(e.message, 'bad'); }
      })),
    s.exit.enabled || s.exit.feature ? row('Exit', 'This computer runs an exit. Its settings stay at the command line (tracvpn config exit.…).', chip('On', 'info')) : null);
}

// ---------- boot ----------
boot({
  id: 'tracvpn',
  name: 'TracVPN',
  tagline: 'Peer-to-peer VPN',
  openHint: 'tracvpn open',
  searchHint: 'Search exits, plans or commands…',
  design: 1,
  accents: ['#1f6f9b', '#1f4f6f', '#2f7d5b', '#0d9488', '#5b6cff', '#7c3aed', '#b5542d', '#475569'],
  defaults: { accent: '#1f6f9b', radius: 12, proxyPort: 1080, exitFilter: 'all', exitSort: 'free', guide: 'firefox', tipLast: '1', lastConnect: '' },
  poll,
  routes: [
    { id: 'home', label: 'Connection', ico: 'shield', key: 'h', render: homePage, badge: () => (proxy().listening ? '●' : null) },
    { id: 'exits', label: 'Find exits', ico: 'globe', key: 'e', render: exitsPage },
    { id: 'exit', label: 'Exit', hidden: true, navAs: 'exits', hideTitle: true, render: exitPage, title: k => (k ? exitName(k) : 'Exit') },
    { id: 'plans', label: 'Plans', ico: 'ticket', key: 'p', render: plansPage,
      badge: () => (ov?.plans?.plans ?? []).filter(p => p.state === 'ready').length || null,
      actions: () => [btn('Refund unused', () => refundFlow('all'), { kind: 'sm' }), btn('Check interrupted', recoverFlow, { kind: 'sm ghost', title: 'Check purchases that were cut off and record what reached the chain' })] },
    { id: 'tips', label: 'Tips', ico: 'heart', key: 't', render: tipsPage },
    { id: 'apps', label: 'Set up apps', ico: 'plug', key: 'a', render: appsPage, narrow: true },
  ],
  keys: [{ key: 'c', label: 'Connect or disconnect', run: () => (proxy().listening ? disconnect() : connectDialog()) }],
  search: q => {
    if (!q) return [];
    if (HEX64.test(q)) return [{ label: 'Open exit ' + q.slice(0, 12) + '…', group: 'Exit', run: () => go('exit', q.toLowerCase()) }];
    const saved = Object.entries(ov?.saved ?? {}).filter(([n]) => n.toLowerCase().includes(q)).map(([n, k]) => ({ label: n, group: 'Saved exit', run: () => go('exit', k) }));
    const listed = (dir?.exits ?? []).filter(e => (e.label ?? '').toLowerCase().includes(q)).slice(0, 6).map(e => ({ label: e.label, group: 'Listed exit', run: () => go('exit', e.exitKey) }));
    return [...saved, ...listed];
  },
  commands: () => [
    proxy().listening ? { label: 'Disconnect', group: 'VPN', run: disconnect } : { label: 'Connect…', group: 'VPN', run: connectDialog },
    { label: 'Check what websites see', group: 'VPN', run: () => { go('home'); checkIp(); } },
    { label: 'Search for exits again', group: 'VPN', run: () => { go('exits'); loadDirectory(true); } },
    { label: 'Refund unused parts', group: 'Money', run: () => refundFlow('all') },
    { label: 'Support TracVPN with a tip', group: 'Money', run: () => tipFlow({ who: 'TracVPN' }) },
    ...Object.entries(ov?.saved ?? {}).map(([n, k]) => ({ label: 'Connect to ' + n, group: 'Saved exits', run: () => connectTo({ exit: k }) })),
  ],
  settingsLabel: 'Settings',
  settingsTitle: 'TracVPN',
  settings,
});
