// Everything mode sheets: installing / removing the system helper, and the leak check.
import { call } from './api.js';
import { h, copyBtn } from './dom.js';
import { store, refreshOverview, announce, notify } from './store.js';
import { sheet, loadingLine } from './sheet.js';
import { applyMode } from './home.js';

const PROMPT = {
  macos: 'macOS asks for your password.',
  windows: 'Windows asks you to allow changes.',
  linux: 'Enter your password when asked.',
};
const promptHint = () => {
  const p = String(store.ov?.vpn?.helper?.platform || '').toLowerCase();
  if (p.startsWith('mac') || p === 'darwin') return PROMPT.macos;
  if (p.startsWith('win')) return PROMPT.windows;
  if (p.startsWith('linux')) return PROMPT.linux;
  return 'Your system asks for administrator approval.';
};
const connected = () => !!store.ov?.proxy?.listening;

/** Steps drawn as sleepers between two rails (same motif as payment progress). rows: [label, state, sub?] */
function steps(rows) {
  const list = h('ol', { class: 'steps', 'aria-label': 'Steps' });
  for (const [label, state, sub] of rows) {
    list.append(h('li', { class: 'step step-' + state, 'aria-current': state === 'current' ? 'step' : null },
      h('span', { class: 'step-sl', 'aria-hidden': 'true' }),
      h('div', { class: 'step-main' }, h('div', { class: 'step-l', text: label }), sub ? h('div', { class: 'step-s', text: sub }) : null)));
  }
  return list;
}
const result = (kind, title, ...lines) => h('div', { class: 'result result-' + kind, role: kind === 'bad' ? 'alert' : 'status' },
  h('h3', { class: 'result-h', text: title }), ...lines.filter(Boolean).map((l) => (typeof l === 'string' ? h('p', { text: l }) : l)));

/**
 * Install or remove the system helper.
 * action 'install' | 'remove'. thenEverything: after installing, turn Everything on (it reconnects when connected).
 */
export function openHelper(action = 'install', { thenEverything = false } = {}) {
  const install = action === 'install';
  const s = sheet({ title: install ? 'Install the system helper' : 'Remove the system helper', testBadge: false });
  const foot = (...b) => s.setFoot(...b);
  const btn = (label, cls, fn) => h('button', { type: 'button', class: 'btn ' + cls, onclick: fn }, label);
  const cancel = () => btn('Cancel', '', () => s.close());
  const done = () => btn('Done', 'btn-primary', () => s.close());
  let wantAll = thenEverything;
  let running = false;

  const intro = () => {
    if (install) {
      s.setBody(h('div', { class: 'lines' },
        h('p', { text: 'Your system will ask for administrator approval to install the TracVPN helper.' }),
        h('p', { class: 'haze', text: 'It creates a virtual network adapter so all traffic can go through TracVPN, and restores your network when you turn it off.' }),
        h('p', { class: 'haze', text: 'You can remove it in Settings.' })));
      foot(cancel(), btn('Install helper', 'btn-primary', run));
    } else {
      s.setBody(h('div', { class: 'lines' },
        h('p', { text: 'Your system will ask for administrator approval to remove the helper.' }),
        h('p', { class: 'haze', text: 'Everything turns off. Apps set to use the proxy stay protected.' })));
      foot(cancel(), btn('Remove helper', 'btn-primary', run));
    }
  };

  // The rows of the sleeper progress. phase: 'prompt' | 'mode' | 'done'
  const progress = (phase) => {
    const rows = [[phase === 'prompt' ? 'Approve the administrator prompt' : 'Approved', phase === 'prompt' ? 'current' : 'done', phase === 'prompt' ? promptHint() : null],
      phase === 'prompt' ? [install ? 'Install the helper' : 'Remove the helper', 'pending'] : [install ? 'Helper installed' : 'Helper removed', 'done']];
    if (install && wantAll) {
      const conn = connected();
      rows.push(phase === 'done' ? [conn ? 'Everything on, reconnected' : 'Everything on', 'done']
        : [conn ? 'Turn Everything on and reconnect' : 'Turn Everything on', phase === 'mode' ? 'current' : 'pending', phase === 'mode' && conn ? 'A few seconds' : null]);
    }
    return steps(rows);
  };
  const title = install ? 'Install the system helper' : 'Remove the system helper';
  const waiting = (phase) => {
    const t = phase === 'prompt' ? 'Approve the prompt on your screen' : 'Turning Everything on';
    s.setTitle(t, null);
    s.setBody(progress(phase));
    announce(t);
    foot();
  };

  async function run() {
    if (running) return;
    running = true;
    waiting('prompt');
    try {
      const r = await call(install ? 'helperInstall' : 'helperUninstall', {});
      if (r.needsTerminal) { running = false; terminal(r); return; }
      if (install ? !r.installed : !r.uninstalled) throw Object.assign(new Error(install ? 'The helper was not installed.' : 'The helper was not removed.'), { code: 'helper' });
      await finish(r);
    } catch (e) {
      running = false;
      if (s.closed) return;
      s.setTitle(title, null);
      s.setBody(result('bad', install ? 'Helper not installed' : 'Helper not removed', e.message));
      foot(cancel(), btn('Try again', 'btn-primary', run));
      announce(e.message);
    }
  }

  async function finish(r) {
    await refreshOverview();
    notify('helper');
    if (install && wantAll) {
      waiting('mode');
      try {
        const m = await applyMode(true);
        const e = m && m.everything;
        if (s.closed) return;
        s.setTitle(title, null);
        if (e && !e.active && e.error) {
          s.setBody(progress('done'), result('info', 'Helper installed', h('p', { class: 'notice-line', text: e.error })));
        } else {
          s.setBody(progress('done'), result('ok', 'Everything is on', m && m.connected ? 'All traffic from this computer goes through TracVPN.' : 'It applies at the next connection.'));
        }
      } catch (e) {
        if (s.closed) return;
        s.setTitle(title, null);
        s.setBody(progress('done'), result('bad', 'Everything is still off', e.message));
        foot(cancel(), btn('Try again', 'btn-primary', () => { running = false; finish(r); }));
        return;
      }
      foot(done());
    } else if (install) {
      s.setTitle(title, null);
      s.setBody(progress('done'), result('ok', 'Helper installed', r.version ? `Version ${r.version}.` : null));
      foot(btn('Done', '', () => s.close()), btn('Turn Everything on', 'btn-primary', () => { wantAll = true; finish(r); }));
    } else {
      s.setTitle(title, null);
      s.setBody(progress('done'), result('ok', 'Helper removed', 'Everything is off.'));
      foot(done());
    }
    running = false;
    announce(install ? 'Helper installed.' : 'Helper removed.');
  }

  function terminal(r) {
    const msg = h('p', { class: 'msg', 'aria-live': 'polite' });
    s.setTitle(title, null);
    s.setBody(h('div', { class: 'result result-info' },
      h('h3', { class: 'result-h', text: 'Finish in a terminal' }),
      h('p', { class: 'haze', text: r.note || 'Run this command in a terminal, then check again.' })),
      h('div', { class: 'cmd' }, h('code', { text: r.command }), copyBtn(r.command, 'Copy command', 'Command copied')),
      msg);
    const again = btn('Check again', 'btn-primary', async () => {
      again.disabled = true; again.textContent = 'Checking';
      try {
        const st = await call('helperStatus', {});
        const ok = install ? st.installed : !st.installed;
        if (ok) { await finish({ installed: install, uninstalled: !install, version: st.version }); return; }
        msg.className = 'msg bad';
        msg.textContent = install ? 'Not installed yet. Run the command, then check again.' : 'Still installed. Run the command, then check again.';
      } catch (e) { msg.className = 'msg bad'; msg.textContent = e.message; }
      again.disabled = false; again.textContent = 'Check again';
    });
    foot(cancel(), again);
  }

  intro();
  return s;
}

// ------------------------------------------------------------------ leak check
export function openLeakCheck() {
  const s = sheet({ title: 'Leak check', testBadge: false });
  let seq = 0;
  const run = async () => {
    const my = ++seq;
    s.setTitle('Leak check', null);
    s.setBody(loadingLine('Checking where your traffic leaves from'));
    s.setFoot(h('button', { type: 'button', class: 'btn btn-wide', onclick: () => s.close() }, 'Close'));
    let r;
    try { r = await call('leakCheck', {}); }
    catch (e) {
      if (my !== seq || s.closed) return;
      s.setBody(result('bad', 'Check failed', e.message));
      s.setFoot(h('button', { type: 'button', class: 'btn', onclick: () => s.close() }, 'Close'), h('button', { type: 'button', class: 'btn btn-primary', onclick: run }, 'Check again'));
      return;
    }
    if (my !== seq || s.closed) return;
    const all = r.mode === 'everything';
    const findings = Array.isArray(r.findings) ? r.findings : [];
    const sameAsExit = r.directAddress && r.directAddress === r.exitAddress;
    // One verdict line: the good outcome, or the findings.
    const verdict = findings.length
      ? h('div', { class: 'result result-bad', role: 'alert' }, h('h3', { class: 'result-h', text: findings.length === 1 ? 'One leak found' : `${findings.length} leaks found` }),
        h('ul', { class: 'findings' }, findings.map((f) => h('li', { text: f }))))
      : h('div', { class: 'result result-ok', role: 'status' }, h('h3', { class: 'result-h', text: all ? 'Everything leaves from the exit' : 'Proxy apps leave from the exit' }));
    s.setTitle('Leak check', null); // the verdict and the rows say it; the long scope sentence is for agents
    s.setBody(verdict,
      h('dl', { class: 'kv' },
        h('div', null, h('dt', { text: 'Through TracVPN' }), h('dd', null, h('code', { text: r.exitAddress || 'Unknown' }))),
        h('div', null, h('dt', { text: 'Outside the proxy' }), h('dd', null,
          r.directAddress ? h('code', { class: sameAsExit ? '' : all ? 't-alarm' : '', text: r.directAddress }) : h('span', { class: 'haze', text: 'None' }),
          h('span', { class: 'kv-note ' + (sameAsExit ? 't-signal' : all ? 't-alarm' : 'haze'), text: sameAsExit ? 'the exit' : 'your address' }))),
        h('div', null, h('dt', { text: 'IPv6' }), h('dd', null, r.ipv6Direct
          ? h('code', { class: 't-alarm', text: r.ipv6Direct }) : h('span', { text: 'Not exposed' })))));
    s.setFoot(h('button', { type: 'button', class: 'btn', onclick: run }, 'Check again'), h('button', { type: 'button', class: 'btn btn-primary', onclick: () => s.close() }, 'Done'));
    announce(findings.length ? findings.join(' ') : all ? 'Everything leaves from the exit.' : 'Apps on the proxy leave from the exit.');
  };
  run();
  return s;
}
