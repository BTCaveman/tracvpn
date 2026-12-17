import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import DHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';
import { App } from '../src/app.mjs';
import { callControl, serveControl } from '../src/control.mjs';
import { VpnDaemon } from '../src/daemon.mjs';
import { EthRpc } from '../src/eth/rpc.mjs';
import { Exit } from '../src/exit.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { EthTapRail, SWAP_CREATED_TOPIC } from '../src/rails/eth.mjs';
import { decodeSwapCreated, EscrowRecord } from '../src/record.mjs';
import { setConfig } from '../src/store.mjs';
import { mockEth } from './mock-eth.mjs';

const NET = NETWORKS.ethereum;
const START = BigInt(NET.recordFromBlock);
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-17T12:00:00Z');
const addr = n => '0x' + n.toString(16).padStart(40, '0');
const id = n => '0x' + n.toString(16).padStart(64, '0');
const OPERATOR = addr(900);
const MAKER = addr(9001);
const read = file => JSON.parse(readFileSync(file, 'utf8'));

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'tracvpn-record-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function fixture(t, { head = START + 10_000n, startTime = NOW / 1000 - 10 * DAY / 1000, now = () => NOW } = {}) {
  const home = tempHome(t);
  const chain = mockEth({ network: NET, startBlock: START, startTime });
  chain.state.block = head + 12n;
  const rpc = new EthRpc({ own: 'https://own-rpc.test', publicUrls: ['https://public-rpc.test'], chainId: NET.chainId, fetchImpl: chain.fetchImpl, minIntervalMs: 0 });
  const rail = new EthTapRail({ network: NET, rpc });
  const reopen = () => new EscrowRecord({ home, network: NET, now });
  const requests = method => chain.state.requests.filter(r => r.method === method);
  return { chain, rail, record: reopen(), reopen, requests };
}

function seed(chain, n, block, extra = {}) {
  return chain.seedSwap({ id: id(n), block, claimant: OPERATOR, maker: MAKER, ...extra });
}

test('record decodes the unindexed claimant and exact TAP base units', t => {
  const { chain } = fixture(t);
  const amount = (1n << 240n) + 1_234_567_890_123_456_789n;
  const log = seed(chain, 1, START + 1n, { amount, refundBlock: START + 2000n });
  assert.deepEqual(decodeSwapCreated(log, NET), {
    id: id(1).slice(2), maker: MAKER, claimant: OPERATOR, amount: amount.toString(),
    refundBlock: (START + 2000n).toString(), block: Number(START + 1n),
  });
  assert.equal(decodeSwapCreated({ ...log, removed: true }, NET), null);
  assert.equal(decodeSwapCreated(seed(chain, 2, START, { token: addr(99) }), NET), null);
});

test('record halves log ranges, counts failed attempts against the budget, and resumes after restart', async t => {
  const { chain, rail, record, reopen, requests } = fixture(t, { head: START + 4000n });
  // The queried interval must be large enough to start with a full 5,000-block request.
  chain.mine(1100n);
  chain.state.maxLogRange = 312;
  assert.deepEqual((await record.lookup([OPERATOR])).get(OPERATOR), { status: 'syncing' });
  await record.sync(rail);

  const first = requests('eth_getLogs');
  const lengths = first.map(({ params: [filter] }) => Number(BigInt(filter.toBlock) - BigInt(filter.fromBlock) + 1n));
  assert.deepEqual(lengths.slice(0, 5), [5000, 2500, 1250, 625, 312]);
  assert.equal(first.length, 20);
  assert.ok(lengths.slice(4).every(n => n === 312));
  assert.ok(first.every(({ host }) => host === 'own-rpc.test'));
  assert.deepEqual(first[0].params[0].topics, [SWAP_CREATED_TOPIC, null, null, '0x' + NET.token.address.slice(2).padStart(64, '0')]);
  const cursor = START + 16n * 312n - 1n;
  assert.equal(read(record.file).syncedBlock, Number(cursor));
  assert.deepEqual((await record.lookup([OPERATOR])).get(OPERATOR), { status: 'syncing' });

  const restarted = reopen();
  await restarted.sync(rail);
  const resumed = requests('eth_getLogs').slice(20);
  assert.equal(BigInt(resumed[0].params[0].fromBlock), cursor + 1n);
  assert.equal(read(restarted.file).syncedBlock, Number(chain.state.block - 12n));
  assert.deepEqual((await restarted.lookup([OPERATOR])).get(OPERATOR), { status: 'none' });
});

test('record falls back at the log range floor and saves progress before a failed chunk', async t => {
  const { chain, record, requests } = fixture(t, { head: START + 499n });
  const fetchImpl = (url, opts) => {
    const body = JSON.parse(opts.body);
    if (new URL(url).host === 'own-rpc.test' && body.method === 'eth_getLogs') {
      chain.state.maxLogRange = 10;
    } else {
      chain.state.maxLogRange = null;
    }
    if (body.method === 'eth_getLogs' && BigInt(body.params[0].fromBlock) === START + 100n) {
      return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'Fixture log failure' } });
    }
    return chain.fetchImpl(url, opts);
  };
  const rpc = new EthRpc({ own: 'https://own-rpc.test', publicUrls: ['https://public-rpc.test'], chainId: NET.chainId, fetchImpl, minIntervalMs: 0 });
  await assert.rejects(record.sync(new EthTapRail({ network: NET, rpc })), /Fixture log failure/);
  assert.deepEqual(requests('eth_getLogs').map(r => r.host), ['own-rpc.test', 'own-rpc.test', 'own-rpc.test', 'own-rpc.test', 'public-rpc.test']);
  assert.equal(read(record.file).syncedBlock, Number(START + 99n));
  assert.equal(read(record.file).caughtUp, false);
});

test('record ignores a short reorg, checks status at the confirmed head, and caches final states across restart', async t => {
  const head = START + 10_000n;
  const { chain, rail, record, reopen, requests } = fixture(t, { head });
  seed(chain, 1, head + 1n); // present at the tip, still subject to reorg
  await record.lookup([OPERATOR]);
  await record.sync(rail);
  assert.deepEqual((await record.lookup([OPERATOR])).get(OPERATOR), { status: 'none' });
  assert.equal(BigInt(requests('eth_getLogs').at(-1).params[0].toBlock), head);

  chain.state.logs.pop();
  chain.state.swaps.delete(id(1));
  const confirmed = head + 1n;
  seed(chain, 2, confirmed, { refundBlock: confirmed + 100n, claimedAt: confirmed + 1n });
  chain.mine();
  await record.sync(rail);
  assert.equal(read(record.file).locks[0].id, id(2).slice(2));
  const pending = (await record.lookup([OPERATOR])).get(OPERATOR);
  assert.equal(pending.activated, 0);
  assert.equal(pending.open, 1);
  assert.equal(BigInt(requests('eth_call')[0].params[1]), confirmed);

  chain.mine();
  chain.state.fail.push({ method: 'eth_call', times: 1, error: { code: -32000, message: 'Fixture status failure' } });
  await assert.rejects(record.sync(rail), /Fixture status failure/);
  assert.equal((await record.lookup([OPERATOR])).get(OPERATOR).open, 1, 'keeps the previous state when the status read fails');
  await record.sync(rail);
  assert.equal((await record.lookup([OPERATOR])).get(OPERATOR).activated, 1);
  assert.equal(requests('eth_call').length, 3, 'retries a failed status call at the same confirmed block');

  chain.mine(15n);
  const restarted = reopen();
  await restarted.sync(rail);
  assert.equal((await restarted.lookup([OPERATOR])).get(OPERATOR).activated, 1);
  assert.equal(requests('eth_call').length, 3);
  assert.equal(requests('eth_getBlockByNumber').length, 1, 'date resolved once and reused after restart');
});

test('record computes UTC buyer days, exact date windows, states, and a count-based refund share', async t => {
  const { chain, rail, record, requests } = fixture(t);
  const blocks = [0n, 10n, 100n, 105n, 110n, 115n, 120n, 125n].map(n => START + n);
  const dates = ['2025-12-16T00:00:00Z', '2026-09-17T11:00:00Z', '2026-12-14T23:59:59Z', '2026-12-15T00:01:00Z',
    '2026-12-15T03:00:00Z', '2026-12-15T05:00:00Z', '2026-12-15T07:00:00Z', '2026-12-17T10:00:00Z'];
  for (const [i, block] of blocks.entries()) chain.state.blockTimes.set(block, BigInt(Date.parse(dates[i]) / 1000));
  seed(chain, 1, blocks[0]);
  seed(chain, 2, blocks[1], { maker: addr(777), refundedAt: blocks[1] + 300n });
  seed(chain, 3, blocks[2], { claimedAt: blocks[2] + 1n, amount: 10n ** 30n });
  seed(chain, 4, blocks[3], { refundedAt: blocks[3] + 300n });
  seed(chain, 5, blocks[4], { maker: addr(902), claimedAt: blocks[4] + 1n });
  seed(chain, 6, blocks[5], { maker: addr(902) });
  seed(chain, 7, blocks[6], { maker: addr(903), token: addr(4) });
  // A fresh lock still inside its claim window, even with a confirmed claim, has no status read yet.
  seed(chain, 8, blocks[7], { maker: addr(903), refundBlock: chain.state.block + 20n, claimedAt: blocks[7] + 1n });
  chain.state.block = START + 6000n + 12n;
  await record.lookup([OPERATOR, addr(1234)]);
  await record.sync(rail);
  assert.deepEqual((await record.lookup([OPERATOR])).get(OPERATOR), {
    since: '2026-09-17T11:00:00.000Z',
    activated: 2, refunded: 1, open: 1, buyers: 3, returningBuyers: 1, refundedShare: 33,
    syncedAt: new Date(NOW).toISOString(), syncedBlock: Number(START + 6000n),
  });
  assert.deepEqual((await record.lookup([addr(1234)])).get(addr(1234)), { status: 'none' });
  assert.ok(!read(record.file).locks.some(lock => lock.id === id(1).slice(2)), 'pruned a lock outside the 365-day window');
  assert.equal(requests('eth_call').length, 5);
  chain.mine();
  await record.sync(rail);
  assert.equal(requests('eth_call').length, 6, 'only the eligible pending lock is read again');
});

test('record budgets tracked status reads, skips an untracked claimant, and rotates to unchecked locks', async t => {
  const { chain, rail, record, requests } = fixture(t);
  const block = START + 50n;
  for (let n = 1; n <= 52; n++) seed(chain, n, block, { claimedAt: n <= 50 ? block + 1n : undefined });
  seed(chain, 53, block, { claimant: addr(903), claimedAt: block + 1n });
  await record.lookup([OPERATOR]);
  await record.sync(rail);
  assert.equal(requests('eth_call').length, 50);
  assert.equal(requests('eth_getBlockByNumber').length, 1, 'one timestamp serves all locks at the same height');
  assert.equal((await record.lookup([OPERATOR])).get(OPERATOR).activated, 50);

  chain.mine();
  await record.sync(rail);
  assert.equal(requests('eth_call').length, 52);
  assert.equal((await record.lookup([OPERATOR])).get(OPERATOR).open, 2);
  assert.equal(read(record.file).locks.find(lock => lock.id === id(53).slice(2)).status, undefined);
});

test('record caps block time requests and completes cached dates on the next pass', async t => {
  const { chain, rail, record, requests } = fixture(t);
  for (let n = 1; n <= 55; n++) seed(chain, n, START + BigInt(n));
  await record.lookup([OPERATOR]);
  await record.sync(rail);
  assert.equal(requests('eth_getBlockByNumber').length, 51, 'one retention check plus 50 timestamp requests');
  assert.deepEqual((await record.lookup([OPERATOR])).get(OPERATOR), { status: 'syncing' });
  chain.mine();
  await record.sync(rail);
  assert.equal(requests('eth_getBlockByNumber').length, 55);
  assert.equal((await record.lookup([OPERATOR])).get(OPERATOR).buyers, 1);
});

test('record keeps the newest 50,000 locks and tracks at most 500 recently seen addresses', async t => {
  let now = NOW;
  const last = START + 50_000n;
  const { chain, rail, record, requests } = fixture(t, { head: last + 2n, now: () => now });
  const locks = Array.from({ length: 50_000 }, (_, i) => ({
    id: id(i).slice(2), block: Number(START) + i, maker: MAKER, claimant: addr(1), amount: '1000000000000000000',
    refundBlock: String(START + BigInt(i + 100)), time: NOW - 20 * DAY + i * 1000,
  }));
  writeFileSync(record.file, JSON.stringify({ v: 1, locks, stats: [], syncedBlock: Number(last - 1n), caughtUp: true }));
  seed(chain, 50_000, last, { claimant: addr(2) });
  seed(chain, 50_001, last + 1n, { claimant: addr(503) });
  seed(chain, 50_002, last + 2n, { claimant: addr(503) });
  await record.lookup(Array.from({ length: 500 }, (_, i) => addr(i + 1)));
  await record.lookup([addr(501), addr(502), addr(503)]);
  const tracked = read(record.trackedFile);
  assert.equal(tracked.length, 500);
  assert.equal(tracked[0][0], addr(4));
  assert.equal(tracked.at(-1)[0], addr(503));
  await record.sync(rail);
  let saved = read(record.file).locks;
  assert.equal(saved.length, 50_000);
  assert.equal(saved[0].id, id(3).slice(2));
  assert.equal(saved.at(-1).id, id(50_002).slice(2));
  assert.ok(saved.every(lock => lock.status === undefined || lock.claimant === addr(503)));

  now += 31 * DAY;
  chain.mine(20n);
  await record.lookup([OPERATOR]);
  await record.sync(rail);
  assert.deepEqual(read(record.trackedFile), [[OPERATOR, now]]);
  assert.equal(requests('eth_call').length, 2, 'expired tracked addresses get no new status requests');
});

test('daemon warms the Ethereum record and the directory and exit info only use cached data', async t => {
  const dht = await createTestnet(3, { host: '127.0.0.1' });
  const home = tempHome(t);
  const net = NETWORKS.sepolia;
  const start = BigInt(net.recordFromBlock);
  const chain = mockEth({ network: net, startBlock: start, startTime: Math.floor((Date.now() - 3 * DAY) / 1000) });
  chain.mine(500n);
  seed(chain, 1, start + 1n, { claimedAt: start + 2n });

  const launch = async (operator, network, label) => {
    const keyPair = DHT.keyPair();
    const exit = new Exit({ dht: dht.createNode(), keyPair, operator, network, listed: true, label,
      free: { access: 'invite' }, options: { shareLocalAddress: true } });
    await exit.start();
    return { exit, exitKey: keyPair.publicKey.toString('hex') };
  };
  const known = await launch(OPERATOR, net, 'Known');
  const fresh = await launch(addr(901), net, 'Fresh');
  const trac = await launch('testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt', NETWORKS.testnet, 'Trac');
  setConfig('network', net.id, home);
  setConfig('ethPublicRpcs', 'https://fixture-rpc.test', home);
  const app = new App({ home, fetchImpl: chain.fetchImpl, makeDht: () => dht.createNode(), clientOptions: { relays: [] } });
  const daemon = new VpnDaemon({ app });
  const control = await serveControl(daemon, { data: home });
  t.after(async () => {
    await control.close();
    await daemon.stop();
    for (const { exit } of [known, fresh, trac]) await exit.close();
    await dht.destroy();
  });

  assert.deepEqual((await callControl(home, 'exitInfo', { exit: known.exitKey })).record, { status: 'syncing' });
  assert.equal(chain.state.requests.length, 0);
  await daemon.start();
  let info;
  for (let tries = 0; tries < 40; tries++) {
    info = await callControl(home, 'exitInfo', { exit: known.exitKey });
    if (info.record.activated === 1) break;
    await delay(50);
  }
  assert.equal(info.record.activated, 1, 'initial sync updated the tracked exit');
  const before = chain.state.requests.length;
  const directory = await callControl(home, 'directory');
  assert.equal(directory.exits.find(e => e.exitKey === known.exitKey).record.activated, 1);
  assert.deepEqual(directory.exits.find(e => e.exitKey === fresh.exitKey).record, { status: 'none' });
  assert.equal((await callControl(home, 'exitInfo', { exit: known.exitKey })).record.activated, 1);
  assert.equal(chain.state.requests.length, before, 'both control API reads were served from the record cache');

  setConfig('network', 'testnet', home);
  const tracInfo = await callControl(home, 'exitInfo', { exit: trac.exitKey });
  assert.equal(tracInfo.record, null);
  assert.match(tracInfo.recordReason, /Ethereum/);
  const tracDirectory = await callControl(home, 'directory');
  assert.equal(tracDirectory.exits.find(e => e.exitKey === trac.exitKey).record, null);
  assert.match(tracDirectory.exits.find(e => e.exitKey === trac.exitKey).recordReason, /Ethereum/);
  assert.equal(await app.syncRecord(), false);
  assert.equal(chain.state.requests.length, before, 'Trac requires no Ethereum work');
});
