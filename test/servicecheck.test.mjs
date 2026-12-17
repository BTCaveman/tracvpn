import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import DHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';
import { App } from '../src/app.mjs';
import { Client } from '../src/client.mjs';
import { VpnDaemon } from '../src/daemon.mjs';
import { Exit } from '../src/exit.mjs';
import { addressOf } from '../src/eth/core.mjs';
import { newPrivateKey } from '../src/eth/keystore.mjs';
import { BLOCKS_PER_EPOCH, NETWORKS } from '../src/networks.mjs';
import { MIN_CLAIM_MARGIN_EPOCHS, trancheWindow } from '../src/plans.mjs';
import { EthTapRail } from '../src/rails/eth.mjs';
import { EthRpc } from '../src/eth/rpc.mjs';
import { serviceCheck } from '../src/servicecheck.mjs';
import { PlanSession } from '../src/session.mjs';
import { loadConfig, setConfig } from '../src/store.mjs';
import { buildPlanLocks } from '../src/subscription.mjs';
import { units } from '../src/units.mjs';
import { mockEth } from './mock-eth.mjs';
import { echoServer, OnlyPort, sendAndCollect, serviceTestServer, socksConnect } from './net-helpers.mjs';

const network = NETWORKS.ethereum;
const operator = '0x' + '1'.repeat(40);
const rpcUrl = 'https://service-fixture.test';
const httpOK = 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n';
const byteCap = 2 * 1024 * 1024;

async function world(t, { onRequest, silent = false, trialMs, maxPaidDevices = 0 } = {}) {
  const service = await serviceTestServer(t, { onRequest });
  const echo = await echoServer();
  t.after(() => echo.close());
  let sinkPort;
  if (silent) {
    const sockets = new Set();
    const sink = createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
      socket.resume();
    });
    await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
    sinkPort = sink.address().port;
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => sink.close(resolve));
    });
  }
  const checkOptions = { ...service.options, ...(silent && { port: sinkPort, timeoutMs: 1200 }) };
  const policy = service.policy(new OnlyPort(echo.port));
  const check = policy.check;
  if (silent) policy.check = (host, port) => port === sinkPort && checkOptions.hosts.includes(host) ? { ok: true, address: '127.0.0.1', family: 4 } : check(host, port);
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-service-'));
  const dht = await createTestnet(3, { host: '127.0.0.1' });
  const chain = mockEth({ network });
  const privateKey = newPrivateKey();
  const address = addressOf(privateKey);
  chain.fund(address, { eth: units('1') });
  const rpc = new EthRpc({ publicUrls: [rpcUrl], chainId: network.chainId, fetchImpl: chain.fetchImpl, minIntervalMs: 0 });
  const rail = new EthTapRail({ rpc, network, wallet: { address, privateKey }, pollMs: 1, confirmTimeoutMs: 3000 });
  const keyPair = DHT.keyPair();
  const exitKey = keyPair.publicKey.toString('hex');
  const ledgerFile = join(home, 'ledger.json');
  const exit = new Exit({ dht: dht.createNode(), keyPair, rail, network, operator, prices: { day: '5', month: '40' }, policy, ledgerFile,
    options: { maxPaidDevices, shareLocalAddress: true, ...(trialMs && { trialMs }) }, udp: 'all' });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await exit.close();
    await dht.destroy();
    rmSync(home, { recursive: true, force: true });
  });
  await exit.start();
  const client = (key = DHT.keyPair(), options = {}) => {
    const c = new Client({ dht: dht.createNode(), keyPair: key, exitKey, options: { relays: [], serviceCheck: checkOptions, ...options } });
    clients.push(c);
    return c;
  };
  const buyer = async () => {
    const buyerHome = join(home, 'buyer');
    setConfig('ethPublicRpcs', rpcUrl, buyerHome);
    setConfig('limits.ethereumMaxPlanTap', '100', buyerHome);
    process.env.TRACVPN_WALLET_PASSWORD = '';
    const app = new App({ home: buyerHome, makeDht: () => dht.createNode(), fetchImpl: chain.fetchImpl,
      clientOptions: { relays: [], serviceCheck: checkOptions }, railOptions: { pollMs: 1, confirmTimeoutMs: 3000 } });
    const { address: wallet } = await app.init();
    chain.fund(wallet, { eth: units('1'), tap: units('100') });
    return app;
  };
  const pending = async (deviceKeys, plan = 'day') => {
    const payerKey = newPrivateKey();
    const payer = { address: addressOf(payerKey), privateKey: payerKey };
    chain.fund(payer.address, { eth: units('1'), tap: units('100') });
    const buyerRail = new EthTapRail({ rpc, network, wallet: payer, pollMs: 1, confirmTimeoutMs: 3000 });
    const built = buildPlanLocks({ quote: exit.info().quotes[plan], client: payer.address, devices: deviceKeys, currentEpoch: chain.epoch(), network });
    await buyerRail.approveIfNeeded(units('100'));
    const locks = [];
    for (const { lock, secret } of built.tranches) {
      const { lockId } = await buyerRail.lock(lock);
      locks.push({ lockId, secret, md: lock.metadata.toString('hex'), devices: built.devices, salt: built.salt });
    }
    return locks;
  };
  const epoch = async target => { chain.mine(target * BLOCKS_PER_EPOCH - chain.state.block); await exit.refreshEpoch(); };
  return { exit, exitKey, echo, chain, client, buyer, pending, epoch, ledgerFile };
}

function observeSubscribes(t, exit) {
  const subscribe = exit.subscribe.bind(exit);
  const events = [];
  t.mock.method(exit, 'subscribe', async (key, frame) => {
    const reply = await subscribe(key, frame);
    events.push({ secret: Object.hasOwn(frame, 'secret'), key, lockId: frame.lockId, reply });
    return reply;
  });
  return events;
}

async function waitFor(check) {
  for (let tryNo = 0; tryNo < 100; tryNo++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Condition did not become true');
}

const onClose = socket => new Promise(resolve => {
  socket.on('error', () => {});
  socket.once('close', resolve);
});

function oldExit(t, exit, chain) {
  const info = exit.info.bind(exit);
  const subscribe = exit.subscribe.bind(exit);
  t.mock.method(exit, 'info', () => {
    const response = info();
    return { ...response, features: response.features.filter(f => f !== 'trial') };
  });
  t.mock.method(exit, 'subscribe', (key, frame) => {
    const swap = chain.state.swaps.get(`0x${frame.lockId}`);
    if (!frame.secret && swap && !swap.claimed) return { ok: false, code: 'needs_secret' };
    return subscribe(key, frame);
  });
}

test('trial is TCP-only, shares a strict byte and flow cap, and creates no subscription or ledger entry', { timeout: 15_000 }, async t => {
  const { exit, echo, client, pending, ledgerFile } = await world(t);
  const a = client();
  const b = client();
  assert.ok((await a.info()).features.includes('trial'));
  const [{ secret, ...probe }] = await pending([a.deviceKey, b.deviceKey]);
  assert.equal((await a.subscribe({ ...probe, devices: [a.deviceKey] })).code, 'rejected');
  const offered = await a.subscribe(probe);
  assert.equal(offered.code, 'needs_secret');
  assert.deepEqual(offered.trial, { seconds: 60, bytes: byteCap });
  assert.equal(exit.isSubscribed(a.deviceKey), false);
  assert.equal(exit.stats().subscribedDevices, 0);
  assert.equal(exit.stats().activePlans, 0);
  assert.equal((await b.subscribe(probe)).trial, undefined, 'another key cannot reuse this lock');
  assert.equal(await a.udpAssociate(), null);
  await assert.rejects(a.current.udpOpen(), { code: 'udp_off' });

  const flows = [];
  for (let i = 0; i < 4; i++) flows.push((await a.open('127.0.0.1', echo.port)).socket);
  await assert.rejects(a.open('127.0.0.1', echo.port), { code: 'busy' });
  const otherSession = client(a.keyPair);
  await assert.rejects(otherSession.open('127.0.0.1', echo.port), { code: 'busy' });
  const trial = exit.trials.get(a.deviceKey);
  const echoed = Promise.withResolvers();
  flows[0].once('data', chunk => echoed.resolve(chunk.toString()));
  flows[0].write('short');
  assert.equal(await echoed.promise, 'short');
  assert.equal(trial.bytes, 10, 'both the upload and echo use the trial budget');
  const closed = Promise.all(flows.map(onClose));
  flows[0].write(Buffer.alloc(byteCap));
  await closed;
  assert.equal(trial.bytes, byteCap);
  assert.equal(exit.trials.has(a.deviceKey), false);
  assert.equal(exit.stats().bytesUp + exit.stats().bytesDown, 0, 'trial bytes stay out of subscriber meters');
  assert.ok((await a.subscribe(probe)).trial, 'the lock can be tested again (at most three times)');
  assert.equal((await b.subscribe(probe)).trial, undefined, 'one trial per lock at a time');
  await exit.close();
  const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
  assert.deepEqual(ledger.devices, {});
  assert.deepEqual(ledger.locks, {});
});

test('a trial permits legacy TCP connect, then cuts it at the time limit; a lock gets at most three trials', { timeout: 15_000 }, async t => {
  const { exit, echo, client, pending, epoch } = await world(t, { trialMs: 800, maxPaidDevices: 1 });
  const a = client(DHT.keyPair(), { session: false });
  const [{ secret, ...probe }] = await pending([a.deviceKey]);
  assert.equal((await a.subscribe(probe)).trial.seconds, 1);
  assert.equal(exit.info().full.paid, true, 'the reserved slot is unavailable');
  assert.equal(exit.isSubscribed(a.deviceKey), false);
  const { reader, socket } = await a.open('127.0.0.1', echo.port);
  const { rest } = reader.release();
  assert.equal(rest.length, 0);
  const got = once(socket, 'data');
  socket.resume();
  socket.write('legacy');
  assert.equal((await got)[0].toString(), 'legacy');
  const closed = onClose(socket);
  assert.ok((await a.subscribe(probe)).trial, 'the probe can reuse the original remaining trial');
  await closed;
  await assert.rejects(a.open('127.0.0.1', echo.port), { code: 'not_subscribed' });
  for (let n = 2; n <= 3; n++) {
    assert.equal((await a.subscribe(probe)).trial.seconds, 1, `trial ${n} after a failed test`);
    assert.equal(exit.trialLocks.get(probe.lockId).n, n);
    await delay(900);
  }
  assert.equal((await a.subscribe(probe)).trial, undefined, 'a fourth trial on the same lock is refused');
  const refundEpoch = exit.trialLocks.get(probe.lockId).refund;
  assert.equal(typeof refundEpoch, 'bigint');
  await epoch(refundEpoch);
  exit.sweep();
  assert.equal(exit.trialLocks.has(probe.lockId), false);
});

test('a device can start at most three trials per hour on distinct valid locks', { timeout: 15_000 }, async t => {
  const { exit, client, pending } = await world(t, { trialMs: 35 });
  const device = client();
  for (let i = 0; i < 4; i++) {
    const [{ secret, ...probe }] = await pending([device.deviceKey]);
    const result = await exit.subscribe(device.deviceKey, probe);
    assert.equal(result.code, 'needs_secret');
    assert.equal(!!result.trial, i < 3);
    await delay(45);
  }
});

test('valid HTTPS responses from two hosts precede the secret, including with a per-connection client', { timeout: 15_000 }, async t => {
  const requests = [];
  const { exit, echo, chain, client, pending } = await world(t, { onRequest: (socket, input) => {
    requests.push({ sni: socket.servername, input });
    socket.end(httpOK);
  } });
  const c = client(DHT.keyPair(), { session: false });
  c.opts.serviceCheck = { ...c.opts.serviceCheck, timeoutMs: 2000 };
  const [part] = await pending([c.deviceKey]);
  const subscribe = exit.subscribe.bind(exit);
  t.mock.method(exit, 'subscribe', (key, frame) => {
    if (frame.secret) {
      assert.deepEqual(requests.map(r => r.sni).sort(), ['one.tracvpn.test', 'two.tracvpn.test']);
      for (const { input, sni } of requests) assert.equal(input.split('\r\n')[1], `Host: ${sni}`);
      assert.equal(chain.tapOf(operator), 0n);
    }
    return subscribe(key, frame);
  });
  const activated = await c.subscribe(part);
  assert.equal(activated.ok, true, JSON.stringify(activated));
  assert.equal(chain.tapOf(operator), units('5'));
  assert.equal(exit.isSubscribed(c.deviceKey), true);
  const { socket, reader } = await c.open('127.0.0.1', echo.port);
  const result = sendAndCollect(socket, Buffer.from('paid'), reader.release().rest);
  socket.resume();
  assert.equal((await result).toString(), 'paid');
});

test('TLS uses the test CA and correct hostname, and both endpoints must speak HTTP', { timeout: 15_000 }, async t => {
  let good = true;
  const service = await serviceTestServer(t, { onRequest: socket => socket.end(good || socket.servername.startsWith('one') ? httpOK : 'not HTTP\r\n') });
  const client = { async open(_host, port) {
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    return { socket, reader: { release: () => ({ rest: Buffer.alloc(0), ended: false }) } };
  } };
  await serviceCheck(client, service.options);
  await assert.rejects(serviceCheck(client, { ...service.options, tlsOptions: {} }), /certificate/i);
  await assert.rejects(serviceCheck(client, { ...service.options, hosts: [service.options.hosts[0], 'other.tracvpn.test'] }), /altnames/i);
  good = false;
  await assert.rejects(serviceCheck(client, service.options), /invalid HTTP status line/);
});

test('a silent exit gets no secret or claim; only part one is locked and daemon reports the refund', { timeout: 20_000 }, async t => {
  const { exit, chain, buyer, exitKey } = await world(t, { silent: true });
  const app = await buyer();
  const frames = observeSubscribes(t, exit);
  const alerts = [];
  const alertServer = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/fixture/alerts') alerts.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end();
  });
  await new Promise(resolve => alertServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => alertServer.close(resolve)));
  const daemon = new VpnDaemon({ app, appApi: { url: `http://127.0.0.1:${alertServer.address().port}/fixture`, token: 'test' } });
  const result = await daemon.buy({ exit: exitKey, plan: 'month', confirmTotal: '40' });
  assert.equal(result.activated, false);
  assert.equal(result.activation.code, 'service_test_failed');
  assert.equal(result.lockedAmount, '10');
  assert.equal(result.refundableFromEpoch, result.activation.withheld.refundableFromEpoch);
  assert.match(result.activation.error, /Nothing was paid to the exit/);
  assert.deepEqual(result.missingTranches, [1, 2, 3]);
  assert.equal(chain.swaps().length, 1);
  assert.equal(chain.swaps()[0][1].claimed, false);
  assert.equal(chain.tapOf(operator), 0n);
  assert.deepEqual(frames.map(f => f.secret), [false]);
  assert.equal(exit.stats().subscribedDevices, 0);
  await waitFor(() => alerts.length === 1);
  assert.equal(alerts[0].level, 'alarm');
  assert.match(alerts[0].title, /part 1 was not paid/i);
  assert.match(alerts[0].text, new RegExp(result.refundableFromEpoch));
  const plan = (await daemon.plans()).plans[0];
  assert.equal(plan.detail[0].chain, 'PENDING');
  assert.equal(plan.detail[0].withheld.code, 'service_test_failed');
  assert.equal((await daemon.status()).plans[0].withheld.length, 1);
  assert.equal((await daemon.overview()).plans.withheld[0].planId, plan.planId);
  assert.equal((await app.refundQuote(plan.planId)).later[0].refundableFromEpoch, result.refundableFromEpoch);
  await assert.rejects(app.completePlan(plan.planId), { code: 'service_test_failed' });
  await assert.rejects(daemon.connect({ planId: plan.planId }), { code: 'service_test_failed' });
  assert.equal(alerts.length, 1, 'a retried part keeps the same alarm');
});

test('a short outage during purchase can recover on the same first trial', { timeout: 15_000 }, async t => {
  let responding = false;
  const { exit, exitKey, buyer, chain } = await world(t, { onRequest: socket => socket.end(responding ? httpOK : 'invalid\r\n') });
  const app = await buyer();
  const frames = observeSubscribes(t, exit);
  const { planId, activation } = await app.buy({ exitKey, plan: 'month', confirmTotal: '40' });
  assert.equal(activation.code, 'service_test_failed');
  assert.equal(chain.swaps().length, 1);
  const early = await app.completeQuote(planId);
  assert.equal(early.canComplete, false, 'the rest is not offered while the first part is withheld');
  assert.equal(early.code, 'service_test_failed');
  await assert.rejects(app.completePlan(planId, { confirmTotal: early.total }), { code: 'service_test_failed' });
  assert.equal(chain.swaps().length, 1);
  const trial = [...exit.trials.values()][0];
  responding = true;
  const session = new PlanSession({ app, planId, port: 0 });
  t.after(() => session.stop());
  await session.start();
  assert.equal(chain.tapOf(operator), units('10'));
  assert.deepEqual(frames.map(f => f.secret), [false, false, true]);
  assert.ok(frames[1].reply.trial.bytes < frames[0].reply.trial.bytes);
  assert.equal(exit.trialLocks.size, 1);
  assert.equal(exit.trials.has(frames[0].key), false);
  assert.ok(trial.bytes > 0);
  assert.deepEqual((await app.plans()).plans[0].withheld, []);
  const cq = await app.completeQuote(planId);
  assert.equal(cq.canComplete, true);
  assert.deepEqual(cq.parts.map(x => x.k), [1, 2, 3]);
  assert.equal(units(cq.total), units('30'));
  await assert.rejects(app.completePlan(planId, { confirmTotal: '29' }), { code: 'changed' });
  assert.equal(chain.swaps().length, 1, 'a wrong confirmation locks nothing');
  const rem = await app.completePlan(planId, { confirmTotal: cq.total });
  assert.equal(rem.results.length, 3);
  assert.ok(rem.results.every(r => r.ok));
  assert.equal(chain.swaps().length, 4);
});

test('later parts test the paid admission, retry on the next tick, and stop checking near the refund epoch', { timeout: 20_000 }, async t => {
  let fail = false;
  let requests = 0;
  const { exit, chain, buyer, epoch, exitKey } = await world(t, { onRequest: socket => {
    requests++;
    socket.end(fail ? 'invalid\r\n' : httpOK);
  } });
  const app = await buyer();
  const events = [];
  const probes = observeSubscribes(t, exit);
  const result = await app.buy({ exitKey, plan: 'month', confirmTotal: '40' });
  assert.equal(result.activated, true);
  const store = app.store(await app.wallet());
  const record = store.get(result.planId);
  const session = new PlanSession({ app, planId: result.planId, port: 0, tickMs: 60_000, onEvent: e => events.push(e) });
  t.after(() => session.stop());
  await session.start();
  const second = record.tranches[1];
  const w = trancheWindow(record.start, record.p, second.k);
  await epoch(w.start - 2n);
  fail = true;
  const firstTry = await session.tick();
  assert.equal(firstTry.admitted, true, 'the earlier part is still running');
  assert.equal(firstTry.code, 'service_test_failed');
  assert.equal(chain.tapOf(operator), units('10'));
  const seen = () => probes.filter(probe => probe.lockId === second.lockId);
  assert.deepEqual(seen().map(p => [p.secret, p.reply.admitted, p.reply.trial]), [[false, true, undefined]]);
  assert.equal(events.at(-1).withheld.code, 'service_test_failed');
  assert.equal(store.get(result.planId).tranches[1].withheld, 'service_test_failed');
  const before = requests;
  fail = false;
  await session.tick();
  assert.equal(requests - before, 2);
  assert.deepEqual(seen().map(p => p.secret), [false, false, true]);
  assert.equal(chain.tapOf(operator), units('20'));
  assert.equal(store.get(result.planId).tranches[1].withheld, undefined);

  const third = record.tranches[2];
  await epoch(BigInt(third.refundEpoch) - BigInt(MIN_CLAIM_MARGIN_EPOCHS) + 1n);
  await session.tick();
  assert.equal(probes.some(p => p.lockId === third.lockId), false);
  assert.equal(chain.tapOf(operator), units('20'));
});

test('poor user traffic health withholds a later secret even when the HTTPS probes work', { timeout: 20_000 }, async t => {
  const { exit, echo, chain, buyer, epoch, exitKey } = await world(t);
  const app = await buyer();
  const probes = observeSubscribes(t, exit);
  const { planId } = await app.buy({ exitKey, plan: 'month', confirmTotal: '40' });
  const session = new PlanSession({ app, planId, port: 0, tickMs: 60_000 });
  t.after(() => session.stop());
  await session.start();
  const port = [...session.client.servers][0].address().port;
  const failed = async () => {
    const { socket, rep } = await socksConnect(port, '127.0.0.1', 1);
    assert.notEqual(rep, 0);
    socket.destroy();
  };
  const success = async () => {
    const { socket, rep } = await socksConnect(port, '127.0.0.1', echo.port);
    assert.equal(rep, 0);
    assert.equal((await sendAndCollect(socket, Buffer.from('real user traffic'))).toString(), 'real user traffic');
  };
  for (let i = 0; i < 4; i++) await failed();
  for (let i = 0; i < 4; i++) {
    const { socket, rep } = await socksConnect(port, '127.0.0.1', echo.port);
    assert.equal(rep, 0);
    const closed = onClose(socket);
    socket.end();
    await closed;
  }
  await success();
  await success();
  const record = app.store(await app.wallet()).get(planId);
  await epoch(trancheWindow(record.start, record.p, 1).start);
  const result = await session.tick();
  assert.match(result.reason, /Fewer than 30%/);
  assert.equal(chain.tapOf(operator), units('10'));
  assert.deepEqual(probes.filter(p => p.lockId === record.tranches[1].lockId).map(p => p.secret), [false]);
  await success();
  await success();
  await session.tick();
  assert.equal(chain.tapOf(operator), units('20'), 'the active check passes once user traffic health improves');
});

test('old exits require explicit opt-out before approval or lock, including renewals', { timeout: 20_000 }, async t => {
  const { exit, chain, buyer, exitKey } = await world(t);
  const app = await buyer();
  oldExit(t, exit, chain);
  const { home } = app;
  const daemon = new VpnDaemon({ app });
  assert.equal(daemon.settings().plans.testBeforePaying, true);
  assert.equal(daemon.settings().all['plans.testBeforePaying'], true);
  assert.throws(() => setConfig('plans.testBeforePaying', 'maybe', home), /must be true or false/);
  assert.equal(loadConfig(home).plans.testBeforePaying, true);
  const quote = await daemon.quote({ exit: exitKey, plan: 'day' });
  assert.equal(quote.serviceTest, false);
  assert.equal(quote.testBeforePaying, true);
  const sends = () => chain.state.calls.filter(call => call === 'eth_sendRawTransaction').length;
  await assert.rejects(app.buy({ exitKey, plan: 'day', confirmTotal: '5' }), { code: 'no_service_test' });
  assert.equal(sends(), 0);
  assert.equal(chain.swaps().length, 0);
  setConfig('plans.testBeforePaying', 'false', home);
  const { planId, activated } = await app.buy({ exitKey, plan: 'day', confirmTotal: '5' });
  assert.equal(activated, true);
  assert.equal(chain.tapOf(operator), units('5'));
  setConfig('plans.testBeforePaying', 'true', home);
  const before = sends();
  await assert.rejects(daemon.renew({ planId, confirmTotal: '5' }), { code: 'no_service_test' });
  assert.equal(sends(), before);
});

test('buy rechecks trial support before approval and again immediately before the first lock', { timeout: 15_000 }, async t => {
  const { exit, exitKey, buyer, chain } = await world(t);
  const app = await buyer();
  const info = exit.info.bind(exit);
  let reads = 0;
  let loseTrialAt = 2;
  t.mock.method(exit, 'info', () => {
    const response = info();
    return ++reads >= loseTrialAt ? { ...response, features: ['session'] } : response;
  });
  const sells = () => app.buy({ exitKey, plan: 'day', confirmTotal: '5' });
  await assert.rejects(sells(), { code: 'no_service_test' });
  assert.equal(chain.state.txs.size, 0);
  reads = 0;
  loseTrialAt = 3;
  await assert.rejects(sells(), err => err.code === 'no_service_test' && /approval used an ETH network fee/.test(err.message));
  assert.equal(chain.state.txs.size, 1, 'only the approval was broadcast');
  assert.equal(chain.swaps().length, 0);
});

test('a first part without an offered trial after locking stays in escrow and later parts stay unfunded', { timeout: 15_000 }, async t => {
  const { exit, exitKey, buyer, chain } = await world(t);
  const app = await buyer();
  setConfig('plans.testBeforePaying', 'false', app.home);
  const subscribe = exit.subscribe.bind(exit);
  const replies = [];
  t.mock.method(exit, 'subscribe', (key, frame) => {
    replies.push(Object.hasOwn(frame, 'secret'));
    return frame.secret ? subscribe(key, frame) : { ok: false, code: 'needs_secret' };
  });
  const result = await app.buy({ exitKey, plan: 'month', confirmTotal: '40' });
  assert.equal(result.activation.code, 'no_service_test');
  assert.equal(result.activation.withheld.code, 'no_service_test');
  assert.equal(result.lockedAmount, '10');
  assert.deepEqual(result.missingTranches, [1, 2, 3]);
  assert.equal(chain.swaps().length, 1);
  assert.equal(chain.tapOf(operator), 0n);
  assert.deepEqual(replies, [false]);
});

test('old clients ignore trial replies or send the secret immediately and are admitted', { timeout: 15_000 }, async t => {
  const { exit, chain, client, pending } = await world(t);
  const a = client();
  const [one] = await pending([a.deviceKey]);
  const { secret, ...probe } = one;
  assert.equal((await exit.subscribe(a.deviceKey, probe)).code, 'needs_secret');
  assert.equal((await exit.subscribe(a.deviceKey, one)).ok, true);
  const b = client();
  const [two] = await pending([b.deviceKey]);
  assert.equal((await exit.subscribe(b.deviceKey, two)).ok, true);
  assert.equal(chain.tapOf(operator), units('10'));
  assert.equal(exit.stats().subscribedDevices, 2);
  assert.equal(exit.trials.size, 0);
});
