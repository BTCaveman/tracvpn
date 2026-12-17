// Blind relay: forwards HyperDHT connections between two peers that cannot reach each other directly (for example a
// client and an exit both behind carrier-grade or symmetric NATs, where hole punching fails). The relay only pairs two
// encrypted UDX streams and copies packets between them: the connection stays end-to-end encrypted between client
// and exit (Noise), so the relay never sees the traffic, the plan or the payment. It does see which two DHT
// addresses are connected through it, when, and how much data flows. (Protocol: the blind-relay module, which
// HyperDHT uses for `relayThrough`.)
//
// Anyone can run one: `tracvpn relay` (or the "Run a blind relay" feature in AgentHub). Its key is in
// {data}/relay-key.json; give that key to people (tracvpn config relays <key>), or list the relay in the public relay
// directory (relay.listed). Clients use a relay only when a direct connection fails.
import { createHash } from 'node:crypto';
import { Server as RelayServer } from 'blind-relay';
import { Listing, lookupExits } from './directory.mjs';

export const RELAY_PROTOCOL = 'tracvpn/relays/v1';
export const RELAY_TOPIC = createHash('sha256').update(RELAY_PROTOCOL).digest();

// Relays the TracVPN project runs. Clients fall back to these when a direct connection fails and the person set no
// relays of their own (config relays).
export const DEFAULT_RELAYS = Object.freeze([
  '7282ae7f912c7c5fd362cf19d8420b552bf3679bf8588269e099099751ebbc1d', // Trac project relay 1 (since 2026-12-17)
]);

export const RELAY_DEFAULTS = Object.freeze({
  maxSessions: 512,         // concurrent control connections (each relayed connection opens one from each end while
                            // it pairs; HyperDHT keeps hole punching and moves to a direct path when it can)
  maxStreams: 4096,         // relayed streams in use at once (the real load: the relay copies their packets)
  shareLocalAddress: false, // never tell peers the relay's LAN addresses (tests on one machine need true)
});

const noop = () => {};

export class Relay {
  constructor({ dht, keyPair, listed = false, options = {}, log = () => {} }) {
    if (!dht || !keyPair) throw new Error('Relay needs dht and keyPair.');
    this.dht = dht;
    this.keyPair = keyPair;
    this.listed = listed === true;
    this.opts = { ...RELAY_DEFAULTS, ...options };
    this.log = log;
    this.sessions = 0;
    this.refused = 0;
    this.server = null;
    this.relay = null;
    this.listing = null;
  }

  get publicKey() { return this.keyPair.publicKey; }

  async start() {
    this.relay = new RelayServer({ createStream: opts => this.dht.createRawStream({ ...opts, framed: true }) });
    this.server = this.dht.createServer({ shareLocalAddress: this.opts.shareLocalAddress === true }, socket => this.#onConnection(socket));
    await this.server.listen(this.keyPair);
    if (this.listed) this.listing = new Listing({ dht: this.dht, keyPair: this.keyPair, topic: RELAY_TOPIC, log: this.log }).start();
    return this;
  }

  #onConnection(socket) {
    socket.on('error', noop);
    if (this.sessions >= this.opts.maxSessions || (this.relay.stats.streams.active ?? 0) >= this.opts.maxStreams) { this.refused++; socket.destroy(); return; }
    this.sessions++;
    socket.once('close', () => { this.sessions--; });
    const session = this.relay.accept(socket, { id: socket.remotePublicKey });
    session.on('error', noop);
  }

  stats() {
    const s = this.relay?.stats ?? {};
    return {
      relayKey: Buffer.from(this.keyPair.publicKey).toString('hex'), listed: this.listed, connections: this.sessions, refused: this.refused,
      pairingsActive: s.pairings?.active ?? 0, pairingsMatched: s.pairings?.matched ?? 0, streamsActive: s.streams?.active ?? 0,
    };
  }

  async close() {
    if (this.listing) await this.listing.stop();
    await this.relay?.close().catch(() => {});
    await this.server?.close().catch(() => {});
  }
}

/** Relay keys announced in the public relay directory: at most `max`, within `timeoutMs`. */
export function lookupRelays(dht, { max = 20, timeoutMs = 10_000 } = {}) {
  return lookupExits(dht, RELAY_TOPIC, { max, timeoutMs });
}

// Connection failures that a relay can get around (as Hyperswarm decides).
const RELAYABLE = new Set(['HOLEPUNCH_ABORTED', 'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS', 'REMOTE_NOT_HOLEPUNCHABLE']);
export const relayable = code => RELAYABLE.has(code);
