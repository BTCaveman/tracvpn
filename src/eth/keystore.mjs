// The Ethereum wallet file: a standard Web3 Secret Storage (keystore v3) JSON, the format geth, MetaMask ("Import
// account" > "JSON File") and most wallets read. It is encrypted with the same password as the Trac wallet
// (TRACVPN_WALLET_PASSWORD); without a password it is still a valid keystore, encrypted with the empty password.
// scrypt runs in Node's native crypto, so opening it takes well under a second.
import { scryptSync, pbkdf2Sync, createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { keccak256, isPrivateKey, addressOf } from './core.mjs';

const SCRYPT = Object.freeze({ n: 131072, r: 8, p: 1, dklen: 32 }); // 2^17: geth's "light" is 2^12, "standard" 2^18
const MAX_N = 1 << 20;

/** A new random private key (32 bytes, valid on secp256k1). */
export function newPrivateKey() {
  for (;;) {
    const key = randomBytes(32);
    if (isPrivateKey(key)) return key;
  }
}

/** Keystore v3 object for a private key. */
export function encryptKeystore(privateKey, password, { scrypt = SCRYPT } = {}) {
  if (!isPrivateKey(privateKey)) throw new Error('Invalid private key.');
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const derived = scryptSync(Buffer.from(password ?? ''), salt, scrypt.dklen, { N: scrypt.n, r: scrypt.r, p: scrypt.p, maxmem: 256 * 1024 * 1024 });
  const cipher = createCipheriv('aes-128-ctr', derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(privateKey), cipher.final()]);
  const mac = keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext]));
  derived.fill(0);
  return {
    version: 3, id: randomUUID(), address: addressOf(privateKey).slice(2),
    crypto: {
      cipher: 'aes-128-ctr', cipherparams: { iv: iv.toString('hex') }, ciphertext: ciphertext.toString('hex'),
      kdf: 'scrypt', kdfparams: { dklen: scrypt.dklen, n: scrypt.n, r: scrypt.r, p: scrypt.p, salt: salt.toString('hex') },
      mac: mac.toString('hex'),
    },
  };
}

export class KeystoreError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/** The private key in a keystore v3 object. Throws KeystoreError 'bad_password' when the password is wrong. */
export function decryptKeystore(json, password) {
  const c = json?.crypto ?? json?.Crypto;
  if (json?.version !== 3 || !c || c.cipher !== 'aes-128-ctr') throw new KeystoreError('The Ethereum wallet file is not a keystore v3 file.', 'bad_file');
  const hex = (v, len) => {
    if (typeof v !== 'string' || !/^[0-9a-f]*$/i.test(v) || (len && v.length !== len * 2)) throw new KeystoreError('The Ethereum wallet file is damaged.', 'bad_file');
    return Buffer.from(v, 'hex');
  };
  const kp = c.kdfparams ?? {};
  const salt = hex(kp.salt);
  let derived;
  if (c.kdf === 'scrypt') {
    const { n, r, p, dklen } = kp;
    if (![n, r, p, dklen].every(Number.isSafeInteger) || n < 2 || n > MAX_N || (n & (n - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16 || dklen !== 32) {
      throw new KeystoreError('The Ethereum wallet file uses unsupported scrypt settings.', 'bad_file');
    }
    derived = scryptSync(Buffer.from(password ?? ''), salt, 32, { N: n, r, p, maxmem: 512 * 1024 * 1024 });
  } else if (c.kdf === 'pbkdf2') {
    if (kp.prf !== 'hmac-sha256' || !Number.isSafeInteger(kp.c) || kp.c < 1 || kp.c > 10_000_000 || kp.dklen !== 32) throw new KeystoreError('The Ethereum wallet file uses unsupported pbkdf2 settings.', 'bad_file');
    derived = pbkdf2Sync(Buffer.from(password ?? ''), salt, kp.c, 32, 'sha256');
  } else throw new KeystoreError('The Ethereum wallet file uses an unsupported key derivation.', 'bad_file');
  const ciphertext = hex(c.ciphertext, 32);
  const mac = keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext]));
  if (!timingSafeEqual(mac, hex(c.mac, 32))) { derived.fill(0); throw new KeystoreError('Could not open the Ethereum wallet: the password is wrong or missing.', 'bad_password'); }
  const decipher = createDecipheriv('aes-128-ctr', derived.subarray(0, 16), hex(c.cipherparams?.iv, 16));
  const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  derived.fill(0);
  if (!isPrivateKey(key)) throw new KeystoreError('The Ethereum wallet file holds an invalid key.', 'bad_file');
  if (typeof json.address === 'string' && json.address.toLowerCase().replace(/^0x/, '') !== addressOf(key).slice(2)) {
    throw new KeystoreError('The Ethereum wallet file\'s address does not match its key.', 'bad_file');
  }
  return key;
}
