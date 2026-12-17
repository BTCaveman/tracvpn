// Plans (paged virtual list) and tip history (paged virtual list). Plan sheet with its escrow parts.
import { call } from './api.js';
import { h, shortKey, extLink, copyWord, put, keepFocus, toast } from './dom.js';
import { store, subscribe, notify, amt, amtText, tok, txUrl, fmtLeftMs } from './store.js';
import { isZero } from './dec.js';
import { vlist } from './vlist.js';
import { sheet } from './sheet.js';
import { openRefund, openBuy, openTip, openComplete, jobRunning } from './money.js';

const STATE = { active: 'Active', ready: 'Ready', inactive: 'Waiting', ended: 'Ended', unknown: 'Unknown' };
const PART = {
  active: 'Active', active_next: 'Next', ended: 'Used', refunded: 'Refunded', refundable: 'Refundable',
  activatable: 'Ready to activate', waiting: 'Waiting', not_found: 'Not found', unknown: 'Unknown',
};

export const usablePlans = () => (store.plansHead || []).filter((p) => p.state === 'active' || p.state === 'ready');

let headInflight = null;
export function loadPlansHead() {
  if (headInflight) return headInflight;
  headInflight = call('plans', { offset: 0, limit: 50 }).then((r) => {
    store.plansHead = r.plans;
    store.plansTotal = r.total;
    notify('plans');
    return r;
  }).catch(() => null).finally(() => { headInflight = null; });
  return headInflight;
}

const isConnected = (p) => !!(store.ov && store.ov.proxy && store.ov.proxy.listening && store.ov.proxy.planId === p.planId);
const hasRefund = (p) => p.refundable && !isZero(p.refundable);
// A part whose secret TracVPN kept because the exit did not carry traffic in its test (it stays in escrow).
const withheldParts = (p) => (Array.isArray(p.withheld) ? p.withheld : []);
const firstWithheld = (p) => withheldParts(p).some((w) => w.k === 0);

function stateOf(p) {
  if (isConnected(p)) return ['In use', 'ps-connected'];
  if (hasRefund(p)) return ['Refundable', 'ps-refundable'];
  if (firstWithheld(p)) return ['Test failed', 'ps-refundable'];
  return [STATE[p.state] || STATE.unknown, 'ps-' + (p.state === 'inactive' ? 'waiting' : p.state || 'unknown')];
}

/** The tiny track: one segment per escrow part. Lit = active or used, dim = waiting. */
export function segline(p) {
  const wrap = h('span', { class: 'segline', role: 'img', 'aria-label': `${p.tranchesBought} of ${p.tranches} parts bought` });
  const now = Date.now();
  const len = (p.endsAtMs - p.startedMs) / p.tranches;
  for (let k = 0; k < p.tranches; k++) {
    const d = (p.detail || []).find((x) => x.k === k);
    const st = d ? d.state : 'missing';
    const i = h('i');
    if (st === 'ended') i.className = 'used';
    else if (st === 'refundable') i.className = 'amber';
    else if (st === 'active' && len > 0) {
      const f = Math.max(0, Math.min(1, (now - (p.startedMs + k * len)) / len));
      i.className = 'part';
      i.style.setProperty('--f', (f * 100).toFixed(1) + '%');
    }
    wrap.append(i);
  }
  return wrap;
}

function timeText(p) {
  if (p.state === 'ended') return 'Ended';
  if (p.state === 'inactive') return 'Not active';
  return (p.endsAtMs ? fmtLeftMs(p.endsAtMs - Date.now()) : p.left) + ' left';
}

/** Fill a vlist row with a plan. */
export function planRow(p, row) {
  const usable = p.state === 'active' || p.state === 'ready';
  const [stTxt, stCls] = stateOf(p);
  const acts = h('div', { class: 'p-acts' });
  if (isConnected(p)) acts.append(h('span', { class: 'p-conn', text: 'Connected' }));
  else if (usable) acts.append(connectBtn(p));
  if (hasRefund(p)) {
    acts.append(h('button', { type: 'button', class: 'btn btn-sm', disabled: jobRunning(), onclick: (e) => { e.stopPropagation(); openRefund(p.planId, 'Refund'); } }, 'Refund'));
  }
  row.className = 'vl-row prow pgrid' + (p.state === 'ended' ? ' is-ended' : '');
  row.setAttribute('aria-label', `${p.label}, ${p.exitLabel || 'Unnamed exit'}, ${stTxt}, ${timeText(p)}`);
  put(row,
    h('div', { class: 'p-id' },
      h('div', { class: 'p-name ellip', text: p.label }),
      h('div', { class: 'p-exit ellip', text: p.exitLabel || 'Unnamed exit' }),
      h('div', { class: 'p-mob' }, segline(p), h('span', { class: 'p-state ' + stCls, text: stTxt }), h('span', { class: 'p-left num' + (usable ? '' : ' dim'), text: timeText(p) }))),
    h('span', { class: 'segline-cell' }, segline(p)),
    h('span', { class: 'p-state ' + stCls, text: stTxt }),
    h('span', { class: 'p-left num' + (usable ? '' : ' dim'), text: timeText(p) }),
    acts);
}

function connectBtn(p, cls = 'btn btn-sm btn-primary', label = 'Connect') {
  const b = h('button', { type: 'button', class: cls }, label);
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    b.disabled = true; b.textContent = 'Connecting';
    try {
      const m = await import('./home.js');
      location.hash = '#home';
      await m.connectPlan(p.planId);
    } catch (err) {
      b.disabled = false; b.textContent = label;
      toast(err.message);
    }
  });
  return b;
}

// ------------------------------------------------------------------ plan sheet
export function openPlan(p) {
  const s = sheet({ title: p.label, sub: p.exitLabel || 'Unnamed exit' });
  const [stTxt, stCls] = stateOf(p);
  const started = new Date(p.startedMs);
  const parts = vlist({ label: 'Escrow parts', fit: true, maxRows: 5, className: 'vl-parts', render: (d, i, row) => {
    row.className = 'vl-row part';
    const link = d.tx ? extLink(txUrl(d.tx), 'Transaction') : d.lockId ? h('code', { class: 'haze', text: shortKey(d.lockId) }) : h('span', { class: 'haze', text: 'Not locked' });
    put(row,
      h('span', { class: 'k', text: p.tranches > 1 ? `Week ${d.k + 1}` : 'Day' }),
      d.withheld
        ? h('span', { class: 'ellip t-amber', text: 'Not paid: test failed', title: d.withheld.refundableAt ? `Can be refunded ${d.withheld.refundableAt} if it stays unpaid` : null })
        : h('span', { class: 'ellip ' + (d.state === 'refundable' ? 't-amber' : d.state === 'active' ? 't-signal' : ''), text: PART[d.state] || d.state, title: d.note || null }),
      link);
  } });
  const acts = [];
  const usable = p.state === 'active' || p.state === 'ready';
  const incomplete = p.state === 'active' && p.tranchesBought < p.tranches;
  if (usable && !isConnected(p)) acts.push(connectBtn(p, 'btn btn-primary'));
  else if (firstWithheld(p) && !hasRefund(p)) acts.push(connectBtn(p, 'btn btn-primary', 'Test again'));
  if (incomplete) acts.push(h('button', { type: 'button', class: acts.length ? 'btn' : 'btn btn-primary', disabled: jobRunning(), onclick: () => { s.close(); openComplete(p); } }, 'Pay the remaining parts'));
  if (hasRefund(p)) acts.push(h('button', { type: 'button', class: usable ? 'btn' : 'btn btn-primary', disabled: jobRunning(), onclick: () => openRefund(p.planId, 'Refund') }, 'Refund ' + amtText(p.refundable, tok())));
  if ((p.state === 'ended' || p.state === 'active') && !incomplete) acts.push(h('button', { type: 'button', class: acts.length ? 'btn' : 'btn btn-primary', onclick: () => openBuy({ exit: p.exitKey, exitLabel: p.exitLabel, plan: p.plan, renewPlanId: p.planId }) }, 'Renew'));
  const row = (l, v) => h('div', null, h('dt', { text: l }), h('dd', null, v));
  s.setBody(
    firstWithheld(p) ? h('p', { class: 'notice-line' }, 'The exit did not carry traffic in its test, so the first part was not paid. ' +
      (hasRefund(p) ? 'Refund it below.' : 'Test again now.' + (withheldParts(p).find((w) => w.k === 0).refundableAt ? ` If it keeps failing, you can refund it ${withheldParts(p).find((w) => w.k === 0).refundableAt}.` : ''))) : null,
    h('dl', { class: 'kv' },
      row('State', h('span', { class: stCls, text: stTxt })),
      row('Time left', h('span', { class: 'num', text: timeText(p) })),
      row('Parts', h('span', { class: 'inline' }, segline(p), h('span', { class: 'num', text: `${p.tranchesBought} of ${p.tranches}` }))),
      row('Started', h('span', { class: 'num', text: started.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })),
      row('Ends', h('span', { class: 'num', text: p.endsAt })),
      row('Plan id', h('span', { class: 'inline' }, h('code', { text: shortKey(p.planId) }), copyWord(p.planId, 'Plan id copied', 'Copy', 'Copy plan id')))),
    p.tranches > 1 || (p.detail || []).length ? h('div', null, h('h3', { class: 'sec-h', text: p.tranches > 1 ? 'Weekly parts' : 'Payment' }), parts.el) : null,
    h('p', null, h('button', { type: 'button', class: 'btn-text', onclick: () => { s.close(); openTip(p.exitKey, p.exitLabel); } }, 'Tip the operator')));
  parts.setItems(p.detail || []);
  s.setFoot(acts.length ? acts : h('button', { type: 'button', class: 'btn btn-wide', onclick: () => s.close() }, 'Done'));
}

// ------------------------------------------------------------------ view
let tab = 'plans';
let ovSig = '';
let plansVl, tipsVl, headEl, colsP, colsT;
const pager = {
  plans: { items: [], total: 0, loading: false, loaded: false, err: null },
  tips: { items: [], total: 0, loading: false, loaded: false, err: null },
};

async function loadPage(kind, reset = false) {
  const pg = pager[kind];
  if (pg.loading) return;
  if (reset) { pg.items = []; pg.total = 0; pg.loaded = false; }
  if (pg.loaded && pg.items.length >= pg.total) return;
  pg.loading = true; pg.err = null;
  if (!pg.items.length) (kind === 'plans' ? plansVl : tipsVl).setItems(Array.from({ length: 8 }, () => ({ skeleton: true })));
  try {
    const r = await call(kind, { offset: pg.items.length, limit: 50 });
    const list = kind === 'plans' ? r.plans : r.tips;
    pg.items = pg.items.concat(list);
    pg.total = r.total;
    pg.loaded = true;
    if (kind === 'plans' && reset) { store.plansHead = pg.items.slice(0, 50); notify('plans'); }
  } catch (e) {
    pg.err = e;
  }
  pg.loading = false;
  paintList(kind);
}

function skeletonRow(row) {
  row.className = 'vl-row skel-row';
  row.removeAttribute('aria-label');
  put(row, h('span', { class: 'skel skel-a' }), h('span', { class: 'skel skel-b' }), h('span', { class: 'skel skel-c' }));
}

function paintList(kind) {
  const pg = pager[kind];
  const vl = kind === 'plans' ? plansVl : tipsVl;
  if (pg.err && !pg.items.length) {
    vl.setItems([]);
    const box = vl.el.querySelector('.vl-empty');
    put(box, h('div', { class: 'empty' }, h('h3', { text: 'Could not load' }), h('p', { text: pg.err.message }),
      h('button', { type: 'button', class: 'btn', onclick: () => loadPage(kind, true) }, 'Try again')));
    box.hidden = false;
    return;
  }
  vl.setItems(pg.items, pg.total);
  paintHead();
}

function paintHead() {
  const ov = store.ov;
  const refundable = ov && ov.plans && ov.plans.refundable && !isZero(ov.plans.refundable);
  const seg = h('div', { class: 'seg', role: 'tablist', 'aria-label': 'Show' });
  for (const [id, l] of [['plans', 'Plans'], ['tips', 'Tips']]) {
    const b = h('button', { type: 'button', role: 'tab', class: 'seg-b', 'aria-selected': String(tab === id), 'aria-controls': 'plans-body' }, l);
    b.addEventListener('click', () => { tab = id; location.hash = id === 'tips' ? '#plans/tips' : '#plans'; showTab(); });
    seg.append(b);
  }
  put(headEl, h('h1', { class: 'page-title', text: 'Plans' }), seg, h('span', { class: 'grow' }),
    tab === 'plans' && refundable ? h('button', { type: 'button', class: 'btn', disabled: jobRunning(), onclick: () => openRefund('all', 'Refund') }, 'Refund ' + amtText(ov.plans.refundable, tok())) : null);
}

function showTab() {
  plansVl.el.hidden = tab !== 'plans';
  tipsVl.el.hidden = tab !== 'tips';
  colsP.hidden = tab !== 'plans';
  colsT.hidden = tab !== 'tips';
  if (!pager[tab].loaded) loadPage(tab, true);
  else paintList(tab);
  paintHead();
}

export function mountPlans(el) {
  headEl = h('div', { class: 'page-head' });
  plansVl = vlist({
    label: 'Plans', className: 'vl-plans',
    render: (p, i, row) => (p.skeleton ? skeletonRow(row) : planRow(p, row)),
    onActivate: (p) => { if (!p.skeleton) openPlan(p); },
    onNearEnd: () => loadPage('plans'),
    empty: () => h('div', { class: 'empty' }, h('h3', { text: 'No plans yet' }), h('p', { text: 'Buy a day or a month on an exit.' }), h('a', { class: 'btn btn-primary', href: '#exits' }, 'Choose an exit')),
  });
  tipsVl = vlist({
    label: 'Tips', className: 'vl-tips',
    render: (t, i, row) => (t.skeleton ? skeletonRow(row) : tipRow(t, row)),
    onNearEnd: () => loadPage('tips'),
    empty: () => h('div', { class: 'empty' }, h('h3', { text: 'No tips yet' }), h('p', { text: 'Tip an operator from one of your plans.' })),
  });
  colsP = h('div', { class: 'cols pgrid', 'aria-hidden': 'true' }, h('span', { text: 'Plan' }), h('span', { text: 'Parts' }), h('span', { text: 'State' }), h('span', { class: 'r', text: 'Time left' }), h('span'));
  colsT = h('div', { class: 'cols trow-cols', 'aria-hidden': 'true', hidden: true });
  el.append(h('div', { class: 'page page-fill' }, headEl, colsP, h('div', { class: 'list-wrap', id: 'plans-body' }, plansVl.el, tipsVl.el)));
  subscribe((w) => {
    if (w === 'money-done' || w === 'conn') { pager.plans.loaded = false; pager.tips.loaded = false; if (!el.hidden) showTab(); }
    if (w === 'job' && !el.hidden) { keepFocus(headEl, paintHead); plansVl.refresh(); }
    if (w === 'ov' && !el.hidden) {
      const p = store.ov.proxy || {};
      const sig = [p.listening, p.planId, store.ov.plans.refundable].join('|');
      if (sig !== ovSig) { ovSig = sig; keepFocus(headEl, paintHead); plansVl.refresh(); }
    }
  });
}
export function showPlans() { showTab(); }
export function plansSub(sub) { tab = sub === 'tips' ? 'tips' : 'plans'; }

function tipRow(t, row) {
  row.className = 'vl-row trow';
  const d = new Date(t.at);
  row.setAttribute('aria-label', `${t.amount} ${tok()} to ${t.recipient}${t.confirmed ? '' : ', pending'}`);
  put(row,
    h('div', { class: 'ellip' }, h('div', { class: 't-to ellip', text: 'To ' + t.recipient }),
      h('div', { class: 't-at num', text: isNaN(d) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) })),
    h('span', { class: 't-state' + (t.confirmed ? '' : ' pending'), text: t.confirmed ? 'Sent' : 'Pending' }),
    h('span', { class: 't-amt' }, amt(t.amount, tok())),
    h('span', { class: 't-tx' }, t.tx ? extLink(txUrl(t.tx), 'Tx') : null));
}
