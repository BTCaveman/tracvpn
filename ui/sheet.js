// The deck panel: a <dialog> (native focus trap, Esc to close). Slides in from the right on desktop, bottom sheet on
// mobile (CSS). Only one is open at a time.
import { h, icon } from './dom.js';
import { store } from './store.js';

let open = null;

export function sheet({ title, sub, subMono = false, onClose, testBadge = true } = {}) {
  if (open) open.close(true);
  const titleEl = h('h2', { class: 'sheet-title', id: 'sheet-t' });
  const subEl = h('p', { class: 'sheet-sub' + (subMono ? ' mono' : ''), hidden: true });
  const test = testBadge && store.ov && store.ov.network && !store.ov.network.real
    ? h('p', { class: 'sheet-test', text: 'Test network. Amounts have no value.' }) : null;
  const closeBtn = h('button', { type: 'button', class: 'icon-btn sheet-x', 'aria-label': 'Close' }, icon('x'));
  const body = h('div', { class: 'sheet-body' });
  const foot = h('div', { class: 'sheet-foot', hidden: true });
  const dlg = h('dialog', { class: 'sheet', 'aria-labelledby': 'sheet-t' },
    h('div', { class: 'sheet-head' }, h('div', { class: 'sheet-ht' }, titleEl, subEl, test), closeBtn),
    body, foot);
  document.body.append(dlg);

  let closed = false;
  const api = {
    dlg, body, foot,
    setTitle(t, s) {
      titleEl.textContent = t;
      subEl.hidden = !s;
      subEl.textContent = s || '';
    },
    get sub() { return subEl.hidden ? null : subEl.textContent; },
    setBody(...nodes) { body.replaceChildren(...nodes.flat(3).filter(Boolean)); body.scrollTop = 0; },
    setFoot(...nodes) { const n = nodes.flat(3).filter(Boolean); foot.replaceChildren(...n); foot.hidden = !n.length; },
    close(silent) {
      if (closed) return;
      closed = true;
      if (open === api) open = null;
      dlg.classList.add('closing');
      const done = () => { try { dlg.close(); } catch { /* */ } dlg.remove(); };
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 150);
      if (!silent && onClose) onClose();
    },
    get closed() { return closed; },
  };
  api.setTitle(title, sub);
  closeBtn.addEventListener('click', () => api.close());
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); api.close(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) api.close(); });
  dlg.showModal();
  open = api;
  return api;
}

export const currentSheet = () => open;

/** "Loading" line with three small sleepers. */
export function loadingLine(text) {
  return h('div', { class: 'loading', role: 'status' }, h('span', { class: 'load-sl', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), h('span', { text }));
}
