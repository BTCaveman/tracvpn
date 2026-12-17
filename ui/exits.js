// Exits: directory as a virtual list with filter chips and search; exit detail sheet.
import { call } from './api.js';
import { h, icon, shortKey, shortAddr, copyWord, toast, put } from './dom.js';
import { store, subscribe, notify, refreshOverview, loadSettings, amt, amtText, tok, addrUrl } from './store.js';
import { vlist } from './vlist.js';
import { sheet, loadingLine } from './sheet.js';
import { rememberFree } from './home.js';
import { openBuy, openTip } from './money.js';

let filter = 'all';
let query = '';
let dir = null;        // { exits, note, found }
let dirErr = null;
let loading = false;
let vl, countEl, chipsEl, searchEl, rootEl, colDay, colMonth;

const savedNames = (key) => Object.entries(store.saved || {}).filter(([, k]) => k === key).map(([n]) => n);

export function mountExits(el) {
  rootEl = el;
  searchEl = h('input', { type: 'search', class: 'input', placeholder: 'Search name or key', 'aria-label': 'Search exits', autocomplete: 'off', spellcheck: 'false' });
  searchEl.addEventListener('input', () => { query = searchEl.value.trim().toLowerCase(); apply(); });
  chipsEl = h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' });
  countEl = h('span', { class: 'sr-only', 'aria-live': 'polite' });
  vl = vlist({
    label: 'Exits', className: 'vl-exits',
    render: (x, i, row) => (x.skeleton ? skel(row) : exitRow(x, row)),
    onActivate: (x) => { if (!x.skeleton) openExit(x); },
    empty: () => h('div', { class: 'empty' }, dirErr
      ? [h('h3', { text: 'Could not load the exits' }), h('p', { text: dirErr.message }), h('button', { type: 'button', class: 'btn', onclick: () => load(true) }, 'Try again')]
      : [h('h3', { text: 'No exits match' }), h('p', { text: query ? 'Try another name or key.' : 'Nothing here yet.' })]),
  });
  colDay = h('span', { class: 'r', text: 'A day' });
  colMonth = h('span', { class: 'r', text: 'A month' });
  const cols = h('div', { class: 'cols xgrid', 'aria-hidden': 'true' }, h('span', { text: 'Exit' }), h('span', { text: 'Load' }), h('span', { text: 'Track record' }), h('span', { text: 'Free access' }), colDay, colMonth, h('span'));
  el.append(h('div', { class: 'page page-fill' },
    h('div', { class: 'page-head' },
      h('h1', { class: 'page-title', text: 'Exits' }),
      chipsEl,
      h('span', { class: 'grow' }),
      h('label', { class: 'search' }, icon('search', 'ic-sm'), searchEl),
      countEl),
    cols,
    h('div', { class: 'list-wrap' }, vl.el)));
  let connSig = '';
  subscribe((w) => {
    if (w !== 'ov' || !dir) return;
    const p = store.ov.proxy || {};
    const sig = p.listening ? p.exitKey : '';
    if (sig !== connSig) { connSig = sig; vl.refresh(); }
  });
}

export function showExits(sub) {
  if (sub === 'free' || sub === 'paid' || sub === 'all') filter = sub;
  paintChips();
  if (!dir && !loading) load();
  else apply();
}

async function load(force) {
  if (loading) return;
  loading = true;
  dirErr = null;
  vl.setItems(Array.from({ length: 12 }, () => ({ skeleton: true })));
  countEl.textContent = 'Looking for exits';
  vl.el.setAttribute('aria-busy', 'true');
  // Whether untested exits can be bought from depends on a setting; read it once if the settings page has not.
  if (!store.settings) loadSettings().then(() => { if (!loading) vl.refresh(); }).catch(() => {});
  try {
    const [d, s] = await Promise.all([call('directory', { max: 1000 }, { timeout: 45000 }), call('exits', {}).catch(() => ({ saved: {} }))]);
    dir = d;
    store.saved = s.saved || {};
  } catch (e) {
    dirErr = e;
    if (!force) dir = null;
  }
  loading = false;
  vl.el.removeAttribute('aria-busy');
  apply();
}

function paintChips() {
  put(chipsEl, ...[['all', 'All'], ['free', 'Free'], ['paid', 'Paid']].map(([id, l]) => {
    const c = h('button', { type: 'button', class: 'seg-b', 'aria-pressed': String(filter === id) }, l);
    c.addEventListener('click', () => { filter = id; paintChips(); apply(); vl.reset(); vl.refresh(); });
    return c;
  }));
}

const isPaid = (x) => !!(x.prices && (x.prices.day || x.prices.month));

function apply() {
  if (colDay && tok()) { colDay.textContent = `${tok()} a day`; colMonth.textContent = `${tok()} a month`; }
  if (loading) return;
  paintChips();
  if (!dir) { vl.setItems([]); countEl.textContent = ''; return; }
  let list = dir.exits;
  if (filter === 'free') list = list.filter((x) => x.free);
  else if (filter === 'paid') list = list.filter(isPaid);
  if (query) list = list.filter((x) => (x.label || '').toLowerCase().includes(query) || x.exitKey.includes(query) || savedNames(x.exitKey).some((n) => n.includes(query)));
  vl.setItems(list);
  countEl.textContent = `${list.length} exits`;
}

function skel(row) {
  row.className = 'vl-row skel-row';
  put(row, h('span', { class: 'skel skel-a' }), h('span', { class: 'skel skel-b' }), h('span', { class: 'skel skel-c' }));
}

const freeText = (f) => (f ? (f.access === 'invite' ? 'Free by invite' : 'Free') + (f.dailyGb ? `, ${f.dailyGb} GB a day` : '') : '');

// Load is the exit's own report; the round trip is measured by this device when it asked the exit for its terms.
const LOAD = { low: 'Quiet', medium: 'Moderate', high: 'Busy', full: 'Full' };
const fullPaid = (x) => !!(x.full && x.full.paid);
const fullFree = (x) => !!(x.full && x.full.free);
const loadWord = (x) => (fullPaid(x) && (!x.free || fullFree(x)) ? 'Full' : LOAD[x.load] || '');
const rttText = (x) => (Number.isFinite(x.rttMs) ? `${Math.round(x.rttMs)} ms` : '');

function loadCell(x) {
  const word = loadWord(x);
  const lvl = word === 'Full' ? 'full' : x.load || 'unknown';
  return h('div', { class: 'x-load', 'data-load': lvl },
    h('span', { class: 'lw', text: word || 'Not reported' }),
    rttText(x) ? h('span', { class: 'lr num', text: rttText(x) }) : null);
}

// The track record is read by this device from the Ethereum escrow: parts paid to the operator's address and locks
// that buyers refunded (the exit never activated them), over the last 90 days.
const testsOn = () => !(store.settings && store.settings.plans && store.settings.plans.testBeforePaying === false);
const untested = (x) => x.serviceTest === false;
const parts = (n) => `${n} ${n === 1 ? 'part' : 'parts'}`;
function recordView(r) {
  if (r && Number.isFinite(r.activated)) {
    const share = Number.isFinite(r.refundedShare) ? r.refundedShare : 0;
    const tone = !r.refunded ? 'ok' : share >= 50 ? 'bad' : share >= 20 ? 'warn' : 'ok';
    if (!r.activated && !r.refunded) return { main: 'No recent sales', sub: r.open ? `${parts(r.open)} open` : '', tone: 'none' };
    return { main: r.activated ? `${parts(r.activated)} paid` : 'None paid', sub: r.refunded ? `${share}% refunded` : 'None refunded', tone };
  }
  if (r && r.status === 'none') return { main: 'New', sub: 'No sales yet', tone: 'none' };
  if (r && r.status === 'syncing') return { main: 'Checking', sub: '', tone: 'none' };
  return { main: '–', sub: '', tone: 'na' };
}
function recordCell(x) {
  const v = recordView(x.record);
  return h('div', { class: 'x-rec', 'data-tone': v.tone }, h('span', { class: 'rm', text: v.main }), v.sub ? h('span', { class: 'rs num', text: v.sub }) : null);
}
const recordText = (x) => { const v = recordView(x.record); return v.tone === 'na' ? '' : [v.main, v.sub].filter(Boolean).join(', '); };
// Phone rows: the same in fewer words.
function recordShort(r) {
  if (r && Number.isFinite(r.activated)) {
    if (!r.activated && !r.refunded) return 'No recent sales';
    return `${r.activated} paid` + (r.refunded ? `, ${Number.isFinite(r.refundedShare) ? r.refundedShare : 0}% refunded` : '');
  }
  if (r && r.status === 'none') return 'New';
  if (r && r.status === 'syncing') return 'Checking';
  return '';
}

function priceCell(v) {
  if (!v) return h('span', { class: 'x-price none', text: '–', 'aria-label': 'not sold' });
  return h('span', { class: 'x-price' }, amt(v, ''));
}

function mobileSub(x) {
  const T = tok(), p = x.prices || {};
  const parts = [];
  if (p.day) parts.push(`${amtText(p.day, T)} a day`);
  if (p.month) parts.push(`${amtText(p.month, T)} a month`);
  const load = [loadWord(x), rttText(x)].filter(Boolean).join(', ');
  const rec = recordShort(x.record);
  return h('div', { class: 'x-sub' },
    h('span', { class: 'l1' }, load ? h('span', { class: 'ld', 'data-load': loadWord(x) === 'Full' ? 'full' : x.load || 'unknown', text: load + (rec ? '. ' : '') }) : null,
      rec ? h('span', { class: 'rc', 'data-tone': recordView(x.record).tone, text: rec }) : null),
    h('span', { class: 'l2' }, x.free ? h('span', { class: 'fr', text: freeText(x.free) + (parts.length ? '. ' : '') }) : null, parts.join(', ')));
}

function exitRow(x, row) {
  const name = x.label || 'Unnamed exit';
  row.className = 'vl-row xrow xgrid';
  row.setAttribute('aria-label', [name, loadWord(x), rttText(x), recordText(x), x.free ? freeText(x.free) : ''].filter(Boolean).join(', '));
  const saved = savedNames(x.exitKey);
  const conn = store.ov && store.ov.proxy && store.ov.proxy.listening && store.ov.proxy.exitKey === x.exitKey;
  const id = h('div', { class: 'x-id' },
    h('div', { class: 'x-name' },
      h('span', { class: 'nm' + (x.label ? '' : ' unnamed'), text: name }),
      conn ? h('span', { class: 'using', text: 'In use' }) : null,
      saved.length ? h('span', { class: 'saved', text: saved.join(', ') }) : null),
    h('div', { class: 'x-key mono', text: shortKey(x.exitKey) }),
    mobileSub(x));
  put(row, id, loadCell(x), recordCell(x),
    h('span', { class: 'x-free' + (x.free && x.free.access === 'invite' ? ' invite' : ''), text: freeText(x.free) }),
    priceCell(x.prices && x.prices.day), priceCell(x.prices && x.prices.month),
    rowAction(x));
}

function rowAction(x) {
  const wrap = h('div', { class: 'x-acts' });
  const openFree = x.free && x.free.access === 'open' && !fullFree(x);
  const paid = isPaid(x) && !fullPaid(x);
  if (!openFree && !paid && (fullPaid(x) || fullFree(x))) wrap.append(h('span', { class: 'x-full', text: 'Full right now' }));
  if (openFree) {
    // Mobile rows keep one action: Connect free in the Free filter, otherwise Buy (the sheet has the other).
    const b = h('button', { type: 'button', class: 'btn btn-sm' + (paid && filter !== 'free' ? ' mob-hide' : '') }, 'Connect free');
    b.addEventListener('click', (e) => { e.stopPropagation(); useFree(x, b).catch(() => {}); });
    wrap.append(b);
  }
  if (paid && untested(x) && testsOn()) {
    wrap.append(h('span', { class: 'x-untested' + (openFree && filter === 'free' ? ' mob-hide' : ''), title: 'This exit runs older software that cannot be tested before you pay.', text: 'Untested' }));
  } else if (paid) {
    wrap.append(h('button', { type: 'button', class: 'btn btn-sm' + (openFree && filter === 'free' ? ' mob-hide' : ''), onclick: (e) => { e.stopPropagation(); buy(x); } }, 'Buy'));
  }
  return wrap;
}

function buy(x, plan) {
  openBuy({ exit: x.exitKey, exitLabel: x.label, prices: x.prices, plan });
}

async function useFree(x, btn) {
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Connecting'; }
  try {
    await call('connect', { exit: x.exitKey });
    rememberFree(x);
    await refreshOverview();
    notify('conn');
    location.hash = '#home';
  } catch (e) {
    toast(e.message);
    if (btn) { btn.disabled = false; btn.textContent = label; }
    throw e;
  }
}

// ------------------------------------------------------------------ detail sheet
export function openExit(x) {
  const s = sheet({ title: x.label || 'Unnamed exit', sub: shortKey(x.exitKey), subMono: true });
  s.setBody(loadingLine('Asking the exit'));
  call('exitInfo', { exit: x.exitKey }).then((info) => {
    if (s.closed) return;
    const T = tok();
    const free = info.free;
    const prices = info.prices || {};
    const used = (store.plansHead || []).some((p) => p.exitKey === info.exitKey) || (store.ov && store.ov.proxy && store.ov.proxy.exitKey === info.exitKey);

    const offers = h('div', null);
    if (free) {
      const o = h('div', { class: 'offer offer-free' },
        h('div', { class: 'offer-main' }, h('div', { class: 'offer-t', text: free.access === 'invite' ? 'Free by invite' : 'Free' }),
          h('div', { class: 'offer-s num', text: [free.dailyGb ? `${free.dailyGb} GB a day` : null, free.sessionMinutes ? `${free.sessionMinutes} min at a time` : null].filter(Boolean).join(', ') })));
      if (free.access === 'open' && fullFree(info)) o.append(h('span', { class: 'x-full', text: 'Full right now' }));
      else if (free.access === 'open') {
        const b = h('button', { type: 'button', class: 'btn' }, 'Connect free');
        b.addEventListener('click', () => useFree(info, b).then(() => s.close(), () => {}));
        o.append(b);
      }
      offers.append(o);
    }
    const blocked = untested(info) && testsOn();
    for (const p of ['day', 'month']) {
      if (!prices[p]) continue;
      offers.append(h('div', { class: 'offer' },
        h('div', { class: 'offer-main' }, h('div', { class: 'offer-t', text: p === 'day' ? 'Day pass' : 'Monthly' }),
          h('div', { class: 'offer-s', text: p === 'day' ? '24 hours from payment' : '4 weekly parts' })),
        h('span', { class: 'offer-v' }, amt(prices[p], T, { full: true })),
        fullPaid(info) ? h('span', { class: 'x-full', text: 'Full right now' })
          : blocked ? h('span', { class: 'x-untested', text: 'Can’t be tested' })
          : h('button', { type: 'button', class: 'btn', onclick: () => { s.close(); buy(info, p); } }, 'Buy')));
    }
    if (blocked && Object.keys(prices).length) offers.append(h('p', { class: 'haze' }, 'This exit runs older software, so TracVPN cannot check that it carries traffic before you pay. Buying from it is off while ',
      h('a', { href: '#settings/test', onclick: () => s.close() }, 'Test exits before paying'), ' is on.'));
    if (fullPaid(info) && !Object.keys(prices).length) offers.append(h('p', { class: 'haze', text: 'This exit sells no plans while it is full. Try again later or pick another exit.' }));
    else if (!offers.childElementCount) offers.append(h('p', { class: 'haze', text: 'This exit offers nothing right now.' }));

    const nameIn = h('input', { class: 'input', id: 'save-name', placeholder: 'work', autocomplete: 'off', maxlength: '24' });
    const saveMsg = h('p', { class: 'msg', 'aria-live': 'polite' });
    const saveBtn = h('button', { type: 'button', class: 'btn' }, 'Save');
    saveBtn.addEventListener('click', async () => {
      const name = nameIn.value.trim();
      if (!name) { saveMsg.textContent = 'Enter a name.'; nameIn.focus(); return; }
      saveBtn.disabled = true;
      try { const r = await call('saveExit', { name, exit: info.exitKey }); store.saved = r.saved || { ...store.saved, [name]: info.exitKey }; saveMsg.className = 'msg ok'; saveMsg.textContent = `Saved as ${name}.`; apply(); }
      catch (e) { saveMsg.className = 'msg bad'; saveMsg.textContent = e.message; }
      saveBtn.disabled = false;
    });
    nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveBtn.click(); });
    const names = savedNames(info.exitKey);
    const row = (l, v) => h('div', null, h('dt', { text: l }), h('dd', null, v));
    const rec = info.record ?? x.record;
    const recRows = [];
    if (rec && Number.isFinite(rec.activated)) {
      const since = rec.since ? new Date(rec.since) : null;
      if (since && !Number.isNaN(since.getTime())) recRows.push(row('Paid since', h('span', { text: since.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) })));
      recRows.push(row('Parts paid', h('span', { class: 'num', text: `${rec.activated} in the last 90 days` })));
      recRows.push(row('Refunded', h('span', { class: 'num x-rec-kv', 'data-tone': recordView(rec).tone, text: rec.refunded ? `${rec.refunded} (${rec.refundedShare}% of settled parts)` : 'None' })));
      if (Number.isFinite(rec.buyers)) recRows.push(row('Buyers', h('span', { class: 'num', text: rec.returningBuyers ? `${rec.buyers}, ${rec.returningBuyers} came back` : String(rec.buyers) })));
    } else if (rec && rec.status === 'none') recRows.push(row('Sales', h('span', { text: 'None yet' })));
    else if (rec && rec.status === 'syncing') recRows.push(row('Sales', h('span', { class: 'haze', text: 'Still reading the escrow' })));
    const testRow = info.serviceTest === true ? row('Tested', h('span', { text: 'Yes, before each part is paid' }))
      : info.serviceTest === false ? row('Tested', h('span', { class: 'x-untested', text: 'No, older exit software' })) : null;
    s.setBody(
      offers,
      free && free.howTo ? h('p', { class: 'haze', text: free.howTo }) : null,
      h('dl', { class: 'kv' },
        row('Exit key', [h('code', { text: shortKey(info.exitKey) }), copyWord(info.exitKey, 'Exit key copied', 'Copy', 'Copy exit key')]),
        row('Operator', [addrUrl(info.operator) ? h('a', { class: 'ext', href: addrUrl(info.operator), target: '_blank', rel: 'noopener noreferrer' }, h('code', { text: shortAddr(info.operator) })) : h('code', { text: shortAddr(info.operator) }),
          copyWord(info.operator, 'Address copied', 'Copy', 'Copy operator address')]),
        row('Load', h('span', { class: 'x-load-kv', 'data-load': loadWord(info) === 'Full' ? 'full' : info.load || 'unknown', text: loadWord(info) || 'Not reported' })),
        Number.isFinite(info.rttMs ?? x.rttMs) ? row('Round trip', h('span', { class: 'num', text: `${Math.round(info.rttMs ?? x.rttMs)} ms from this device` })) : null,
        testRow, ...recRows,
        names.length ? row('Saved as', h('span', { text: names.join(', ') })) : null),
      h('div', { class: 'field' }, h('label', { class: 'label', for: 'save-name', text: 'Save with a name' }), h('div', { class: 'inline' }, nameIn, saveBtn), saveMsg),
      h('p', { class: 'haze', text: 'Name, prices and load are the operator’s own claims. The round trip is measured by this device, and the track record is read by this device from the Ethereum escrow: every escrow payment to the operator’s address counts.' }),
      used ? h('p', null, h('button', { type: 'button', class: 'btn-text', onclick: () => { s.close(); openTip(info.exitKey, info.label); } }, 'Tip the operator')) : null);
  }).catch((e) => {
    if (s.closed) return;
    s.setBody(h('p', { class: 'block', text: e.message }), h('div', null, h('button', { type: 'button', class: 'btn', onclick: () => { s.close(); openExit(x); } }, 'Try again')));
  });
}
