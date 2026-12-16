import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { HtlcRail, tracConfig } from '../src/rails/htlc.mjs';
import { units } from '../src/units.mjs';
import { buildPlanLocks, verifyLock, secretMatches, acceptQuote } from '../src/subscription.mjs';
import { signQuote } from '../src/quote.mjs';
import { PLANS } from '../src/plans.mjs';
import { FEE_RECIPIENTS } from '../src/fee.mjs';
import DHT from 'hyperdht';
import { mockMsb, newWallet, NETWORK_FEE } from './mock-msb.mjs';

const dev = () => randomBytes(32).toString('hex');

test('networks: testnet signs as testtrac (919), mainnet only when chosen', () => {
  assert.equal(tracConfig().addressPrefix, 'testtrac');
  assert.equal(tracConfig().networkId, 919);
  assert.equal(tracConfig('mainnet').addressPrefix, 'trac');
  assert.equal(tracConfig('mainnet').networkId, 918);
  assert.throws(() => tracConfig('devnet'), /testnet" or "mainnet/);
});

const signedFor = (operator, plan, price, exitKp, exp = '1010') => {
  const pl = PLANS[plan];
  const terms = { net: 'testtrac', ca: operator, plan, price: units(price).toString(), bps: 500, fr: FEE_RECIPIENTS.testtrac, n: pl.tranches, p: pl.epochs / pl.tranches, exp };
  return acceptQuote({ ...terms, sig: signQuote(terms, exitKp.secretKey) }, { plan, client: 'testtrac1x' });
};

test('end to end: a month is 4 locks; the exit claims part 1 only, and the money lands exactly', async () => {
  const client = await newWallet();
  const operator = await newWallet();
  const exitKp = DHT.keyPair();
  const msb = mockMsb({ epoch: 1000n, balances: { [client.address]: units('30').toString() } });
  const opts = { rpcUrl: 'http://127.0.0.1:1', fetchImpl: msb.fetchImpl, pollMs: 1 };
  const clientRail = new HtlcRail({ ...opts, wallet: client });
  const exitRail = new HtlcRail({ ...opts, wallet: operator });

  const devices = [dev(), dev()];
  const built = buildPlanLocks({ quote: signedFor(operator.address, 'month', '20', exitKp), client: client.address, devices, currentEpoch: await clientRail.currentEpoch() });
  const ids = [];
  for (const t of built.tranches) {
    let prepared = null, sent = null;
    const { lockId } = await clientRail.lock(t.lock, { onPrepared: id => { prepared = id; }, onBroadcast: id => { sent = id; } });
    assert.equal(prepared, lockId);
    assert.equal(sent, lockId);
    ids.push(lockId);
  }
  assert.equal(new Set(ids).size, 4);
  const posted = msb.state.posted[0].payload;
  assert.equal(posted.type, 17);
  assert.equal(posted.hlo.ca, operator.address);
  assert.equal(posted.hlo.ra, client.address);
  assert.equal(posted.hlo.fr, FEE_RECIPIENTS.testtrac);
  assert.equal(BigInt('0x' + posted.hlo.am), units('5'));
  assert.equal(BigInt('0x' + posted.hlo.fa), units('0.25'));
  assert.equal(BigInt('0x' + posted.hlo.re), 1020n);
  assert.equal(BigInt('0x' + msb.state.posted[3].payload.hlo.re), 1000n + 3n * 3600n + 480n);
  // Four locks: price + fee + four network fees.
  assert.equal(msb.bal(client.address), units('30') - units('21.12'));

  msb.state.epoch = 1001n;
  const escrow = await exitRail.get(ids[0]);
  const check = verifyLock(escrow, { mode: 'activate', quoteKeys: [exitKp.publicKey], currentEpoch: await exitRail.currentEpoch() });
  assert.deepEqual(check.problems, []);
  assert.ok(secretMatches(escrow, built.tranches[0].secret));
  await exitRail.claim({ lockId: ids[0], preimage: built.tranches[0].secret });
  assert.equal(msb.bal(operator.address), units('5'));
  assert.equal(msb.bal(FEE_RECIPIENTS.testtrac), units('0.25'));
  // Parts 2-4 stay the client's until their secrets are handed over; part 2 cannot be claimed without its secret.
  await assert.rejects(exitRail.claim({ lockId: ids[1], preimage: built.tranches[0].secret }), /HTTP 400/);
  const admit = now => verifyLock(msb.state.escrows.get(ids[0]), { mode: 'admit', quoteKeys: [exitKp.publicKey], currentEpoch: now });
  assert.ok(admit(4602n).ok);
  assert.ok(!admit(4603n).ok);
});

test('parts never activated are refunded in full (minus only their lock fees)', async () => {
  const client = await newWallet();
  const operator = await newWallet();
  const msb = mockMsb({ epoch: 1000n, balances: { [client.address]: units('25').toString() } });
  const rail = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet: client, fetchImpl: msb.fetchImpl, pollMs: 1, confirmTimeoutMs: 50 });
  const built = buildPlanLocks({ quote: signedFor(operator.address, 'day', '1.5', DHT.keyPair()), client: client.address, devices: [dev()], currentEpoch: 1000n });
  const { lockId } = await rail.lock(built.tranches[0].lock);
  assert.equal(msb.bal(client.address), units('25') - units('1.605'));
  await assert.rejects(rail.refund({ lockId }), /Trac RPC \/v1\/htlc failed \(HTTP 400\)/); // before re = 1020
  msb.state.epoch = 1020n;
  await rail.refund({ lockId });
  assert.equal(msb.bal(client.address), units('25') - NETWORK_FEE);
  assert.equal(msb.bal(operator.address), 0n);
  const escrow = await rail.get(lockId);
  assert.match(verifyLock(escrow, { mode: 'activate', quoteKeys: [], currentEpoch: 1020n }).problems[0], /REFUNDED/);
});

test('rail tells a pre-0.3 RPC (no HTLC routes) from a missing escrow', async () => {
  const wallet = await newWallet();
  const old = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet, fetchImpl: mockMsb({ htlc: false }).fetchImpl });
  await assert.rejects(old.get('ab'.repeat(32)), /does not support native HTLC escrow/);
  await assert.rejects(old.currentEpoch(), /does not support native HTLC escrow/);
  assert.equal(await old.networkFee(), NETWORK_FEE);
  const fresh = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet, fetchImpl: mockMsb().fetchImpl });
  assert.equal(await fresh.get('ab'.repeat(32)), null);
  await assert.rejects(fresh.get('nothex'), /Invalid lock ID/);
});

test('rail refuses unsafe RPC URLs and bad amounts', async () => {
  const wallet = await newWallet();
  assert.throws(() => new HtlcRail({ rpcUrl: 'http://example.com', wallet }), /https, or http on localhost/);
  const rail = new HtlcRail({ rpcUrl: 'https://rpc.example', wallet, fetchImpl: mockMsb().fetchImpl });
  await assert.rejects(rail.lock({ amount: 1.5, claimAddress: wallet.address, hashLock: '00'.repeat(32), refundEpoch: 5n }), /positive BigInt/);
  await assert.rejects(rail.lock({ amount: 1n, fee: 1n, claimAddress: wallet.address, hashLock: '00'.repeat(32), refundEpoch: 5n }), /fee needs a fee recipient/);
  await assert.rejects(rail.lock({ amount: 1n, claimAddress: 'testtrac1notanaddress', hashLock: '00'.repeat(32), refundEpoch: 5n }), /claim address is not a valid/);
  await assert.rejects(rail.lock({ amount: 1n, claimAddress: FEE_RECIPIENTS.trac, hashLock: '00'.repeat(32), refundEpoch: 5n }), /claim address is not a valid/); // mainnet address on testnet
  await assert.rejects(rail.lock({ amount: 1n, fee: 1n, feeRecipient: 'testtrac1bad', claimAddress: wallet.address, hashLock: '00'.repeat(32), refundEpoch: 5n }), /fee recipient is not a valid/);
});
