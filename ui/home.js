// Home: the track (hero), the status word, one primary action, one quiet line. Wallet and "Set up apps" are sheets.
import { call } from './api.js';
import { h, icon, copyBtn, copyWord, shortAddr, put, keepFocus, extLink, infoTip } from './dom.js';
import { store, subscribe, refreshOverview, amt, addrUrl, fmtLeftMs, announce, notify, tok } from './store.js';
import { isZero } from './dec.js';
import { vlist } from './vlist.js';
import { sheet } from './sheet.js';
import { openRefund } from './money.js';
import { usablePlans, loadPlansHead } from './plans.js';
import { openHelper, openLeakCheck } from './vpn.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const LAST_PLAN = 'tracvpn.lastPlan';
const LAST_FREE = 'tracvpn.lastFree';

let root, trackEl, svgEl, destEl, statusEl, wordEl, actEl, lineEl, modeEl, moreEl, alertsList;
let busy = null;          // 'connect' | 'disconnect' | 'switch' (Everything on/off while connected: it reconnects)
let modeBusy = null;      // the mode being applied (true = Everything), or null
let modeMsg = null;       // why the last mode change failed
let problem = null;       // { message, code }
let tickTimer = 0;
let lastConnKey = null;
let alertsSig = '';
let freeCand = undefined; // undefined = not looked up yet, null = none, { exitKey, label, dailyGb }
let freeLookup = null;
let trackSize = '';

// ------------------------------------------------------------------ remembered choices
const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage off */ } };
export function rememberFree(x) {
  write(LAST_FREE, { exitKey: x.exitKey, label: x.label ?? null, dailyGb: (x.free && x.free.dailyGb) || null });
  freeCand = undefined;
}

// ------------------------------------------------------------------ mount
export function mountHome(el) {
  root = el;
  svgEl = document.createElementNS(SVGNS, 'svg');
  svgEl.setAttribute('aria-hidden', 'true');
  svgEl.setAttribute('focusable', 'false');
  destEl = h('div', { class: 'track-dest' });
  trackEl = h('div', { class: 'track' }, svgEl, destEl);
  wordEl = h('h1', { class: 'status-word' });
  actEl = h('div', { class: 'status-act' });
  lineEl = h('div', { class: 'status-line' });
  alertsList = vlist({ label: 'Alerts', fit: true, maxRows: 2, className: 'vl-alerts', render: (a, i, row) => {
    row.className = 'vl-row lvl-' + (a.level === 'info' ? 'info' : 'warn');
    put(row, h('span', { class: 'ellip', text: a.text, title: a.text }));
  } });
  modeEl = h('div', { class: 'status-mode' });
  moreEl = h('div', { class: 'status-more alerts' }, alertsList.el);
  statusEl = h('div', { class: 'status', 'aria-live': 'off' }, wordEl, actEl, lineEl, modeEl, moreEl);
  el.append(h('div', { class: 'home st-off' }, trackEl, statusEl));
  new ResizeObserver(() => drawTrack()).observe(trackEl);
  subscribe((w) => { if (w === 'ov' || w === 'plans' || w === 'money-done' || w === 'conn') paint(w); });
  clearInterval(tickTimer);
  tickTimer = setInterval(() => { if (!document.hidden && store.ov && !root.hidden) keepFocus(statusEl, paintStatus); }, 15000);
}

function paint(w) {
  if (!store.ov) return;
  if (w === 'ov' || w === 'money-done') {
    const ov = store.ov;
    const key = `${ov.plans.total}|${ov.plans.active}|${ov.proxy.planId || ''}|${ov.plans.refundable}`;
    if (key !== paint.plansKey) { paint.plansKey = key; loadPlansHead(); }
  }
  const vErr = store.ov.vpn && store.ov.vpn.error;
  const a = (store.ov.alerts || []).filter((x) => !(vErr && x.text === vErr));   // the vpn error is shown on the mode line
  const asig = JSON.stringify(a);
  if (asig !== alertsSig) { alertsSig = asig; alertsList.setItems(a); }
  keepFocus(statusEl, paintStatus);
}

// ------------------------------------------------------------------ the track
function poly(pts, cls) {
  const p = document.createElementNS(SVGNS, 'polygon');
  p.setAttribute('points', pts.map((q) => q[0].toFixed(1) + ',' + q[1].toFixed(1)).join(' '));
  if (cls) p.setAttribute('class', cls);
  return p;
}
function drawTrack() {
  const W = Math.round(trackEl.clientWidth), H = Math.round(trackEl.clientHeight);
  if (!W || !H) return;
  const sig = W + 'x' + H;
  if (sig === trackSize) return;
  trackSize = sig;
  svgEl.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const narrow = W < 640;
  const vx = W / 2;
  const vy = Math.max(52, Math.round(H * (narrow ? 0.15 : 0.16)));  // horizon (vanishing point)
  const span = H - vy;
  const G = Math.min(W * (narrow ? 0.29 : 0.24), 360);                // half gauge at depth 1 (bottom edge)
  const L = G * 1.62;                                                 // half sleeper length
  const rw = G * 0.045;                                               // half rail width
  const y = (z) => vy + span / z;
  const z0 = 1.06, dz = 0.34;
  // Sleeper thickness on screen grows with 1/z (not 1/z^2), so near sleepers stay slim bars instead of slabs.
  const thick = (z) => Math.max(0.7, Math.min(span * 0.03, 15) / z);

  // Animation delay grows with distance travelled on screen, so a light runs evenly from the near end to the horizon.
  const delay = (pts, total) => (((H - pts[0][1]) / span) * total).toFixed(3) + 's';
  const sleepers = [];   // { full, inner, k }  k = depth 0 (near) .. 1 (horizon)
  for (let i = 0; i < 90; i++) {
    const z = z0 + i * dz;
    if (L / z < 2.5) break;                                          // shorter than a few pixels: the horizon
    const y1 = y(z), y2 = y1 - thick(z);
    const zb = span / (y2 - vy);                                      // depth of the far edge, for the x extent
    const band = (a) => [[vx - a / z, y1], [vx + a / z, y1], [vx + a / zb, y2], [vx - a / zb, y2]];
    sleepers.push({ full: band(L), inner: band(G - rw * 1.6), k: 1 - z0 / z });
  }
  const layer = (cls, shape, dl) => {
    const g = document.createElementNS(SVGNS, 'g');
    g.setAttribute('class', cls);
    sleepers.forEach((s, i) => {
      const p = poly(s[shape], 'trk-sl' + (i < 3 ? ' near' : ''));
      p.style.setProperty('--k', s.k.toFixed(3));
      p.style.animationDelay = delay(s[shape], dl);
      g.append(p);
    });
    return g;
  };
  const defs = document.createElementNS(SVGNS, 'defs');
  const f = document.createElementNS(SVGNS, 'filter');
  f.setAttribute('id', 'trk-blur'); f.setAttribute('x', '-20%'); f.setAttribute('y', '-300%'); f.setAttribute('width', '140%'); f.setAttribute('height', '700%');
  const blur = document.createElementNS(SVGNS, 'feGaussianBlur');
  blur.setAttribute('stdDeviation', narrow ? '4' : '6');
  f.append(blur); defs.append(f);

  const horizon = document.createElementNS(SVGNS, 'line');
  horizon.setAttribute('x1', '0'); horizon.setAttribute('x2', String(W));
  horizon.setAttribute('y1', String(vy)); horizon.setAttribute('y2', String(vy));
  horizon.setAttribute('class', 'trk-horizon');
  const lg = document.createElementNS(SVGNS, 'linearGradient');
  lg.setAttribute('id', 'trk-hz'); lg.setAttribute('x1', '0'); lg.setAttribute('x2', '1');
  for (const [o, a] of [['0', '0'], ['0.5', '1'], ['1', '0']]) { const st = document.createElementNS(SVGNS, 'stop'); st.setAttribute('offset', o); st.setAttribute('stop-opacity', a); st.setAttribute('class', 'trk-hz-stop'); lg.append(st); }
  defs.append(lg);
  horizon.setAttribute('stroke', 'url(#trk-hz)');

  // Everything mode lights whole sleepers; "Only chosen apps" lights only the part between the rails.
  const glowAll = layer('trk-glow trk-all', 'full', 1.5), glowIn = layer('trk-glow trk-in', 'inner', 1.5);
  glowAll.setAttribute('filter', 'url(#trk-blur)'); glowIn.setAttribute('filter', 'url(#trk-blur)');
  const base = layer('trk-base', 'full', 1.5);
  const under = layer('trk-under trk-in', 'inner', 1.5);           // solid ground under the lit centre: the ends show alone
  const inner = layer('trk-inner trk-in', 'inner', 1.5);
  const glintAll = layer('trk-glint trk-all', 'full', 1.7), glintIn = layer('trk-glint trk-in', 'inner', 1.7);
  const rails = document.createElementNS(SVGNS, 'g');
  const zn = 0.9, zf = 400;
  for (const s of [-1, 1]) {
    rails.append(poly([[vx + s * (G - rw) / zn, y(zn)], [vx + s * (G + rw) / zn, y(zn)], [vx + s * (G + rw) / zf, y(zf)], [vx + s * (G - rw) / zf, y(zf)]], 'trk-rail'));
  }
  svgEl.replaceChildren(defs, horizon, glowAll, glowIn, base, under, inner, glintAll, glintIn, rails);
  destEl.style.top = Math.max(4, vy - 34) + 'px';
}

// ------------------------------------------------------------------ what one click does
function freeCandidate() {
  if (freeCand !== undefined) return freeCand;
  const last = read(LAST_FREE);
  if (last && last.exitKey) { freeCand = last; return freeCand; }
  if (!freeLookup) {
    freeLookup = (async () => {
      try {
        if (!store.saved) store.saved = (await call('exits', {})).saved || {};
        for (const key of Object.values(store.saved).slice(0, 3)) {
          const info = await call('exitInfo', { exit: key }).catch(() => null);
          if (info && info.free && info.free.access === 'open') { freeCand = { exitKey: info.exitKey, label: info.label, dailyGb: info.free.dailyGb || null }; break; }
        }
      } catch { /* none */ }
      if (freeCand === undefined) freeCand = null;
      freeLookup = null;
      if (store.ov) keepFocus(statusEl, paintStatus);
    })();
  }
  return null;
}

function target() {
  const plans = usablePlans();
  if (plans.length) {
    const last = read(LAST_PLAN);
    const plan = plans.find((p) => p.planId === last) || plans[0];
    return { kind: 'plan', plan, many: plans.length > 1, label: plan.exitLabel || 'Unnamed exit' };
  }
  if (!store.plansHead) return { kind: 'unknown' };
  const fc = freeCandidate();
  if (fc) return { kind: 'free', exit: fc, label: fc.label || 'Unnamed exit' };
  return { kind: 'none' };
}

// ------------------------------------------------------------------ status block
function paintStatus() {
  const ov = store.ov;
  if (!ov) return;
  const p = ov.proxy || {};
  const on = !!p.listening;
  const connKey = on ? (p.planId || p.exitKey) : null;
  if (connKey !== lastConnKey) {
    if (lastConnKey !== null || connKey) announce(on ? `Protected, through ${p.exitLabel || 'an unnamed exit'}.` : 'Not protected.');
    lastConnKey = connKey;
    if (on) problem = null;
  }
  const t = on ? null : target();
  const st = busy ? 'busy' : on ? 'on' : problem ? 'bad' : 'off';
  const v = ov.vpn || null;
  const allOn = !!(v && v.active);                            // Everything is really carrying all traffic
  const partial = !!(on && v && v.everything && !v.active);   // chosen, but not active (v.error says why)
  root.firstChild.className = 'home st-' + st + (allOn ? ' m-all' : ' m-apps') + (partial ? ' m-partial' : '');
  root.setAttribute('aria-busy', String(!!busy));

  // destination at the horizon
  let dest = '';
  if (on) dest = p.exitLabel || 'Unnamed exit';
  else if (busy === 'disconnect') dest = p.exitLabel || '';
  else if (t && t.label) dest = t.label;
  destEl.textContent = dest;
  destEl.classList.toggle('dim', !on && !busy);
  destEl.title = dest;

  wordEl.textContent = busy === 'connect' ? 'Connecting' : busy === 'disconnect' ? 'Disconnecting' : busy === 'switch' ? 'Switching'
    : on ? (allOn ? 'Protected' : 'Apps protected') : 'Not protected';

  // the one button
  let btn;
  if (busy) {
    btn = h('button', { type: 'button', class: 'btn btn-lg', disabled: true }, busy === 'disconnect' ? 'Disconnecting' : 'Connecting');
  } else if (on) {
    btn = h('button', { type: 'button', class: 'btn btn-lg', onclick: doDisconnect }, 'Disconnect');
  } else if (problem && problem.fix === 'exits') {
    btn = h('a', { class: 'btn btn-primary btn-lg', href: '#exits' }, 'Choose an exit');
  } else if (problem) {
    btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg', onclick: doConnect }, 'Try again');
  } else if (t.kind === 'plan' || t.kind === 'free') {
    btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg', onclick: doConnect }, 'Connect');
  } else if (t.kind === 'unknown') {
    btn = h('button', { type: 'button', class: 'btn btn-primary btn-lg', disabled: true }, 'Connect');
  } else {
    btn = h('a', { class: 'btn btn-primary btn-lg', href: '#exits' }, 'Choose an exit');
  }
  put(actEl, btn);

  // the quiet line
  const setup = h('button', { type: 'button', class: 'btn-text', onclick: openApps }, 'Set up apps');
  let what;
  if (busy === 'connect') what = h('span', { class: 'what', text: 'Opening an encrypted line to the exit' });
  else if (busy === 'disconnect') what = h('span', { class: 'what', text: 'Closing the line' });
  else if (busy === 'switch') what = h('span', { class: 'what', text: modeBusy ? 'Reconnecting with Everything on' : 'Reconnecting for chosen apps only' });
  else if (on) {
    const left = p.untilMs ? fmtLeftMs(p.untilMs - Date.now()) : '';
    const plan = p.planId && (store.plansHead || []).find((x) => x.planId === p.planId);
    const name = p.mode === 'free' ? 'Free' : plan ? plan.label : 'Plan';
    what = h('span', { class: 'what' }, name + (left ? ', ' : ''), left ? h('span', { class: 'tleft', text: left + ' left' }) : null);
  } else if (problem) what = h('span', { class: 'what', role: 'alert', text: problem.message });
  else if (t.kind === 'plan') what = h('span', { class: 'what' }, t.plan.label + ', ', h('span', { class: 'tleft', text: fmtLeftMs(t.plan.endsAtMs - Date.now()) + ' left' }));
  else if (t.kind === 'free') what = h('span', { class: 'what', text: t.exit.dailyGb ? `Free, ${t.exit.dailyGb} GB a day` : 'Free exit' });
  else if (t.kind === 'none') what = h('span', { class: 'what', text: 'No plan or free exit yet' });
  else what = h('span', { class: 'what', text: '' });

  const host = p.host || '127.0.0.1', port = p.port || 1080;
  const proxyAt = on
    ? h('span', { class: 'proxy-at' }, h('code', { text: `${host}:${port}`, title: p.auth ? 'Needs the proxy password (see Set up apps)' : null }),
      copyWord(() => p.url, 'Proxy address copied', 'Copy', 'Copy proxy address'))
    : null;
  put(lineEl, what, h('span', { class: 'grow' }), proxyAt, setup);
  paintMode(on, partial);
}

// ------------------------------------------------------------------ the mode switch (Everything / Only chosen apps)
const COVER_ALL = 'All traffic from this computer, DNS included.';
const COVER_APPS = 'Only apps set to use the proxy. Other traffic leaves from your own address.';
function paintMode(on, partial) {
  const v = store.ov.vpn;
  if (!v) { put(modeEl); return; }
  const hp = v.helper || {};
  const chosen = modeBusy !== null ? modeBusy : !!v.everything;
  const noHelper = hp.shipped === false;
  const seg = h('div', { class: 'seg seg-mode', role: 'radiogroup', 'aria-label': 'What TracVPN protects' });
  const opts = [[true, 'Everything'], [false, 'Only chosen apps']];
  for (const [val, label] of opts) {
    const dis = (val && noHelper) || modeBusy !== null || busy === 'connect' || busy === 'disconnect';
    const b = h('button', { type: 'button', role: 'radio', class: 'seg-b', 'aria-checked': String(chosen === val),
      tabindex: chosen === val ? '0' : '-1', 'aria-disabled': dis ? 'true' : null, 'data-mode': val ? 'all' : 'apps' }, label);
    b.addEventListener('click', () => { if (!dis) chooseMode(val); });
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const other = seg.querySelector(`[data-mode="${val ? 'apps' : 'all'}"]`);
      if (other.getAttribute('aria-disabled') === 'true') return;
      other.focus(); other.click();
    });
    seg.append(b);
  }
  const tip = noHelper ? infoTip(`Everything needs the TracVPN system helper, and there is none for ${hp.platform || 'this system'} yet. Only chosen apps works.`, 'Why Everything is off') : null;

  let line;
  if (modeMsg) line = h('span', { class: 'cover t-alarm', role: 'alert', text: modeMsg });
  else if (partial && busy !== 'switch') line = h('span', { class: 'cover t-amber', text: v.error || 'Everything is not active. Only apps set to use the proxy are protected.' });
  else line = h('span', { class: 'cover', text: chosen ? COVER_ALL : COVER_APPS });
  const check = on && !busy ? h('button', { type: 'button', class: 'btn-text', 'aria-label': 'Check for leaks', onclick: openLeakCheck }, 'Check') : null;
  put(modeEl, h('div', { class: 'mode-row' }, seg, tip), h('p', { class: 'mode-line' }, line, check));
}

/** Choose a mode (Home switch, Settings). Everything without the helper opens the install sheet first. */
export function chooseMode(everything) {
  const v = store.ov && store.ov.vpn;
  if (!v || modeBusy !== null) return;
  modeMsg = null;
  if (everything === !!v.everything) { paintStatus(); return; }
  if (everything && v.helper && v.helper.shipped === false) return;
  if (everything && !(v.helper && v.helper.installed)) { openHelper('install', { thenEverything: true }); return; }
  applyMode(everything).catch(() => { /* shown on the mode line */ });
}

/** setEverything; while connected the daemon reconnects (a few seconds), shown as Switching. Resolves to its result. */
export async function applyMode(everything) {
  modeBusy = everything; modeMsg = null;
  const connected = !!(store.ov && store.ov.proxy && store.ov.proxy.listening);
  if (connected && !busy) busy = 'switch';
  if (store.ov) keepFocus(statusEl, paintStatus);
  try {
    const r = await call('setEverything', { on: everything });
    await refreshOverview();
    const v = store.ov && store.ov.vpn;
    if (r.scope) announce(r.scope);
    else announce(everything ? 'Everything is on. It applies at the next connection.' : 'Only chosen apps.');
    if (v && v.everything && v.error && connected) announce(v.error);
    notify('mode');
    return r;
  } catch (e) {
    modeMsg = e.message;
    throw e;
  } finally {
    modeBusy = null;
    if (busy === 'switch') busy = null;
    if (store.ov) keepFocus(statusEl, paintStatus);
  }
}

async function doConnect() {
  problem = null;
  let t = target();
  if (t.kind === 'plan' && t.many) { pickPlan(usablePlans()); return; }
  busy = 'connect'; paintStatus();
  try {
    if (t.kind === 'unknown' || t.kind === 'none') { await loadPlansHead(); t = target(); }
    let r;
    if (t.kind === 'plan') { r = await call('connect', { planId: t.plan.planId }); write(LAST_PLAN, t.plan.planId); }
    else if (t.kind === 'free') r = await call('connect', { exit: t.exit.exitKey });
    else throw Object.assign(new Error('You have no plan or free exit yet.'), { code: 'no_plan' });
    await refreshOverview();
    announceScope(r);
    loadPlansHead();
  } catch (e) {
    if (e.code === 'ambiguous') { busy = null; paintStatus(); pickPlan(usablePlans()); return; }
    setProblem(e);
  }
  busy = null; paintStatus();
}
function setProblem(e) {
  const toExits = ['no_plan', 'not_free', 'not_invited', 'unknown_exit'].includes(e.code);
  problem = { message: e.message, code: e.code, fix: toExits ? 'exits' : 'retry' };
}
function announceScope(r) {
  if (!r || !r.scope) return;
  const e = r.everything;
  announce('Protected. ' + r.scope + (e && !e.active && e.error ? ' ' + e.error : ''));
}
async function doDisconnect() {
  problem = null;
  busy = 'disconnect'; paintStatus();
  try { await call('disconnect', {}); await refreshOverview(); loadPlansHead(); } catch (e) { setProblem(e); }
  busy = null; paintStatus();
}

export function pickPlan(plans) {
  const s = sheet({ title: 'Choose a plan', sub: 'You have more than one plan you can use.' });
  const vl = vlist({ label: 'Plans you can use', fit: true, maxRows: 6, className: 'vl-pick', render: (p, i, row) => {
    row.className = 'vl-row pick';
    put(row, h('div', { class: 'main' }, h('div', { class: 't ellip', text: p.exitLabel || 'Unnamed exit' }),
      h('div', { class: 's', text: `${p.label}, ${fmtLeftMs(p.endsAtMs - Date.now())} left` })), icon('chev', 'chev'));
  }, onActivate: (p) => {
    s.close();
    location.hash = '#home';
    connectPlan(p.planId).catch(() => { /* shown as the problem state */ });
  } });
  s.setBody(vl.el);
  vl.setItems(plans);
  setTimeout(() => vl.el.querySelector('.vl-row')?.focus(), 50);
}

/** Used by Plans and money flows: connect one plan and show Home. */
export async function connectPlan(planId) {
  busy = 'connect'; problem = null; if (store.ov) paintStatus();
  try { const r = await call('connect', { planId }); write(LAST_PLAN, planId); await refreshOverview(); announceScope(r); loadPlansHead(); }
  catch (e) { setProblem(e); throw e; }
  finally { busy = null; if (store.ov) paintStatus(); }
}

// ------------------------------------------------------------------ wallet sheet (opened from the top bar)
export function openWallet() {
  const ov = store.ov;
  if (!ov) return;
  const w = ov.wallet, n = ov.network, c = ov.chain;
  const s = sheet({ title: 'Wallet', sub: n.label });
  const paintW = () => {
    const ov2 = store.ov, w2 = ov2.wallet;
    const refundable = ov2.plans && ov2.plans.refundable && !isZero(ov2.plans.refundable);
    s.setBody(
      h('div', null, h('div', { class: 'big-bal' }, amt(w2.balance, n.token, { full: true }))),
      h('dl', { class: 'kv' },
        h('div', null, h('dt', { text: `${n.gasToken} for network fees` }), h('dd', { class: w2.gasLow ? 't-amber' : '' }, amt(w2.gasBalance, n.gasToken, { dec: 6 }))),
        h('div', null, h('dt', { text: 'Address' }), h('dd', null, h('code', { text: shortAddr(w2.address), title: w2.address }),
          copyWord(w2.address, 'Wallet address copied', 'Copy', 'Copy wallet address'),
          addrUrl(w2.address) ? extLink(addrUrl(w2.address), 'Explorer') : null)),
        h('div', null, h('dt', { text: 'Network' }), h('dd', null, c.ok
          ? h('span', { class: 'num', text: `${n.label}, block ${Number(c.block || 0).toLocaleString('en-US')}` })
          : h('span', { class: 't-alarm', text: `${n.label} unreachable` }))),
        refundable ? h('div', null, h('dt', { text: 'Can be refunded' }), h('dd', null, amt(ov2.plans.refundable, tok()),
          h('button', { type: 'button', class: 'btn-text', onclick: () => openRefund('all', 'Refund') }, 'Review'))) : null),
      w2.gasLow ? h('p', { class: 'notice-line', text: `Low on ${n.gasToken}. Send a little ${n.gasToken} to this address so payments can pay their network fee.` }) : null,
      !c.ok && c.error ? h('p', { class: 'haze', text: c.error }) : null);
  };
  paintW();
  const un = subscribe((x) => { if (x === 'ov' && !s.closed) keepFocus(s.dlg, paintW); });
  const close = s.close; s.close = (q) => { un(); close(q); };
  s.setFoot(h('button', { type: 'button', class: 'btn btn-wide', onclick: () => s.close() }, 'Done'));
}

// ------------------------------------------------------------------ set up apps sheet
let appsTab = 'curl';
let revealPass = false;
export function openApps() {
  const allOn = !!(store.ov && store.ov.vpn && store.ov.vpn.active);
  const s = sheet({ title: 'Set up apps', sub: allOn ? 'Everything is on, so apps need no setup now.' : 'Only apps set to use the proxy are protected.' });
  const paintA = () => {
    const ov = store.ov, p = ov.proxy;
    const host = p.host || '127.0.0.1', port = p.port || 1080;
    const auth = p.listening && p.auth;
    const url = auth ? `socks5h://${auth.user}:${auth.pass}@${host}:${port}` : `socks5h://${host}:${port}`;
    const urlShown = auth ? `socks5h://${auth.user}:${revealPass ? auth.pass : '••••••••'}@${host}:${port}` : url;
    const tabs = [['curl', 'curl'], ['firefox', 'Firefox'], ['chrome', 'Chrome']];
    const tl = h('div', { class: 'seg', role: 'tablist', 'aria-label': 'App' });
    for (const [id, l] of tabs) {
      const b = h('button', { type: 'button', role: 'tab', class: 'seg-b', id: 'apps-t-' + id, 'aria-selected': String(id === appsTab), 'aria-controls': 'apps-panel', tabindex: id === appsTab ? '0' : '-1' }, l);
      b.addEventListener('click', () => { appsTab = id; paintA(); s.body.querySelector('#apps-t-' + id)?.focus(); });
      b.addEventListener('keydown', (e) => {
        const i = tabs.findIndex((x) => x[0] === appsTab);
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); appsTab = tabs[(i + (e.key === 'ArrowRight' ? 1 : 2)) % 3][0]; paintA(); s.body.querySelector('#apps-t-' + appsTab)?.focus(); }
      });
      tl.append(b);
    }
    const line = (shown, copy = shown) => h('div', { class: 'cmd' }, h('code', { text: shown }), copyBtn(copy, 'Copy', 'Copied'));
    let body;
    if (appsTab === 'curl') {
      body = [line(`curl --proxy ${urlShown} https://example.com`, `curl --proxy ${url} https://example.com`),
        h('p', { class: 'haze', text: 'socks5h sends DNS lookups through the proxy too.' })];
    } else if (appsTab === 'firefox') {
      body = [h('ol', { class: 'howto' },
        h('li', { text: 'Settings → Network Settings → Manual proxy configuration.' }),
        h('li', null, 'SOCKS Host ', h('code', { text: host }), ' Port ', h('code', { text: String(port) }), ', choose SOCKS v5.'),
        h('li', { text: 'Tick “Proxy DNS when using SOCKS v5”.' }),
        h('li', null, 'In ', h('code', { text: 'about:config' }), ' set ', h('code', { text: 'media.peerconnection.enabled' }), ' to false, so calls and video (WebRTC) cannot show sites your real address.'))];
    } else {
      body = [line(`--proxy-server="socks5://${host}:${port}" --force-webrtc-ip-handling-policy=disable_non_proxied_udp`),
        h('p', { class: 'haze', text: 'Start Chrome with these flags. DNS then also goes through the proxy, and calls and video (WebRTC) cannot show sites your real address.' })];
    }
    const authRow = auth ? h('dl', { class: 'kv' },
      h('div', null, h('dt', { text: 'Proxy user' }), h('dd', null, h('code', { text: auth.user }))),
      h('div', null, h('dt', { text: 'Proxy password' }), h('dd', { class: 'pass' }, h('code', { text: revealPass ? auth.pass : '••••••••' }),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': revealPass ? 'Hide password' : 'Show password', 'aria-pressed': String(revealPass), onclick: () => { revealPass = !revealPass; paintA(); } }, icon(revealPass ? 'eyeoff' : 'eye')),
        copyBtn(auth.pass, 'Copy password', 'Password copied')))) : null;
    const authNote = auth && appsTab !== 'curl'
      ? h('p', { class: 'notice-line' }, 'Browsers cannot use a password-protected SOCKS proxy. Turn the password off in ', h('a', { href: '#settings/proxy', class: 'btn-text', onclick: () => s.close() }, 'Settings'), '.') : null;
    keepFocus(s.dlg, () => s.setBody(tl, h('div', { class: 'field', role: 'tabpanel', id: 'apps-panel', 'aria-labelledby': 'apps-t-' + appsTab }, body), authNote, authRow));
  };
  paintA();
  s.setFoot(h('button', { type: 'button', class: 'btn btn-wide', onclick: () => s.close() }, 'Done'));
}
