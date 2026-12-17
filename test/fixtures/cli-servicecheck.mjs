// Loaded only into the local CLI integration test subprocesses.
import { isIP } from 'node:net';
import { App } from '../../src/app.mjs';
import { ExitPolicy } from '../../src/policy.mjs';
import { localServiceOptions, serviceHosts } from '../net-helpers.mjs';

const port = Number(process.env.TRACVPN_TEST_TLS_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Missing local TLS fixture port.');

const options = Object.getOwnPropertyDescriptor(App.prototype, 'clientOptions');
Object.defineProperty(App.prototype, 'clientOptions', {
  ...options,
  get() { return { ...options.get.call(this), relays: [], serviceCheck: localServiceOptions(port) }; },
});

const check = ExitPolicy.prototype.check;
ExitPolicy.prototype.check = function (host, dest) {
  if (dest === port && serviceHosts.includes(host)) return { ok: true, address: '127.0.0.1', family: 4 };
  if (isIP(host)) return check.call(this, host, dest);
  return { ok: false, code: 'not_allowed' };
};
