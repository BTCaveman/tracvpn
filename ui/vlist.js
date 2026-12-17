// Reusable virtual list. Only the visible rows plus a small overscan exist in the DOM; row nodes are recycled.
// Fixed row height (read from the CSS custom property --row-h on the scroller, re-read on resize).
// Keyboard: rows use a roving tabindex; ArrowUp/Down, PageUp/Down, Home/End move between rows, Enter activates.
// Screen readers: role=list + listitem with aria-setsize / aria-posinset, so position in the full list is announced.
import { h, keepFocus } from './dom.js';

export function vlist(opts) {
  const {
    label,
    render,               // (item, index, rowEl) => void   fill rowEl (it is reused; reset what you set)
    onActivate,           // (item, index) => void          Enter / click on the row itself
    onNearEnd,            // () => void                      paging hook
    overscan = 4,
    fit = false,          // grow with content up to maxRows, then scroll
    maxRows = 6,
    empty,                // () => Node                       shown when there are no items
    className = '',
  } = opts;

  const el = h('div', { class: 'vl ' + className + (fit ? ' vl-fit' : ''), role: 'list', 'aria-label': label });
  const spacer = h('div', { class: 'vl-spacer', 'aria-hidden': 'false' });
  const emptyBox = h('div', { class: 'vl-empty', hidden: true });
  el.append(spacer, emptyBox);

  let items = [];
  let total = 0;
  let rowH = 56;
  let viewH = 0;
  let active = 0;
  let raf = 0;
  let version = 0;
  const live = new Map(); // index -> node
  const pool = [];

  function measure() {
    const v = parseFloat(getComputedStyle(el).getPropertyValue('--row-h'));
    if (v > 0) rowH = v;
    viewH = el.clientHeight || viewH;
  }

  function sizeFit() {
    if (!fit) return;
    const n = items.length;
    el.style.height = n ? Math.min(n, maxRows) * rowH + 'px' : '';
  }

  function schedule() { if (!raf) raf = requestAnimationFrame(paint); }

  function makeRow() {
    const r = pool.pop() || h('div', { class: 'vl-row', role: 'listitem' });
    r.hidden = false;
    if (!r.isConnected) spacer.append(r);
    return r;
  }

  function paint() {
    raf = 0;
    if (!el.isConnected) return;
    if (!viewH) viewH = el.clientHeight;
    const n = items.length;
    spacer.style.height = n * rowH + 'px';
    emptyBox.hidden = n > 0 || !empty;
    if (!n && empty && !emptyBox.firstChild) emptyBox.append(empty());
    if (n && emptyBox.firstChild) emptyBox.replaceChildren();

    const top = el.scrollTop;
    const first = Math.max(0, Math.floor(top / rowH) - overscan);
    const last = Math.min(n - 1, Math.ceil((top + (viewH || rowH * 10)) / rowH) + overscan);
    const focused = document.activeElement;

    for (const [i, node] of live) {
      const keep = i >= first && i <= last && i < n;
      // Never recycle the row that holds focus (keeps keyboard and screen reader position).
      if (!keep && !(i < n && node.contains(focused))) {
        live.delete(i);
        node.hidden = true;
        node.replaceChildren();
        pool.push(node);
      }
    }
    let tabbable = active >= first && active <= last ? active : first;
    for (let i = first; i <= last; i++) {
      let node = live.get(i);
      if (!node || node._v !== version) {
        if (!node) { node = makeRow(); live.set(i, node); }
        node._v = version;
        node.dataset.i = i;
        node.style.transform = `translateY(${i * rowH}px)`;
        node.style.height = rowH + 'px';
        node.setAttribute('aria-posinset', String(i + 1));
        node.setAttribute('aria-setsize', String(Math.max(total, n)));
        if (node.contains(focused) && node !== focused) keepFocus(node, () => render(items[i], i, node));
        else render(items[i], i, node);
      }
      node.tabIndex = i === tabbable ? 0 : -1;
    }
    if (onNearEnd && n && last >= n - 8 && total > n) onNearEnd();
  }

  function focusIndex(i) {
    const n = items.length;
    if (!n) return;
    i = Math.max(0, Math.min(n - 1, i));
    active = i;
    const y = i * rowH;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + rowH > el.scrollTop + el.clientHeight) el.scrollTop = y + rowH - el.clientHeight;
    paint();
    const node = live.get(i);
    if (node) node.focus({ preventScroll: true });
  }

  el.addEventListener('scroll', schedule, { passive: true });
  el.addEventListener('keydown', (e) => {
    const row = e.target.closest && e.target.closest('.vl-row');
    if (!row || row !== e.target) return; // let buttons inside rows handle their own keys
    const i = Number(row.dataset.i);
    const page = Math.max(1, Math.floor(el.clientHeight / rowH) - 1);
    const map = { ArrowDown: i + 1, ArrowUp: i - 1, PageDown: i + page, PageUp: i - page, Home: 0, End: items.length - 1 };
    if (e.key in map) { e.preventDefault(); focusIndex(map[e.key]); }
    else if ((e.key === 'Enter' || e.key === ' ') && onActivate) { e.preventDefault(); onActivate(items[i], i); }
  });
  el.addEventListener('focusin', (e) => {
    const row = e.target.closest && e.target.closest('.vl-row');
    if (row) active = Number(row.dataset.i);
  });
  if (onActivate) {
    el.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, label, select')) return;
      const row = e.target.closest('.vl-row');
      if (row) onActivate(items[Number(row.dataset.i)], Number(row.dataset.i));
    });
  }
  const ro = new ResizeObserver(() => { measure(); sizeFit(); version++; schedule(); });
  ro.observe(el);

  return {
    el,
    setItems(list, tot) {
      items = list || [];
      total = tot ?? items.length;
      if (active >= items.length) active = 0;
      version++;
      measure(); sizeFit(); schedule();
    },
    append(more, tot) {
      items = items.concat(more);
      if (tot != null) total = tot;
      version++;
      sizeFit(); schedule();
    },
    refresh() { version++; schedule(); },
    reset() { el.scrollTop = 0; active = 0; },
    get items() { return items; },
    get domRows() { return spacer.querySelectorAll('.vl-row:not([hidden])').length; },
    destroy() { ro.disconnect(); cancelAnimationFrame(raf); },
  };
}
