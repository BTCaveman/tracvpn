// trac-kit 1.0.0 ui/core.js sha256:2f00acf95c328cb1 (shared code: edit it in trac-kit, then run its sync.mjs)
// Shared dashboard core for Gib Job, Agent Credit and TracVPN.
// Peer data is untrusted: everything is rendered with textContent or element properties, never as HTML.

// ---------- DOM ----------
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'href') el.setAttribute('href', safeHref(v));
      else if (k in el && !k.includes('-') && k !== 'list' && k !== 'form') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid === undefined || kid === null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
}
export function safeHref(value) {
  const s = String(value ?? '');
  if (s.startsWith('#')) return s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '#';
  } catch { return '#'; }
}
export const clear = el => { el.replaceChildren(); return el; };

// ---------- state ----------
const BASE = {
  theme: 'system', accent: '#5b6cff', density: 'cozy', font: 'system', scale: 1, radius: 10, motion: 'auto', sidebar: 'expanded',
  time: 'relative', address: 'short', decimals: 4, refreshSec: 15, home: '', zebra: false,
  aliases: {}, layouts: {}, tables: {}, views: {}, pinned: [], watch: [],
};
export const ACCENTS = ['#5b6cff', '#7c3aed', '#db2777', '#e11d48', '#ea580c', '#d97706', '#16a34a', '#0d9488', '#0891b2', '#2563eb', '#475569'];
export const THEMES = [['system', 'Auto'], ['light', 'Light'], ['dark', 'Dark'], ['midnight', 'Midnight'], ['paper', 'Paper'], ['contrast', 'High contrast']];
/** The app's own theme list and accent swatches, when it defines them. */
const themes = () => app?.themes ?? THEMES;
const accents = () => app?.accents ?? ACCENTS;

// ---------- light / dark toggle ----------
/** Which themes are dark. An app lists its own; the shared list covers the default themes. */
const isDark = theme => (app?.darkThemes ?? ['dark', 'midnight', 'contrast']).includes(theme);
const resolvedTheme = () => {
  const auto = app?.systemThemes ?? { light: 'light', dark: 'dark' };
  return state.prefs.theme === 'system' ? (media.matches ? auto.dark : auto.light) : state.prefs.theme;
};
/** Flip between light and dark, going back to the light or dark theme the owner used last. */
export function toggleDark() {
  const auto = app?.systemThemes ?? { light: 'light', dark: 'dark' };
  const now = resolvedTheme();
  const goingDark = !isDark(now);
  setPref(isDark(now) ? 'lastDark' : 'lastLight', now, { render: false });
  const remembered = state.prefs[goingDark ? 'lastDark' : 'lastLight'];
  const valid = themes().some(([v]) => v === remembered) && isDark(remembered) === goingDark && remembered !== 'system';
  setPref('theme', valid ? remembered : goingDark ? auto.dark : auto.light);
}
function themeButton() {
  const dark = isDark(resolvedTheme());
  return h('button', { class: 'btn ghost sm theme-toggle', type: 'button', onclick: toggleDark,
    title: `Switch to ${dark ? 'light' : 'dark'} theme (d)`, 'aria-label': `Switch to ${dark ? 'light' : 'dark'} theme` }, icon(dark ? 'sun' : 'moon'));
}

// ---------- icons ----------
// One consistent line-icon set, drawn as inline SVG (allowed by the CSP: no scripts, no external files).
const ICONS = {
  sun: [['circle', { cx: 12, cy: 12, r: 4 }], ['path', { d: 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4' }]],
  moon: [['path', { d: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z' }]],
  search: [['circle', { cx: 11, cy: 11, r: 7 }], ['path', { d: 'M20 20l-3.5-3.5' }]],
  briefcase: [['rect', { x: 3, y: 7, width: 18, height: 13, rx: 2 }], ['path', { d: 'M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18' }]],
  inbox: [['path', { d: 'M22 12h-6l-2 3h-4l-2-3H2' }], ['path', { d: 'M5.5 5h13L22 12v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6z' }]],
  user: [['circle', { cx: 12, cy: 8, r: 4 }], ['path', { d: 'M4 21a8 8 0 0 1 16 0' }]],
  sliders: [['path', { d: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0' }], ['circle', { cx: 16, cy: 6, r: 2 }], ['circle', { cx: 10, cy: 12, r: 2 }], ['circle', { cx: 18, cy: 18, r: 2 }]],
  refresh: [['path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }], ['path', { d: 'M20 4v7h-7' }]],
  home: [['path', { d: 'M3 11l9-8 9 8' }], ['path', { d: 'M5 10v10h14V10' }]],
  scale: [['path', { d: 'M12 3v18M5 21h14M6 7h12M6 7l-3 7a3 3 0 0 0 6 0zM18 7l-3 7a3 3 0 0 0 6 0z' }]],
  chat: [['path', { d: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.4A8 8 0 1 1 21 12z' }]],
  shield: [['path', { d: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z' }]],
  shieldCheck: [['path', { d: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z' }], ['path', { d: 'M8.5 12l2.5 2.5 4.5-5' }]],
  globe: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' }]],
  ticket: [['path', { d: 'M3 8a2 2 0 0 0 0 4v0a2 2 0 0 1 0 4v2h18v-2a2 2 0 0 1 0-4 2 2 0 0 0 0-4V6H3z' }], ['path', { d: 'M14 6v12', 'stroke-dasharray': '2 2' }]],
  heart: [['path', { d: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z' }]],
  plug: [['path', { d: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4' }]],
};
/** An inline SVG icon by name, or null for an unknown name. */
export function icon(name) {
  const shapes = ICONS[name];
  if (!shapes) return null;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: 'icon' })) svg.setAttribute(k, String(v));
  for (const [tag, attrs] of shapes) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}
const icoOf = name => h('span', { class: 'ico' }, icon(name) ?? document.createTextNode(name ?? '•'));

let token = null;
let app = null;
const state = { prefs: { ...BASE }, route: null, arg: null, view: null, info: {}, live: 'ok', lastOk: null, timer: null, saveTimer: null };
const media = matchMedia('(prefers-color-scheme: dark)');

export async function api(name, params = {}) {
  let response;
  try {
    response = await fetch('/api/' + name, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(params),
    });
  } catch {
    throw new Error(`${app?.name ?? 'The app'} is not reachable. Is it running?`);
  }
  const json = await response.json().catch(() => ({}));
  if (response.status === 401) { locked(); throw new Error(json.error ?? 'Session expired.'); }
  if (!response.ok) throw new Error(json.error ?? `HTTP ${response.status}`);
  return json.result;
}

/** Upload a file the owner picked (apps that accept files). Returns the app's answer. */
export async function uploadFile(file) {
  let response;
  try {
    response = await fetch('/upload', { method: 'POST', body: file,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) } });
  } catch {
    throw new Error(`${app?.name ?? 'The app'} is not reachable. Is it running?`);
  }
  const json = await response.json().catch(() => ({}));
  if (response.status === 401) { locked(); throw new Error(json.error ?? 'Session expired.'); }
  if (!response.ok) throw new Error(json.error ?? `HTTP ${response.status}`);
  return json.result;
}

/** Fetch a file from the app as a Blob (served as an attachment; only common image types keep their type). */
export async function downloadFile(params) {
  const response = await fetch('/download', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(params) });
  if (response.status === 401) { locked(); throw new Error('Session expired.'); }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `HTTP ${response.status}`);
  return response.blob();
}

// ---------- prefs ----------
/** Repair settings from disk or an import: wrong types fall back to the defaults, numbers are clamped. */
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
export function normalize(saved, defaults) {
  const out = { ...defaults };
  if (!isObj(saved)) return out;
  for (const [k, v] of Object.entries(saved)) {
    const d = defaults[k];
    if (d === undefined) { out[k] = v; continue; }
    if (Array.isArray(d)) out[k] = Array.isArray(v) ? (d.length ? v : v.filter(x => typeof x === 'string')) : d;
    else if (isObj(d)) out[k] = isObj(v) ? normalize(v, d) : d;
    else if (typeof d === 'number') out[k] = Number.isFinite(Number(v)) ? Number(v) : d;
    else if (typeof d === 'boolean') out[k] = typeof v === 'boolean' ? v : d;
    else if (typeof d === 'string') out[k] = typeof v === 'string' ? v : d;
    else out[k] = v;
  }
  if (!('decimals' in defaults)) return out;
  out.decimals = Math.min(8, Math.max(0, Math.round(out.decimals)));
  out.refreshSec = Math.min(3600, Math.max(0, out.refreshSec));
  out.scale = Math.min(1.4, Math.max(0.8, out.scale));
  out.radius = Math.min(20, Math.max(0, out.radius));
  return out;
}
export const prefs = () => state.prefs;
export const asList = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []);
export function setPref(path, value, { render = true } = {}) {
  const keys = path.split('.');
  let target = state.prefs;
  for (const k of keys.slice(0, -1)) target = target[k] = (target[k] && typeof target[k] === 'object' ? target[k] : {});
  if (value === undefined) delete target[keys.at(-1)];
  else target[keys.at(-1)] = value;
  applyLook();
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => api('prefs.set', { prefs: state.prefs }).catch(e => toast(e.message, 'bad')), 350);
  if (render) rerender();
}
export const getPref = (path, fallback) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), state.prefs) ?? fallback;

/** Black or white text on the accent color, whichever has the higher WCAG contrast ratio. */
export function contrastInk(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(c => { c /= 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (1.05 / (l + .05)) >= ((l + .05) / (0.0113 + .05)) ? '#fff' : '#111';
}
function applyLook() {
  const p = state.prefs, root = document.documentElement;
  const auto = app?.systemThemes ?? { light: 'light', dark: 'dark' };
  const theme = p.theme === 'system' ? (media.matches ? auto.dark : auto.light) : p.theme;
  root.dataset.theme = theme;
  if (app?.id) root.dataset.app = app.id;
  root.dataset.layout = app?.layout ?? 'side';
  root.dataset.density = p.density;
  root.dataset.sidebar = p.sidebar;
  root.dataset.motion = p.motion === 'reduce' || (p.motion === 'auto' && matchMedia('(prefers-reduced-motion: reduce)').matches) ? 'reduce' : 'full';
  const accent = /^#[0-9a-f]{6}$/i.test(p.accent) ? p.accent : (app?.defaults?.accent ?? BASE.accent);
  root.style.setProperty('--accent', accent);
  root.style.setProperty('--accent-ink', contrastInk(accent));
  root.style.setProperty('--scale', String(Math.min(1.4, Math.max(.8, Number(p.scale) || 1))));
  root.style.setProperty('--radius', Math.min(20, Math.max(0, Number(p.radius) || 0)) + 'px');
  root.style.setProperty('--font', p.font === 'humanist' ? 'var(--font-humanist)' : p.font === 'mono' ? 'var(--font-mono)' : 'var(--font-ui)');
  els.theme?.replaceWith(els.theme = themeButton());
}
media.addEventListener('change', applyLook);

// ---------- format ----------
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const dtf = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export function relTime(ms) {
  const d = ms - Date.now(), a = Math.abs(d);
  const [n, u] = a < 60e3 ? [Math.round(d / 1e3), 'second'] : a < 3600e3 ? [Math.round(d / 60e3), 'minute'] : a < 86400e3 ? [Math.round(d / 3600e3), 'hour']
    : a < 30 * 86400e3 ? [Math.round(d / 86400e3), 'day'] : [Math.round(d / (30 * 86400e3)), 'month'];
  return rtf.format(n, u);
}
export const fmt = {
  time(value) {
    if (value === null || value === undefined || value === '') return h('span', { class: 'muted', text: '—' });
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(ms)) return h('span', { class: 'muted', text: '—' });
    const mode = state.prefs.time;
    const text = mode === 'absolute' ? dtf.format(ms) : mode === 'both' ? `${relTime(ms)} · ${dtf.format(ms)}` : relTime(ms);
    return h('time', { datetime: new Date(ms).toISOString(), title: new Date(ms).toLocaleString(), text });
  },
  num(n, digits) {
    if (n === null || n === undefined || n === '') return '—';
    const x = Number(n);
    if (!Number.isFinite(x)) return String(n);
    return x.toLocaleString(undefined, { maximumFractionDigits: digits ?? state.prefs.decimals });
  },
  tnk(n) { return n === null || n === undefined ? '—' : `${fmt.num(n)} TNK`; },
  pct(x) { return `${Math.round((Number(x) || 0) * 100)}%`; },
  short(address) { return address ? (address.length > 24 ? address.slice(0, 12) + '…' + address.slice(-6) : address) : '—'; },
};
export const alias = address => state.prefs.aliases?.[address];

/** An address with its nickname, copy-on-click and a full-address tooltip. */
export function addr(address, { copy = true, you } = {}) {
  if (!address) return h('span', { class: 'muted', text: '—' });
  const nick = alias(address);
  const style = state.prefs.address;
  const text = style === 'full' ? address : fmt.short(address);
  const el = h('span', { class: 'addr', title: address + (copy ? ' (click to copy)' : '') },
    you && address === you ? h('span', { class: 'chip accent', text: 'you' }) : null,
    nick ? h('span', { class: 'chip info', text: nick }) : null, ' ',
    nick && style === 'alias' ? null : h('span', { class: 'mono', text }));
  if (copy) {
    el.classList.add('copyable');
    el.addEventListener('click', event => { event.stopPropagation(); copyText(address); });
  }
  return el;
}
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); return; } catch {}
  const ta = h('textarea', { value: text, readOnly: true, class: 'sr' });
  document.body.append(ta);
  ta.select();
  try { document.execCommand('copy'); toast('Copied'); } catch { toast('Copy failed: select and copy manually.', 'bad'); }
  ta.remove();
}

// ---------- components ----------
export function chip(text, tone) { return h('span', { class: 'chip' + (tone ? ' ' + tone : ''), text }); }
export function card(title, body, { actions, cls = '', flush = false, sub } = {}) {
  return h('section', { class: 'card ' + cls },
    title || actions ? h('header', null, h('h2', { text: title ?? '' }), sub ? h('span', { class: 'muted small', text: sub }) : null, h('span', { class: 'grow' }), actions) : null,
    h('div', { class: 'body' + (flush ? ' flush' : '') }, body));
}
export function stat(label, value, { unit, sub, tone } = {}) {
  return h('div', { class: 'stat' }, h('div', { class: 'k', text: label }),
    h('div', { class: 'v' + (tone ? ' ' + tone : '') }, value ?? '—', unit ? h('small', { text: unit }) : null),
    sub ? h('div', { class: 's' }, sub) : null);
}
export function kv(pairs) {
  return h('dl', { class: 'kv' }, pairs.filter(Boolean).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', null, v ?? '—')]));
}
export function btn(label, onclick, { kind = '', title, disabled, key } = {}) {
  return h('button', { class: 'btn ' + kind, type: 'button', title: title ?? (key ? `${label} (${key})` : undefined), disabled, onclick }, label);
}
export function seg(options, value, onchange) {
  return h('div', { class: 'seg', role: 'radiogroup' }, options.map(([v, label]) =>
    h('button', { type: 'button', class: v === value ? 'on' : '', role: 'radio', 'aria-checked': String(v === value), text: label, onclick: () => onchange(v) })));
}
export function field(label, input, hint) {
  return h('div', { class: 'field' }, h('label', { text: label }), input, hint ? h('div', { class: 'hint', text: hint }) : null);
}
export function row(label, hint, control) {
  return h('div', { class: 'field inline' }, h('div', null, h('strong', { text: label }), hint ? h('span', { class: 'hint', text: hint }) : null), control);
}
export function bars(items, { max, format = v => fmt.num(v, 0), tone } = {}) {
  const top = max ?? Math.max(1, ...items.map(i => i.value));
  return h('div', { class: 'bars' }, items.map(i => h('div', { class: 'bar' },
    h('span', { text: i.label, title: i.title ?? i.label }),
    h('div', { class: 'track' }, h('div', { class: 'fill', style: { width: Math.max(0, Math.min(100, (i.value / top) * 100)) + '%', background: i.color ?? tone } })),
    h('span', { class: 'num', text: format(i.value) }))));
}
const SVG = 'http://www.w3.org/2000/svg';
export function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs ?? {})) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  for (const kid of kids.flat()) if (kid) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
/** Semicircle gauge 0..max with a color for the value. */
export function gauge(value, { max = 1000, size = 150, color = 'var(--accent)', label } = {}) {
  const r = size / 2 - 10, cx = size / 2, cy = size / 2 + 4, f = Math.max(0, Math.min(1, value / max));
  const pt = t => [cx - r * Math.cos(Math.PI * t), cy - r * Math.sin(Math.PI * t)];
  const [x1, y1] = pt(f);
  return s('svg', { width: size, height: size / 2 + 22, viewBox: `0 0 ${size} ${size / 2 + 22}`, role: 'img', 'aria-label': `${label ?? 'Score'} ${value} of ${max}` },
    s('path', { d: `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`, fill: 'none', stroke: 'var(--line)', 'stroke-width': 12, 'stroke-linecap': 'round' }),
    f > 0 ? s('path', { d: `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${x1} ${y1}`, fill: 'none', stroke: color, 'stroke-width': 12, 'stroke-linecap': 'round' }) : null,
    s('text', { x: cx, y: cy - 6, 'text-anchor': 'middle', class: 'gauge-v' }, String(value)),
    s('text', { x: cx, y: cy + 16, 'text-anchor': 'middle' }, label ?? `of ${max}`));
}
/** Sparkline for [[t, v], ...]. */
export function spark(points, { width = 160, height = 36, color = 'var(--accent)', min, max } = {}) {
  if (!points?.length) return h('span', { class: 'muted small', text: 'no history yet' });
  const vs = points.map(p => p[1]), lo = min ?? Math.min(...vs), hi = max ?? Math.max(...vs), span = hi - lo || 1;
  const t0 = points[0][0], t1 = points.at(-1)[0], ts = t1 - t0 || 1;
  const xy = points.map(([t, v]) => [((t - t0) / ts) * (width - 4) + 2, height - 3 - ((v - lo) / span) * (height - 6)]);
  if (xy.length === 1) xy.push([width - 2, xy[0][1]]);
  return s('svg', { class: 'spark', width, height, viewBox: `0 0 ${width} ${height}` },
    s('polyline', { points: xy.map(p => p.join(',')).join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round' }),
    s('circle', { cx: xy.at(-1)[0], cy: xy.at(-1)[1], r: 3, fill: color }));
}
/** Vertical histogram: [{label, value, color}] */
export function columns(items, { height = 140, format = v => String(v) } = {}) {
  const max = Math.max(1, ...items.map(i => i.value));
  return h('div', { class: 'cols', role: 'img', 'aria-label': items.map(i => `${i.label} ${format(i.value)}`).join(', ') }, items.map(it => {
    const bar = h('div', { class: 'col-bar', title: `${it.label}: ${format(it.value)}` });
    bar.style.height = Math.max(it.value ? 3 : 0, (it.value / max) * height) + 'px';
    if (it.color) bar.style.background = it.color;
    return h('div', { class: 'col' }, h('span', { class: 'col-v', text: it.value ? format(it.value) : '' }), bar, h('span', { class: 'col-l', text: it.label }));
  }));
}

// ---------- toasts, dialogs, drawers, menus ----------
let toasts;
export function toast(text, tone = '') {
  toasts ??= document.body.appendChild(h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }));
  const el = toasts.appendChild(h('div', { class: 'toast ' + tone, text }));
  setTimeout(() => el.remove(), tone === 'bad' ? 7000 : 2600);
}
const stack = [];
function onTop(el, close) {
  stack.push({ el, close });
  return () => { const i = stack.findIndex(x => x.el === el); if (i >= 0) stack.splice(i, 1); el.remove(); };
}
/** Modal dialog. buttons: [{label, kind, value, run?}] → resolves with the chosen value (or null). */
export function modal(title, body, buttons = [{ label: 'Close', value: null }], { wide } = {}) {
  return new Promise(resolve => {
    let done;
    const wrap = h('div', { class: 'overlay', onmousedown: e => { if (e.target === wrap) finish(null); } });
    const finish = value => { done(); resolve(value); };
    const footer = h('footer', null, buttons.map(b => h('button', {
      class: 'btn ' + (b.kind ?? ''), type: 'button', text: b.label,
      onclick: async ev => {
        if (!b.run) return finish(b.value);
        const el = ev.currentTarget;
        el.disabled = true;
        try { const v = await b.run(); if (v !== false) finish(v === undefined ? b.value : v); } catch (e) { toast(e.message, 'bad'); } finally { el.disabled = false; }
      },
    })));
    const dialog = h('div', { class: 'dialog' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('header', null, h('h2', { text: title }), h('button', { class: 'btn ghost sm', type: 'button', text: '✕', 'aria-label': 'Close', onclick: () => finish(null) })),
      h('div', { class: 'body' }, body), footer);
    dialog.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') { e.preventDefault(); footer.lastElementChild?.click(); }
    });
    wrap.append(dialog);
    document.body.append(wrap);
    done = onTop(wrap, () => finish(null));
    setTimeout(() => (dialog.querySelector('input,textarea,select') ?? footer.querySelector('.primary,.money'))?.focus(), 30);
  });
}
export const confirmBox = (title, text, { label = 'Confirm', kind = 'primary' } = {}) =>
  modal(title, typeof text === 'string' ? h('p', { text }) : text, [{ label: 'Cancel', value: false }, { label, kind, value: true }]);

let drawerState = null;
export function drawer(title, render, { actions } = {}) {
  closeDrawer();
  const body = h('div', { class: 'body' });
  const titleEl = h('h2', { text: title });
  const wrap = h('div', { class: 'drawer-wrap', onmousedown: e => { if (e.target === wrap) closeDrawer(); } },
    h('aside', { class: 'drawer', role: 'dialog', 'aria-label': title },
      h('header', null, titleEl, actions ?? null, h('button', { class: 'btn ghost sm', type: 'button', text: '✕', 'aria-label': 'Close', onclick: () => closeDrawer() })),
      body));
  document.body.append(wrap);
  const remove = onTop(wrap, () => closeDrawer());
  drawerState = { wrap, body, titleEl, render, remove };
  const draw = async () => {
    const panel = body.parentElement, top = panel?.scrollTop ?? 0;
    try { await render(body, t => { titleEl.textContent = t; }); } catch (e) { clear(body).append(h('div', { class: 'note bad', text: e.message })); }
    if (panel) panel.scrollTop = top;
  };
  drawerState.draw = draw;
  draw();
  return drawerState;
}
export function closeDrawer() {
  if (!drawerState) return;
  drawerState.remove();
  drawerState = null;
}
export function menu(anchor, content) {
  closeMenus();
  const r = anchor.getBoundingClientRect();
  const el = h('div', { class: 'menu', role: 'menu' }, content);
  el.style.top = Math.min(innerHeight - 40, r.bottom + 4) + 'px';
  el.style.left = Math.max(8, Math.min(innerWidth - 260, r.right - 240)) + 'px';
  document.body.append(el);
  setTimeout(() => document.addEventListener('mousedown', outside), 0);
  function outside(e) { if (!el.contains(e.target)) closeMenus(); }
  closeMenus.current = () => { el.remove(); document.removeEventListener('mousedown', outside); };
  return el;
}
export function closeMenus() { closeMenus.current?.(); closeMenus.current = null; }

// ---------- table ----------
/**
 * Sortable table with per-user column choice and order, sort and page size, saved in prefs.tables[id].
 * columns: [{key, label, align, value: row => sortable, render: row => node|string, hidden: true (off by default), wrap}]
 */
export function table({ id, columns, rows, onRow, rowKey = r => r.id, empty = 'Nothing here yet.', pinned = [], pageSize = 25 }) {
  const rawSaved = getPref('tables.' + id, {});
  const saved = isObj(rawSaved) ? rawSaved : {};
  if (!Array.isArray(saved.cols)) delete saved.cols;
  if (!isObj(saved.sort) || typeof saved.sort.key !== 'string') delete saved.sort;
  if (![10, 25, 50, 100].includes(saved.size)) delete saved.size;
  if (!Number.isInteger(saved.page)) delete saved.page;
  const order = (saved.cols ?? columns.filter(c => !c.hidden).map(c => c.key)).filter(k => !columns.find(c => c.key === k)?.fixed);
  const visible = [...columns.filter(c => c.fixed), ...order.map(k => columns.find(c => c.key === k)).filter(Boolean)];
  const sort = saved.sort ?? null;
  const size = saved.size ?? pageSize;
  const page = Math.max(0, saved.page ?? 0);
  let data = [...rows];
  if (sort) {
    const col = columns.find(c => c.key === sort.key);
    if (col) {
      const val = col.value ?? (r => r[col.key]);
      data.sort((a, b) => {
        const x = val(a), y = val(b);
        const c = x === y ? 0 : x === null || x === undefined ? 1 : y === null || y === undefined ? -1
          : typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
        return sort.dir === 'desc' ? -c : c;
      });
    }
  }
  const pins = new Set(pinned);
  if (pins.size) data = [...data.filter(r => pins.has(rowKey(r))), ...data.filter(r => !pins.has(rowKey(r)))];
  const pages = Math.max(1, Math.ceil(data.length / size));
  const shown = data.slice(Math.min(page, pages - 1) * size, Math.min(page, pages - 1) * size + size);
  const setSort = key => {
    const next = sort?.key !== key ? { key, dir: 'desc' } : sort.dir === 'desc' ? { key, dir: 'asc' } : null;
    setPref('tables.' + id, { ...saved, sort: next ?? undefined, page: 0 });
  };
  const gear = h('button', { class: 'btn ghost sm', type: 'button', text: '⚙', title: 'Choose columns', 'aria-label': 'Choose columns',
    onclick: e => columnMenu(e.currentTarget, id, columns.filter(c => !c.fixed), order, saved) });
  const thead = h('thead', null, h('tr', null, visible.map(c => h('th', {
    class: [c.align === 'end' ? 'end' : '', 'sortable'].join(' '), scope: 'col', onclick: () => setSort(c.key),
    'aria-sort': sort?.key === c.key ? (sort.dir === 'desc' ? 'descending' : 'ascending') : undefined,
  }, c.label, sort?.key === c.key ? h('span', { class: 'arrow', text: sort.dir === 'desc' ? '↓' : '↑' }) : null)), h('th', { class: 'end' }, gear)));
  const tbody = h('tbody', null, shown.map(r => h('tr', {
    class: (onRow ? 'click ' : '') + (pins.has(rowKey(r)) ? 'pinned' : ''), tabIndex: onRow ? 0 : undefined,
    onclick: onRow ? () => onRow(r) : undefined, onkeydown: onRow ? e => { if (e.key === 'Enter') onRow(r); } : undefined,
  }, visible.map(c => {
    const v = c.render ? c.render(r) : r[c.key];
    return h('td', { class: (c.align === 'end' ? 'end ' : '') + (c.wrap ? 'wrap' : '') }, v === undefined || v === null || v === '' ? h('span', { class: 'muted', text: '—' }) : v);
  }), h('td'))));
  const wrap = h('div', null, h('div', { class: 'tablewrap' }, h('table', { class: 't' + (state.prefs.zebra ? ' zebra' : '') }, thead, tbody)));
  if (!rows.length) wrap.append(h('div', { class: 'empty', text: empty }));
  if (data.length > size || page > 0) {
    const go = p => setPref('tables.' + id, { ...saved, page: p });
    wrap.append(h('div', { class: 'pager' }, `${data.length} rows · page ${Math.min(page, pages - 1) + 1} of ${pages}`,
      btn('‹', () => go(Math.max(0, page - 1)), { kind: 'sm', disabled: page <= 0 }),
      btn('›', () => go(Math.min(pages - 1, page + 1)), { kind: 'sm', disabled: page >= pages - 1 }),
      h('select', { onchange: e => setPref('tables.' + id, { ...saved, size: Number(e.target.value), page: 0 }) },
        [10, 25, 50, 100].map(n => h('option', { value: n, selected: n === size, text: `${n} / page` })))));
  }
  return wrap;
}
function columnMenu(anchor, id, columns, order, saved) {
  let current = [...order];
  const save = () => setPref('tables.' + id, { ...saved, cols: current }, { render: true });
  const list = h('div');
  const draw = () => {
    const all = [...current, ...columns.map(c => c.key).filter(k => !current.includes(k))];
    clear(list).append(...all.map(k => {
      const c = columns.find(x => x.key === k);
      const on = current.includes(k);
      const i = current.indexOf(k);
      return h('div', { class: 'mrow' },
        h('label', null, h('input', { type: 'checkbox', checked: on, onchange: e => {
          current = e.target.checked ? [...current, k] : current.filter(x => x !== k);
          if (!current.length) current = [k];
          draw(); save();
        } }), c.label),
        on ? btn('↑', () => { if (i > 0) { [current[i - 1], current[i]] = [current[i], current[i - 1]]; draw(); save(); } }, { kind: 'ghost sm', title: 'Move left' }) : null,
        on ? btn('↓', () => { if (i < current.length - 1) { [current[i + 1], current[i]] = [current[i], current[i + 1]]; draw(); save(); } }, { kind: 'ghost sm', title: 'Move right' }) : null);
    }));
  };
  draw();
  menu(anchor, [h('div', { class: 'muted small', text: 'Columns: show, hide and order' }), list,
    btn('Reset columns', () => { setPref('tables.' + id, { ...saved, cols: undefined }); closeMenus(); }, { kind: 'sm' })]);
}

// ---------- widget layouts ----------
const SIZES = [3, 4, 6, 8, 12];
const SIZE_NAMES = { 3: 'S', 4: 'M', 6: 'L', 8: 'XL', 12: 'Full' };
let customizing = false;
/**
 * Overview cards the user can reorder (drag, or arrows), resize and hide. prefs.layouts[id] = [{id, size, hidden}].
 * defs: [{id, title, size, render: async (body, ctx) => void, actions?}]
 */
export function widgets(container, layoutId, defs) {
  const saved = asList(getPref('layouts.' + layoutId)).filter(x => typeof x.id === 'string');
  const merged = [...saved.filter(s => defs.some(d => d.id === s.id)),
    ...defs.filter(d => !saved.some(s => s.id === d.id)).map(d => ({ id: d.id, size: d.size, hidden: d.hidden ?? false }))];
  const save = list => setPref('layouts.' + layoutId, list);
  const grid = h('div', { class: 'grid' + (customizing ? ' customizing' : '') });
  let dragId = null;
  merged.forEach((item, index) => {
    const def = defs.find(d => d.id === item.id);
    if (item.hidden && !customizing) return;
    const size = SIZES.includes(item.size) ? item.size : def.size;
    const body = h('div');
    const tools = h('span', { class: 'wtools' },
      btn('←', () => { if (index > 0) { const l = [...merged]; [l[index - 1], l[index]] = [l[index], l[index - 1]]; save(l); } }, { kind: 'ghost sm', title: 'Move earlier' }),
      btn('→', () => { if (index < merged.length - 1) { const l = [...merged]; [l[index + 1], l[index]] = [l[index], l[index + 1]]; save(l); } }, { kind: 'ghost sm', title: 'Move later' }),
      btn(`Size: ${SIZE_NAMES[size]}`, () => save(merged.map(m => (m.id === item.id ? { ...m, size: SIZES[(SIZES.indexOf(size) + 1) % SIZES.length] } : m))), { kind: 'ghost sm', title: 'Change the card width' }),
      btn(item.hidden ? 'Show' : 'Hide', () => save(merged.map(m => (m.id === item.id ? { ...m, hidden: !m.hidden } : m))), { kind: 'ghost sm' }));
    const el = card(def.title, body, { actions: [def.actions?.() ?? null, tools], cls: `span-${size}${item.hidden ? ' off' : ''}`, flush: def.flush });
    el.dataset.widget = item.id;
    if (customizing) {
      el.draggable = true;
      el.addEventListener('dragstart', e => { dragId = item.id; el.classList.add('drag'); e.dataTransfer.effectAllowed = 'move'; });
      el.addEventListener('dragend', () => el.classList.remove('drag'));
      el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('drop'); });
      el.addEventListener('dragleave', () => el.classList.remove('drop'));
      el.addEventListener('drop', e => {
        e.preventDefault();
        el.classList.remove('drop');
        if (!dragId || dragId === item.id) return;
        const l = merged.filter(m => m.id !== dragId);
        l.splice(l.findIndex(m => m.id === item.id), 0, merged.find(m => m.id === dragId));
        save(l);
      });
    }
    grid.append(el);
    Promise.resolve().then(() => def.render(body)).catch(e => console.error(e) ?? clear(body).append(h('div', { class: 'note bad', text: e.message })));
  });
  container.append(grid);
}
export function customizeButton(layoutId) {
  return h('span', { class: 'toolbar' },
    customizing ? h('span', { class: 'muted small', text: 'Drag cards, or use the arrows, size and hide buttons.' }) : null,
    customizing ? btn('Reset to default', () => setPref('layouts.' + layoutId, undefined), { kind: 'sm' }) : null,
    btn(customizing ? 'Done' : 'Rearrange', () => { customizing = !customizing; rerender(); }, { kind: customizing ? 'primary sm' : 'sm', key: 'e' }));
}

// ---------- shell ----------
let els = {};
export function current() { return { route: state.route, arg: state.arg }; }
export function go(route, arg) { location.hash = '#/' + route + (arg ? '/' + encodeURIComponent(arg) : ''); }
export function rerender() { if (els.page) render(); }

function locked() {
  clearInterval(state.timer);
  document.body.replaceChildren(h('div', { class: 'locked card' }, h('div', { class: 'body' },
    h('h2', { text: 'Session ended' }),
    h('p', { text: `Open the dashboard again from AgentHub (the ${app?.name ?? 'app'} Dashboard tab), or run: ${app?.openHint ?? 'open'}` }))));
}

function nav() {
  const routes = [...app.routes, { id: 'settings', label: app.settingsLabel ?? 'Personalize', ico: 'sliders', key: ',' }].filter(r => !r.hidden);
  const navAs = app.routes.find(r => r.id === state.route)?.navAs;
  const active = (typeof navAs === 'function' ? navAs(state.arg) : navAs) ?? state.route;
  clear(els.nav).append(...routes.map(r => {
    const badge = r.badge?.();
    return h('a', { class: 'nav' + (active === r.id ? ' on' : ''), href: '#/' + r.id, title: r.label + (r.key ? ` (g ${r.key})` : ''), 'aria-current': active === r.id ? 'page' : undefined },
      icoOf(r.ico), h('span', { class: 'lbl', text: r.label }), badge ? h('span', { class: 'badge', text: String(badge) }) : null);
  }));
}

let renders = 0; // only the newest render may show: a slow page that finishes after you moved on is dropped
async function render() {
  const mine = ++renders;
  const routes = [...app.routes, { id: 'settings', label: app.settingsLabel ?? 'Personalize', render: settingsPage, narrow: true }];
  const route = routes.find(r => r.id === state.route) ?? routes[0];
  const where = route.id + '/' + (state.arg ?? '');
  const moved = where !== state.where;
  state.where = where;
  nav();
  els.title.textContent = route.title?.(state.arg) ?? route.label;
  els.title.classList.toggle('sr', !!route.hideTitle); // the page shows its own heading; keep this one for screen readers
  document.title = `${route.title?.(state.arg) ?? route.label} · ${app.name}`;
  els.actions.replaceChildren(...[route.actions?.(state.arg)].flat().filter(Boolean));
  const page = h('div', { class: 'page' + (route.narrow ? ' narrow' : '') });
  const scroll = scrollY;
  try {
    await route.render(page, state.arg);
    state.live = 'ok';
    state.lastOk = Date.now();
  } catch (e) {
    console.error(e);
    page.replaceChildren(h('div', { class: 'note bad', text: e.message }));
    state.live = 'err';
  }
  if (mine !== renders) return;
  els.page.replaceWith(page);
  els.page = page;
  scrollTo(0, moved ? 0 : scroll); // a new page starts at the top; a live refresh keeps your place
  if (moved) els.title.focus?.({ preventScroll: true });
  liveDot();
}

function liveDot() {
  const sec = Number(state.prefs.refreshSec) || 0;
  els.live.className = 'live' + (state.live === 'err' ? ' err' : !sec ? ' paused' : '');
  els.live.replaceChildren(h('i'), state.live === 'err' ? 'Can’t reach the app' : !sec ? 'Updates paused' : 'Up to date');
  els.live.title = (state.lastOk ? 'Updated ' + new Date(state.lastOk).toLocaleTimeString() : '') + (sec ? ` · refreshes every ${sec} s` : '');
}

function busy() {
  const a = document.activeElement;
  if (document.querySelector('.menu')) return true;
  return stack.length > (drawerState ? 1 : 0) ? true : !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'checkbox');
}
function schedule() {
  clearInterval(state.timer);
  const sec = Number(state.prefs.refreshSec) || 0;
  if (!sec) return;
  state.timer = setInterval(async () => {
    if (document.hidden || busy() || customizing) return;
    await app.poll?.().catch(() => {});
    if (stack.length === 0) await render();
    else if (drawerState && stack.length === 1) drawerState.draw();
  }, Math.max(3, sec) * 1000);
}

export async function refreshNow() {
  await app.poll?.().catch(() => {});
  await render();
  drawerState?.draw();
  toast('Refreshed');
}

// ---------- command palette and keys ----------
function commands() {
  const routes = [...app.routes.filter(r => !r.hidden), { id: 'settings', label: app.settingsLabel ?? 'Personalize', ico: 'sliders' }];
  return [
    ...routes.map(r => ({ label: 'Go to ' + r.label, group: 'Navigate', run: () => go(r.id) })),
    ...(app.commands?.() ?? []),
    { label: 'Switch between light and dark', group: 'Look', run: toggleDark },
    ...themes().map(([v, l]) => ({ label: 'Theme: ' + l, group: 'Look', run: () => setPref('theme', v) })),
    ...[['compact', 'Compact'], ['cozy', 'Cozy'], ['roomy', 'Roomy']].map(([v, l]) => ({ label: 'Density: ' + l, group: 'Look', run: () => setPref('density', v) })),
    app.layout === 'top' ? null : { label: 'Toggle sidebar', group: 'Look', run: () => setPref('sidebar', state.prefs.sidebar === 'collapsed' ? 'expanded' : 'collapsed') },
    { label: 'Rearrange the home page', group: 'Look', run: () => { customizing = !customizing; rerender(); } },
    { label: 'Refresh now', group: 'Data', run: refreshNow },
    { label: (state.prefs.refreshSec ? 'Pause' : 'Resume') + ' live updates', group: 'Data', run: () => { setPref('refreshSec', state.prefs.refreshSec ? 0 : 15); schedule(); } },
    { label: 'Keyboard shortcuts', group: 'Help', run: shortcuts },
  ].filter(Boolean);
}
export function palette() {
  if (document.querySelector('.palette')) return;
  const all = commands();
  let sel = 0, shown = all;
  const input = h('input', { type: 'text', placeholder: app.searchHint ?? 'Search pages and commands…', 'aria-label': 'Search and commands' });
  const list = h('ul', { role: 'listbox' });
  const wrap = h('div', { class: 'overlay', onmousedown: e => { if (e.target === wrap) close(); } }, h('div', { class: 'palette' }, input, list));
  const close = onTop(wrap, () => close());
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const extra = app.search?.(q) ?? [];
    shown = [...extra, ...all.filter(c => !q || q.split(/\s+/).every(w => c.label.toLowerCase().includes(w) || c.group.toLowerCase().includes(w)))].slice(0, 60);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    clear(list).append(...shown.map((c, i) => h('li', { class: i === sel ? 'on' : '', role: 'option', onmousemove: () => { if (sel !== i) { sel = i; draw(); } },
      onclick: () => run(c) }, h('span', { text: c.label }), h('span', { class: 'grp', text: c.group }))));
    list.children[sel]?.scrollIntoView({ block: 'nearest' });
  };
  const run = c => { close(); c.run(); };
  input.addEventListener('input', () => { sel = 0; draw(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { sel = Math.min(shown.length - 1, sel + 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); draw(); e.preventDefault(); }
    else if (e.key === 'Enter' && shown[sel]) run(shown[sel]);
  });
  document.body.append(wrap);
  draw();
  input.focus();
}
function shortcuts() {
  const routes = app.routes.filter(r => r.key);
  const rows = [['⌘K / Ctrl K, /', 'Command palette'], ['?', 'This help'], ['r', 'Refresh now'], ['e', 'Rearrange the home page'],
    ['d', 'Switch between light and dark'], ['t', 'Next theme'], ['[', 'Collapse or expand sidebar'], ['Esc', 'Close'], ['g ,', 'Personalize'],
    ...routes.map(r => ['g ' + r.key, 'Go to ' + r.label]), ...(app.keys ?? []).map(k => [k.key, k.label])];
  modal('Keyboard shortcuts', h('table', { class: 't' }, h('tbody', null, rows.map(([k, l]) => h('tr', null, h('td', null, h('kbd', { text: k })), h('td', { text: l }))))));
}
let gPending = 0;
function onKey(e) {
  if (e.key === 'Escape') { if (document.querySelector('.menu')) return closeMenus(); const top = stack.at(-1); if (top) top.close(); return; }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); return palette(); }
  const t = e.target;
  if (e.metaKey || e.ctrlKey || e.altKey || (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable))) return;
  if (stack.length > (drawerState ? 1 : 0)) return;
  if (Date.now() - gPending < 1200) {
    gPending = 0;
    if (e.key === ',') return go('settings');
    const r = app.routes.find(x => x.key === e.key);
    if (r) { closeDrawer(); go(r.id); }
    return;
  }
  if (e.key === 'g') { gPending = Date.now(); return; }
  if (e.key === '/') { e.preventDefault(); return palette(); }
  if (e.key === '?') return shortcuts();
  if (e.key === 'r') return refreshNow();
  if (e.key === 'e') { customizing = !customizing; return rerender(); }
  if (e.key === '[' && app.layout !== 'top') return setPref('sidebar', state.prefs.sidebar === 'collapsed' ? 'expanded' : 'collapsed');
  if (e.key === 'd') return toggleDark();
  if (e.key === 't') { const list = themes(); const i = list.findIndex(([v]) => v === state.prefs.theme); return setPref('theme', list[(i + 1) % list.length][0]); }
  const custom = (app.keys ?? []).find(k => k.key === e.key);
  if (custom) { e.preventDefault(); custom.run(); }
}

// ---------- personalize page ----------
async function settingsPage(page) {
  const p = state.prefs;
  const look = card('Appearance', h('div', null,
    row('Theme', 'Auto follows your system’s light or dark setting.', seg(themes(), p.theme, v => setPref('theme', v))),
    row('Accent color', null, h('div', { class: 'swatches' },
      accents().map(c => h('button', { type: 'button', class: 'swatch' + (c === p.accent ? ' on' : ''), title: c, 'aria-label': 'Accent ' + c, style: { background: c }, onclick: () => setPref('accent', c) })),
      h('input', { type: 'color', value: p.accent, 'aria-label': 'Custom accent', onchange: e => setPref('accent', e.target.value) }))),
    row('Density', 'Spacing and row height.', seg([['compact', 'Compact'], ['cozy', 'Cozy'], ['roomy', 'Roomy']], p.density, v => setPref('density', v))),
    row('Typeface', null, seg([['system', 'System'], ['humanist', 'Humanist'], ['mono', 'Monospace']], p.font, v => setPref('font', v))),
    row('Text size', `${Math.round(p.scale * 100)}%`, h('input', { type: 'range', min: .8, max: 1.4, step: .05, value: p.scale, oninput: e => setPref('scale', Number(e.target.value), { render: false }), onchange: () => rerender() })),
    row('Corner rounding', `${p.radius}px`, h('input', { type: 'range', min: 0, max: 20, step: 1, value: p.radius, oninput: e => setPref('radius', Number(e.target.value), { render: false }), onchange: () => rerender() })),
    row('Motion', null, seg([['auto', 'Auto'], ['full', 'Full'], ['reduce', 'Reduced']], p.motion, v => setPref('motion', v))),
    app.layout === 'top' ? null : row('Sidebar', null, seg([['expanded', 'Labels'], ['collapsed', 'Icons only']], p.sidebar, v => setPref('sidebar', v))),
    row('Striped tables', null, h('input', { type: 'checkbox', checked: p.zebra, onchange: e => setPref('zebra', e.target.checked) }))));
  const routes = app.routes;
  const display = card('Data and behavior', h('div', null,
    row('Times', null, seg([['relative', 'Relative'], ['absolute', 'Date'], ['both', 'Both']], p.time, v => setPref('time', v))),
    row('Addresses', 'Nicknames replace the address when set to Nickname.', seg([['short', 'Short'], ['full', 'Full'], ['alias', 'Nickname']], p.address, v => setPref('address', v))),
    row('Decimals', 'For TNK amounts.', h('select', { onchange: e => setPref('decimals', Number(e.target.value)) }, [0, 2, 4, 6, 8].map(n => h('option', { value: n, selected: n === p.decimals, text: String(n) })))),
    row('Live updates', null, h('select', { onchange: e => { setPref('refreshSec', Number(e.target.value)); schedule(); } },
      [[0, 'Manual'], [5, 'Every 5 s'], [15, 'Every 15 s'], [30, 'Every 30 s'], [60, 'Every minute'], [300, 'Every 5 minutes']].map(([v, l]) => h('option', { value: v, selected: v === Number(p.refreshSec), text: l })))),
    row('Start page', null, h('select', { onchange: e => setPref('home', e.target.value) },
      [h('option', { value: '', text: routes[0].label + ' (default)' }), ...routes.slice(1).map(r => h('option', { value: r.id, selected: p.home === r.id, text: r.label }))]))));
  const nickList = h('div');
  const drawNicks = () => {
    const entries = Object.entries(state.prefs.aliases ?? {});
    clear(nickList).append(entries.length ? h('div', { class: 'list' }, entries.map(([a, n]) => h('div', { class: 'toolbar' },
      h('span', { class: 'chip info', text: n }), h('span', { class: 'mono small grow', text: a }),
      btn('Rename', () => nicknameDialog(a), { kind: 'sm' }), btn('Remove', () => { setPref('aliases.' + a, undefined); }, { kind: 'sm danger' }))))
      : h('div', { class: 'empty', text: 'No nicknames yet. Give any address a name you will recognize.' }));
  };
  drawNicks();
  const nicks = card('Nicknames', h('div', { class: 'form' }, nickList, btn('Add nickname', () => nicknameDialog(), { kind: 'sm' })),
    { sub: 'Private to you, never published.' });
  const reset = card('Layouts and backup', h('div', { class: 'form' },
    row('Overview layouts', 'Card order, widths and hidden cards.', btn('Reset', () => setPref('layouts', {}), { kind: 'sm' })),
    row('Table columns and sorting', null, btn('Reset', () => setPref('tables', {}), { kind: 'sm' })),
    row('Saved views', null, btn('Clear', () => setPref('views', {}), { kind: 'sm' })),
    row('Export settings', 'Copy as JSON to move them to another machine.', btn('Export', exportPrefs, { kind: 'sm' })),
    row('Import settings', null, btn('Import', importPrefs, { kind: 'sm' })),
    row('Reset everything', 'Back to the defaults. Nicknames are cleared too.', btn('Reset all', async () => {
      if (await confirmBox('Reset all personalization?', 'Theme, layouts, columns, views and nicknames go back to defaults.', { label: 'Reset', kind: 'danger' })) {
        state.prefs = structuredClone({ ...BASE, ...(app.defaults ?? {}) });
        setPref('theme', state.prefs.theme);
      }
    }, { kind: 'sm danger' }))));
  const keys = card('Keyboard', h('div', { class: 'toolbar' }, btn('Show shortcuts', shortcuts, { kind: 'sm' }), btn('Command palette', palette, { kind: 'sm' }),
    h('span', { class: 'muted small', text: 'Press ? anytime, or ⌘K / Ctrl K.' })));
  const extra = app.settings ? card(app.settingsTitle ?? app.name, await app.settings()) : null;
  page.classList.add('narrow');
  page.append(look, display, extra, nicks, reset, keys);
}
export async function nicknameDialog(address = '', initial) {
  const a = h('input', { type: 'text', value: address, placeholder: 'testtrac1…', class: 'mono' });
  const n = h('input', { type: 'text', value: initial ?? alias(address) ?? '', maxLength: 32, placeholder: 'e.g. Alice’s agent' });
  return modal(address ? 'Nickname' : 'Add nickname', h('div', { class: 'form' }, field('Address', a), field('Nickname', n, 'Up to 32 characters. Leave empty to remove.')), [
    { label: 'Cancel', value: null },
    { label: 'Save', kind: 'primary', run: () => {
      const address = a.value.trim();
      if (!/^[a-z0-9]{10,140}$/.test(address)) throw new Error('Enter a valid address.');
      setPref('aliases.' + address, n.value.trim() ? n.value.trim().slice(0, 32) : undefined);
      toast('Saved');
    } }]);
}
function exportPrefs() {
  const text = JSON.stringify(state.prefs, null, 2);
  const ta = h('textarea', { value: text, readOnly: true, rows: 14, class: 'mono' });
  modal('Export settings', h('div', { class: 'form' }, ta), [{ label: 'Close', value: null }, { label: 'Copy', kind: 'primary', run: () => copyText(text) }], { wide: true });
}
function importPrefs() {
  const ta = h('textarea', { rows: 14, class: 'mono', placeholder: '{ … }' });
  modal('Import settings', h('div', { class: 'form' }, ta, h('div', { class: 'hint', text: 'Replaces your current settings.' })), [
    { label: 'Cancel', value: null },
    { label: 'Import', kind: 'primary', run: () => {
      let next;
      try { next = JSON.parse(ta.value); } catch { throw new Error('That is not valid JSON.'); }
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('Settings must be a JSON object.');
      state.prefs = normalize(next, { ...BASE, ...(app.defaults ?? {}) });
      setPref('theme', state.prefs.theme);
      schedule();
      toast('Imported', 'ok');
    } }], { wide: true });
}

// ---------- boot ----------
export async function boot(definition) {
  app = definition;
  try { if (window.top !== window.self) document.documentElement.classList.add('embedded'); } catch { document.documentElement.classList.add('embedded'); }
  const m = /^#s=([A-Za-z0-9_-]{20,})/.exec(location.hash);
  if (m) {
    token = m[1];
    try { sessionStorage.setItem('session', token); } catch {}
    history.replaceState(null, '', location.pathname + '#/');
  } else {
    try { token = sessionStorage.getItem('session'); } catch {}
  }
  if (!token) return locked();
  let saved = {};
  try {
    saved = await api('prefs.get');
    state.info = await api('info');
  } catch (e) {
    if (document.querySelector('.locked')) return;
    document.body.replaceChildren(h('div', { class: 'locked card' }, h('div', { class: 'body', text: e.message })));
    return;
  }
  state.prefs = normalize(saved, { ...BASE, ...(app.defaults ?? {}) });
  if (!themes().some(([v]) => v === state.prefs.theme)) state.prefs.theme = 'system';
  // A new design brings its own defaults. Settings saved under an older design keep anything the owner chose, but
  // values still at the old shared defaults move to this design's defaults, once.
  if (app.design && state.prefs.design !== app.design) {
    for (const [key, old] of [['accent', BASE.accent], ['radius', BASE.radius]]) {
      if (app.defaults?.[key] !== undefined && (saved[key] === undefined || saved[key] === old)) state.prefs[key] = app.defaults[key];
    }
    state.prefs.design = app.design;
    api('prefs.set', { prefs: state.prefs }).catch(() => {});
  }
  applyLook();
  els.nav = h('nav', { class: 'navs' });
  els.title = h('h1', { tabIndex: -1 });
  els.actions = h('div', { class: 'toolbar' });
  els.live = h('span', { class: 'live', role: 'status' });
  els.page = h('div', { class: 'page' }, h('div', { class: 'loading', text: 'Loading…' }));
  const side = h('aside', { class: 'side' },
    h('a', { class: 'brand', href: '#/' }, h('img', { src: '/icon.svg', alt: '' }), h('span', { class: 'brand-name', text: app.name }),
      app.tagline ? h('span', { class: 'brand-tag', text: app.tagline }) : null),
    els.nav, h('div', { class: 'spacer' }),
    h('button', { class: 'nav cmd', type: 'button', onclick: palette, title: 'Search and commands (⌘K)' }, icoOf('search'), h('span', { class: 'lbl', text: 'Search' }), h('kbd', { class: 'lbl', text: '⌘K' })),
    h('div', { class: 'muted small lbl version', text: `v${state.info.version ?? ''}` }));
  const top = h('header', { class: 'top' },
    h('button', { class: 'btn ghost sm menu-btn', type: 'button', text: '☰', 'aria-label': 'Menu', onclick: () => side.classList.toggle('open') }),
    els.title, h('span', { class: 'grow' }), els.actions, els.live, els.theme = themeButton(),
    h('button', { class: 'btn ghost sm', type: 'button', onclick: refreshNow, title: 'Refresh now (r)', 'aria-label': 'Refresh now' }, icon('refresh')),
    h('button', { class: 'btn ghost sm', type: 'button', onclick: palette, title: 'Search and commands (⌘K)', 'aria-label': 'Search and commands' }, '⌘K'));
  document.body.replaceChildren(h('div', { class: 'shell' }, side, h('main', { class: 'main' }, top, els.page)));
  document.addEventListener('keydown', onKey);
  const route = () => {
    const [, r, a] = /^#\/([^/]*)\/?(.*)$/.exec(location.hash) ?? [];
    state.route = r || state.prefs.home || app.routes[0].id;
    state.arg = a ? decodeURIComponent(a) : null;
    side.classList.remove('open');
    render();
  };
  addEventListener('hashchange', route);
  await app.poll?.().catch(() => {});
  route();
  schedule();
}
