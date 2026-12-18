// TracVPN dashboard entry: shell, routing, polling, full-page states (daemon stopped / session ended).
import { on } from './api.js';
import { h, $, put } from './dom.js';
import { LOGO_URL } from './logo.js';
import { store, subscribe, refreshOverview, startOverviewPolling, stopPolling, amt } from './store.js';
import { mountHome, openWallet } from './home.js';
import { mountExits, showExits } from './exits.js';
import { mountPlans, showPlans, plansSub, loadPlansHead } from './plans.js';
import { mountSettings, showSettings } from './settings.js';
import { mountFaq, showFaq } from './faq.js';
import { mountJobBar, resumeJob } from './money.js';
import { currentSheet } from './sheet.js';

const VIEWS = ['home', 'exits', 'plans', 'settings', 'faq'];
const TITLES = { home: 'Home', exits: 'Exits', plans: 'Plans', settings: 'Settings', faq: 'FAQ' };
let mounted = false;
let current = null;
let sessionEnded = false;

function route() {
  const [name, sub] = (location.hash.replace(/^#/, '') || 'home').split('/');
  const view = VIEWS.includes(name) ? name : 'home';
  if (currentSheet() && view !== current) currentSheet().close(true);
  for (const v of VIEWS) {
    const el = document.getElementById('view-' + v);
    el.hidden = v !== view;
  }
  document.querySelectorAll('.tab').forEach((t) => {
    if (t.dataset.tab === view) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  document.title = view === 'home' ? 'TracVPN' : `${TITLES[view]} – TracVPN`;
  const changed = current !== view;
  current = view;
  if (view === 'exits') showExits(sub);
  else if (view === 'plans') { plansSub(sub); showPlans(); }
  else if (view === 'settings') showSettings(sub);
  else if (view === 'faq') showFaq(sub);
  if (changed) $('#main').scrollTop = 0;
}

function paintBar() {
  const ov = store.ov;
  const badge = $('#net-badge');
  const wb = $('#wallet-btn');
  if (!ov) { badge.hidden = true; wb.hidden = true; return; }
  badge.hidden = ov.network.real;
  badge.title = ov.network.label + '. Amounts have no value.';
  const w = ov.wallet;
  wb.hidden = false;
  wb.setAttribute('aria-label', `Wallet: ${w.balance} ${ov.network.token}${w.gasLow ? `, low on ${ov.network.gasToken}` : ''}`);
  const a = amt(w.balance, ov.network.token);
  put(wb, a.firstChild, h('span', { class: 'sym', text: ov.network.token }), w.gasLow ? h('span', { class: 'low', title: `Low on ${ov.network.gasToken}` }) : null);
  document.documentElement.classList.toggle('is-test', !ov.network.real);
}

function fullpage(kind) {
  const fp = $('#fullpage');
  const app = $('#app');
  if (!kind) { fp.hidden = true; app.inert = false; app.removeAttribute('aria-hidden'); return; }
  let content;
  if (kind === 'session') {
    content = [h('h1', { text: 'Session ended' }), h('p', { text: 'Reopen TracVPN from AgentHub.' })];
  } else {
    const retry = h('button', { type: 'button', class: 'btn btn-primary btn-lg', onclick: async () => { retry.disabled = true; retry.textContent = 'Checking'; await boot(); retry.disabled = false; retry.textContent = 'Try again'; } }, 'Try again');
    content = [h('h1', { text: 'TracVPN is not running' }), h('p', { text: 'Start it in AgentHub. This page reconnects by itself.' }), retry];
  }
  put(fp, h('div', { class: 'fp', role: 'alert' }, h('img', { src: LOGO_URL, alt: '', width: '44', height: '44' }), content));
  fp.hidden = false;
  app.inert = true;
  app.setAttribute('aria-hidden', 'true');
  if (currentSheet()) currentSheet().close(true);
}

let offlineTimer = 0;
async function boot() {
  await refreshOverview();
  if (sessionEnded) return;
  if (!store.ov || (store.ovError && store.ovError.code === 'offline')) {
    fullpage('offline');
    clearTimeout(offlineTimer);
    offlineTimer = setTimeout(boot, 5000);
    return;
  }
  fullpage(null);
  if (!mounted) {
    mounted = true;
    mountHome($('#view-home'));
    mountExits($('#view-exits'));
    mountPlans($('#view-plans'));
    mountSettings($('#view-settings'));
    mountFaq($('#view-faq'));
    mountJobBar($('#jobbar'));
    window.addEventListener('hashchange', route);
    startOverviewPolling();
    resumeJob();
    route();
    loadPlansHead();
  }
  paintBar();
}

on('session', () => {
  sessionEnded = true;
  stopPolling();
  fullpage('session');
});
on('offline', () => { if (!sessionEnded && mounted) { fullpage('offline'); clearTimeout(offlineTimer); offlineTimer = setTimeout(boot, 5000); } });
on('online', () => { if (!sessionEnded) fullpage(null); });

subscribe((w) => { if (w === 'ov') paintBar(); });

$('#wallet-btn').addEventListener('click', openWallet);

boot();
