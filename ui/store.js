// Shared state, overview polling and small formatting helpers bound to the current network.
import { call } from './api.js';
import { fmt } from './dec.js';
import { h } from './dom.js';

export const store = {
  ov: null,          // last overview
  ovError: null,
  settings: null,
  saved: null,       // { name: exitKey }
  job: null,         // { jobId, kind, meta, data }
};

const subs = new Set();
export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
export function notify(what) { for (const f of subs) { try { f(what); } catch (e) { console.error(e); } } }

let ovTimer = 0;
let ovInflight = null;
export async function refreshOverview() {
  if (ovInflight) return ovInflight;
  ovInflight = (async () => {
    try {
      store.ov = await call('overview');
      store.ovError = null;
    } catch (e) {
      store.ovError = e;
    } finally {
      ovInflight = null;
    }
    notify('ov');
    return store.ov;
  })();
  return ovInflight;
}
export function startOverviewPolling() {
  const tick = () => { if (!document.hidden) refreshOverview(); };
  clearInterval(ovTimer);
  ovTimer = setInterval(tick, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshOverview(); });
}
export function stopPolling() { clearInterval(ovTimer); }

export async function loadSettings() {
  store.settings = await call('settings');
  notify('settings');
  return store.settings;
}

// ----- token helpers (symbols always come from the API) -----
export const tok = () => store.ov?.network?.token ?? '';
export const gasTok = () => store.ov?.network?.gasToken ?? '';
export const explorer = () => store.ov?.network?.explorer ?? '';
export const txUrl = (tx) => (tx && explorer() ? explorer() + '/tx/' + tx : null);
export const addrUrl = (a) => (a && explorer() ? explorer() + '/address/' + a : null);

/** An amount element: compact value with the full value in a tooltip when cut. */
export function amt(value, symbol, { dec = 4, full = false, cls = '' } = {}) {
  const f = fmt(value, dec, full);
  const el = h('span', { class: 'amt num ' + cls, title: f.approx ? `${f.full} ${symbol}` : null },
    h('span', { class: 'amt-v', text: f.text }), symbol ? h('span', { class: 'sym', text: ' ' + symbol }) : null);
  return el;
}
export const amtText = (value, symbol, dec = 4, full = false) => `${fmt(value, dec, full).text}${symbol ? ' ' + symbol : ''}`;

export function fmtLeftMs(ms) {
  if (ms <= 0) return 'ended';
  const m = Math.floor(ms / 60000), d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d) return `${d} d ${hh} h`;
  if (hh) return `${hh} h ${mm} min`;
  return `${Math.max(1, mm)} min`;
}

export function announce(text) {
  const el = document.getElementById('sr-live');
  if (!el) return;
  el.textContent = '';
  setTimeout(() => { el.textContent = text; }, 30);
}

export const exitName = (label, key) => label || 'Unnamed exit';
