// The dashboard shows its logo from the page code, so the "TracVPN is not running" screen has no broken image when the
// service is down (owner screenshot 12-17).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LOGO_URL } from '../ui/logo.js';

test('the embedded logo is icon.svg, and the offline screen uses it', () => {
  const svg = readFileSync(new URL('../ui/icon.svg', import.meta.url), 'utf8').trim();
  assert.equal(decodeURIComponent(LOGO_URL.slice(LOGO_URL.indexOf(',') + 1)), svg);
  assert.match(LOGO_URL, /^data:image\/svg\+xml;charset=utf-8,/);
  const app = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /src: 'icon\.svg'/, 'no image the stopped service would have to serve');
  assert.match(app, /src: LOGO_URL/);
});
