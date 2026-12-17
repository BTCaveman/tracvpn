// Settings: grouped rows (label left, value right). Editing opens inline under the row. Details live in (i) tooltips.
import { call } from './api.js';
import { h, icon, copyWord, put, infoTip, shortKey, shortAddr, keepFocus } from './dom.js';
import { store, subscribe, notify, refreshOverview, loadSettings, amt, amtText, tok, gasTok } from './store.js';
import { parseInput, isZero } from './dec.js';
import { sheet } from './sheet.js';
import { chooseMode, openApps } from './home.js';
import { openHelper } from './vpn.js';
import { vlist } from './vlist.js';

let root, page;
let restartNeeded = false;
let openEditor = null;   // id of the row whose editor is open

export function mountSettings(el) {
  root = el;
  page = h('div', { class: 'page page-narrow' });
  el.append(page);
  subscribe((w) => {
    if (w === 'settings') paint();
    if ((w === 'ov' || w === 'helper' || w === 'mode') && !root.hidden && store.settings) keepFocus(page, () => { paintExitStats(); paintProt(); });
  });
}

export async function showSettings(sub) {
  if (!store.settings) {
    put(page, h('h1', { class: 'page-title', text: 'Settings' }));
    try { await loadSettings(); } catch (e) {
      put(page, h('h1', { class: 'page-title', text: 'Settings' }), h('p', { class: 'block', text: e.message }),
        h('button', { type: 'button', class: 'btn', onclick: () => showSettings(sub) }, 'Try again'));
      return;
    }
  }
  if (sub === 'limit') openEditor = 'limit';
  paint();
  if (sub === 'limit') setTimeout(() => document.getElementById('limit-input')?.focus(), 260);
  else if (sub) setTimeout(() => document.getElementById('set-' + sub)?.scrollIntoView({ block: 'start' }), 30);
}

async function set(key, value, extra = {}) {
  const r = await call('setSetting', { key, value: String(value), ...extra });
  if (r.settings) store.settings = r.settings;
  if (r.restart) restartNeeded = true;
  refreshOverview();
  return r;
}

// ------------------------------------------------------------------ row builders
function group(id, title, ...rows) {
  return h('section', { class: 'sgroup', id: 'set-' + id, 'aria-labelledby': 'set-h-' + id },
    h('h2', { class: 'sgroup-h', id: 'set-h-' + id, text: title }), h('div', { class: 'srows' }, rows));
}
const msgEl = () => h('p', { class: 'msg', 'aria-live': 'polite' });
function say(el, text, bad = false) { el.textContent = text; el.className = 'msg' + (text ? (bad ? ' bad' : ' ok') : ''); }

/** A row whose value opens an inline editor. editor(close) returns the editor node. */
function editRow(id, label, value, editor, tip) {
  const isOpen = openEditor === id;
  const lid = 'lbl-' + id;
  const btn = h('button', { type: 'button', class: 'srow-btn', 'aria-expanded': String(isOpen), 'aria-controls': 'ed-' + id, 'aria-describedby': lid },
    h('span', { class: 'srow-v' }, value), h('span', { class: 'chev', 'aria-hidden': 'true' }, icon('chev', 'ic-sm')));
  btn.addEventListener('click', () => { openEditor = isOpen ? null : id; paint(); document.querySelector(`#row-${id} .srow-btn`)?.focus(); });
  const close = () => { openEditor = null; paint(); document.querySelector(`#row-${id} .srow-btn`)?.focus(); };
  return h('div', { class: 'srow' + (isOpen ? ' is-open' : ''), id: 'row-' + id },
    h('div', { class: 'srow-main' }, h('span', { class: 'srow-l' }, h('span', { id: lid, text: label }), tip), btn),
    isOpen ? h('div', { class: 'srow-edit', id: 'ed-' + id }, editor(close)) : null);
}
function valueRow(label, value, tip) {
  return h('div', { class: 'srow' }, h('div', { class: 'srow-main' }, h('span', { class: 'srow-l' }, h('span', { text: label }), tip), h('span', { class: 'srow-v' }, value)));
}
function switchRow(label, checked, onChange, tip, id) {
  const sid = 'sw-' + (id || Math.random().toString(36).slice(2, 8));
  const msg = msgEl();
  const b = h('button', { type: 'button', role: 'switch', class: 'switch', id: sid, 'aria-checked': String(!!checked) });
  b.addEventListener('click', async () => {
    const next = b.getAttribute('aria-checked') !== 'true';
    b.disabled = true;
    say(msg, '');
    const r = await onChange(next, msg);
    b.disabled = false;
    if (r !== false) b.setAttribute('aria-checked', String(next));
  });
  return h('div', { class: 'srow' }, h('div', { class: 'srow-main' }, h('span', { class: 'srow-l' }, h('label', { for: sid, text: label }), tip), b), msg);
}
const v = (text, cls = 'val') => h('span', { class: cls, text });

// ------------------------------------------------------------------ paint
function paint() {
  const st = store.settings;
  if (!st) return;
  const T = tok() || (st.networks.find((n) => n.id === st.network) || {}).token || '';
  put(page,
    h('h1', { class: 'page-title', text: 'Settings' }),
    restartNeeded ? h('p', { class: 'restart', role: 'status', text: 'The network change applies after restarting TracVPN.' }) : null,
    spending(st, T), network(st), protection(), proxy(st), exitGroup(st, T), relayGroup(st), about(st));
}

// ------------------------------------------------------------------ spending
function spending(st, T) {
  const cur = st.limits.maxPlan;
  const off = isZero(cur);
  const limitEditor = (close) => {
    const input = h('input', { id: 'limit-input', class: 'input num', inputmode: 'decimal', autocomplete: 'off', placeholder: off ? '50' : cur, 'aria-label': `Limit per plan in ${T}` });
    const msg = msgEl();
    const setBtn = h('button', { type: 'button', class: 'btn' }, 'Set limit');
    const box = h('div', { class: 'field' });
    const form = () => put(box, h('div', { class: 'inline' }, input, h('span', { class: 'unit', text: T }), setBtn, h('button', { type: 'button', class: 'btn-text', onclick: close }, 'Cancel')), msg);
    setBtn.addEventListener('click', () => {
      const val = parseInput(input.value);
      if (val == null) { say(msg, 'Enter an amount like 50 or 12.5.', true); input.focus(); return; }
      const confirm = h('button', { type: 'button', class: 'btn btn-primary' }, isZero(val) ? 'Turn buying off' : `Allow up to ${amtText(val, T, 18, true)}`);
      confirm.addEventListener('click', async () => {
        confirm.disabled = true;
        try { await set('limits.maxPlan', val); openEditor = null; paint(); document.querySelector('#row-limit .srow-btn')?.focus(); }
        catch (e) { confirm.disabled = false; say(msg, e.message, true); }
      });
      put(box, h('div', { class: 'field', role: 'group', 'aria-label': 'Confirm new limit' },
        h('p', { class: 'confirm-q', text: isZero(val) ? 'Turn buying off?' : `Allow plans up to ${amtText(val, T, 18, true)} each?` }),
        h('p', { class: 'haze', text: isZero(val) ? 'Nothing can be bought until you set a limit again.' : 'You still confirm every payment.' }),
        h('div', { class: 'inline' }, confirm, h('button', { type: 'button', class: 'btn', onclick: () => { form(); input.focus(); } }, 'Back'))), msg);
      confirm.focus();
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') setBtn.click(); });
    form();
    return box;
  };
  const gasEditor = (close) => {
    const input = h('input', { id: 'gas-input', class: 'input num', inputmode: 'decimal', autocomplete: 'off', value: st.limits.maxGas, 'aria-label': `Most network fee in ${gasTok()}` });
    const msg = msgEl();
    const save = h('button', { type: 'button', class: 'btn' }, 'Save');
    save.addEventListener('click', async () => {
      const val = parseInput(input.value);
      if (val == null) { say(msg, 'Enter an amount like 0.01.', true); return; }
      save.disabled = true;
      try { await set('limits.maxGas', val); close(); } catch (e) { save.disabled = false; say(msg, e.message, true); }
    });
    return h('div', { class: 'field' }, h('div', { class: 'inline' }, input, h('span', { class: 'unit', text: gasTok() }), save, h('button', { type: 'button', class: 'btn-text', onclick: close }, 'Cancel')), msg);
  };
  return group('limit', 'Spending',
    editRow('limit', 'Limit per plan', off ? v('Buying is off', 'off') : amt(cur, T, { full: true, cls: 'val' }), limitEditor,
      infoTip('The most a single plan may cost. TracVPN refuses anything above it, so a wrong click cannot spend more. 0 turns buying off.', 'About the limit per plan')),
    editRow('gas', 'Most network fee per payment', amt(st.limits.maxGas, gasTok(), { full: true, cls: 'val' }), gasEditor,
      infoTip(`Payments that would need more ${gasTok() || 'ETH'} in network fees than this are refused.`, 'About the network fee limit')),
    testRow(st));
}

function testRow(st) {
  const on = !(st.plans && st.plans.testBeforePaying === false);
  const r = switchRow('Test exits before paying', on, async (next, msg) => {
    try { await set('plans.testBeforePaying', next); return true; } catch (e) { say(msg, e.message, true); return false; }
  }, infoTip('Before each part of a plan is paid, TracVPN checks through the exit that it carries traffic. If it does not, that part is not paid and you can refund it. Exits on older software cannot be tested; while this is on, you cannot buy from them.', 'About testing exits'), 'test');
  r.id = 'set-test';
  return r;
}

// ------------------------------------------------------------------ network
function network(st) {
  const cur = st.networks.find((n) => n.id === st.network) || { label: st.network };
  const editor = (close) => {
    const msg = msgEl();
    const list = h('div', { class: 'choice', role: 'radiogroup', 'aria-label': 'Network' });
    for (const n of st.networks) {
      const sel = n.id === st.network;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(sel) },
        h('span', { class: 'mark', 'aria-hidden': 'true' }), h('span', { text: n.label }), h('span', { class: 'sub', text: n.real ? `Real ${n.token}` : 'Test, no value' }));
      b.addEventListener('click', async () => {
        if (sel) return close();
        if (n.real) {
          const s = sheet({ title: `Switch to ${n.label}?`, testBadge: false });
          s.setBody(h('p', { text: `Payments on ${n.label} use real ${n.token} and ${gasTok() || 'ETH'}.` }), h('p', { class: 'haze', text: 'Test plans stay on the test network.' }));
          const go = h('button', { type: 'button', class: 'btn btn-primary' }, `Switch to ${n.label}`);
          go.addEventListener('click', async () => {
            go.disabled = true;
            try { await set('network', n.id, { confirm: true }); s.close(); openEditor = null; paint(); notify('money-done'); }
            catch (e) { go.disabled = false; s.setBody(h('p', { class: 'block', text: e.message })); }
          });
          s.setFoot(h('button', { type: 'button', class: 'btn', onclick: () => s.close() }, 'Cancel'), go);
          return;
        }
        try { await set('network', n.id); openEditor = null; paint(); notify('money-done'); } catch (e) { say(msg, e.message, true); }
      });
      list.append(b);
    }
    return h('div', null, list, msg);
  };
  const r = st.rpc;
  return group('network', 'Network',
    editRow('network', 'Network', v(cur.label), editor),
    valueRow('Ethereum RPC', h('span', { class: 'rpc' }, h('code', { class: 'val ellip', text: r.host, title: r.host }), h('span', { class: 'rpc-kind', text: r.own ? 'yours' : 'public' })),
      infoTip(r.own ? 'Your own RPC is used first.' : (r.howToOwn || 'Use your own RPC: AgentHub, TracVPN, Settings.'), 'About the RPC')));
}

// ------------------------------------------------------------------ protection (Everything mode, system helper)
let protEl = null;
function protection() {
  protEl = h('div', { class: 'prot' });
  paintProt();
  return group('protection', 'Protection', protEl);
}
function paintProt() {
  if (!protEl) return;
  const vpn = store.ov && store.ov.vpn;
  if (!vpn) { put(protEl, valueRow('Everything mode', v('Needs TracVPN 0.6', 'off'))); return; }
  const hp = vpn.helper || {};
  const modeEditor = (close) => {
    const list = h('div', { class: 'choice', role: 'radiogroup', 'aria-label': 'What TracVPN protects' });
    for (const [val, l, sub] of [[true, 'Everything', 'All traffic, DNS included'], [false, 'Only chosen apps', 'Apps set to use the proxy']]) {
      const dis = val && hp.shipped === false;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(!!vpn.everything === val), 'aria-disabled': dis ? 'true' : null },
        h('span', { class: 'mark', 'aria-hidden': 'true' }), h('span', { text: l }), h('span', { class: 'sub', text: dis ? 'Not available here' : sub }));
      b.addEventListener('click', () => { if (dis) return; close(); chooseMode(val); });
      list.append(b);
    }
    return list;
  };
  let helperVal, helperAct = null;
  if (hp.shipped === false) helperVal = v('Not available for this system', 'off');
  else if (hp.installed) {
    helperVal = v(hp.version ? `Installed, ${hp.version}` : 'Installed');
    helperAct = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => openHelper('remove') }, 'Remove');
  } else {
    helperVal = v('Not installed', 'off');
    helperAct = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => openHelper('install') }, 'Install');
  }
  const helperTip = hp.shipped === false
    ? infoTip(`There is no TracVPN helper for ${hp.platform || 'this system'} yet, so Everything is not available. Only chosen apps works.`, 'About the system helper')
    : infoTip('Everything needs it. It adds a virtual network adapter so all traffic can go through TracVPN, and restores your network when Everything is off. Installing and removing ask for administrator approval.', 'About the system helper');
  const modeVal = v(vpn.everything ? 'Everything' : 'Only chosen apps');
  const modeRow = editRow('mode', 'Protect', modeVal, modeEditor,
    infoTip('Everything sends all of this computer\'s traffic through TracVPN, including DNS. Only chosen apps protects apps set to use the proxy.', 'About Protect'));
  if (vpn.everything && vpn.error) modeRow.firstChild.after(h('p', { class: 'srow-note t-amber', text: vpn.error }));
  const cfg = (store.settings && store.settings.vpn) || vpn;
  const pick = (k, cur, label, options) => (close) => {
    const msg = msgEl();
    const list = h('div', { class: 'choice', role: 'radiogroup', 'aria-label': label });
    for (const [val, l, sub] of options) {
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(cur === val) }, h('span', { class: 'mark', 'aria-hidden': 'true' }), h('span', { text: l }), h('span', { class: 'sub', text: sub }));
      b.addEventListener('click', async () => { if (val === cur) return close(); try { await set(k, val); close(); } catch (e) { say(msg, e.message, true); } });
      list.append(b);
    }
    return h('div', null, list, msg);
  };
  const lan = cfg.lan === 'tunnel' ? 'tunnel' : 'direct';
  const ipv6 = cfg.ipv6 === 'tunnel' ? 'tunnel' : 'block';
  const linkLoss = cfg.linkLoss === 'block' ? 'block' : 'restore';
  const tunnelRows = hp.shipped === false ? [] : [
    editRow('vpn-lan', 'Local network', v(lan === 'tunnel' ? 'Through the exit' : 'Reachable'),
      pick('vpn.lan', lan, 'Local network', [['direct', 'Reachable', 'Printers, NAS and other local devices stay direct'], ['tunnel', 'Through the exit', 'Local devices are unreachable. For untrusted Wi-Fi']]),
      infoTip('Only matters in Everything mode. Changing it reconnects (a few seconds).', 'About the local network')),
    editRow('vpn-ipv6', 'IPv6', v(ipv6 === 'tunnel' ? 'Through the exit' : 'Blocked'),
      pick('vpn.ipv6', ipv6, 'IPv6', [['block', 'Blocked', 'Apps use IPv4'], ['tunnel', 'Through the exit', 'Only useful when the exit has IPv6']]),
      infoTip('Only matters in Everything mode. Changing it reconnects (a few seconds).', 'About IPv6')),
    editRow('vpn-linkloss', 'If the exit stops answering', v(linkLoss === 'block' ? 'Keep blocking' : 'Bring my internet back'),
      pick('vpn.linkLoss', linkLoss, 'If the exit stops answering', [['restore', 'Bring my internet back', 'Unprotected until the exit answers, then Everything comes back by itself'], ['block', 'Keep blocking', 'Kill switch: no internet until the exit answers or you turn Everything off']]),
      infoTip('TracVPN first tries to reconnect for about 15 seconds.', 'About losing the exit')),
  ];
  put(protEl,
    modeRow,
    ...tunnelRows,
    h('div', { class: 'srow', id: 'row-helper' }, h('div', { class: 'srow-main' },
      h('span', { class: 'srow-l' }, h('span', { text: 'System helper' }), helperTip),
      h('span', { class: 'srow-v' }, helperVal, helperAct))),
    h('div', { class: 'srow', id: 'row-apps' }, h('button', { type: 'button', class: 'srow-main', onclick: openApps },
      h('span', { class: 'srow-l' }, h('span', { text: 'Set up apps' })),
      h('span', { class: 'srow-v' }, v('curl, Firefox, Chrome', 'off'), h('span', { class: 'chev', 'aria-hidden': 'true' }, icon('chev', 'ic-sm'))))));
}

// ------------------------------------------------------------------ proxy
function proxy(st) {
  const editor = (close) => {
    const msg = msgEl();
    const port = h('input', { id: 'port-input', class: 'input num', inputmode: 'numeric', value: String(st.proxy.port), 'aria-label': 'Proxy port' });
    const save = h('button', { type: 'button', class: 'btn' }, 'Save');
    save.addEventListener('click', async () => {
      const val = port.value.trim();
      if (!/^\d{2,5}$/.test(val)) { say(msg, 'Use a port between 1024 and 65535.', true); return; }
      save.disabled = true;
      try { await set('proxy.port', val); close(); } catch (e) { save.disabled = false; say(msg, e.message, true); }
    });
    port.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); });
    return h('div', { class: 'field' }, h('div', { class: 'inline' }, port, save, h('button', { type: 'button', class: 'btn-text', onclick: close }, 'Cancel')), msg);
  };
  return group('proxy', 'Proxy',
    editRow('port', 'Port on 127.0.0.1', v(String(st.proxy.port)), editor),
    switchRow('Require a password', st.proxy.auth, async (on, msg) => {
      try { await set('proxy.auth', on ? 'true' : 'false'); say(msg, on ? 'Password on. Set up apps shows it.' : 'Password off.'); return true; }
      catch (e) { say(msg, e.message, true); return false; }
    }, infoTip('Stops other programs on this computer from using the proxy. Browsers like Chrome and Firefox cannot use a password-protected SOCKS proxy.', 'About the proxy password'), 'proxy-auth'));
}

// ------------------------------------------------------------------ run an exit
function bytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; n = Number(n) || 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + ' ' + u[i];
}
let statsEl = null;
function paintExitStats() {
  if (!statsEl || !statsEl.isConnected) return;
  const x = store.ov && store.ov.exit;
  if (!x || !x.running) { put(statsEl); statsEl.hidden = true; return; }
  statsEl.hidden = false;
  const stat = (l, val) => h('div', null, h('div', { class: 'stat-v' }, val), h('div', { class: 'stat-l', text: l }));
  put(statsEl,
    h('div', { class: 'statrow' },
      stat('Devices on plans', String(x.subscribedDevices)), stat('Free devices', String(x.freeDevices)),
      stat('Open connections', String(x.flows)), stat('Up', bytes(x.bytesUp)), stat('Down', bytes(x.bytesDown))),
    h('div', { class: 'statrow' }, stat('Earned', amt(x.earned, tok())), stat('Active plans', String(x.activePlans)), stat('Claimed here', String(x.claimedHere)),
      stat(`${gasTok()} for claims`, amt(x.gasBalance, gasTok(), { dec: 6 })),
      stat('Load shown to buyers', h('span', { class: 'x-load-kv', 'data-load': x.load === 'full' ? 'full' : x.load || 'unknown', text: x.load === 'full' ? (x.full && x.full.paid ? 'Full: no sales' : 'Full') : ({ low: 'Quiet', medium: 'Moderate', high: 'Busy' }[x.load] || 'Not reported') }))),
    x.paidOff ? h('p', { class: 'notice-line', text: 'Paid plans are off: ' + x.paidOff }) : null,
    x.gasLow ? h('p', { class: 'notice-line', text: `The exit wallet is low on ${gasTok()} for claiming payments.` }) : null);
}

function exitGroup(st, T) {
  const x = st.exit;
  const saved = (k) => async (val, extra) => { await set(k, val, extra); openEditor = null; paint(); };
  const priceEditor = (k) => (close) => {
    const cur = x.prices[k];
    const msg = msgEl();
    const input = h('input', { id: 'exit-price-' + k, class: 'input num', inputmode: 'decimal', autocomplete: 'off', value: cur && cur !== 'off' ? cur : '', 'aria-label': `${k === 'day' ? 'Day' : 'Month'} price in ${T}` });
    const save = h('button', { type: 'button', class: 'btn' }, 'Save');
    save.addEventListener('click', async () => {
      const val = parseInput(input.value);
      if (val == null) { say(msg, 'Enter a price like 5.', true); return; }
      try { await saved('exit.prices.' + k)(val); } catch (e) { say(msg, e.message, true); }
    });
    const offB = h('button', { type: 'button', class: 'btn-text' }, 'Do not sell');
    offB.addEventListener('click', async () => { try { await saved('exit.prices.' + k)('off'); } catch (e) { say(msg, e.message, true); } });
    return h('div', { class: 'field' }, h('div', { class: 'inline' }, input, h('span', { class: 'unit', text: T }), save, offB, h('button', { type: 'button', class: 'btn-text', onclick: close }, 'Cancel')), msg);
  };
  const textEditor = (k, cur, opts) => (close) => {
    const msg = msgEl();
    const input = h('input', { class: 'input' + (opts.mono ? ' mono' : ''), value: cur || '', autocomplete: 'off', spellcheck: 'false', maxlength: opts.max || null, placeholder: opts.placeholder || '', 'aria-label': opts.label });
    const save = h('button', { type: 'button', class: 'btn' }, 'Save');
    save.addEventListener('click', async () => { try { await saved(k)(input.value.trim()); } catch (e) { say(msg, e.message, true); } });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); });
    return h('div', { class: 'field' }, h('div', { class: 'inline' }, input, save, h('button', { type: 'button', class: 'btn-text', onclick: close }, 'Cancel')), msg);
  };
  const freeEditor = (close) => {
    const msg = msgEl();
    const list = h('div', { class: 'choice', role: 'radiogroup', 'aria-label': 'Free access' });
    for (const [val, l, sub] of [['off', 'Off', 'Plans only'], ['invite', 'Invite only', 'Devices you invite'], ['open', 'Open', 'Anyone, up to a daily cap']]) {
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(x.free === val) }, h('span', { class: 'mark', 'aria-hidden': 'true' }), h('span', { text: l }), h('span', { class: 'sub', text: sub }));
      b.addEventListener('click', async () => {
        if (val === x.free) return close();
        if (val === 'open' && !(await confirmOpen())) return;
        try { await saved('exit.free')(val, val === 'open' ? { confirm: true } : {}); } catch (e) { say(msg, e.message, true); }
      });
      list.append(b);
    }
    return h('div', null, list, msg);
  };
  // A GB amount; empty means no cap ("off").
  const gbEditor = (k, cur, label) => (close) => {
    const msg = msgEl();
    const input = h('input', { class: 'input num', inputmode: 'decimal', autocomplete: 'off', value: cur ? String(cur) : '', placeholder: 'No cap', 'aria-label': label });
    const save = h('button', { type: 'button', class: 'btn' }, 'Save');
    save.addEventListener('click', async () => { try { await saved(k)(input.value.trim() || 'off'); } catch (e) { say(msg, e.message, true); } });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); });
    return h('div', { class: 'field' }, h('div', { class: 'inline' }, input, h('span', { class: 'unit', text: 'GB a day' }), save, h('button', { type: 'button', class: 'btn-text', onclick: close }, 'Cancel')), msg);
  };
  const choiceEditor = (k, cur, label, options) => (close) => {
    const msg = msgEl();
    const list = h('div', { class: 'choice', role: 'radiogroup', 'aria-label': label });
    for (const [val, l, sub] of options) {
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(cur === val) }, h('span', { class: 'mark', 'aria-hidden': 'true' }), h('span', { text: l }), h('span', { class: 'sub', text: sub }));
      b.addEventListener('click', async () => { if (val === cur) return close(); try { await saved(k)(val); } catch (e) { say(msg, e.message, true); } });
      list.append(b);
    }
    return h('div', null, list, msg);
  };
  // Invited devices: up to 1000 keys, so a virtual list paged from the service.
  const inviteEditor = (close) => {
    const msg = msgEl();
    const input = h('input', { class: 'input mono', autocomplete: 'off', spellcheck: 'false', maxlength: '64', placeholder: 'Device key (64 characters)', 'aria-label': 'Device key to invite' });
    const add = h('button', { type: 'button', class: 'btn' }, 'Invite');
    let keys = [], total = 0, loading = false;
    const list = vlist({ label: 'Invited devices', fit: true, maxRows: 6, className: 'vl-compact', render: (k, i, row) => {
      row.className = 'vl-row';
      const rm = h('button', { type: 'button', class: 'btn-text' }, 'Remove');
      rm.addEventListener('click', () => change({ remove: [k] }));
      put(row, h('code', { class: 'mono', text: shortKey(k), title: k }), rm);
    }, onNearEnd: () => more(), empty: () => h('span', { class: 'haze', text: 'No device invited yet.' }) });
    async function more(reset = false) {
      if (loading || (!reset && keys.length >= total && total)) return;
      loading = true;
      try {
        const r = await call('exitInvites', { offset: reset ? 0 : keys.length, limit: 100 });
        keys = reset ? r.invites : keys.concat(r.invites);
        total = r.total;
        list.setItems(keys, total);
      } catch (e) { say(msg, e.message, true); } finally { loading = false; }
    }
    async function change(p) {
      try { await call('exitInvite', p); await loadSettings(); await more(true); say(msg, p.add ? 'Invited. The exit lets this device in now.' : 'Removed.'); }
      catch (e) { say(msg, e.message, true); }
    }
    add.addEventListener('click', () => { const k = input.value.trim().toLowerCase(); if (!/^[0-9a-f]{64}$/.test(k)) { say(msg, 'A device key is 64 characters (0-9, a-f). The guest finds it in TracVPN on their computer.', true); return; } input.value = ''; change({ add: [k] }); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add.click(); });
    more(true);
    return h('div', { class: 'field' }, h('div', { class: 'inline' }, input, add, h('button', { type: 'button', class: 'btn-text', onclick: () => { close(); paint(); } }, 'Done')), list.el, msg);
  };
  const price = (k) => (x.prices[k] && x.prices[k] !== 'off' ? amt(x.prices[k], T, { full: true, cls: 'val' }) : v('Not sold', 'off'));
  statsEl = h('div', { hidden: true });
  const rows = [
    switchRow('Run an exit on this computer', x.enabled, async (on, msg) => {
      try { await set('exit.enabled', on ? 'true' : 'false'); paint(); return true; }
      catch (e) { say(msg, e.message, true); return false; }
    }, infoTip(`Share your connection and earn ${T} from plans. Others' traffic leaves to the internet from your address.`, 'About running an exit'), 'exit-on'),
  ];
  if (x.enabled) {
    rows.push(statsEl,
      editRow('exit-day', 'Day pass price', price('day'), priceEditor('day')),
      editRow('exit-month', 'Monthly price', price('month'), priceEditor('month'), infoTip('Paid in 4 weekly parts. A week the exit never activates can be refunded to the buyer.', 'About monthly plans')),
      editRow('exit-free', 'Free access', v(x.free === 'open' ? 'Open' : x.free === 'invite' ? `Invite only${x.invites ? `, ${x.invites} invited` : ''}` : 'Off', x.free === 'off' ? 'off' : 'val'), freeEditor),
      x.free === 'invite' ? editRow('exit-invites', 'Invited devices', v(x.invites ? `${x.invites} device${x.invites === 1 ? '' : 's'}` : 'None yet', x.invites ? 'val' : 'off'), inviteEditor, infoTip('Guests send you the device key TracVPN shows on their computer.', 'About invites')) : null,
      x.free !== 'off' ? editRow('exit-freecap', 'Data per free device', v(x.freeDailyGbCap ? `${x.freeDailyGbCap} GB a day` : 'No cap', x.freeDailyGbCap ? 'val' : 'off'), gbEditor('exit.freeDailyGbCap', x.freeDailyGbCap, 'GB a day per free device')) : null,
      x.free !== 'off' ? editRow('exit-freemax', 'Free devices at once', v(String(x.freeMaxDevices ?? 50)), textEditor('exit.freeMaxDevices', String(x.freeMaxDevices ?? 50), { max: '5', label: 'Free devices at once', placeholder: '50' })) : null,
      editRow('exit-paidmax', 'Devices on plans at once', v(x.maxPaidDevices ? String(x.maxPaidDevices) : 'No cap', x.maxPaidDevices ? 'val' : 'off'),
        textEditor('exit.maxPaidDevices', String(x.maxPaidDevices ?? 0), { max: '6', label: 'Devices on plans at once (0 = no cap)', placeholder: '0' }),
        infoTip('When this many devices are on plans, the exit shows Full and sells nothing until one leaves. Devices already on a plan keep it.', 'About the device cap')),
      editRow('exit-capacity', 'Connection capacity', v(x.capacityMbps ? `${x.capacityMbps} Mbit/s` : 'Not set', x.capacityMbps ? 'val' : 'off'),
        textEditor('exit.capacityMbps', String(x.capacityMbps ?? 0), { max: '11', label: 'Connection capacity in Mbit/s (0 = not set)', placeholder: '100' }),
        infoTip('Your upload speed in Mbit/s. Buyers see the exit as Busy when its traffic nears this.', 'About capacity')),
      editRow('exit-cap', 'Data per plan', v(x.dailyGbCap ? `${x.dailyGbCap} GB a day` : 'No cap', x.dailyGbCap ? 'val' : 'off'), gbEditor('exit.dailyGbCap', x.dailyGbCap, 'GB a day per plan')),
      editRow('exit-udp', 'UDP', v(x.udp === 'all' ? 'Plans and free devices' : x.udp === 'off' ? 'Off (TCP only)' : 'Plans only'), choiceEditor('exit.udp', x.udp ?? 'paid', 'UDP', [['paid', 'Plans only', 'Default'], ['all', 'Plans and free devices', 'Free users can use Everything mode'], ['off', 'Off', 'TCP only']]),
        infoTip('UDP carries DNS, calls and games. Clients in Everything mode need it.', 'About UDP')),
      switchRow('Listed in the directory', x.listed, async (on, msg) => {
        try { await set('exit.listed', on ? 'true' : 'false'); paint(); return true; } catch (e) { say(msg, e.message, true); return false; }
      }, infoTip('Others can find your exit by its label and prices.', 'About listing'), 'exit-listed'),
      editRow('exit-label', 'Label', x.label ? v(x.label) : v('None', 'off'), textEditor('exit.label', x.label, { max: '40', label: 'Exit label', placeholder: 'Berlin home fiber' }), infoTip('Shown in the directory. Public.', 'About the label')),
      editRow('exit-payout', 'Payout address', x.payoutAddress ? h('code', { class: 'val', text: shortAddr(x.payoutAddress), title: x.payoutAddress }) : v('This wallet', 'off'),
        textEditor('exit.payoutAddress', x.payoutAddress, { mono: true, label: 'Payout address', placeholder: '0x… (empty = this wallet)' }), infoTip('Where plan payments go.', 'About the payout address')));
  }
  const g = group('exit', 'Run an exit', rows);
  queueMicrotask(paintExitStats);
  return g;
}

function confirmOpen() {
  return new Promise((resolve) => {
    let done = false;
    const s = sheet({ title: 'Open free access?', testBadge: false, onClose: () => { if (!done) resolve(false); } });
    s.setBody(h('p', { text: 'Anyone who finds your exit can use your connection for free, up to your daily cap.' }),
      h('p', { class: 'haze', text: 'Their traffic appears to come from your address.' }));
    const go = h('button', { type: 'button', class: 'btn btn-danger' }, 'Open it');
    go.addEventListener('click', () => { done = true; s.close(true); resolve(true); });
    s.setFoot(h('button', { type: 'button', class: 'btn', onclick: () => s.close() }, 'Cancel'), go);
  });
}

// ------------------------------------------------------------------ blind relay
function relayGroup(st) {
  const r = st.relay;
  if (!r) return null;
  const rl = st.relays;
  const using = !rl || rl.default ? 'TracVPN defaults' : rl.using.length ? `${rl.using.length} you chose` : 'None';
  return group('relay', 'Blind relay',
    valueRow('Relays you use', v(using, using === 'None' ? 'off' : 'val'),
      infoTip('When you cannot reach an exit directly, your connection goes through a relay. It cannot read your traffic.', 'About relays')),
    switchRow('Run a relay on this computer', r.enabled, async (on, msg) => {
      try { await set('relay.enabled', on ? 'true' : 'false'); paint(); return true; } catch (e) { say(msg, e.message, true); return false; }
    }, infoTip('Helps others whose connections fail. It forwards encrypted traffic it cannot read and uses your bandwidth.', 'About running a relay'), 'relay-on'),
    r.enabled ? switchRow('Listed in the relay directory', r.listed, async (on, msg) => {
      try { await set('relay.listed', on ? 'true' : 'false'); paint(); return true; } catch (e) { say(msg, e.message, true); return false; }
    }, infoTip('Others can find it. Otherwise share the relay key yourself.', 'About listing the relay'), 'relay-listed') : null,
    r.running && r.relayKey ? valueRow('Relay key', h('span', { class: 'inline' }, h('code', { class: 'val', text: shortKey(r.relayKey) }), copyWord(r.relayKey, 'Relay key copied', 'Copy', 'Copy relay key'))) : null);
}

// ------------------------------------------------------------------ about
function about() {
  const ov = store.ov;
  if (!ov) return null;
  return group('about', 'About',
    valueRow('Version', v(ov.version), infoTip('Start, stop and your own RPC live in AgentHub, TracVPN.', 'About TracVPN')),
    valueRow('Wallet', h('span', { class: 'inline' }, h('code', { class: 'val', text: shortAddr(ov.wallet.address), title: ov.wallet.address }), copyWord(ov.wallet.address, 'Wallet address copied', 'Copy', 'Copy wallet address'))));
}
