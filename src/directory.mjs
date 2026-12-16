// Public exit directory: opt-in, no server. An exit with exit.listed true announces its exit key on a HyperDHT topic
// per Trac network; a client looks the topic up and asks each exit for its own signed terms (op 'info'). Nothing in
// the directory is trusted: a listing is only a key, and everything shown about it comes from the exit itself and is
// checked like any exit's answer. Records on the DHT expire after ~20 minutes, so a listed exit re-announces every 10.
import { createHash } from 'node:crypto';
import tracCrypto from 'trac-crypto-api';

export const DIRECTORY_PROTOCOL = 'tracvpn/directory/v1';
/** The DHT topic of a Trac network's directory ("trac" or "testtrac"). */
export const directoryTopic = prefix => createHash('sha256').update(`${DIRECTORY_PROTOCOL}/${prefix}`).digest();
export const ANNOUNCE_EVERY_MS = 10 * 60_000;
export const LABEL_MAX = 40;

/** Exit keys (hex) announced on a topic: at most `max`, within `timeoutMs`. */
export async function lookupExits(dht, topic, { max = 50, timeoutMs = 10_000 } = {}) {
  const keys = new Set();
  const query = dht.lookup(topic);
  const timer = setTimeout(() => query.destroy(), timeoutMs);
  timer.unref?.();
  try {
    for await (const reply of query) {
      for (const peer of reply.peers ?? []) {
        if (peer.publicKey?.length === 32) keys.add(Buffer.from(peer.publicKey).toString('hex'));
        if (keys.size >= max) break;
      }
      if (keys.size >= max) break;
    }
  } catch { /* destroyed on timeout: keep what arrived */ } finally { clearTimeout(timer); query.destroy(); }
  return [...keys];
}

/** Keeps one exit announced on a topic until stopped. */
export class Listing {
  constructor({ dht, keyPair, topic, everyMs = ANNOUNCE_EVERY_MS, log = () => {} }) {
    Object.assign(this, { dht, keyPair, topic, everyMs, log, timer: null, stopped: false });
  }

  async announce() {
    if (this.stopped) return;
    try { await this.dht.announce(this.topic, this.keyPair).finished(); } catch (err) { this.log(`directory: ${err.message}`); }
  }

  start() {
    this.announce();
    this.timer = setInterval(() => this.announce(), this.everyMs);
    this.timer.unref?.();
    return this;
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.race([this.dht.unannounce(this.topic, this.keyPair).catch(() => {}), new Promise(r => setTimeout(r, 3000).unref?.())]);
  }
}

// ---- refundable deposit ("bond") ----
// A listed exit can show how much TNK its operator holds at the payout address, as a deposit against spam listings
// that never leaves their wallet. The payout wallet signs this exit's key, so the deposit cannot be borrowed from
// someone else's address; clients read the balance from a Trac RPC each time they look, and can hide exits below
// directory.minBondTnk. A balance can still move after a check: it is a signal, not escrow.
export const BOND_PROTOCOL = 'tracvpn/bond/v1';
const bondMessage = (exitKeyHex, address) => Buffer.from(`${BOND_PROTOCOL}\n${exitKeyHex}\n${address}`);

/** The payout wallet's signature over this exit key: { address, sig }. */
export function signBond(wallet, exitKeyHex) {
  return { address: wallet.address, sig: Buffer.from(wallet.sign(bondMessage(exitKeyHex, wallet.address))).toString('hex') };
}

/** Whether `bond` is a valid signature by `address`'s key over this exit key. */
export function verifyBond(bond, exitKeyHex, address) {
  if (!bond || bond.address !== address || !/^[0-9a-f]{128}$/.test(String(bond.sig ?? ''))) return false;
  try {
    const publicKey = tracCrypto.address.decode(address);
    return publicKey?.length === 32 && tracCrypto.signature.verify(Buffer.from(bond.sig, 'hex'), bondMessage(exitKeyHex, address), publicKey) === true;
  } catch { return false; }
}
