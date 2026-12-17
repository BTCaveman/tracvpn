// Minimal Ethereum primitives for TracVPN: keccak, addresses, RLP, the few ABI shapes the escrow contract needs, and
// EIP-1559 transaction signing. Built on @noble/curves and @noble/hashes (audited, already in the dependency tree),
// so TracVPN needs no Ethereum framework. Keys never leave this process: transactions are signed locally and only
// the signed bytes go to an RPC.
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';

const HEX = /^0x[0-9a-f]*$/i;

export const keccak256 = bytes => Buffer.from(keccak_256(bytes));

/** Bytes from a 0x-prefixed hex string (even length). Throws on anything else. */
export function fromHex(value) {
  if (typeof value !== 'string' || !HEX.test(value) || value.length % 2) throw new Error('Not 0x hex bytes.');
  return Buffer.from(value.slice(2), 'hex');
}

export const toHex = bytes => '0x' + Buffer.from(bytes).toString('hex');

/** A JSON-RPC quantity ("0x0", "0x1a") for a non-negative BigInt. */
export function quantity(value) {
  if (typeof value !== 'bigint' || value < 0n) throw new Error('A quantity is a non-negative BigInt.');
  return '0x' + value.toString(16);
}

/** BigInt from a JSON-RPC quantity or 0x hex word. Throws on malformed input. */
export function toBigInt(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw new Error('Not a hex quantity.');
  return BigInt(value);
}

// ---- addresses ----

/** Lowercase 0x address, or throws. Mixed-case input must carry a valid EIP-55 checksum. */
export function normalizeAddress(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error('Not an Ethereum address (0x and 40 hex characters).');
  const body = value.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && checksumAddress(value) !== value) {
    throw new Error('The Ethereum address has a wrong checksum (a typo?).');
  }
  return '0x' + body.toLowerCase();
}

/** EIP-55 mixed-case form of an address, for display. */
export function checksumAddress(value) {
  const body = value.slice(2).toLowerCase();
  const hash = keccak256(Buffer.from(body, 'ascii')).toString('hex');
  let out = '0x';
  for (let i = 0; i < 40; i++) out += parseInt(hash[i], 16) >= 8 ? body[i].toUpperCase() : body[i];
  return out;
}

export function isAddressValid(value) {
  try { normalizeAddress(value); return true; } catch { return false; }
}

// ---- keys ----

const N = secp256k1.CURVE.n;

/** Is this 32-byte Buffer a valid secp256k1 private key? */
export function isPrivateKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) return false;
  const k = BigInt('0x' + key.toString('hex'));
  return k > 0n && k < N;
}

/** Lowercase address of a 32-byte private key. */
export function addressOf(privateKey) {
  if (!isPrivateKey(privateKey)) throw new Error('Invalid private key.');
  const pub = secp256k1.getPublicKey(privateKey, false); // 65 bytes: 0x04 || x || y
  return '0x' + keccak256(pub.subarray(1)).subarray(12).toString('hex');
}

// ---- RLP ----

function bigintBytes(n) {
  if (n === 0n) return Buffer.alloc(0);
  let h = n.toString(16);
  if (h.length % 2) h = '0' + h;
  return Buffer.from(h, 'hex');
}

function rlpLength(len, offset) {
  if (len < 56) return Buffer.from([offset + len]);
  const b = bigintBytes(BigInt(len));
  return Buffer.concat([Buffer.from([offset + 55 + b.length]), b]);
}

/** RLP-encode a Buffer, a non-negative BigInt (minimal big-endian bytes) or an array of those. */
export function rlp(item) {
  if (Array.isArray(item)) {
    const body = Buffer.concat(item.map(rlp));
    return Buffer.concat([rlpLength(body.length, 0xc0), body]);
  }
  const bytes = typeof item === 'bigint' ? bigintBytes(item) : Buffer.from(item);
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  return Buffer.concat([rlpLength(bytes.length, 0x80), bytes]);
}

// ---- ABI (only the static shapes TracVPN uses, plus one dynamic `bytes`) ----

export const selector = signature => keccak256(Buffer.from(signature)).subarray(0, 4);

export function word(value, type) {
  const out = Buffer.alloc(32);
  if (type === 'address') Buffer.from(normalizeAddress(value).slice(2), 'hex').copy(out, 12);
  else if (type === 'uint256') {
    if (typeof value !== 'bigint' || value < 0n || value >= 1n << 256n) throw new Error('uint256 out of range.');
    const b = bigintBytes(value);
    b.copy(out, 32 - b.length);
  } else if (type === 'bytes32') {
    const b = Buffer.isBuffer(value) ? value : fromHex(value);
    if (b.length !== 32) throw new Error('bytes32 must be 32 bytes.');
    b.copy(out);
  } else throw new Error(`Unsupported ABI type ${type}.`);
  return out;
}

/**
 * Call data for `signature` with static arguments ([type, value] pairs). A final ['bytes', Buffer] argument is encoded
 * as the one dynamic tail (offset, length, padded data).
 */
export function encodeCall(signature, args = []) {
  const heads = [];
  let tail = Buffer.alloc(0);
  for (const [type, value] of args) {
    if (type === 'bytes') {
      const data = Buffer.from(value);
      heads.push(word(BigInt(32 * args.length), 'uint256'));
      const padded = Buffer.alloc(Math.ceil(data.length / 32) * 32);
      data.copy(padded);
      tail = Buffer.concat([word(BigInt(data.length), 'uint256'), padded]);
    } else heads.push(word(value, type));
  }
  return toHex(Buffer.concat([selector(signature), ...heads, tail]));
}

/** Split 0x return data into 32-byte words. */
export function words(data) {
  const b = fromHex(data);
  if (b.length % 32) throw new Error('Malformed ABI return data.');
  const out = [];
  for (let i = 0; i < b.length; i += 32) out.push(b.subarray(i, i + 32));
  return out;
}

export const wordToBigInt = w => BigInt('0x' + (w.toString('hex') || '0'));

/** A word that must hold an address (12 zero bytes, then 20). */
export function wordToAddress(w) {
  if (!w.subarray(0, 12).equals(Buffer.alloc(12))) throw new Error('Malformed address word.');
  return '0x' + w.subarray(12).toString('hex');
}

export function wordToBool(w) {
  const v = wordToBigInt(w);
  if (v > 1n) throw new Error('Malformed bool word.');
  return v === 1n;
}

// ---- EIP-1559 transactions ----

/**
 * Sign an EIP-1559 (type 2) transaction. tx: { chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gas, to, value, data }
 * (BigInts, `to` an address, `data` 0x hex). Returns { raw, hash } as 0x hex. Low-s signatures only.
 */
export function signTransaction(tx, privateKey) {
  if (!isPrivateKey(privateKey)) throw new Error('Invalid private key.');
  for (const f of ['chainId', 'nonce', 'maxPriorityFeePerGas', 'maxFeePerGas', 'gas', 'value']) {
    if (typeof tx[f] !== 'bigint' || tx[f] < 0n) throw new Error(`Transaction field ${f} must be a non-negative BigInt.`);
  }
  if (tx.maxPriorityFeePerGas > tx.maxFeePerGas) throw new Error('The priority fee is above the max fee.');
  const fields = [
    tx.chainId, tx.nonce, tx.maxPriorityFeePerGas, tx.maxFeePerGas, tx.gas,
    fromHex(normalizeAddress(tx.to)), tx.value, fromHex(tx.data ?? '0x'), [],
  ];
  const digest = keccak256(Buffer.concat([Buffer.from([2]), rlp(fields)]));
  const sig = secp256k1.sign(digest, privateKey, { lowS: true });
  const raw = Buffer.concat([Buffer.from([2]), rlp([...fields, BigInt(sig.recovery), sig.r, sig.s])]);
  return { raw: toHex(raw), hash: toHex(keccak256(raw)) };
}
