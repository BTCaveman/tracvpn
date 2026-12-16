// HyperDHT key pairs on disk (the exit's identity, a client device's identity).
// Files are created owner-only (0600 in a 0700 directory), written atomically, and refused when other users can
// read them. Secret keys never leave the file: nothing here logs or returns them as text.
import { mkdirSync, readFileSync, writeFileSync, renameSync, statSync, chmodSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { dirname } from 'node:path';
import DHT from 'hyperdht';

const HEX = n => new RegExp(`^[0-9a-f]{${n * 2}}$`);

/** Load the key pair at `file`, or create it. Returns { publicKey, secretKey } as Buffers. */
export function loadOrCreateKeyPair(file) {
  try {
    return readKeyPair(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  const kp = DHT.keyPair();
  const tmp = `${file}.${process.pid}.tmp`;
  const body = JSON.stringify({ publicKey: kp.publicKey.toString('hex'), secretKey: kp.secretKey.toString('hex') });
  writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' });
  const fd = openSync(tmp, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
  return readKeyPair(file);
}

export function readKeyPair(file) {
  if (process.platform !== 'win32') {
    const { mode } = statSync(file);
    if (mode & 0o077) {
      const err = new Error(`Key file ${file} is readable by other users. Run: chmod 600 "${file}"`);
      err.code = 'EPERM_KEYFILE';
      throw err;
    }
  }
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`Key file ${file} is unreadable.`); }
  if (!HEX(32).test(data?.publicKey ?? '') || !HEX(64).test(data?.secretKey ?? '')) throw new Error(`Key file ${file} is malformed.`);
  const publicKey = Buffer.from(data.publicKey, 'hex');
  const secretKey = Buffer.from(data.secretKey, 'hex');
  // ed25519 secret keys (libsodium layout) end with the public key; a mismatch means a corrupted or swapped file.
  if (!secretKey.subarray(32).equals(publicKey)) throw new Error(`Key file ${file} does not match its public key.`);
  return { publicKey, secretKey };
}
