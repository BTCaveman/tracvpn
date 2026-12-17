// Exact decimal handling for token amounts. Amounts are decimal strings in whole tokens; math is done on BigInt
// units with 18 decimals. Nothing here ever turns an amount into a JS number.
const SCALE = 18;
const ONE = 10n ** BigInt(SCALE);
const RE = /^-?\d+(\.\d+)?$/;

export function isDec(s) { return typeof s === 'string' && RE.test(s.trim()); }

export function toUnits(s) {
  s = String(s ?? '').trim();
  if (!RE.test(s)) throw new Error('not a decimal: ' + s);
  const neg = s.startsWith('-');
  if (neg) s = s.slice(1);
  const [i, f = ''] = s.split('.');
  const u = BigInt(i) * ONE + BigInt((f + '0'.repeat(SCALE)).slice(0, SCALE) || '0');
  return neg ? -u : u;
}

export function fromUnits(u) {
  const neg = u < 0n;
  if (neg) u = -u;
  const i = (u / ONE).toString();
  const f = (u % ONE).toString().padStart(SCALE, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + i + (f ? '.' + f : '');
}

export const add = (a, b) => fromUnits(toUnits(a) + toUnits(b));
export const sub = (a, b) => fromUnits(toUnits(a) - toUnits(b));
export const cmp = (a, b) => { const x = toUnits(a), y = toUnits(b); return x < y ? -1 : x > y ? 1 : 0; };
export const isZero = (a) => { try { return toUnits(a) === 0n; } catch { return true; } };

function group(intPart) {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Format an amount for display.
 * maxDec: maximum decimals in compact places (TAP 4, ETH 6). Extra digits are cut (never rounded up) and the result
 * is marked approx so the caller can show the full value in a title. full=true shows every digit.
 */
export function fmt(s, maxDec = 4, full = false) {
  s = String(s ?? '');
  if (!RE.test(s.trim())) return { text: s || '—', full: s, approx: false };
  s = s.trim();
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  let [i, f = ''] = body.split('.');
  i = i.replace(/^0+(?=\d)/, '');
  f = f.replace(/0+$/, '');
  let approx = false;
  if (!full && f.length > maxDec) {
    approx = true;
    f = f.slice(0, maxDec).replace(/0+$/, '');
    if (i === '0' && !f) {
      // a tiny amount: say "< 0.0001" instead of showing zero
      return { text: (neg ? '> -' : '< ') + '0.' + '0'.repeat(maxDec - 1) + '1', full: s, approx: true };
    }
  }
  const text = (neg ? '−' : '') + group(i) + (f ? '.' + f : '');
  return { text, full: s, approx };
}

// Validate a user-typed amount: digits with an optional dot and up to 18 decimals.
export function parseInput(v) {
  v = String(v ?? '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,18})?$/.test(v) && !/^\.\d{1,18}$/.test(v)) return null;
  if (v.startsWith('.')) v = '0' + v;
  return fromUnits(toUnits(v));
}
