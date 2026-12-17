// TAP on Ethereum: plan payments through the TapEthHTLC escrow contract (the one CrossDEX uses). Same job as the
// native Trac rail (rails/htlc.mjs), same interface where it can be:
//
//   lock     createSwap(TAP, amount, claimant = the exit operator, refundAddress = you, sha256 hash lock,
//            refundBlock = refund epoch x 15, counterpartyHash = sha256(the lock's plan metadata))
//   claim    claim(id, secret): anyone may send it; the TAP always goes to the claimant. Only before refundBlock.
//   refund   refund(id): anyone may send it; the TAP always goes back to refundAddress. Only from refundBlock on.
//
// The contract stores no plan metadata, only its hash, so the client sends the metadata (md) to the exit, which
// checks it against counterpartyHash. A lock ID is keccak(chain, contract, maker, nonce) and is known only once the
// transaction is mined, so purchases are journaled under the signed transaction's hash before it is sent.
//
// Gas is paid in ETH by whoever sends a transaction: the buyer for approve/lock/refund, the exit for its claims.
// Transactions are signed here; the RPC only relays them. The token and contract addresses are pinned in
// networks.mjs, never taken from an RPC or a quote.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  encodeCall, words, wordToBigInt, wordToAddress, wordToBool, quantity, toBigInt, signTransaction, normalizeAddress,
  addressOf, keccak256, toHex,
} from '../eth/core.mjs';
import { RpcError } from '../eth/rpc.mjs';
import { BLOCKS_PER_EPOCH } from '../networks.mjs';

const FN = Object.freeze({
  createSwap: 'createSwap(address,uint256,address,address,bytes32,uint256,bytes32)',
  claim: 'claim(bytes32,bytes)',
  refund: 'refund(bytes32)',
  getSwap: 'getSwap(bytes32)',
  approve: 'approve(address,uint256)',
  allowance: 'allowance(address,address)',
  balanceOf: 'balanceOf(address)',
  transfer: 'transfer(address,uint256)',
});
export const SWAP_CREATED_TOPIC = toHex(keccak256(Buffer.from('SwapCreated(bytes32,address,address,address,address,uint256,bytes32,uint256,bytes32)')));

// Gas limits for quotes (before an estimate is possible) and fallbacks, from the mainnet contract with headroom.
export const GAS = Object.freeze({ approve: 70_000n, createSwap: 320_000n, claim: 120_000n, refund: 100_000n, transfer: 70_000n });
const MIN_TIP = 50_000_000n; // 0.05 gwei: public RPCs suggest ~0; a small floor keeps transactions moving
const HEX32 = /^[0-9a-f]{64}$/;

const sha256 = bytes => createHash('sha256').update(bytes).digest();

// One transaction at a time per sending address in this process, so nonces never collide.
const sendQueues = new Map();
function serialized(address, fn) {
  const prev = sendQueues.get(address) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  sendQueues.set(address, run);
  return run.finally(() => { if (sendQueues.get(address) === run) sendQueues.delete(address); });
}

export class EthTapRail {
  /**
   * network: an EVM record from networks.mjs. rpc: an EthRpc for that chain. wallet: { privateKey } (32-byte Buffer)
   * to send transactions, or null to read only. maxGasWei: refuse any single transaction whose worst-case fee is above
   * this (null = no cap).
   */
  constructor({ network, rpc, wallet = null, confirmTimeoutMs = 600_000, pollMs = 4000, maxGasWei = null, log = () => {} }) {
    if (network?.kind !== 'evm') throw new Error('EthTapRail needs an Ethereum network.');
    this.kind = 'evm';
    this.network = network;
    this.rpc = rpc;
    this.privateKey = wallet?.privateKey ?? null;
    this.address = this.privateKey ? addressOf(this.privateKey) : null;
    this.token = network.token.address;
    this.htlc = network.htlc;
    this.confirmTimeoutMs = confirmTimeoutMs;
    this.pollMs = pollMs;
    this.maxGasWei = maxGasWei;
    this.log = log;
  }

  // ---- reads ----

  async block() { return toBigInt(await this.rpc.call('eth_blockNumber', [])); }

  /** The chain epoch: Ethereum block number / 15 (15 blocks = 180 s, the length of an MSB epoch). */
  async currentEpoch() { return (await this.block()) / BLOCKS_PER_EPOCH; }

  /** Locks pay no network fee in the plan token on Ethereum; gas is paid in ETH (see gasQuote). */
  async networkFee() { return 0n; }

  async #ethCall(to, data, block = 'latest') {
    const out = await this.rpc.call('eth_call', [{ to, data }, block]);
    if (typeof out !== 'string') throw new Error('The Ethereum RPC returned an unreadable call result.');
    return out;
  }

  /** TAP balance in base units (18 decimals). */
  async balance(address = this.address) {
    const out = words(await this.#ethCall(this.token, encodeCall(FN.balanceOf, [['address', address]])));
    if (out.length !== 1) throw new Error('The TAP token returned an unreadable balance.');
    return wordToBigInt(out[0]);
  }

  /** ETH balance in wei (pays gas). */
  async gasBalance(address = this.address) {
    return toBigInt(await this.rpc.call('eth_getBalance', [normalizeAddress(address), 'latest']));
  }

  async allowance(owner = this.address) {
    const out = words(await this.#ethCall(this.token, encodeCall(FN.allowance, [['address', owner], ['address', this.htlc]])));
    return wordToBigInt(out[0]);
  }

  /**
   * The escrow, normalized to the shape the Trac rail returns, or null when there is none. `md` (hex of the plan
   * metadata the client sent) is returned as `metadata` only when it matches the lock's counterpartyHash.
   */
  async get(lockId, { md = null, block = 'latest' } = {}) {
    if (!HEX32.test(String(lockId))) throw new Error('Invalid lock ID.');
    const w = words(await this.#ethCall(this.htlc, encodeCall(FN.getSwap, [['bytes32', '0x' + lockId]]), block));
    if (w.length !== 13) throw new Error('The escrow contract returned an unreadable swap.');
    const maker = wordToAddress(w[0]);
    if (maker === '0x' + '0'.repeat(40)) return null;
    const claimed = wordToBool(w[10]), refunded = wordToBool(w[11]);
    const feeAmount = wordToBigInt(w[6]), poolFee = wordToBigInt(w[7]);
    const refundBlock = wordToBigInt(w[9]);
    const counterpartyHash = w[12].toString('hex');
    let metadata = null;
    if (typeof md === 'string' && /^([0-9a-f]{2}){1,1024}$/.test(md) && sha256(Buffer.from(md, 'hex')).toString('hex') === counterpartyHash) metadata = md;
    return {
      id: lockId, status: claimed ? 'CLAIMED' : refunded ? 'REFUNDED' : 'PENDING',
      lockerAddress: maker, token: wordToAddress(w[1]), claimRecipientAddress: wordToAddress(w[2]), refundRecipientAddress: wordToAddress(w[3]),
      amount: wordToBigInt(w[4]).toString(), additionalFeeAmount: (feeAmount + poolFee).toString(),
      additionalFeeRecipientAddress: feeAmount > 0n ? wordToAddress(w[5]) : null,
      hashLock: w[8].toString('hex'), refundBlock: refundBlock.toString(), refundEpoch: (refundBlock / BLOCKS_PER_EPOCH).toString(),
      counterpartyHash, metadata,
    };
  }

  // ---- fees ----

  /** Current fee terms: { base, tip, maxFee } in wei per gas. maxFee leaves room for the base fee to double. */
  async fees() {
    const hist = await this.rpc.call('eth_feeHistory', ['0x5', 'latest', [50]]);
    const bases = Array.isArray(hist?.baseFeePerGas) ? hist.baseFeePerGas.map(toBigInt) : [];
    if (!bases.length) throw new Error('The Ethereum RPC returned no fee history.');
    const base = bases[bases.length - 1]; // the next block's base fee
    const rewards = (hist.reward ?? []).map(r => { try { return toBigInt(r[0]); } catch { return 0n; } }).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let tip = rewards.length ? rewards[Math.floor(rewards.length / 2)] : 0n;
    try { const t = toBigInt(await this.rpc.call('eth_maxPriorityFeePerGas', [])); if (t > tip) tip = t; } catch (err) { if (err instanceof RpcError) throw err; }
    if (tip < MIN_TIP) tip = MIN_TIP;
    return { base, tip, maxFee: base * 2n + tip };
  }

  /** Gas for a set of transactions, in wei: { gas, estimate (at today's fees), max (worst case the wallet must hold) }. */
  async gasQuote({ approve = 0, locks = 0, claims = 0, refunds = 0, transfers = 0 } = {}) {
    const gas = GAS.approve * BigInt(approve) + GAS.createSwap * BigInt(locks) + GAS.claim * BigInt(claims) + GAS.refund * BigInt(refunds) + GAS.transfer * BigInt(transfers);
    const f = await this.fees();
    // Real use is ~70% of these limits; the estimate says so, the max is what the wallet must be able to cover.
    return { gas, estimate: (gas * 7n / 10n) * (f.base + f.tip), max: gas * f.maxFee, fees: f };
  }

  // ---- transactions ----

  #needWallet() { if (!this.privateKey) throw new Error('This rail has no Ethereum wallet: it can read but not send.'); }

  /**
   * Sign and send one transaction; wait until it is mined. hooks.onPrepared({ tx, raw, nonce }) runs after signing and
   * before sending (persist it first); hooks.onBroadcast(tx) after the RPC accepted it. Resolves the receipt; throws
   * if it reverted.
   */
  async send({ to, data, fallbackGas, label }, hooks = {}) {
    this.#needWallet();
    return serialized(this.address, async () => {
      const [nonceHex, f] = await Promise.all([this.rpc.call('eth_getTransactionCount', [this.address, 'pending']), this.fees()]);
      // eth_estimateGas doubles as a dry run: a call that would revert is refused here and never sent.
      let gas;
      try {
        gas = toBigInt(await this.rpc.call('eth_estimateGas', [{ from: this.address, to, data }]));
        // Never below the limit measured on the mainnet contract: a public RPC once estimated 22,368 gas for a claim that
        // needs ~93,000, and the claim ran out of gas. Only the gas used is paid, so a higher limit costs nothing.
        gas = gas * 5n / 4n + 10_000n;
        if (fallbackGas && gas < fallbackGas) gas = fallbackGas;
      } catch (err) {
        if (err instanceof RpcError) throw new Error(`${label} would fail on chain: ${revertText(err)}`);
        gas = fallbackGas;
      }
      if (this.maxGasWei !== null && gas * f.maxFee > this.maxGasWei) {
        throw new Error(`${label}: the network fee could reach ${formatEth(gas * f.maxFee)} ETH, above your cap of ${formatEth(this.maxGasWei)} ETH. Try again when Ethereum is less busy, or raise the cap.`);
      }
      const tx = { chainId: this.network.chainId, nonce: toBigInt(nonceHex), maxPriorityFeePerGas: f.tip, maxFeePerGas: f.maxFee, gas, to, value: 0n, data };
      const signed = signTransaction(tx, this.privateKey);
      await hooks.onPrepared?.({ tx: signed.hash, raw: signed.raw, nonce: tx.nonce.toString() });
      await this.broadcast(signed.raw, signed.hash);
      await hooks.onBroadcast?.(signed.hash);
      const receipt = await this.waitReceipt(signed.hash, label);
      if (receipt.status !== '0x1') throw Object.assign(new Error(`${label} failed on chain (transaction ${signed.hash}). Only the network fee was spent.`), { code: 'reverted', tx: signed.hash });
      return { tx: signed.hash, receipt };
    });
  }

  /** Send signed bytes. "Already known" and a nonce that is already used by this very transaction count as sent. */
  async broadcast(raw, hash) {
    try {
      await this.rpc.call('eth_sendRawTransaction', [raw]);
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      if (/already known|known transaction|already imported/i.test(err.message)) return;
      if (/nonce too low/i.test(err.message) && hash && await this.rpc.call('eth_getTransactionReceipt', [hash]).catch(() => null)) return;
      throw new Error(`Ethereum refused the transaction: ${err.message.slice(0, 160)}`);
    }
  }

  async waitReceipt(hash, label = 'The transaction') {
    const until = Date.now() + this.confirmTimeoutMs;
    while (Date.now() < until) {
      const receipt = await this.rpc.call('eth_getTransactionReceipt', [hash]).catch(err => { if (err instanceof RpcError) throw err; return null; });
      if (receipt && receipt.blockNumber) return receipt;
      await delay(this.pollMs);
    }
    throw Object.assign(new Error(`Timed out waiting for ${label.toLowerCase()} to be mined (transaction ${hash}).`), { code: 'timeout', tx: hash });
  }

  /**
   * Where a sent transaction stands: { state: 'mined' | 'reverted' | 'pending' | 'dropped' | 'unknown', receipt? }.
   * 'dropped' means it can never be mined: this address already used its nonce for something else.
   */
  async txState(hash, { nonce = null, from = this.address } = {}) {
    const receipt = await this.rpc.call('eth_getTransactionReceipt', [hash]);
    if (receipt?.blockNumber) return { state: receipt.status === '0x1' ? 'mined' : 'reverted', receipt };
    const tx = await this.rpc.call('eth_getTransactionByHash', [hash]).catch(err => { if (err instanceof RpcError) throw err; return null; });
    if (tx) return { state: 'pending' };
    if (nonce !== null && from) {
      const latest = toBigInt(await this.rpc.call('eth_getTransactionCount', [from, 'latest']));
      if (latest > BigInt(nonce)) return { state: 'dropped' };
    }
    return { state: 'unknown' };
  }

  /** The lock ID a mined createSwap receipt created (from its SwapCreated log), or null. */
  lockIdFromReceipt(receipt) {
    for (const log of receipt?.logs ?? []) {
      if (String(log.address).toLowerCase() !== this.htlc) continue;
      if (String(log.topics?.[0]).toLowerCase() !== SWAP_CREATED_TOPIC) continue;
      const id = String(log.topics?.[1] ?? '').toLowerCase();
      if (/^0x[0-9a-f]{64}$/.test(id)) return id.slice(2);
    }
    return null;
  }

  /** Approve the escrow contract to take `total` TAP, unless it may already. Returns { approved, tx? }. */
  async approveIfNeeded(total, hooks = {}) {
    this.#needWallet();
    if (await this.allowance() >= total) return { approved: false };
    const { tx } = await this.send({ to: this.token, data: encodeCall(FN.approve, [['address', this.htlc], ['uint256', total]]), fallbackGas: GAS.approve, label: 'Allowing the escrow to take TAP' }, hooks);
    return { approved: true, tx };
  }

  /**
   * Lock one tranche. lock: { amount, claimAddress, hashLock, refundEpoch, metadata } (amount in base units, metadata
   * the plan record bytes). Needs an allowance (approveIfNeeded). Resolves { lockId, tx }.
   */
  async lock({ amount, fee = 0n, claimAddress, hashLock, refundEpoch, metadata }, hooks = {}) {
    this.#needWallet();
    if (typeof amount !== 'bigint' || amount <= 0n) throw new Error('amount must be a positive BigInt of base units.');
    if (fee !== 0n) throw new Error('Plans on Ethereum carry no platform fee.');
    if (!HEX32.test(String(hashLock))) throw new Error('hashLock must be 32 bytes of hex.');
    if (!metadata?.length) throw new Error('A lock needs its plan metadata.');
    const data = encodeCall(FN.createSwap, [
      ['address', this.token], ['uint256', amount], ['address', normalizeAddress(claimAddress)], ['address', this.address],
      ['bytes32', '0x' + hashLock], ['uint256', BigInt(refundEpoch) * BLOCKS_PER_EPOCH], ['bytes32', sha256(Buffer.from(metadata))],
    ]);
    const { tx, receipt } = await this.send({ to: this.htlc, data, fallbackGas: GAS.createSwap, label: 'Locking TAP in escrow' }, hooks);
    const lockId = this.lockIdFromReceipt(receipt);
    if (!lockId) throw Object.assign(new Error(`The lock was mined but its escrow ID could not be read (transaction ${tx}).`), { code: 'no_lock_id', tx });
    return { lockId, tx };
  }

  /** Claim a lock with its secret (hex). The TAP goes to the lock's claimant, whoever sends this. */
  async claim({ lockId, preimage }) {
    if (!HEX32.test(String(lockId)) || !HEX32.test(String(preimage))) throw new Error('Bad lock ID or secret.');
    const { tx } = await this.send({ to: this.htlc, data: encodeCall(FN.claim, [['bytes32', '0x' + lockId], ['bytes', Buffer.from(preimage, 'hex')]]), fallbackGas: GAS.claim, label: 'Claiming the lock' });
    return { tx };
  }

  /** Refund a lock past its refund block. The TAP goes back to the lock's refund address, whoever sends this. */
  async refund({ lockId }) {
    if (!HEX32.test(String(lockId))) throw new Error('Invalid lock ID.');
    const { tx } = await this.send({ to: this.htlc, data: encodeCall(FN.refund, [['bytes32', '0x' + lockId]]), fallbackGas: GAS.refund, label: 'Refunding the lock' });
    return { tx };
  }

  /** Send TAP (tips). */
  async transfer({ to, amount }, hooks = {}) {
    if (typeof amount !== 'bigint' || amount <= 0n) throw new Error('amount must be a positive BigInt of base units.');
    const { tx } = await this.send({ to: this.token, data: encodeCall(FN.transfer, [['address', normalizeAddress(to)], ['uint256', amount]]), fallbackGas: GAS.transfer, label: 'Sending TAP' }, hooks);
    return { tx };
  }
}

/** ETH amount text for wei (up to 6 decimals, trailing zeros trimmed). */
export function formatEth(wei) {
  const s = (wei / 10n ** 12n).toString().padStart(7, '0'); // micro-ETH
  const text = `${s.slice(0, -6) || '0'}.${s.slice(-6)}`.replace(/0+$/, '').replace(/\.$/, '');
  return text === '0' && wei > 0n ? '0.000001' : text;
}

// Readable reason for a refused dry run, from the contract's custom errors (selector = first 4 bytes of keccak(name())).
const ERRORS = Object.fromEntries(Object.entries({
  InvalidAmount: 'invalid amount', InvalidAddress: 'invalid address', InvalidFee: 'invalid fee', InvalidHashlock: 'invalid hash lock',
  InvalidCounterpartyHash: 'invalid metadata hash', InvalidTimelock: 'the refund block is not in the future', InvalidNativeValue: 'ETH sent with a token lock',
  InvalidToken: 'invalid token', SwapExists: 'the escrow already exists', SwapMissing: 'no such escrow', AlreadyClosed: 'the escrow is already closed',
  TimelockExpired: 'the claim deadline has passed', TimelockNotExpired: 'the refund time has not come yet', BadPreimage: 'wrong secret',
  TransferFailed: 'the token transfer failed', Reentrancy: 'reentrancy',
}).map(([name, text]) => [toHex(keccak256(Buffer.from(`${name}()`)).subarray(0, 4)), text]));
function revertText(err) {
  const sel = typeof err.data === 'string' ? err.data.slice(0, 10).toLowerCase() : null;
  return (sel && ERRORS[sel]) || err.message.replace(/^execution reverted:?\s*/i, '').slice(0, 120) || 'reverted';
}
