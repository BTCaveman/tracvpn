import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { HtlcRail, tracConfig } from '../src/rails/htlc.mjs';
import { units } from '../src/units.mjs';
import { buildPlanLock, verifyLock, secretMatches } from '../src/subscription.mjs';
import { mockMsb, newWallet, NETWORK_FEE } from './mock-msb.mjs';

const dev = () => randomBytes(32).toString('hex');
const prices = { day: '1.5', month: '20' };

test('networks: testnet signs as testtrac (919), mainnet only when chosen', () => {
  assert.equal(tracConfig().addressPrefix, 'testtrac');
  assert.equal(tracConfig().networkId, 919);
  assert.equal(tracConfig('mainnet').addressPrefix, 'trac');
  assert.equal(tracConfig('mainnet').networkId, 918);
  assert.throws(() => tracConfig('devnet'), /testnet" or "mainnet/);
});

test('end to end: client buys a day pass, exit verifies, claims, and the money lands exactly', async () => {
  const client = await newWallet();
  const operator = await newWallet();
  const platform = await newWallet();
  const recipients = { testtrac: platform.address, trac: null };
  const msb = mockMsb({ epoch: 1000n, balances: { [client.address]: units('10').toString() } });
  const opts = { rpcUrl: 'http://127.0.0.1:1', fetchImpl: msb.fetchImpl, pollMs: 1 };
  const clientRail = new HtlcRail({ ...opts, wallet: client });
  const exitRail = new HtlcRail({ ...opts, wallet: operator });

  // Client: quote the live epoch, build and lock. The lock ID is known (and could be saved) before broadcast.
  const devices = [dev(), dev()];
  const built = buildPlanLock({ plan: 'day', price: prices.day, operator: operator.address, client: client.address, devices, currentEpoch: await clientRail.currentEpoch(), recipients });
  let prepared = null;
  const { lockId } = await clientRail.lock(built.lock, { onPrepared: id => { prepared = id; } });
  assert.equal(prepared, lockId);

  const posted = msb.state.posted[0].payload;
  assert.equal(posted.type, 17);
  assert.equal(posted.hlo.ca, operator.address);
  assert.equal(posted.hlo.ra, client.address);
  assert.equal(posted.hlo.fr, platform.address);
  assert.equal(BigInt('0x' + posted.hlo.am), units('1.5'));
  assert.equal(BigInt('0x' + posted.hlo.fa), units('0.075'));
  assert.equal(BigInt('0x' + posted.hlo.re), 1020n);
  // Lock debits price + fee + the single network fee.
  assert.equal(msb.bal(client.address), units('10') - units('1.605'));

  // Exit: read the escrow, verify it, check the secret the client hands over, claim.
  msb.state.epoch = 1001n;
  const escrow = await exitRail.get(lockId);
  const check = verifyLock(escrow, { mode: 'activate', operator: operator.address, prices, currentEpoch: await exitRail.currentEpoch(), recipients });
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.devices, [...devices].sort());
  assert.ok(secretMatches(escrow, built.secret));
  await exitRail.claim({ lockId, preimage: built.secret });

  // Claim is free: operator gets exactly the price, platform exactly the fee.
  assert.equal(msb.bal(operator.address), units('1.5'));
  assert.equal(msb.bal(platform.address), units('0.075'));
  assert.equal(msb.bal(client.address), units('8.395'));

  // Any exit of this operator can now admit the devices until the cutoff.
  const claimed = await exitRail.get(lockId);
  assert.equal(claimed.status, 'CLAIMED');
  const admit = now => verifyLock(claimed, { mode: 'admit', operator: operator.address, prices, currentEpoch: now, recipients });
  assert.ok(admit(1482n).ok);
  assert.ok(!admit(1483n).ok);
});

test('a lock the operator never activates is refunded in full (minus only the lock fee) after the claim window', async () => {
  const client = await newWallet();
  const operator = await newWallet();
  const platform = await newWallet();
  const recipients = { testtrac: platform.address };
  const msb = mockMsb({ epoch: 50n, balances: { [client.address]: units('25').toString() } });
  const rail = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet: client, fetchImpl: msb.fetchImpl, pollMs: 1, confirmTimeoutMs: 50 });
  const built = buildPlanLock({ plan: 'month', price: prices.month, operator: operator.address, client: client.address, devices: [dev()], currentEpoch: 50n, recipients });
  const { lockId } = await rail.lock(built.lock);
  assert.equal(msb.bal(client.address), units('25') - units('21.03'));
  await assert.rejects(rail.refund({ lockId }), /Trac RPC \/v1\/htlc failed \(HTTP 400\)/); // before re = 70
  msb.state.epoch = 70n;
  await rail.refund({ lockId });
  assert.equal(msb.bal(client.address), units('25') - NETWORK_FEE);
  assert.equal(msb.bal(operator.address), 0n);
  // Too late to claim now, and the exit would not try: verifyLock says the escrow is REFUNDED.
  const escrow = await rail.get(lockId);
  assert.match(verifyLock(escrow, { mode: 'activate', operator: operator.address, prices, currentEpoch: 70n, recipients }).problems[0], /REFUNDED/);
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
});
