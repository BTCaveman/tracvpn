// Paying in TAP on Ethereum: the primitives (checked against fixed vectors made with ethers), the keystore, the RPC
// client's failover and rate-limit handling, the escrow rail, and whole purchases through the app on a simulated
// chain (test/mock-eth.mjs) with a real exit on a private HyperDHT testnet. Nothing here touches a real network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { App } from '../src/app.mjs';
import { PlanSession } from '../src/session.mjs';
import { Exit } from '../src/exit.mjs';
import { EthTapRail, GAS } from '../src/rails/eth.mjs';
import { EthRpc, RpcError } from '../src/eth/rpc.mjs';
import { NETWORKS, BLOCKS_PER_EPOCH } from '../src/networks.mjs';
import { setConfig, loadConfig, ethWalletFile } from '../src/store.mjs';
import { verifyLock, encodeMetadata, sha256Hex } from '../src/subscription.mjs';
import { signQuote } from '../src/quote.mjs';
import { units } from '../src/units.mjs';
import * as core from '../src/eth/core.mjs';
import { encryptKeystore, decryptKeystore, newPrivateKey } from '../src/eth/keystore.mjs';
import { mockEth } from './mock-eth.mjs';
import { OnlyPort, echoServer, socksConnect, serviceTestServer } from './net-helpers.mjs';

const NET = NETWORKS.ethereum;
const TAP = n => units(String(n));
const ETH = n => units(String(n));

// ---- primitives ----

test('eth primitives match fixed vectors made with ethers 6', () => {
  const key = Buffer.from('4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318', 'hex');
  assert.equal(core.addressOf(key), '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23');
  assert.equal(core.checksumAddress('0x2c7536e3605d9c16a7a3d7b1898e529396a65c23'), '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23');
  assert.throws(() => core.normalizeAddress('0x2c7536E3605D9C16a7a3D7b1898e529396a65C23'), /checksum/);
  const s = core.signTransaction({ chainId: 1n, nonce: 7n, maxPriorityFeePerGas: 50_000_000n, maxFeePerGas: 290_000_000n, gas: 320_000n, to: NET.htlc, value: 0n, data: '0x7249fbb6' + '11'.repeat(32) }, key);
  assert.equal(s.raw, '0x02f88f01078402faf0808411490c808304e20094c6df985b9a20bc7e645c1abc847f732e53d6e81580a47249fbb61111111111111111111111111111111111111111111111111111111111111111c080a0d7bbc9fdec40feb10452d6808cf049d2349e0cbd832f1d6ea16f134143a70b47a0082579433846aef05c4229bcaf41c8dcd2fe4d4e2101134e1944f333c1849127');
  assert.equal(s.hash, '0x6f9d3174cf530c3ab46001ac84be7bbdcaab4bafbb84092ba83c8d4801cb047d');
  assert.equal(core.encodeCall('refund(bytes32)', [['bytes32', '0x' + '11'.repeat(32)]]), '0x7249fbb6' + '11'.repeat(32));
  // claim(bytes32,bytes) with a 32-byte preimage: head, offset 0x40, length 32, data
  const claim = core.encodeCall('claim(bytes32,bytes)', [['bytes32', '0x' + 'aa'.repeat(32)], ['bytes', Buffer.alloc(32, 0xbb)]]);
  assert.equal(claim, '0xf0331024' + 'aa'.repeat(32) + '40'.padStart(64, '0') + '20'.padStart(64, '0') + 'bb'.repeat(32));
});

test('the Ethereum wallet file is a standard keystore v3 (opens ethers files, wrong password refused)', () => {
  const fromEthers = { address: '2c7536e3605d9c16a7a3d7b1898e529396a65c23', id: 'efefefef-efef-4fef-afef-efefefefefef', version: 3, Crypto: { cipher: 'aes-128-ctr', cipherparams: { iv: 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, ciphertext: '68f251c33189a8da0be92ea92a347a66ee34301797887729d8acd79800617edd', kdf: 'scrypt', kdfparams: { salt: 'ab'.repeat(32), n: 4096, dklen: 32, p: 1, r: 8 }, mac: 'b6c8d079cf7353868eb6cfcd2a1ff9b3f688e26a92267e56c5b838383a29d8e7' } };
  assert.equal(decryptKeystore(fromEthers, 'test').toString('hex'), '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318');
  assert.throws(() => decryptKeystore(fromEthers, 'nope'), err => err.code === 'bad_password');
  const key = newPrivateKey();
  const ks = encryptKeystore(key, 'pw', { scrypt: { n: 4096, r: 8, p: 1, dklen: 32 } });
  assert.ok(decryptKeystore(ks, 'pw').equals(key));
  assert.throws(() => decryptKeystore({ ...ks, address: '00'.repeat(20) }, 'pw'), /does not match/);
});

// ---- RPC client ----

function fakeEndpoints(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const host = new URL(String(url)).host;
    const body = JSON.parse(init.body);
    calls.push(`${host} ${body.method}`);
    const h = handlers[host] ?? (() => ({ result: '0x1' }));
    const r = await h(body.method);
    if (r instanceof Response) return r;
    if (r === 'down') throw new TypeError('fetch failed');
    return Response.json({ jsonrpc: '2.0', id: body.id, ...r });
  };
  return { fetchImpl, calls };
}

test('one RPC answers; failures move to the next; the own RPC keeps priority; rate limits cool down', async () => {
  let ownDown = true;
  const { fetchImpl, calls } = fakeEndpoints({
    'own.test': m => (m === 'eth_chainId' ? { result: '0x1' } : ownDown ? 'down' : { result: '0x10' }),
    'a.test': m => (m === 'eth_chainId' ? { result: '0x1' } : m === 'eth_maxPriorityFeePerGas' ? { error: { code: -32601, message: 'method not found' } } : { result: '0x20' }),
    'b.test': m => (m === 'eth_chainId' ? { result: '0x1' } : { result: '0x30' }),
    'evil.test': () => ({ result: '0x38' }), // another chain
  });
  const logs = [];
  const rpc = new EthRpc({ own: 'https://own.test/v3/SECRETKEY', publicUrls: ['https://evil.test', 'https://a.test', 'https://b.test'], chainId: 1n, fetchImpl, minIntervalMs: 0, log: m => logs.push(m) });
  assert.equal(await rpc.call('eth_blockNumber'), '0x20', 'own is down, the wrong-chain endpoint is skipped, a.test answers');
  assert.deepEqual(rpc.current(), { host: 'a.test', own: false });
  assert.equal(await rpc.call('eth_maxPriorityFeePerGas'), '0x30', 'a method one endpoint lacks goes to the next');
  assert.equal(await rpc.call('eth_blockNumber'), '0x20', 'then back on the endpoint that works');
  assert.ok(!logs.join(' ').includes('SECRETKEY') && !String(rpc.lastError).includes('SECRETKEY'), 'URLs (API keys) never appear in logs');
  // Only one endpoint answers each request: no cross-checking.
  const reads = calls.filter(c => c.endsWith('eth_blockNumber'));
  assert.deepEqual(reads.slice(-1), ['a.test eth_blockNumber']);
  // The own RPC is tried again once its cool-down is over.
  ownDown = false;
  rpc.endpoints[0].coolUntil = 0;
  assert.equal(await rpc.call('eth_blockNumber'), '0x10');
  assert.equal(rpc.current().own, true);
  // A chain error is the chain's answer, not an endpoint failure.
  const r2 = new EthRpc({ publicUrls: ['https://a.test', 'https://b.test'], chainId: 1n, minIntervalMs: 0, fetchImpl: fakeEndpoints({ 'a.test': m => (m === 'eth_chainId' ? { result: '0x1' } : { error: { code: 3, message: 'execution reverted', data: '0x12345678' } }) }).fetchImpl });
  await assert.rejects(r2.call('eth_call', []), err => err instanceof RpcError && err.data === '0x12345678');
});

test('a rate-limited endpoint cools down for its Retry-After and the next one answers', async () => {
  let n = 0;
  const { fetchImpl } = fakeEndpoints({
    'a.test': m => (m === 'eth_chainId' ? { result: '0x1' } : ++n <= 1 ? new Response('busy', { status: 429, headers: { 'retry-after': '7' } }) : { result: '0x1' }),
    'b.test': m => (m === 'eth_chainId' ? { result: '0x1' } : { result: '0x2' }),
  });
  const rpc = new EthRpc({ publicUrls: ['https://a.test', 'https://b.test'], chainId: 1n, fetchImpl, minIntervalMs: 0 });
  assert.equal(await rpc.call('eth_blockNumber'), '0x2');
  assert.ok(rpc.endpoints[0].coolUntil - Date.now() > 6000, 'a.test rests for its Retry-After');
  // All endpoints cooling and none back within maxWaitMs: a clear error, no busy loop.
  const all = new EthRpc({ publicUrls: ['https://a.test'], chainId: 1n, minIntervalMs: 0, maxWaitMs: 100, fetchImpl: fakeEndpoints({ 'a.test': () => new Response('busy', { status: 429 }) }).fetchImpl });
  await assert.rejects(all.call('eth_blockNumber'), /No Ethereum RPC could answer/);
});

test('requests to one endpoint are spaced (rate limits)', async () => {
  const at = [];
  const { fetchImpl } = fakeEndpoints({ 'a.test': () => { at.push(Date.now()); return { result: '0x1' }; } });
  const rpc = new EthRpc({ publicUrls: ['https://a.test'], chainId: 1n, fetchImpl, minIntervalMs: 60 });
  await Promise.all([1, 2, 3, 4].map(() => rpc.call('eth_blockNumber')));
  const slack = process.platform === 'win32' ? 20 : 5; // Windows clocks tick in ~16 ms steps
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 60 - slack, `gap ${at[i] - at[i - 1]} ms`);
});

// ---- rail ----

function railFor(chain, privateKey = null, opts = {}) {
  const rpc = new EthRpc({ own: 'https://node.test', publicUrls: [], chainId: NET.chainId, fetchImpl: chain.fetchImpl, minIntervalMs: 0 });
  return new EthTapRail({ network: NET, rpc, wallet: privateKey ? { privateKey } : null, pollMs: 1, confirmTimeoutMs: 2000, ...opts });
}

test('rail: approve, lock (id from the receipt), read with md, claim, refund; the contract rules hold', async () => {
  const chain = mockEth({ network: NET });
  const buyer = newPrivateKey(), exitW = newPrivateKey();
  const operator = '0x' + randomBytes(20).toString('hex');
  chain.fund(core.addressOf(buyer), { eth: ETH('0.1'), tap: TAP(100) });
  chain.fund(core.addressOf(exitW), { eth: ETH('0.1') });
  const rail = railFor(chain, buyer), exitRail = railFor(chain, exitW);
  assert.equal(await rail.currentEpoch(), chain.state.block / BLOCKS_PER_EPOCH);
  assert.equal((await rail.approveIfNeeded(TAP(30))).approved, true);
  assert.equal((await rail.approveIfNeeded(TAP(30))).approved, false, 'no second approval');
  const secret = randomBytes(32).toString('hex');
  const md = Buffer.from('{"plan":"day"}');
  const epoch = await rail.currentEpoch();
  let prepared;
  const { lockId, tx } = await rail.lock({ amount: TAP(10), claimAddress: operator, hashLock: sha256Hex(secret), refundEpoch: epoch + 20n, metadata: md }, { onPrepared: p => { prepared = p; } });
  assert.equal(prepared.tx, tx, 'journaled under the signed transaction hash before it was sent');
  const e = await rail.get(lockId, { md: md.toString('hex') });
  assert.equal(e.status, 'PENDING');
  assert.equal(e.metadata, md.toString('hex'));
  assert.equal(e.refundEpoch, String(epoch + 20n));
  assert.equal(e.claimRecipientAddress, operator);
  assert.equal((await rail.get(lockId, { md: 'aa' })).metadata, null, 'md that does not match counterpartyHash is dropped');
  await assert.rejects(exitRail.claim({ lockId, preimage: randomBytes(32).toString('hex') }), /wrong secret/);
  await assert.rejects(rail.refund({ lockId }), /refund time has not come/);
  // A public RPC once estimated 22,368 gas for a claim that needs ~93,000 (it ran out of gas on mainnet): the limit
  // never goes below the one measured on the mainnet contract.
  chain.state.estimate = 22_368n;
  const { tx: claimTx } = await exitRail.claim({ lockId, preimage: secret });
  delete chain.state.estimate;
  assert.ok(chain.state.txs.get(claimTx).gas >= GAS.claim, 'claim gas limit is at least the measured limit');
  assert.equal(chain.tapOf(operator), TAP(10), 'the TAP goes to the claimant, the exit only paid gas');
  assert.equal((await rail.get(lockId)).status, 'CLAIMED');
  const s2 = randomBytes(32).toString('hex');
  const l2 = await rail.lock({ amount: TAP(5), claimAddress: operator, hashLock: sha256Hex(s2), refundEpoch: (await rail.currentEpoch()) + 2n, metadata: md });
  chain.mine(40n);
  await assert.rejects(exitRail.claim({ lockId: l2.lockId, preimage: s2 }), /deadline has passed/);
  await rail.refund({ lockId: l2.lockId });
  assert.equal(chain.tapOf(core.addressOf(buyer)), TAP(90), '100 - 10 claimed; the 5 refunded came back');
  // A per-transaction gas cap is enforced before signing.
  const capped = railFor(chain, buyer, { maxGasWei: 1n });
  await assert.rejects(capped.approveIfNeeded(TAP(50)), /above your cap/);
});

test('the exit refuses locks that do not match: token, metadata, amount, window, claimant', () => {
  const kp = DHT.keyPair();
  const op = '0x' + 'ab'.repeat(20);
  const now = 1_000_000n;
  const terms = { net: 'eth', ca: op, plan: 'day', price: TAP(5).toString(), bps: 0, fr: null, n: 1, p: 480, exp: String(now + 10n) };
  const sig = signQuote(terms, kp.secretKey);
  const md = encodeMetadata({ plan: 'day', start: now, k: 0, n: 1, p: 480, price: terms.price, bps: 0, exp: terms.exp, dc: 'cd'.repeat(32), sig }).toString('hex');
  const escrow = { status: 'PENDING', token: NET.token.address, claimRecipientAddress: op, lockerAddress: '0x' + '11'.repeat(20), amount: TAP(5).toString(), additionalFeeAmount: '0', additionalFeeRecipientAddress: null, hashLock: 'ee'.repeat(32), refundEpoch: String(now + 20n), metadata: md };
  const ctx = { mode: 'activate', quoteKeys: [kp.publicKey], currentEpoch: now, network: NET };
  assert.equal(verifyLock(escrow, ctx).ok, true);
  assert.match(verifyLock({ ...escrow, token: '0x' + '22'.repeat(20) }, ctx).problems.join(), /does not pay in TAP/);
  assert.match(verifyLock({ ...escrow, metadata: null }, ctx).problems.join(), /not a TracVPN plan lock/);
  assert.match(verifyLock({ ...escrow, amount: TAP(4).toString() }, ctx).problems.join(), /less than the quoted price/);
  assert.match(verifyLock({ ...escrow, refundEpoch: String(now + 1n) }, ctx).problems.join(), /Too little time/);
  assert.match(verifyLock({ ...escrow, refundEpoch: String(now + 500n) }, ctx).problems.join(), /longer than TracVPN allows/);
  assert.match(verifyLock({ ...escrow, claimRecipientAddress: '0x' + 'cd'.repeat(20) }, ctx).problems.join(), /not bought with a quote/);
  const tracQuote = { ...ctx, network: null };
  assert.equal(verifyLock(escrow, tracQuote).ok, false, 'an Ethereum lock is never valid as a Trac one');
});

// ---- whole purchases through the app ----

async function world(t, { exitGas = ETH('0.05') } = {}) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const chain = mockEth({ network: NET });
  const service = await serviceTestServer(t);
  const echo = await echoServer();
  t.after(() => echo.close());
  const root = mkdtempSync(join(tmpdir(), 'tracvpn-eth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.TRACVPN_WALLET_PASSWORD = '';

  const exitWallet = newPrivateKey();
  chain.fund(core.addressOf(exitWallet), { eth: exitGas });
  const payout = '0x' + randomBytes(20).toString('hex');
  const exitKp = DHT.keyPair();
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: exitKp, rail: railFor(chain, exitWallet), operator: payout, prices: { day: '5', month: '40' }, network: NET, policy: service.policy(new OnlyPort(echo.port)), options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });

  const machine = async name => {
    const home = join(root, name);
    setConfig('ethPublicRpcs', 'https://public-rpc.test', home);
    const app = new App({ home, makeDht: () => testnet.createNode(), fetchImpl: chain.fetchImpl, clientOptions: { serviceCheck: service.options, relays: [] }, railOptions: { pollMs: 1, confirmTimeoutMs: 3000 } });
    const info = await app.init();
    return { app, home, address: info.address, info };
  };
  return { chain, exit, exitKey: exitKp.publicKey.toString('hex'), payout, machine, echo, exitWallet };
}

async function proxyRoundTrip(session, echo) {
  const port = [...session.client.servers][0].address().port;
  const { socket, rep } = await socksConnect(port, '127.0.0.1', echo.port);
  assert.equal(rep, 0);
  const got = new Promise(r => socket.once('data', d => r(d.toString())));
  socket.write('ping over TAP');
  assert.equal(await got, 'ping over TAP');
  socket.destroy();
}

test('Ethereum is the default; the wallet file is private; buying is off until the limit is raised; gas is checked', async t => {
  const { chain, exitKey, machine } = await world(t);
  const me = await machine('laptop');
  assert.equal(loadConfig(me.home).network, 'ethereum');
  assert.match(me.address, /^0x[0-9a-f]{40}$/);
  assert.equal(me.info.address, me.info.ethAddress);
  if (process.platform !== 'win32') assert.equal(statSync(ethWalletFile(me.home)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(ethWalletFile(me.home), 'utf8')).version, 3);

  const dry = await me.app.buy({ exitKey, plan: 'day' });
  assert.equal(dry.paid, false);
  assert.equal(dry.quote.token, 'TAP');
  assert.equal(dry.quote.total, '5');
  assert.equal(dry.quote.networkFee, '0');
  assert.equal(dry.quote.gas.token, 'ETH');
  assert.equal(dry.quote.totalTnk, undefined, 'no TNK names on Ethereum');
  assert.match(dry.problems.join(' '), /above your limit of 0 TAP[\s\S]*Not enough TAP[\s\S]*Not enough ETH/);
  await assert.rejects(me.app.buy({ exitKey, plan: 'day', confirmTotal: '5' }), err => err.code === 'insufficient');

  chain.fund(me.address, { tap: TAP(100) });
  await assert.rejects(me.app.buy({ exitKey, plan: 'day', confirmTotal: '5' }), err => err.code === 'insufficient' && /ETH for network fees/.test(err.message));
  chain.fund(me.address, { eth: ETH('0.05') });
  await assert.rejects(me.app.buy({ exitKey, plan: 'day', confirmTotal: '5' }), err => err.code === 'over_limit' && /limits.ethereumMaxPlanTap/.test(err.message));
  assert.equal(chain.tapOf(me.address), TAP(100), 'nothing moved');
});

test('buy a day pass and a month with TAP: approve once, lock, the exit claims; part 2 only when it begins; refunds', async t => {
  const { chain, exit, exitKey, payout, machine, echo } = await world(t);
  const me = await machine('laptop');
  chain.fund(me.address, { tap: TAP(100), eth: ETH('0.05') });
  setConfig('limits.ethereumMaxPlanTap', '50', me.home);

  const steps = [];
  const day = await me.app.buy({ exitKey, plan: 'day', confirmTotal: '5', onProgress: e => steps.push(e.step) });
  assert.equal(day.paid, true);
  assert.equal(day.activated, true, JSON.stringify(day.activation));
  assert.equal(day.token, 'TAP');
  assert.deepEqual(steps, ['quote', 'approve', 'approve_sent', 'lock', 'signed', 'broadcast', 'confirmed', 'activate', 'activated']);
  assert.equal(chain.tapOf(payout), TAP(5), 'the operator got the price; the exit wallet only paid gas');
  assert.equal(chain.tapOf(me.address), TAP(95));
  const rec = me.app.store(await me.app.wallet()).get(day.planId);
  assert.equal(rec.tranches[0].tx, '0x' + day.planId, 'Ethereum plans are named by their first lock transaction');
  assert.match(rec.tranches[0].lockId, /^[0-9a-f]{64}$/);
  assert.equal(rec.tranches[0].raw, undefined, 'the signed bytes are dropped once mined');

  const session = new PlanSession({ app: me.app, planId: day.planId, port: 0, tickMs: 60_000 });
  t.after(() => session.stop());
  await session.start();
  await proxyRoundTrip(session, echo);
  await session.stop();

  // A month: 4 locks with one approval; only part 1 is claimed now.
  const mine = () => [...chain.state.txs.values()].filter(x => x.from === me.address).length;
  const before = mine();
  const month = await me.app.buy({ exitKey, plan: 'month', confirmTotal: '40' });
  assert.equal(month.complete, true);
  assert.equal(month.activated, true);
  assert.equal(chain.tapOf(payout), TAP(15));
  assert.equal(mine() - before, 5, '1 approval + 4 locks');
  const ms = new PlanSession({ app: me.app, planId: month.planId, port: 0, tickMs: 60_000 });
  t.after(() => ms.stop());
  await ms.start();
  await ms.tick();
  assert.equal(chain.tapOf(payout), TAP(15), 'part 2 waits for its start');
  const start = BigInt(me.app.store(await me.app.wallet()).get(month.planId).start);
  chain.mine((start + 3600n - 5n) * BLOCKS_PER_EPOCH - chain.state.block + 1n);
  await exit.refreshEpoch();
  const tick = await ms.tick();
  assert.equal(tick.admitted, true);
  assert.equal(chain.tapOf(payout), TAP(25), 'part 2 activated as it began');
  await proxyRoundTrip(ms, echo);
  await ms.stop();

  // Parts 3 and 4 are never activated: past part 3's deadline it can be refunded; part 4 later.
  chain.mine((start + 7200n + 480n) * BLOCKS_PER_EPOCH - chain.state.block + 15n);
  const rq = await me.app.refundQuote('all');
  assert.equal(rq.token, 'TAP');
  assert.equal(rq.refund, '10');
  assert.equal(rq.refundable.length, 1);
  assert.equal(rq.later.length, 1);
  assert.equal(rq.gas.token, 'ETH');
  await assert.rejects(me.app.refund({ target: 'all', confirmTotal: '11' }), err => err.code === 'changed');
  const done = await me.app.refund({ target: 'all', confirmTotal: '10' });
  assert.equal(done.refundedTotal, '10');
  assert.equal(chain.tapOf(me.address), TAP(100 - 5 - 40 + 10));
  const plans = await me.app.plans();
  assert.equal(plans.total, 2);
  assert.deepEqual(plans.plans[0].detail.map(d => d.state), ['ended', 'ended', 'refunded', 'waiting']);
  assert.ok(plans.plans[0].detail.every(d => /^0x[0-9a-f]{64}$/.test(d.tx)));
});

test('an interrupted payment: buying again is blocked; recover finds the lock, and resends one that was lost', async t => {
  const { chain, exitKey, machine } = await world(t);
  const me = await machine('laptop');
  chain.fund(me.address, { tap: TAP(100), eth: ETH('0.05') });
  setConfig('limits.ethereumMaxPlanTap', '50', me.home);
  await me.app.buy({ exitKey, plan: 'day', confirmTotal: '5' }); // approval in place for what follows
  setConfig('limits.ethereumMaxPlanTap', '50', me.home);

  // Mined but not seen in time (the computer slept): the purchase is "unconfirmed" and journaled.
  chain.fund(me.address, { tap: TAP(5) });
  const atLock = fn => e => { if (e.step === 'lock') fn(); }; // the approval goes through; the lock is the one interrupted
  const err = await me.app.buy({ exitKey, plan: 'day', confirmTotal: '5', onProgress: atLock(() => { chain.state.pending = true; }) }).catch(e => e);
  assert.equal(err.code, 'unconfirmed', err.message);
  await assert.rejects(me.app.buy({ exitKey, plan: 'day', confirmTotal: '5' }), e => e.code === 'unfinished');
  chain.releasePending();
  const r1 = await me.app.recover();
  assert.deepEqual(r1.report.map(x => x.result), ['on_chain']);
  assert.match(r1.report[0].lockId, /^[0-9a-f]{64}$/);

  // Accepted by the RPC, then lost: recover sends the same signed bytes again; it lands once.
  const swapsBefore = chain.swaps().length;
  chain.fund(me.address, { tap: TAP(5) });
  const err2 = await me.app.buy({ exitKey, plan: 'day', confirmTotal: '5', onProgress: atLock(() => { chain.state.dropNextSend = true; }) }).catch(e => e);
  assert.equal(err2.code, 'unconfirmed');
  const r2 = await me.app.recover();
  assert.deepEqual(r2.report.map(x => x.result), ['resent']);
  const r3 = await me.app.recover();
  assert.deepEqual(r3.report.map(x => x.result), ['on_chain']);
  assert.equal(chain.swaps().length, swapsBefore + 1, 'exactly one lock');
  assert.deepEqual((await me.app.recover()).report, []);
});

test('an exit with no ETH for gas does not activate (the TAP stays in escrow, refundable)', async t => {
  const { chain, exitKey, machine } = await world(t, { exitGas: 0n });
  const me = await machine('laptop');
  chain.fund(me.address, { tap: TAP(20), eth: ETH('0.05') });
  setConfig('limits.ethereumMaxPlanTap', '50', me.home);
  const r = await me.app.buy({ exitKey, plan: 'day', confirmTotal: '5' });
  assert.equal(r.paid, true);
  assert.equal(r.activated, false);
  assert.equal(r.activation.code, 'not_ready');
  assert.match(r.activation.error, /network fee/);
  chain.mine(21n * BLOCKS_PER_EPOCH);
  const rq = await me.app.refundQuote('all');
  assert.equal(rq.refund, '5');
  await me.app.refund({ target: 'all', confirmTotal: '5' });
  assert.equal(chain.tapOf(me.address), TAP(20));
});

test('settings: own Ethereum RPC, public list, limits, proxy; Ethereum payout addresses; the RPC secret is not inherited', () => {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-ethcfg-'));
  try {
    const c = loadConfig(home);
    assert.equal(c.network, 'ethereum');
    assert.equal(c.limits.ethereumMaxPlanTap, '0');
    assert.equal(c.limits.maxGasEth, '0.01');
    assert.deepEqual(c.proxy, { port: 1080, auth: false });
    assert.throws(() => setConfig('ethRpcUrl', 'http://example.com', home), /https/);
    setConfig('ethRpcUrl', 'https://mainnet.example/v3/key', home);
    setConfig('ethRpcUrl', 'off', home);
    assert.equal(loadConfig(home).ethRpcUrl, null);
    assert.throws(() => setConfig('limits.maxGasEth', '0', home), /ETH amount/);
    assert.throws(() => setConfig('exit.payoutAddress', '0x2c7536E3605D9C16a7a3D7b1898e529396a65C23', home), /checksum/);
    setConfig('exit.payoutAddress', '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23', home);
    assert.equal(loadConfig(home).exit.payoutAddress, '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23');
    setConfig('network', 'sepolia', home);
    assert.throws(() => setConfig('network', 'ethereum', home), /real TAP[\s\S]*--confirm-mainnet/);
    setConfig('network', 'ethereum', home, { confirmMainnet: true });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
