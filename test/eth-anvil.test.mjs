// The real TapEthHTLC contract and TAP token, on a local fork of Ethereum mainnet (anvil, from Foundry). Opt-in:
//
//   anvil --fork-url https://ethereum-rpc.publicnode.com --port 18545
//   TRACVPN_ANVIL_RPC=http://127.0.0.1:18545 node --test test/eth-anvil.test.mjs
//
// Test wallets are funded on the fork only (anvil_setBalance; TAP taken from the escrow contract's own balance by
// impersonation). Nothing is sent to the real chain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import DHT from 'hyperdht';
import { App } from '../src/app.mjs';
import { PlanSession } from '../src/session.mjs';
import { Exit } from '../src/exit.mjs';
import { EthTapRail } from '../src/rails/eth.mjs';
import { EthRpc } from '../src/eth/rpc.mjs';
import { NETWORKS, BLOCKS_PER_EPOCH } from '../src/networks.mjs';
import { setConfig } from '../src/store.mjs';
import { units } from '../src/units.mjs';
import { addressOf, encodeCall, quantity } from '../src/eth/core.mjs';
import { newPrivateKey } from '../src/eth/keystore.mjs';
import { OnlyPort, echoServer, socksConnect, serviceTestServer } from './net-helpers.mjs';

const ANVIL = process.env.TRACVPN_ANVIL_RPC;
const NET = NETWORKS.ethereum;

async function raw(method, params) {
  const r = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const fundEth = (a, wei) => raw('anvil_setBalance', [a, quantity(wei)]);
async function fundTap(a, amount) {
  await raw('anvil_impersonateAccount', [NET.htlc]);
  await fundEth(NET.htlc, 10n ** 18n);
  await raw('eth_sendTransaction', [{ from: NET.htlc, to: NET.token.address, data: encodeCall('transfer(address,uint256)', [['address', a], ['uint256', amount]]) }]);
  await raw('anvil_stopImpersonatingAccount', [NET.htlc]);
}
async function tapOf(a) {
  return BigInt(await raw('eth_call', [{ to: NET.token.address, data: encodeCall('balanceOf(address)', [['address', a]]) }, 'latest']));
}

test('real contract on a mainnet fork: buy a day and a month in TAP, activate, proxy; an unactivated lock refunds', { skip: !ANVIL && 'set TRACVPN_ANVIL_RPC to a local anvil fork of mainnet', timeout: 300_000 }, async t => {
  assert.equal(BigInt(await raw('eth_chainId', [])), 1n, 'the fork must be of Ethereum mainnet');
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  t.after(() => testnet.destroy());
  const service = await serviceTestServer(t);
  const echo = await echoServer();
  t.after(() => echo.close());
  const root = mkdtempSync(join(tmpdir(), 'tracvpn-anvil-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.TRACVPN_WALLET_PASSWORD = '';

  const exitKey = newPrivateKey();
  await fundEth(addressOf(exitKey), 10n ** 17n);
  const payout = '0x' + randomBytes(20).toString('hex');
  const rpc = new EthRpc({ own: ANVIL, publicUrls: [], chainId: 1n, minIntervalMs: 0 });
  const exitRail = new EthTapRail({ network: NET, rpc, wallet: { privateKey: exitKey }, pollMs: 100, confirmTimeoutMs: 30_000 });
  const kp = DHT.keyPair();
  const exitDht = testnet.createNode();
  const exit = new Exit({ dht: exitDht, keyPair: kp, rail: exitRail, operator: payout, prices: { day: '3', month: '20' }, network: NET, policy: service.policy(new OnlyPort(echo.port)), options: { shareLocalAddress: true } });
  await exit.start();
  t.after(async () => { await exit.close(); await exitDht.destroy(); });

  const home = join(root, 'laptop');
  setConfig('ethRpcUrl', ANVIL, home);
  setConfig('ethPublicRpcs', ANVIL, home);
  setConfig('limits.ethereumMaxPlanTap', '50', home);
  const app = new App({ home, makeDht: () => testnet.createNode(), clientOptions: { serviceCheck: service.options, relays: [] }, railOptions: { pollMs: 100, confirmTimeoutMs: 30_000 } });
  const me = await app.init();
  await fundEth(me.address, 10n ** 17n);
  await fundTap(me.address, units('100'));

  const day = await app.buy({ exitKey: kp.publicKey.toString('hex'), plan: 'day', confirmTotal: '3' });
  assert.equal(day.activated, true, JSON.stringify(day.activation));
  assert.equal(await tapOf(payout), units('3'));
  const session = new PlanSession({ app, planId: day.planId, port: 0, tickMs: 60_000 });
  t.after(() => session.stop());
  await session.start();
  const port = [...session.client.servers][0].address().port;
  const { socket, rep } = await socksConnect(port, '127.0.0.1', echo.port);
  assert.equal(rep, 0);
  const got = new Promise(r => socket.once('data', d => r(d.toString())));
  socket.write('hello via the real escrow');
  assert.equal(await got, 'hello via the real escrow');
  socket.destroy();
  await session.stop();

  const month = await app.buy({ exitKey: kp.publicKey.toString('hex'), plan: 'month', confirmTotal: '20' });
  assert.equal(month.activated, true);
  assert.equal(month.complete, true, 'four locks in the real contract');
  assert.equal(await tapOf(payout), units('8'), 'only part 1 claimed');
  const detail = (await app.plans({ ids: [month.planId] })).plans[0].detail;
  assert.deepEqual(detail.map(d => d.chain), ['CLAIMED', 'PENDING', 'PENDING', 'PENDING']);
  // (Part 2 starts 54,000 blocks later; that timing is covered on the simulated chain in eth.test.mjs.)

  // The exit runs out of ETH: it does not activate, and the TAP comes back after the claim window (20 epochs).
  await fundEth(addressOf(exitKey), 0n);
  const stuck = await app.buy({ exitKey: kp.publicKey.toString('hex'), plan: 'day', confirmTotal: '3' });
  assert.equal(stuck.activated, false);
  assert.equal(stuck.activation.code, 'not_ready');
  await raw('anvil_mine', [quantity(21n * BLOCKS_PER_EPOCH)]);
  const rq = await app.refundQuote(stuck.planId);
  assert.equal(rq.refund, '3');
  const before = await tapOf(me.address);
  await app.refund({ target: stuck.planId, confirmTotal: '3' });
  assert.equal(await tapOf(me.address) - before, units('3'));
  assert.equal((await app.plans({ ids: [stuck.planId] })).plans[0].detail[0].state, 'refunded');
});
