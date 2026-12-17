// Money flows: buy / renew, refund, tip. Each: quote (moves nothing) -> one confirm button naming the exact amount
// -> job with step-by-step progress -> clear success or safe failure. confirmTotal is always the exact string from
// the quote the person just saw. Only one money job can run at a time.
import { call, ApiError } from './api.js';
import { h, shortKey, extLink, copyText, put, keepFocus } from './dom.js';
import { sub, cmp, isZero, fmt } from './dec.js';
import { sheet, currentSheet, loadingLine } from './sheet.js';
import { vlist } from './vlist.js';
import { store, notify, subscribe, refreshOverview, amt, amtText, txUrl, announce, tok } from './store.js';

const JOB_KEY = 'tracvpn.job';
let pollTimer = 0;
let jobSheet = null; // the sheet currently showing the job, if any

export const jobRunning = () => !!(store.job && (!store.job.data || store.job.data.state === 'running'));

// ---------------------------------------------------------------- job tracking
function saveJob() {
  try {
    if (store.job && jobRunning()) sessionStorage.setItem(JOB_KEY, JSON.stringify({ jobId: store.job.jobId, kind: store.job.kind, meta: store.job.meta }));
    else sessionStorage.removeItem(JOB_KEY);
  } catch { /* storage off */ }
}

export function resumeJob() {
  try {
    const j = JSON.parse(sessionStorage.getItem(JOB_KEY) || 'null');
    if (j && j.jobId) { store.job = { ...j, data: null }; pollJob(); }
  } catch { /* */ }
}

async function startJob(method, params, kind, meta) {
  if (jobRunning()) throw new ApiError('Another payment is still running. Wait for it to finish.', 'busy', 409);
  const r = await call(method, params);
  store.job = { jobId: r.jobId, kind, meta, data: null, started: Date.now() };
  saveJob();
  notify('job');
  pollJob();
  return store.job;
}

async function pollJob() {
  clearTimeout(pollTimer);
  const j = store.job;
  if (!j) return;
  try {
    const d = await call('job', { jobId: j.jobId });
    if (store.job !== j) return;
    const prevState = j.data && j.data.state;
    const prevLen = j.data ? j.data.steps.length : 0;
    j.data = d;
    if (d.steps.length !== prevLen || d.state !== prevState) {
      notify('job');
      if (d.state !== 'running') { saveJob(); refreshOverview(); notify('money-done'); }
    }
  } catch (e) {
    if (e.code === 'session') return;
    if (e.code === 'unknown_job') {
      j.data = { jobId: j.jobId, kind: j.kind, state: 'failed', steps: (j.data && j.data.steps) || [], result: null,
        error: { code: 'unconfirmed', message: e.message } };
      saveJob(); notify('job');
      return;
    }
  }
  if (store.job === j && (!j.data || j.data.state === 'running')) pollTimer = setTimeout(pollJob, 1500);
}

export function dismissJob() {
  if (jobRunning()) return;
  store.job = null;
  saveJob();
  notify('job');
}

// ---------------------------------------------------------------- shared bits
function row(label, value, cls = '') {
  return h('div', { class: 'lg ' + cls }, h('dt', { text: label }), h('dd', null, value));
}
function blocker(text, actionLabel, action) {
  return h('div', { class: 'block', role: 'alert' }, h('p', { text }),
    actionLabel ? h('button', { type: 'button', class: 'btn-text', onclick: action }, actionLabel) : null);
}
const spinnerBlock = (text) => loadingLine(text);
function errorBlock(err, retry) {
  return h('div', { class: 'field' }, h('p', { class: 'block', text: err.message || String(err) }),
    retry ? h('div', null, h('button', { type: 'button', class: 'btn', onclick: retry }, 'Try again')) : null);
}
const cancelBtn = (s, label = 'Cancel') => h('button', { type: 'button', class: 'btn', onclick: () => s.close() }, label);
function goSettings(focusId) {
  const s = currentSheet();
  if (s) s.close();
  location.hash = focusId === 'limit-input' ? '#settings/limit' : '#settings';
}
function copyWalletAction() {
  const a = store.ov && store.ov.wallet && store.ov.wallet.address;
  return () => { if (a) copyText(a, 'Wallet address copied'); };
}

// ---------------------------------------------------------------- BUY / RENEW
/**
 * opts: { exit: key|savedName, exitLabel, plan: 'day'|'month', prices: {day,month}, renewPlanId }
 */
export function openBuy(opts) {
  if (jobRunning()) return openJob();
  const s = sheet({ title: opts.renewPlanId ? 'Renew' : 'Buy a plan', sub: exitSub(opts) });
  let plan = opts.plan || (opts.prices && !opts.prices.day && opts.prices.month ? 'month' : 'day');
  let q = null;
  let seq = 0;
  let notice = null;

  const planSeg = () => {
    const avail = opts.renewPlanId ? [plan] : ['day', 'month'].filter((p) => !opts.prices || opts.prices[p]);
    if (avail.length < 2) return null;
    const seg = h('div', { class: 'seg seg-tall', role: 'radiogroup', 'aria-label': 'Plan' });
    for (const p of avail) {
      const price = opts.prices && opts.prices[p];
      const b = h('button', { type: 'button', role: 'radio', class: 'seg-b', 'aria-checked': String(p === plan) },
        h('span', { class: 'seg-l', text: p === 'day' ? 'Day pass' : 'Monthly' }),
        h('span', { class: 'seg-s num', text: p === 'day' ? `${amtText(price, tok())}, 24 hours` : `${amtText(price, tok())}, 4 weeks` }));
      b.addEventListener('click', () => { if (plan !== p) { plan = p; notice = null; load(); } });
      seg.append(b);
    }
    seg.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const i = avail.indexOf(plan), n = avail[(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : avail.length - 1)) % avail.length];
      plan = n; notice = null; load().then(() => s.body.querySelector('.seg-b[aria-checked="true"]')?.focus());
    });
    return seg;
  };

  async function load() {
    const my = ++seq;
    q = null;
    s.setBody(planSeg(), notice, spinnerBlock('Checking the price'));
    s.setFoot(cancelBtn(s), h('button', { type: 'button', class: 'btn btn-primary btn-lg', disabled: true }, 'Pay'));
    try {
      const r = await call('quote', { exit: opts.exit, plan });
      if (my !== seq || s.closed) return;
      q = r;
      renderQuote();
    } catch (e) {
      if (my !== seq || s.closed) return;
      s.setBody(planSeg(), errorBlock(e, load));
      s.setFoot(cancelBtn(s, 'Close'));
    }
  }

  function renderQuote() {
    const T = q.token, G = q.gas.token;
    const after = sub(q.balance, q.total);
    const blockers = [];
    const ov = store.ov;
    if (ov && ov.chain && !ov.chain.ok) blockers.push(blocker('Ethereum cannot be reached right now, so paid plans cannot be bought.', 'Try again', load));
    if (!q.withinLimit) {
      blockers.push(isZero(q.limit)
        ? blocker('Buying is off until you set a spending limit.', 'Set a spending limit', () => goSettings('limit-input'))
        : blocker(`This plan costs ${amtText(q.total, T, 4, true)}; your limit per plan is ${amtText(q.limit, T, 4, true)}.`, 'Raise your spending limit', () => goSettings('limit-input')));
    }
    if (!q.enough) blockers.push(blocker(`You need ${amtText(q.total, T, 4, true)} and have ${amtText(q.balance, T, 4, true)}. Add ${T} to your wallet.`, 'Copy wallet address', copyWalletAction()));
    if (!q.gas.enough) blockers.push(blocker(`Not enough ${G} for network fees: up to ${amtText(q.gas.max, G, 6, true)} is needed.`, 'Copy wallet address', copyWalletAction()));
    const busy = jobRunning();
    if (busy) blockers.push(blocker('Another payment is running. Wait for it to finish.', 'Show it', openJob));

    const ledger = h('dl', { class: 'ledger' },
      row('Price', amt(q.price, T, { full: true })),
      q.platformFee && !isZero(q.platformFee) ? row('Platform fee', amt(q.platformFee, T, { full: true })) : null,
      row('Total', amt(q.total, T, { full: true }), 'lg-total'),
      row('Network fee', h('span', null, amt(q.gas.estimate, G, { full: true }), h('span', { class: 'sub' }, 'at most ', amt(q.gas.max, G, { full: true })))),
      row('Wallet', h('span', null, amt(q.balance, T, { full: true }), h('span', { class: 'sub' + (cmp(after, '0') < 0 ? ' neg' : '') }, 'after ', amt(after, T, { full: true })))),
      row('Length', h('span', null, h('span', { class: 'num', text: q.tranches > 1 ? `${q.length} in ${q.tranches} parts` : q.length }), h('span', { class: 'sub num', text: 'until ' + q.endsAt }))),
      q.limit && !isZero(q.limit) ? row('Your limit per plan', amt(q.limit, T, { full: true })) : null);

    let sched = null;
    if (q.schedule && q.schedule.length > 1) {
      const track = h('div', { class: 'sched-track', 'aria-hidden': 'true' }, q.schedule.map(() => h('i')));
      const rows = h('div', { class: 'sched-rows' });
      for (const p of q.schedule) {
        rows.append(h('span', { class: 'k', text: `Week ${p.k + 1}` }), h('span', { text: p.startsAt }), h('span', { class: 'r' }, amt(p.amount, T, { full: true })));
      }
      sched = h('div', { class: 'sched', role: 'group', 'aria-label': 'Payment schedule' }, h('h3', { class: 'sec-h', text: 'Paid week by week' }), track, rows);
    }
    const refundAt = q.schedule && q.schedule[0] && q.schedule[0].refundableAt;
    if (refundAt && q.schedule.length === 1) ledger.append(row('Refund if never activated', h('span', { class: 'num', text: 'from ' + refundAt })));
    const terms = h('ul', { class: 'terms' }, (q.terms || []).map((t) => h('li', { text: t })));

    s.setBody(planSeg(), notice, blockers.length ? h('div', { class: 'field' }, blockers) : null, ledger, sched,
      h('div', null, h('h3', { class: 'sec-h', text: 'Terms' }), terms));

    const payLabel = `Pay ${fmt(q.total, 18, true).text} ${T}`;
    const pay = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-pay', disabled: blockers.length > 0 }, payLabel);
    pay.addEventListener('click', async () => {
      if (pay.disabled) return;
      pay.disabled = true;
      pay.textContent = 'Starting';
      const confirmTotal = q.total; // exactly as quoted
      try {
        const meta = { plan: q.plan, label: q.label, tranches: q.tranches, total: q.total, token: T, exitKey: q.exitKey,
          exitLabel: opts.exitLabel ?? null, renew: !!opts.renewPlanId };
        if (opts.renewPlanId) await startJob('renew', { planId: opts.renewPlanId, confirmTotal }, 'renew', meta);
        else await startJob('buy', { exit: q.exitKey, plan: q.plan, confirmTotal }, 'buy', meta);
        showJobIn(s);
      } catch (e) {
        if (e.code === 'changed') { notice = changedNotice(e.message); load(); return; }
        pay.disabled = false;
        pay.textContent = payLabel;
        s.body.prepend(blocker(e.message));
        s.body.scrollTop = 0;
      }
    });
    s.setFoot(cancelBtn(s), pay);
    if (!blockers.length) pay.focus();
  }

  load();
  return s;
}

function changedNotice(msg) {
  return h('p', { class: 'notice-line', role: 'alert', text: (msg ? msg + ' ' : '') + 'Nothing was paid. Check the new amount.' });
}
function exitSub(o) {
  return o.exitLabel || 'Unnamed exit ' + shortKey(o.exit);
}

// ---------------------------------------------------------------- REFUND
export function openRefund(target, title = 'Refund') {
  if (jobRunning()) return openJob();
  const s = sheet({ title, sub: target === 'all' ? 'All plans' : 'Plan ' + shortKey(target) });
  async function load() {
    s.setBody(spinnerBlock('Checking what can be refunded'));
    s.setFoot(cancelBtn(s));
    let r;
    try { r = await call('refundQuote', { target }); } catch (e) { if (!s.closed) { s.setBody(errorBlock(e, load)); } return; }
    if (s.closed) return;
    const T = r.token, G = r.gas.token;
    const nothing = isZero(r.refund);
    const lists = [];
    const mk = (title, items, renderRow) => {
      if (!items || !items.length) return;
      const vl = vlist({ label: title, fit: true, maxRows: 4, className: 'vl-compact', render: renderRow });
      lists.push(h('div', null, h('h3', { class: 'sec-h', text: `${title} (${items.length})` }), vl.el));
      queueMicrotask(() => vl.setItems(items));
    };
    mk('Refundable now', r.refundable, (it, i, el) => put(el, 
      h('code', { class: 'haze', text: shortKey(it.lockId) }), amt(it.amount, T, { full: true })));
    mk('Later', r.later, (it, i, el) => put(el, 
      h('code', { class: 'haze', text: shortKey(it.lockId) }), h('span', { class: 'haze num', text: 'from ' + it.refundableAt }), amt(it.amount, T, { full: true })));
    mk('Not refundable', r.notRefundable, (it, i, el) => put(el, 
      h('code', { class: 'haze', text: shortKey(it.lockId) }), h('span', { class: 'haze', text: it.reason })));
    const blockers = [];
    if (nothing) blockers.push(blocker('Nothing can be refunded right now.' + (r.later && r.later.length ? ' Some parts become refundable later.' : '')));
    if (!r.gas.enough) blockers.push(blocker(`Not enough ${G} for the network fee.`, 'Copy wallet address', copyWalletAction()));
    if (jobRunning()) blockers.push(blocker('Another payment is running. Wait for it to finish.', 'Show it', openJob));
    s.setBody(
      blockers.length ? h('div', { class: 'field' }, blockers) : null,
      h('dl', { class: 'ledger' },
        row('Back to your wallet', amt(r.refund, T, { full: true }), 'lg-total'),
        row('Network fee', h('span', null, h('span', { class: 'haze', text: 'about ' }), amt(r.gas.estimate, G, { full: true })))),
      lists,
      r.note ? h('p', { class: 'haze', text: r.note }) : null);
    const label = `Refund ${fmt(r.refund, 18, true).text} ${T}`;
    const btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-pay', disabled: blockers.length > 0 }, label);
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Starting';
      try {
        await startJob('refund', { target, confirmTotal: r.refund }, 'refund', { total: r.refund, token: T, parts: r.refundable.length });
        showJobIn(s);
      } catch (e) {
        if (e.code === 'changed') { load(); return; }
        btn.disabled = false; btn.textContent = label;
        s.body.prepend(blocker(e.message));
      }
    });
    s.setFoot(cancelBtn(s), btn);
  }
  load();
}

// ---------------------------------------------------------------- COMPLETE (parts that were never locked)
export function openComplete(p) {
  if (jobRunning()) return openJob();
  const s = sheet({ title: 'Pay the remaining parts', sub: p.label + (p.exitLabel ? ` from ${p.exitLabel}` : '') });
  async function load() {
    s.setBody(spinnerBlock('Checking the remaining parts'));
    s.setFoot(cancelBtn(s));
    let r;
    try { r = await call('completeQuote', { planId: p.planId }); } catch (e) { if (!s.closed) s.setBody(errorBlock(e, load)); return; }
    if (s.closed) return;
    const T = r.token, G = r.gas ? r.gas.token : null;
    const blockers = [];
    if (!r.canComplete) blockers.push(blocker(r.reason || 'Nothing is missing.'));
    if (r.gas && !r.gas.enough) blockers.push(blocker(`Not enough ${G} for the network fee.`, 'Copy wallet address', copyWalletAction()));
    if (jobRunning()) blockers.push(blocker('Another payment is running. Wait for it to finish.', 'Show it', openJob));
    const parts = r.parts.map((x) => row(`Part ${x.k + 1}, starts ${x.startsAt}`, amt(x.amount, T, { full: true })));
    s.setBody(
      blockers.length ? h('div', { class: 'field' }, blockers) : null,
      h('dl', { class: 'ledger' }, parts,
        r.networkFee ? row('Network fee', amt(r.networkFee, T, { full: true })) : null,
        row('Total', amt(r.total, T, { full: true }), 'lg-total'),
        r.gas ? row('Ethereum network fee', h('span', null, h('span', { class: 'haze', text: 'about ' }), amt(r.gas.estimate, G, { full: true }))) : null),
      r.tooLate && r.tooLate.length ? h('p', { class: 'haze', text: `Too late to lock: part ${r.tooLate.map((k) => k + 1).join(', ')}.` }) : null,
      h('p', { class: 'haze', text: 'Each part stays in escrow and goes to the exit only when it starts, after the exit passes its test. A part it never activates can be refunded.' }));
    const label = `Pay ${fmt(r.total, 18, true).text} ${T}`;
    const btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-pay', disabled: blockers.length > 0 }, label);
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Starting';
      try {
        await startJob('complete', { planId: p.planId, confirmTotal: r.total }, 'complete', { total: r.total, token: T, parts: r.parts.map((x) => x.k), tranches: p.tranches, plan: p.plan, exitLabel: p.exitLabel || null });
        showJobIn(s);
      } catch (e) {
        if (e.code === 'changed') { load(); return; }
        btn.disabled = false; btn.textContent = label;
        s.body.prepend(blocker(e.message));
      }
    });
    s.setFoot(cancelBtn(s), btn);
  }
  load();
}

// ---------------------------------------------------------------- TIP
export function openTip(exitKey, exitLabel) {
  if (jobRunning()) return openJob();
  const s = sheet({ title: 'Tip', sub: exitLabel || 'Unnamed exit ' + shortKey(exitKey) });
  let to = 'operator';
  let amount = '1';
  let q = null, seq = 0, timer = 0;
  const input = h('input', { id: 'tip-amount', class: 'input num', inputmode: 'decimal', autocomplete: 'off', value: amount, 'aria-describedby': 'tip-help' });
  const summary = h('div', { class: 'tip-summary', 'aria-live': 'polite' });
  const btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-pay', disabled: true }, 'Tip');
  const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Recipient' });
  for (const [v, l] of [['operator', 'Exit operator'], ['platform', 'TracVPN']]) {
    const b = h('button', { type: 'button', role: 'radio', class: 'seg-b', 'aria-checked': String(v === to) }, l);
    b.addEventListener('click', () => { to = v; seg.querySelectorAll('.seg-b').forEach((x) => x.setAttribute('aria-checked', String(x === b))); requote(); });
    seg.append(b);
  }
  const presets = h('div', { class: 'seg' }, ['0.5', '1', '2', '5'].map((v) => {
    const c = h('button', { type: 'button', class: 'seg-b num', 'aria-label': `${v} ${tok()}` }, v);
    c.addEventListener('click', () => { input.value = v; requote(); });
    return c;
  }));
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(requote, 400); });

  async function requote() {
    const my = ++seq;
    amount = input.value.trim().replace(/,/g, '');
    q = null;
    btn.disabled = true; btn.textContent = 'Tip';
    if (!/^\d*\.?\d+$/.test(amount)) { put(summary, h('p', { class: 'block', text: 'Enter an amount like 1 or 0.5.' })); return; }
    put(summary, spinnerBlock('Checking'));
    try {
      const r = await call('tipQuote', { exit: exitKey, to, amount });
      if (my !== seq || s.closed) return;
      q = r;
      const after = sub(r.balance, r.total);
      const blockers = [];
      if (!r.enough) blockers.push(blocker(`You have ${amtText(r.balance, r.token, 4, true)}.`, 'Copy wallet address', copyWalletAction()));
      if (!r.gas.enough) blockers.push(blocker(`Not enough ${r.gas.token} for the network fee.`, 'Copy wallet address', copyWalletAction()));
      if (jobRunning()) blockers.push(blocker('Another payment is running.', 'Show it', openJob));
      put(summary, blockers, h('dl', { class: 'ledger' },
        row('To', h('span', { text: r.recipient })),
        row('Tip', amt(r.total, r.token, { full: true }), 'lg-total'),
        row('Network fee', h('span', null, h('span', { class: 'haze', text: 'about ' }), amt(r.gas.estimate, r.gas.token, { full: true }))),
        row('Wallet after', amt(after, r.token, { full: true }))));
      btn.textContent = `Tip ${fmt(r.total, 18, true).text} ${r.token}`;
      btn.disabled = blockers.length > 0;
    } catch (e) {
      if (my !== seq || s.closed) return;
      put(summary, h('p', { class: 'block', text: e.message }));
    }
  }
  btn.addEventListener('click', async () => {
    if (!q) return;
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Starting';
    try {
      await startJob('tip', { exit: exitKey, to, amount: q.amount, confirmTotal: q.total }, 'tip', { total: q.total, token: q.token, recipient: q.recipient });
      showJobIn(s);
    } catch (e) {
      btn.disabled = false; btn.textContent = label;
      summary.prepend(blocker(e.message));
    }
  });
  s.setBody(
    h('div', { class: 'field' }, h('span', { class: 'label', text: 'To' }), seg),
    h('div', { class: 'field' }, h('label', { class: 'label', for: 'tip-amount', text: `Amount in ${tok()}` }), h('div', { class: 'inline' }, input, presets),
      h('p', { id: 'tip-help', class: 'haze', text: 'Tips are a thank-you and are not refundable.' })),
    summary);
  s.setFoot(cancelBtn(s), btn);
  requote();
}

// ---------------------------------------------------------------- JOB PROGRESS
export function openJob() {
  if (!store.job) return;
  const m = store.job.meta || {};
  const s = sheet({ title: jobTitle(store.job), sub: m.exitLabel !== undefined ? (m.exitLabel || 'Unnamed exit') : null });
  showJobIn(s);
}

function jobTitle(j) {
  const m = j.meta || {};
  const what = m.plan === 'month' ? 'a monthly plan' : m.plan === 'day' ? 'a day pass' : 'a plan';
  if (j.kind === 'buy') return `Buying ${what}`;
  if (j.kind === 'renew') return `Renewing ${what}`;
  if (j.kind === 'complete') return 'Paying the remaining parts';
  if (j.kind === 'refund') return 'Refund';
  if (j.kind === 'tip') return 'Tip';
  return 'Payment';
}

function showJobIn(s) {
  jobSheet = s;
  const j = store.job;
  s.setTitle(jobTitle(j), s.sub);
  const view = h('div', { class: 'job' });
  s.setBody(view);
  let lastAnnounced = '';
  const paint = () => {
    if (s.closed || store.job !== j) return;
    const parts = jobView(j);
    keepFocus(s.dlg, () => { put(view, parts.body); s.setFoot(parts.foot); });
    if (parts.say && parts.say !== lastAnnounced) { lastAnnounced = parts.say; announce(parts.say); }
  };
  paint();
  const un = onJobChange(paint);
  const origClose = s.close;
  s.close = (silent) => {
    un(); jobSheet = null; origClose(silent);
    // Keep an uncertain payment visible (job bar with Recover); finished jobs go away.
    const d = store.job === j && j.data;
    if (d && d.state !== 'running' && !(d.state === 'failed' && d.error && d.error.code === 'unconfirmed')) dismissJob();
    else notify('job');
  };
}

const jobListeners = new Set();
function onJobChange(fn) { jobListeners.add(fn); return () => jobListeners.delete(fn); }
subscribe((w) => { if (w === 'job') for (const f of jobListeners) f(); });

function stepRows(j) {
  const d = j.data || { steps: [], state: 'running' };
  const m = j.meta || {};
  const steps = d.steps || [];
  const seen = (name, k) => steps.find((x) => x.step === name && (k == null || x.k === k));
  const rows = [];
  const T = m.token || tok();
  if (j.kind === 'buy' || j.kind === 'renew') {
    const N = m.tranches || 1;
    const anyLock = steps.some((x) => x.step === 'lock');
    if (seen('approve') || !anyLock) {
      const a = seen('approve');
      rows.push({ label: `Allowing the escrow to take ${T}`, doneLabel: `Escrow allowed to take ${T}`, done: anyLock, tx: a && a.tx });
    }
    for (let k = 0; k < N; k++) {
      const c = seen('confirmed', k), b = seen('broadcast', k), sg = seen('signed', k), l = seen('lock', k);
      const name = N > 1 ? `part ${k + 1} of ${N}` : 'the payment';
      rows.push({
        label: `Locking ${name}`,
        doneLabel: N > 1 ? `Part ${k + 1} locked` : 'Payment locked',
        sub: b ? 'Sent — waiting for Ethereum' : sg ? 'Signed' : l ? 'Preparing' : null,
        done: !!c, started: !!l, tx: (b && b.tx) || (c && c.tx),
      });
    }
    const act = seen('activate'), acted = seen('activated');
    rows.push({ label: 'Activating with the exit', doneLabel: 'Active', done: !!acted, started: !!act,
      skipped: d.state === 'done' && d.result && d.result.activated === false });
  } else if (j.kind === 'complete') {
    const ks = m.parts || [];
    const anyLock = steps.some((x) => x.step === 'lock');
    const a = seen('approve');
    if (a || !anyLock) rows.push({ label: `Allowing the escrow to take ${T}`, doneLabel: `Escrow allowed to take ${T}`, done: anyLock, tx: a && a.tx });
    for (const k of ks) {
      const c = seen('confirmed', k), b = seen('broadcast', k), sg = seen('signed', k), l = seen('lock', k);
      rows.push({ label: `Locking part ${k + 1} of ${m.tranches || ks.length + 1}`, doneLabel: `Part ${k + 1} locked`,
        sub: b ? 'Sent — waiting for Ethereum' : sg ? 'Signed' : l ? 'Preparing' : null, done: !!c, started: !!l, tx: (b && b.tx) || (c && c.tx) });
    }
  } else if (j.kind === 'refund') {
    const N = m.parts || Math.max(1, new Set(steps.filter((x) => x.step === 'refund').map((x) => x.k)).size);
    for (let k = 0; k < N; k++) {
      const c = seen('confirmed', k), b = seen('broadcast', k), r = seen('refund', k);
      rows.push({ label: N > 1 ? `Refunding part ${k + 1} of ${N}` : 'Refunding', doneLabel: N > 1 ? `Part ${k + 1} refunded` : 'Refunded',
        sub: b ? 'Sent — waiting for Ethereum' : null, done: !!c, started: !!r, tx: b && b.tx });
    }
  } else {
    const c = seen('confirmed'), b = seen('broadcast'), sd = seen('send');
    rows.push({ label: 'Sending the tip', doneLabel: 'Tip sent', sub: b ? 'Sent — waiting for Ethereum' : null, done: !!c, started: !!sd, tx: b && b.tx });
  }
  // current = first not done
  let cur = -1;
  if (d.state !== 'done') cur = rows.findIndex((r) => !r.done && !r.skipped);
  rows.forEach((r, i) => { r.state = r.done ? 'done' : r.skipped ? 'skipped' : i === cur ? (d.state === 'failed' ? 'failed' : 'current') : 'pending'; });
  return rows;
}

function jobView(j) {
  const d = j.data;
  const m = j.meta || {};
  const rows = stepRows(j);
  const list = h('ol', { class: 'steps', 'aria-label': 'Steps' });
  for (const r of rows) {
    list.append(h('li', { class: 'step step-' + r.state, 'aria-current': r.state === 'current' ? 'step' : null },
      h('span', { class: 'step-sl', 'aria-hidden': 'true' }),
      h('div', { class: 'step-main' },
        h('div', { class: 'step-l', text: r.state === 'done' ? r.doneLabel : r.state === 'skipped' ? r.label + ': not yet' : r.label }),
        r.sub && r.state !== 'done' ? h('div', { class: 'step-s', text: r.sub }) : null),
      r.tx ? extLink(txUrl(r.tx), 'Tx') : null));
  }
  const curRow = rows.find((r) => r.state === 'current');
  const T = m.token || tok();
  const close = h('button', { type: 'button', class: 'btn', onclick: () => jobSheet && jobSheet.close() }, 'Close');
  const amount = () => h('div', null, h('div', { class: 'job-amt' }, amt(m.total, T, { full: true })),
    h('p', { class: 'job-what', text: j.kind === 'refund' ? 'Coming back to your wallet' : j.kind === 'tip' ? 'On its way' : 'Paying the exit through escrow' }));

  if (!d || d.state === 'running') {
    const doneN = rows.filter((r) => r.done).length;
    list.setAttribute('role', 'list');
    return {
      body: [amount(),
        h('div', { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(rows.length), 'aria-valuenow': String(doneN), 'aria-label': 'Progress' }, list),
        h('p', { class: 'haze', text: 'Each step waits for an Ethereum block, usually 30 to 90 s in all. You can close this; it keeps going.' })],
      foot: [close],
      say: curRow ? (curRow.sub ? `${curRow.label}. ${curRow.sub}` : curRow.label) : '',
    };
  }

  if (d.state === 'done') {
    let head, text, actions = [], say, cls = 'result-ok';
    if (j.kind === 'buy' || j.kind === 'renew') {
      const res = d.result || {};
      const wh = res.activation && res.activation.withheld;
      if (res.activated === false && wh) {
        head = 'Not paid to the exit';
        cls = 'result-info';
        text = [h('p', { text: 'The exit did not carry traffic in the test, so your payment stayed in escrow. Nothing was paid to the exit.' }),
          h('p', { class: 'haze', text: (m.tranches > 1 ? 'The other parts were not locked. ' : '') + 'Try again now. If it keeps failing, you can refund it under Plans' + (wh.refundableAt ? ` ${wh.refundableAt}` : '') + '.' })];
        actions.push(tryConnectBtn(res.planId, 'Try again'));
        say = 'Not paid to the exit. It did not carry traffic in the test.';
      } else if (res.activated === false) {
        head = 'Paid. Your plan is safe.';
        cls = 'result-info';
        text = [h('p', { text: 'The exit has not activated it yet. It said:' }),
          h('blockquote', { class: 'quote-ext', text: (res.activation && res.activation.untrustedError) || 'no answer' }),
          h('p', { class: 'haze', text: 'Do not buy again. Try again in a moment, or refund it under Plans if it never activates.' })];
        actions.push(tryConnectBtn(res.planId, 'Try again'));
        say = 'Paid. The exit has not activated the plan yet.';
      } else {
        head = `${m.label || 'Plan'} is active`;
        text = [h('p', { class: 'haze', text: `${amtText(m.total, T, 4, true)} paid to ${m.exitLabel ? m.exitLabel : 'the exit'}.` })];
        if (!(store.ov && store.ov.proxy && store.ov.proxy.listening)) actions.push(tryConnectBtn(res.planId, 'Connect'));
        say = `${m.label || 'Plan'} is active.`;
      }
    } else if (j.kind === 'complete') {
      const res = d.result || {};
      const failed = (res.results || []).filter((x) => !x.ok);
      head = failed.length ? 'Some parts were not locked' : 'Remaining parts locked';
      cls = failed.length ? 'result-info' : 'result-ok';
      text = [h('p', { class: 'haze', text: failed.length
        ? failed.map((x) => `Part ${x.k + 1}: ${x.error}`).join(' ')
        : 'Each part is paid to the exit when it starts, after the exit passes its test.' })];
      say = head;
    } else if (j.kind === 'refund') {
      head = `${amtText(m.total, T, 4, true)} refunded`;
      text = [h('p', { class: 'haze', text: 'It is back in your wallet.' })];
      say = head;
    } else {
      head = 'Tip sent';
      text = [h('p', { class: 'haze', text: `${amtText(m.total, T, 4, true)} to ${m.recipient || 'the operator'}. Thank you.` })];
      say = head;
    }
    return { body: [h('div', { class: 'result ' + cls }, h('h3', { class: 'result-h', text: head }), text), list], foot: [close, ...actions], say };
  }

  // failed
  const err = d.error || { code: 'unknown', message: 'The job stopped.' };
  const anyLocked = (d.steps || []).some((x) => x.step === 'confirmed');
  let head, text, actions = [], say, cls = 'result-bad';
  if (err.code === 'unconfirmed') {
    head = 'The payment may or may not have gone through';
    const report = h('div', { class: 'recover-out' });
    const rec = h('button', { type: 'button', class: 'btn btn-primary' }, 'Recover');
    rec.addEventListener('click', async () => {
      rec.disabled = true; rec.textContent = 'Checking';
      try {
        const r = await call('recover', {});
        const items = r.report || [];
        const vl = vlist({ label: 'What TracVPN found', fit: true, maxRows: 6, className: 'vl-compact', render: (t, i, el) => put(el, h('span', { class: 'ellip', text: String(t), title: String(t) })) });
        put(report, h('h3', { class: 'sec-h', text: 'What TracVPN found' }), vl.el);
        vl.setItems(items);
        rec.textContent = 'Checked';
        refreshOverview();
      } catch (e) { rec.disabled = false; rec.textContent = 'Recover'; put(report, h('p', { class: 'block', text: e.message })); }
    });
    text = [h('p', { class: 'strong', text: 'Do not pay again.' }),
      h('p', { class: 'haze', text: 'Recover checks Ethereum and adds any plan that was paid. ' + (err.message || '') }), report];
    actions.push(rec);
    say = head + '. Do not pay again.';
  } else if (err.code === 'changed') {
    head = 'The price changed';
    cls = 'result-info';
    text = [h('p', { class: 'haze', text: /paid/i.test(err.message || '') ? err.message : `${err.message || 'The price moved.'} Nothing was paid.` })];
    if (m.exitKey) {
      const again = h('button', { type: 'button', class: 'btn btn-primary' }, 'See the new price');
      again.addEventListener('click', () => { dismissJob(); jobSheet && jobSheet.close(true); openBuy({ exit: m.exitKey, exitLabel: m.exitLabel, plan: m.plan }); });
      actions.push(again);
    }
    say = head;
  } else {
    head = 'The payment stopped';
    text = [h('blockquote', { class: 'quote-ext', text: err.message || 'Unknown error' }),
      h('p', { class: 'haze', text: anyLocked ? 'Parts that were locked are safe and show under Plans.' : `No ${T} left your wallet.` })];
    say = head;
  }
  return { body: [h('div', { class: 'result ' + cls }, h('h3', { class: 'result-h', text: head }), text), err.code === 'changed' ? null : list], foot: [close, ...actions], say };
}

function tryConnectBtn(planId, label) {
  const b = h('button', { type: 'button', class: 'btn btn-primary' }, label);
  b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Connecting';
    try {
      const home = await import('./home.js');
      if (planId) await home.connectPlan(planId); else { await call('connect', {}); await refreshOverview(); }
      jobSheet && jobSheet.close();
      location.hash = '#home';
    } catch (e) {
      b.disabled = false; b.textContent = label;
      b.closest('.sheet')?.querySelector('.sheet-body')?.prepend(blocker(e.message));
    }
  });
  return b;
}

// ---------------------------------------------------------------- job bar (top of page while a job runs)
export function mountJobBar(el) {
  const paint = () => {
    const j = store.job;
    if (!j || (jobSheet && !jobSheet.closed)) { el.hidden = true; return; }
    const d = j.data;
    const rows = stepRows(j);
    const cur = rows.find((r) => r.state === 'current');
    const state = d ? d.state : 'running';
    el.hidden = false;
    el.className = 'jobbar jobbar-' + state;
    const txt = state === 'running' ? `${jobTitle(j)}: ${cur ? (cur.sub || cur.label) : 'starting'}`
      : state === 'done' ? `${jobTitle(j)}: done` : `${jobTitle(j)} may not have gone through. Do not pay again.`;
    put(el,
      state === 'running' ? h('span', { class: 'load-sl', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')) : null,
      h('span', { class: 'jobbar-t', text: txt }),
      h('button', { type: 'button', class: 'btn btn-sm', onclick: openJob }, state === 'running' ? 'Show' : 'Open'),
      state !== 'running' ? h('button', { type: 'button', class: 'btn-text', onclick: dismissJob }, 'Dismiss') : null);
  };
  subscribe((w) => { if (w === 'job') paint(); });
  onJobChange(paint);
  const mo = new MutationObserver(paint);
  mo.observe(document.body, { childList: true });
  paint();
}
