// trac-kit copies must not be edited by hand: each one's body must match the hash in its header.
// Shared code lives in trac-kit; edit it there and run its sync.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const HEADER = /^\/\/ trac-kit \S+ (\S+) sha256:([0-9a-f]{16}) .*\n/;

function* files(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(mjs|js)$/.test(name)) yield p;
  }
}

test('shared trac-kit files are unchanged copies', () => {
  let seen = 0;
  for (const dir of ['src', 'ui']) {
    let list; try { list = [...files(join(root, dir))]; } catch { continue; }
    for (const p of list) {
      const text = readFileSync(p, 'utf8');
      const m = text.match(HEADER);
      if (!m) continue;
      seen++;
      const body = text.slice(m[0].length);
      const sha = createHash('sha256').update(body).digest('hex').slice(0, 16);
      assert.equal(sha, m[2], `${p.slice(root.length + 1)} was edited by hand: edit ${m[1]} in trac-kit and run its sync.mjs`);
    }
  }
  assert.ok(seen > 0, 'no trac-kit files found');
});
