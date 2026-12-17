// Public exit directory: opt-in, no server. An exit with exit.listed true announces its exit key on a HyperDHT topic
// per Trac network; a client looks the topic up and asks each exit for its own signed terms (op 'info'). Nothing in
// the directory is trusted: a listing is only a key, and everything shown about it comes from the exit itself and is
// checked like any exit's answer. Records on the DHT expire after ~20 minutes, so a listed exit re-announces every 10.
import { createHash } from 'node:crypto';

export const DIRECTORY_PROTOCOL = 'tracvpn/directory/v1';
/** The DHT topic of a Trac network's directory ("trac" or "testtrac"). */
export const directoryTopic = prefix => createHash('sha256').update(`${DIRECTORY_PROTOCOL}/${prefix}`).digest();
export const ANNOUNCE_EVERY_MS = 10 * 60_000;
export const LABEL_MAX = 40;
export const EXIT_LOADS = Object.freeze(['low', 'medium', 'high', 'full', 'unknown']);

// Prices have already been filtered to the client's network. An invitation is checked when the device joins.
const usable = x => Boolean((x.free && !x.full?.free) || (Object.keys(x.prices).length && !x.full?.paid));

export function compareDirectoryExits(a, b) {
  return Number(usable(b)) - Number(usable(a)) || EXIT_LOADS.indexOf(a.load) - EXIT_LOADS.indexOf(b.load) ||
    a.rttMs - b.rttMs || String(a.label ?? '~').localeCompare(String(b.label ?? '~'));
}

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
