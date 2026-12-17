// Small DOM helpers. Text always goes through textContent; only static, trusted SVG strings use innerHTML.
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') throw new Error('no inline style attributes (CSP)');
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) append(el, k);
    else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}
export const $ = (sel, root = document) => root.querySelector(sel);
export function clear(el) { while (el.firstChild) el.firstChild.remove(); return el; }

const ICONS = {
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
  ext: '<path d="M13 5h6v6M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff: '<path d="M4 4l16 16M10 6c.6-.1 1.3-.2 2-.2 6 0 9.5 6.2 9.5 6.2s-1 1.8-2.9 3.6M6.6 7.3C3.9 9 2.5 12 2.5 12S6 18.2 12 18.2c1.6 0 3-.4 4.2-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8v.01"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
};
export function icon(name, cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('focusable', 'false');
  s.setAttribute('class', 'ic ' + cls);
  s.innerHTML = ICONS[name] || '';
  return s;
}

let toastTimer;
export function toast(text) {
  const t = $('#toast');
  if (!t) return;
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

export async function copyText(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for frames without clipboard permission.
    const ta = h('textarea', { class: 'sr-only', 'aria-hidden': 'true' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  toast(what);
}

export function copyBtn(getText, label = 'Copy', what = 'Copied', cls = '') {
  const b = h('button', { type: 'button', class: 'icon-btn ' + cls, 'aria-label': label, title: label }, icon('copy'));
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    copyText(typeof getText === 'function' ? getText() : getText, what);
    b.replaceChildren(icon('check'));
    b.classList.add('done');
    setTimeout(() => { b.replaceChildren(icon('copy')); b.classList.remove('done'); }, 1400);
  });
  return b;
}

export const shortKey = (k) => (k && k.length > 12 ? k.slice(0, 6) + '…' + k.slice(-4) : k || '');
export const shortAddr = (a) => (a && a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-4) : a || '');

export function extLink(href, text, cls = 'ext') {
  if (!href || !/^https?:\/\//.test(href)) return h('span', { class: cls, text });
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: cls }, h('span', { text }), icon('ext', 'ic-xs'));
}

/** A quiet text button "Copy" that says "Copied" for a moment. */
export function copyWord(getText, what = 'Copied', label = 'Copy', aria = null) {
  const b = h('button', { type: 'button', class: 'btn-text', 'aria-label': aria }, label);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    copyText(typeof getText === 'function' ? getText() : getText, what);
    b.textContent = 'Copied';
    setTimeout(() => { b.textContent = label; }, 1400);
  });
  return b;
}

// ---- (i) tooltip: a small popover with details that would otherwise be an explainer paragraph.
let openTip = null;
function closeTip() {
  if (!openTip) return;
  const { btn, pop } = openTip;
  openTip = null;
  btn.setAttribute('aria-expanded', 'false');
  pop.remove();
}
document.addEventListener('click', (e) => { if (openTip && !openTip.pop.contains(e.target) && !openTip.btn.contains(e.target)) closeTip(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openTip) { const b = openTip.btn; closeTip(); b.focus(); e.stopPropagation(); } }, true);
window.addEventListener('resize', closeTip);
document.addEventListener('scroll', closeTip, true);
export function infoTip(text, label = 'More about this') {
  const id = 'tip-' + Math.random().toString(36).slice(2, 8);
  const btn = h('button', { type: 'button', class: 'tip-btn', 'aria-label': label, 'aria-expanded': 'false', 'aria-controls': id }, icon('info'));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (openTip && openTip.btn === btn) { closeTip(); return; }
    closeTip();
    const pop = h('div', { class: 'popover', id, role: 'tooltip', text });
    (btn.closest('dialog') || document.body).append(pop);
    const r = btn.getBoundingClientRect();
    const w = Math.min(300, window.innerWidth - 24);
    pop.style.maxWidth = w + 'px';
    const pw = pop.offsetWidth;
    let left = Math.min(Math.max(12, r.left + r.width / 2 - 24), window.innerWidth - pw - 12);
    let top = r.bottom + 8;
    if (top + pop.offsetHeight > window.innerHeight - 12) top = r.top - pop.offsetHeight - 8;
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    btn.setAttribute('aria-expanded', 'true');
    openTip = { btn, pop };
  });
  return btn;
}

/** replaceChildren that skips null/false and flattens arrays (replaceChildren would print "null"). */
export function put(el, ...kids) {
  if (!el) return el;
  el.replaceChildren();
  append(el, kids);
  return el;
}

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]';
/** Re-render inside `root` without losing keyboard focus: restores focus to the same-position control. */
export function keepFocus(root, fn) {
  const a = document.activeElement;
  if (!root || !a || a === document.body || !root.contains(a)) return fn();
  const before = [...root.querySelectorAll(FOCUSABLE)];
  const idx = before.indexOf(a);
  const label = a.getAttribute('aria-label') || a.textContent;
  const r = fn();
  if (!root.contains(a) || !a.isConnected) {
    const after = [...root.querySelectorAll(FOCUSABLE)];
    const same = after.find((x) => (x.getAttribute('aria-label') || x.textContent) === label) || after[idx] || null;
    if (same && !same.disabled) same.focus({ preventScroll: true });
  }
  return r;
}
