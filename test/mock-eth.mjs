// A simulated Ethereum chain behind a JSON-RPC fetch: real signed EIP-1559 transactions are decoded and their
// senders recovered, and the TAP token and the TapEthHTLC escrow are modelled with the contract's rules (createSwap,
// claim before refundBlock with the sha256 preimage, refund from refundBlock on, approve/transfer/transferFrom).
// Every mined transaction is one block. Tests can mine empty blocks, fund wallets and inject RPC failures.
// (The real contract is exercised by test/eth-anvil.test.mjs on a local mainnet fork, when anvil is installed.)
import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256, selector, toHex, fromHex, normalizeAddress, quantity } from '../src/eth/core.mjs';
import { SWAP_CREATED_TOPIC } from '../src/rails/eth.mjs';

const sel = sig => toHex(selector(sig));
const S = {
  approve: sel('approve(address,uint256)'), transfer: sel('transfer(address,uint256)'), balanceOf: sel('balanceOf(address)'),
  allowance: sel('allowance(address,address)'), createSwap: sel('createSwap(address,uint256,address,address,bytes32,uint256,bytes32)'),
  claim: sel('claim(bytes32,bytes)'), refund: sel('refund(bytes32)'), getSwap: sel('getSwap(bytes32)'),
};
const errorData = name => toHex(keccak256(Buffer.from(`${name}()`)).subarray(0, 4));
const ZERO = '0x' + '0'.repeat(40);

function rlpDecode(buf) {
  const item = (b, i) => {
    const p = b[i];
    if (p < 0x80) return [b.subarray(i, i + 1), i + 1];
    if (p < 0xb8) return [b.subarray(i + 1, i + 1 + p - 0x80), i + 1 + p - 0x80];
    if (p < 0xc0) { const ll = p - 0xb7; const len = Number(BigInt('0x' + b.subarray(i + 1, i + 1 + ll).toString('hex'))); return [b.subarray(i + 1 + ll, i + 1 + ll + len), i + 1 + ll + len]; }
    let len, start;
    if (p < 0xf8) { len = p - 0xc0; start = i + 1; } else { const ll = p - 0xf7; len = Number(BigInt('0x' + b.subarray(i + 1, i + 1 + ll).toString('hex'))); start = i + 1 + ll; }
    const out = [];
    let j = start;
    while (j < start + len) { const [x, k] = item(b, j); out.push(x); j = k; }
    return [out, start + len];
  };
  return item(buf, 0)[0];
}
const big = b => (b.length ? BigInt('0x' + b.toString('hex')) : 0n);
const word = (data, n) => data.subarray(4 + 32 * n, 4 + 32 * (n + 1));
const addrAt = (data, n) => '0x' + word(data, n).subarray(12).toString('hex');
const w = v => (typeof v === 'bigint' ? v.toString(16).padStart(64, '0') : v.replace(/^0x/, '').padStart(64, '0'));

export function mockEth({ network, startBlock = 26_000_000n, startTime = Math.floor(Date.now() / 1000), baseFee = 120_000_000n } = {}) {
  const chainId = network.chainId;
  const token = network.token.address;
  const htlc = network.htlc;
  const state = {
    block: startBlock, baseFee, eth: new Map(), tap: new Map(), allowance: new Map(), nonces: new Map(), swaps: new Map(), nextNonce: 0n,
    txs: new Map(), receipts: new Map(), hidden: new Map(), calls: [], requests: [], fail: [], dropNextSend: false, pending: false,
    logs: [], maxLogRange: null, blockTimes: new Map(),
  };
  const bal = (m, a) => m.get(a) ?? 0n;
  const creationLog = (id, swap) => ({
    address: htlc, blockNumber: quantity(swap.block), topics: [SWAP_CREATED_TOPIC, id, '0x' + w(swap.maker), '0x' + w(swap.token)],
    data: '0x' + [swap.claimant, swap.refundAddress, swap.amount, swap.hashlock, swap.refundBlock, swap.counterpartyHash].map(w).join(''),
  });

  // Execute a call against the modelled contracts. Returns { ok, out?, logs?, error? }.
  function execute(from, to, data, { write, block = state.block }) {
    const s = toHex(data.subarray(0, 4));
    if (to === token) {
      if (s === S.balanceOf) return { ok: true, out: '0x' + w(bal(state.tap, addrAt(data, 0))) };
      if (s === S.allowance) return { ok: true, out: '0x' + w(state.allowance.get(addrAt(data, 0) + addrAt(data, 1)) ?? 0n) };
      if (s === S.approve) { if (write) state.allowance.set(from + addrAt(data, 0), big(word(data, 1))); return { ok: true, out: '0x' + w(1n) }; }
      if (s === S.transfer) {
        const to2 = addrAt(data, 0), amount = big(word(data, 1));
        if (bal(state.tap, from) < amount) return { ok: false, error: 'execution reverted: ERC20: transfer amount exceeds balance' };
        if (write) { state.tap.set(from, bal(state.tap, from) - amount); state.tap.set(to2, bal(state.tap, to2) + amount); }
        return { ok: true, out: '0x' + w(1n) };
      }
    }
    if (to === htlc) {
      if (s === S.getSwap) {
        const sw = state.swaps.get(toHex(word(data, 0)));
        if (!sw || sw.block > block) return { ok: true, out: '0x' + '0'.repeat(64 * 13) };
        const claimed = sw.claimed && sw.claimedAt <= block;
        const refunded = sw.refunded && sw.refundedAt <= block;
        return { ok: true, out: '0x' + [sw.maker, sw.token, sw.claimant, sw.refundAddress, sw.amount, ZERO, 0n, 0n, sw.hashlock, sw.refundBlock, claimed ? 1n : 0n, refunded ? 1n : 0n, sw.counterpartyHash].map(w).join('') };
      }
      const revert = name => ({ ok: false, error: 'execution reverted', data: errorData(name) });
      const nextBlock = state.block + 1n;
      if (s === S.createSwap) {
        const tok = addrAt(data, 0), amount = big(word(data, 1)), claimant = addrAt(data, 2), refundAddress = addrAt(data, 3);
        const hashlock = toHex(word(data, 4)), refundBlock = big(word(data, 5)), counterpartyHash = toHex(word(data, 6));
        if (amount === 0n) return revert('InvalidAmount');
        if (claimant === ZERO || refundAddress === ZERO) return revert('InvalidAddress');
        if (/^0x0+$/.test(hashlock)) return revert('InvalidHashlock');
        if (/^0x0+$/.test(counterpartyHash)) return revert('InvalidCounterpartyHash');
        if (refundBlock <= nextBlock) return revert('InvalidTimelock');
        const allow = state.allowance.get(from + htlc) ?? 0n;
        if (allow < amount || bal(state.tap, from) < amount) return { ok: false, error: 'execution reverted: ERC20: insufficient allowance' };
        const id = toHex(keccak256(Buffer.from(w(chainId) + w(htlc) + w(from) + w(state.nextNonce), 'hex')));
        const swap = { maker: from, token: tok, claimant, refundAddress, amount, hashlock, refundBlock, counterpartyHash,
          block: nextBlock, claimed: false, refunded: false };
        if (write) {
          state.nextNonce++;
          state.allowance.set(from + htlc, allow - amount);
          state.tap.set(from, bal(state.tap, from) - amount);
          state.tap.set(htlc, bal(state.tap, htlc) + amount);
          state.swaps.set(id, swap);
        }
        return { ok: true, out: id, logs: [creationLog(id, swap)] };
      }
      if (s === S.claim) {
        const id = toHex(word(data, 0));
        const len = Number(big(word(data, 2)));
        const preimage = data.subarray(4 + 96, 4 + 96 + len);
        const sw = state.swaps.get(id);
        if (!sw) return revert('SwapMissing');
        if (sw.claimed || sw.refunded) return revert('AlreadyClosed');
        if (nextBlock >= sw.refundBlock) return revert('TimelockExpired');
        if ('0x' + createHash('sha256').update(preimage).digest('hex') !== sw.hashlock) return revert('BadPreimage');
        if (write) { sw.claimed = true; sw.claimedAt = nextBlock; state.tap.set(htlc, bal(state.tap, htlc) - sw.amount); state.tap.set(sw.claimant, bal(state.tap, sw.claimant) + sw.amount); }
        return { ok: true, out: '0x' };
      }
      if (s === S.refund) {
        const sw = state.swaps.get(toHex(word(data, 0)));
        if (!sw) return revert('SwapMissing');
        if (sw.claimed || sw.refunded) return revert('AlreadyClosed');
        if (nextBlock < sw.refundBlock) return revert('TimelockNotExpired');
        if (write) { sw.refunded = true; sw.refundedAt = nextBlock; state.tap.set(htlc, bal(state.tap, htlc) - sw.amount); state.tap.set(sw.refundAddress, bal(state.tap, sw.refundAddress) + sw.amount); }
        return { ok: true, out: '0x' };
      }
    }
    return { ok: true, out: '0x' };
  }

  function mineTx(raw) {
    const buf = fromHex(raw);
    if (buf[0] !== 2) throw new Error('only type 2');
    const f = rlpDecode(buf.subarray(1));
    const [cid, nonce, tip, maxFee, gas, to, value, data, , v, r, sg] = f;
    if (big(cid) !== chainId) return { error: { code: -32000, message: 'invalid chain id' } };
    const digest = keccak256(Buffer.concat([Buffer.from([2]), rlpEncodeList(f.slice(0, 9))]));
    const sig = new secp256k1.Signature(big(r), big(sg)).addRecoveryBit(Number(big(v)));
    const pub = Buffer.from(sig.recoverPublicKey(digest).toRawBytes(false));
    const from = '0x' + keccak256(pub.subarray(1)).subarray(12).toString('hex');
    const hash = toHex(keccak256(buf));
    if (state.txs.has(hash)) return { error: { code: -32000, message: 'already known' } };
    const expected = state.nonces.get(from) ?? 0n;
    if (big(nonce) < expected) return { error: { code: -32000, message: 'nonce too low' } };
    if (big(nonce) > expected) return { error: { code: -32000, message: 'nonce too high (test chain has no queue)' } };
    const fee = big(gas) * (state.baseFee + big(tip) < big(maxFee) ? state.baseFee + big(tip) : big(maxFee));
    if (bal(state.eth, from) < big(gas) * big(maxFee)) return { error: { code: -32000, message: 'insufficient funds for gas * price + value' } };
    if (big(maxFee) < state.baseFee) return { error: { code: -32000, message: 'max fee per gas less than block base fee' } };
    state.txs.set(hash, { hash, from, to: toHex(to), nonce: quantity(big(nonce)), gas: big(gas), raw });
    if (state.dropNextSend) { state.dropNextSend = false; state.txs.delete(hash); return { result: hash }; } // "accepted", then lost
    state.nonces.set(from, expected + 1n);
    state.eth.set(from, bal(state.eth, from) - fee);
    const res = execute(from, toHex(to), Buffer.from(data), { write: true });
    state.block++;
    const receipt = { transactionHash: hash, blockNumber: quantity(state.block), status: res.ok ? '0x1' : '0x0', gasUsed: quantity(big(gas) * 7n / 10n), logs: res.ok ? res.logs ?? [] : [], from, to: toHex(to) };
    (state.pending ? state.hidden : state.receipts).set(hash, receipt); // pending: mined only once released
    if (!state.pending) state.logs.push(...receipt.logs);
    void value;
    return { result: hash };
  }

  async function handle(method, params) {
    state.calls.push(method);
    switch (method) {
      case 'eth_chainId': return { result: quantity(chainId) };
      case 'eth_blockNumber': return { result: quantity(state.block) };
      case 'eth_getBlockByNumber': {
        const block = BigInt(params[0]);
        const timestamp = state.blockTimes.get(block) ?? BigInt(startTime) + (block - startBlock) * 12n;
        return { result: block > state.block ? null : { number: quantity(block), timestamp: quantity(timestamp) } };
      }
      case 'eth_getLogs': {
        const [{ fromBlock, toBlock, address, topics }] = params;
        const from = BigInt(fromBlock), to = BigInt(toBlock);
        if (state.maxLogRange !== null && to - from + 1n > BigInt(state.maxLogRange)) {
          return { error: { code: -32005, message: 'Maximum block range exceeded' } };
        }
        return { result: state.logs.filter(log => log.address === address && BigInt(log.blockNumber) >= from
          && BigInt(log.blockNumber) <= to && topics.every((topic, i) => topic === null || topic === log.topics[i])) };
      }
      case 'eth_getBalance': return { result: quantity(bal(state.eth, normalizeAddress(params[0]))) };
      case 'eth_getTransactionCount': return { result: quantity(state.nonces.get(normalizeAddress(params[0])) ?? 0n) };
      case 'eth_feeHistory': return { result: { oldestBlock: quantity(state.block - 4n), baseFeePerGas: Array(6).fill(quantity(state.baseFee)), reward: Array(5).fill([quantity(10_000_000n)]), gasUsedRatio: Array(5).fill(0.5) } };
      case 'eth_maxPriorityFeePerGas': return { result: quantity(10n) };
      case 'eth_call': {
        const block = params[1] && params[1] !== 'latest' ? BigInt(params[1]) : state.block;
        const res = execute(params[0].from ? normalizeAddress(params[0].from) : ZERO, normalizeAddress(params[0].to), fromHex(params[0].data), { write: false, block });
        return res.ok ? { result: res.out } : { error: { code: 3, message: res.error, ...(res.data && { data: res.data }) } };
      }
      case 'eth_estimateGas': {
        const res = execute(normalizeAddress(params[0].from), normalizeAddress(params[0].to), fromHex(params[0].data), { write: false });
        return res.ok ? { result: quantity(state.estimate ?? 200_000n) } : { error: { code: 3, message: res.error, ...(res.data && { data: res.data }) } };
      }
      case 'eth_sendRawTransaction': return mineTx(params[0]);
      case 'eth_getTransactionReceipt': return { result: state.receipts.get(params[0]) ?? null };
      case 'eth_getTransactionByHash': { const t = state.txs.get(params[0]); return { result: t ? { hash: t.hash, from: t.from, nonce: t.nonce, blockNumber: state.receipts.get(t.hash)?.blockNumber ?? null } : null }; }
      default: return { error: { code: -32601, message: `Method ${method} not found` } };
    }
  }

  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    state.requests.push({ method: body.method, params: body.params, host: new URL(String(url)).host });
    const injected = state.fail.findIndex(f => (!f.host || new URL(String(url)).host === f.host) && (!f.method || f.method === body.method));
    if (injected !== -1) {
      const f = state.fail[injected];
      if (--f.times <= 0) state.fail.splice(injected, 1);
      if (f.status === 'down') throw new TypeError('fetch failed');
      if (f.status) return new Response('{"error":"busy"}', { status: f.status, headers: f.retryAfter ? { 'retry-after': String(f.retryAfter) } : {} });
      return Response.json({ jsonrpc: '2.0', id: body.id, error: f.error });
    }
    const r = await handle(body.method, body.params ?? []);
    return Response.json({ jsonrpc: '2.0', id: body.id, ...r });
  };

  return {
    state, fetchImpl,
    seedSwap({ id, maker, claimant, block, amount = 10n ** 18n, refundBlock = block + 300n, claimedAt, refundedAt, token: swapToken = token }) {
      const swap = { maker, claimant, block, amount, refundBlock, token: swapToken, refundAddress: maker, hashlock: '0x' + w(1n),
        counterpartyHash: '0x' + w(2n), claimed: claimedAt !== undefined, refunded: refundedAt !== undefined, claimedAt, refundedAt };
      const log = creationLog(id, swap);
      state.swaps.set(id, swap);
      state.logs.push(log);
      return log;
    },
    fund(address, { eth = 0n, tap = 0n } = {}) { const a = normalizeAddress(address); state.eth.set(a, bal(state.eth, a) + eth); state.tap.set(a, bal(state.tap, a) + tap); },
    mine(n = 1n) { state.block += BigInt(n); },
    epoch() { return state.block / 15n; },
    tapOf(a) { return bal(state.tap, normalizeAddress(a)); },
    ethOf(a) { return bal(state.eth, normalizeAddress(a)); },
    swaps() { return [...state.swaps.entries()]; },
    releasePending() {
      state.pending = false;
      for (const [h, r] of state.hidden) { state.receipts.set(h, r); state.logs.push(...r.logs); }
      state.hidden.clear();
    },
  };
}

// Re-encode decoded RLP fields (Buffers / lists) exactly as signed.
function rlpEncodeList(items) {
  const enc = x => {
    if (Array.isArray(x)) { const body = Buffer.concat(x.map(enc)); return Buffer.concat([len(body.length, 0xc0), body]); }
    if (x.length === 1 && x[0] < 0x80) return x;
    return Buffer.concat([len(x.length, 0x80), x]);
  };
  const len = (n, off) => {
    if (n < 56) return Buffer.from([off + n]);
    let h = n.toString(16); if (h.length % 2) h = '0' + h;
    return Buffer.concat([Buffer.from([off + 55 + h.length / 2]), Buffer.from(h, 'hex')]);
  };
  return enc(items);
}
