// Native Trac HTLC rail over a Trac Network (MSB 0.3) HTTP RPC endpoint. Adapted from Gib Job's rail.
// The wallet signs locally; the RPC node only relays signed operations.
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { uint64ToBuffer } from 'trac-msb/src/utils/buffer.js';
import { normalizeDecodedPayloadForJson } from 'trac-msb/src/utils/normalizers.js';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeRpcUrl, rpcFetch, rpcErrorReason } from '../rpc.mjs';
import { parseUnits } from '../units.mjs';
import { isAddress } from '../fee.mjs';

export const NETWORKS = Object.freeze({ testnet: ENV.TESTNET1, mainnet: ENV.MAINNET });

/** Trac signing config (address prefix, network ID) for "testnet" or "mainnet". */
export function tracConfig(network = 'testnet') {
  if (!Object.hasOwn(NETWORKS, network)) throw new Error(`network must be "testnet" or "mainnet" (got "${network}").`);
  return createConfig(NETWORKS[network]);
}

export class HtlcRail {
  constructor({ rpcUrl, wallet, config = tracConfig(), confirmTimeoutMs = 180_000, requestTimeoutMs = 20_000, pollMs = 2000, fetchImpl = fetch }) {
    this.rpcUrl = normalizeRpcUrl(rpcUrl); // https anywhere, or http on localhost
    this.wallet = wallet;
    this.address = wallet?.address ?? null;
    this.config = config;
    this.confirmTimeoutMs = confirmTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.pollMs = pollMs;
    this.fetch = fetchImpl;
  }

  async #call(path, body) {
    const endpoint = path.split('/').slice(0, 3).join('/');
    let status, text;
    try {
      ({ status, text } = await rpcFetch(this.fetch, this.rpcUrl + path, {
        timeoutMs: this.requestTimeoutMs,
        ...(body !== undefined && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      }));
    } catch (error) {
      throw new Error(`Trac RPC ${endpoint} ${rpcErrorReason(error)}.`);
    }
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    // MSB 0.3 answers a missing escrow with "HTLC <id> not found."; a pre-0.3 node has no such route at all and
    // answers every unknown path with the router's generic "Not Found". Tell the two apart.
    if (status === 404 && json?.error === 'Not Found') throw new Error('This Trac RPC endpoint does not support native HTLC escrow (MSB 0.3). Use one that does.');
    if (status === 404 && body === undefined) return null;
    if (status < 200 || status >= 300) throw new Error(`Trac RPC ${endpoint} failed (HTTP ${status}).`);
    if (json === null) throw new Error(`Trac RPC ${endpoint} returned an unreadable response.`);
    return json;
  }

  #submit(path, payload) {
    return this.#call(path, { payload: Buffer.from(JSON.stringify(payload)).toString('base64') });
  }

  async #txv() {
    const { txv } = await this.#call('/v1/txv');
    return Buffer.from(txv, 'hex');
  }

  #factory() {
    if (!this.wallet) throw new Error('This rail has no wallet: it can read but not sign.');
    return applyStateMessageFactory(this.wallet, this.config);
  }

  async currentEpoch() {
    const result = await this.#call('/v1/current-epoch');
    const epoch = result?.current_epoch;
    if (epoch === null || epoch === undefined || !/^\d{1,19}$/.test(String(epoch))) throw new Error('The Trac network has no epoch yet.');
    return BigInt(epoch);
  }

  /** Current MSB network fee per operation, in base units. */
  async networkFee() {
    const fee = parseUnits((await this.#call('/v1/fee'))?.fee);
    if (fee === null) throw new Error('The Trac RPC returned an unreadable fee.');
    return fee;
  }

  /** Confirmed balance in base units. */
  async balance(address = this.address) {
    const result = await this.#call('/v1/balance/' + address + '?confirmed=true');
    return parseUnits(result?.balance ?? '0') ?? 0n;
  }

  /** The escrow as the RPC reports it (amounts as base-unit strings, metadata as hex), or null. */
  async get(lockId) {
    if (!/^[0-9a-f]{64}$/i.test(String(lockId))) throw new Error('Invalid lock ID.');
    const result = await this.#call('/v1/htlc/' + lockId.toLowerCase());
    return result?.htlc ?? null;
  }

  /**
   * Lock funds. Amounts are base-unit BigInts. `onPrepared(lockId)` runs after signing and before broadcasting, so
   * the caller can persist the lock ID (and its secret) first: a crash after broadcast can never lose the escrow.
   */
  async lock({ amount, fee = 0n, feeRecipient = null, claimAddress, hashLock, refundEpoch, metadata }, { onPrepared, onBroadcast } = {}) {
    if (typeof amount !== 'bigint' || amount <= 0n) throw new Error('amount must be a positive BigInt of base units.');
    if (typeof fee !== 'bigint' || fee < 0n) throw new Error('fee must be a non-negative BigInt of base units.');
    if (fee > 0n && !feeRecipient) throw new Error('A fee needs a fee recipient.');
    const prefix = this.config.addressPrefix;
    if (!isAddress(claimAddress, prefix)) throw new Error('The claim address is not a valid address on this network.');
    if (feeRecipient && !isAddress(feeRecipient, prefix)) throw new Error('The fee recipient is not a valid address on this network.');
    if (!/^[0-9a-f]{64}$/.test(String(hashLock))) throw new Error('hashLock must be 32 bytes of hex.');
    const lock = {
      amount: bigIntTo16ByteBuffer(amount), feeAmount: bigIntTo16ByteBuffer(fee),
      ...(fee > 0n && { feeRecipient }),
      claimAddress, refundAddress: this.address,
      hashLock: Buffer.from(hashLock, 'hex'), refundEpoch: uint64ToBuffer(BigInt(refundEpoch)),
      metadata: metadata ? Buffer.from(metadata) : undefined,
      signerSet: [this.wallet.publicKey], threshold: 1,
    };
    const payload = await this.#factory().buildPartialHtlcLockOperationMessage(this.address, await this.#txv(), lock, 'json');
    const lockId = payload.hlo.tx;
    await onPrepared?.(lockId);
    await this.#submit('/v1/htlc', payload);
    await onBroadcast?.(lockId);
    await this.#waitFor(lockId, escrow => escrow?.status === 'PENDING', 'the escrow lock');
    return { lockId };
  }

  async claim({ lockId, preimage }) {
    const raw = await this.#factory().buildPartialHtlcClaimOperationMessage(this.address, await this.#txv(), lockId, preimage);
    const payload = normalizeDecodedPayloadForJson(raw, this.config);
    await this.#submit(`/v1/htlc/${lockId}/claim`, payload);
    await this.#waitFor(lockId, escrow => escrow?.status === 'CLAIMED', 'the claim');
    return { tx: payload.hco.tx };
  }

  async refund({ lockId }) {
    const payload = await this.#factory().buildPartialHtlcRefundOperationMessage(this.address, await this.#txv(), lockId, 'json');
    await this.#submit(`/v1/htlc/${lockId}/refund`, payload);
    await this.#waitFor(lockId, escrow => escrow?.status === 'REFUNDED', 'the refund');
    return { tx: payload.hro.tx };
  }

  async #waitFor(lockId, done, label) {
    const until = Date.now() + this.confirmTimeoutMs;
    while (Date.now() < until) {
      const htlc = await this.get(lockId).catch(() => null);
      if (done(htlc)) return;
      await delay(this.pollMs);
    }
    throw new Error(`Timed out waiting for ${label} to confirm. Lock ID ${lockId}.`);
  }
}
