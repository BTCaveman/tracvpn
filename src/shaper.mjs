// Everything mode carries a whole computer's UDP (P2P apps, QUIC) as unreliable messages on the same encrypted session
// as its TCP flows, DNS and keep-alives. Unreliable messages have no congestion control of their own (udx trySend goes
// straight to the socket), so busy P2P apps can fill the path's queue and starve everything else. The shaper paces that
// bulk UDP by the measured round trip of the session: when the delay rises above its quiet baseline, the bulk rate shrinks
// at once; while the delay stays low, it grows. DNS is never shaped. Apps see dropped datagrams, as on any full link, and
// their own congestion control (UDX, QUIC) adapts.

export class DelayShaper {
  constructor({ now = () => Date.now(), startRate = 256 * 1024, minRate = 32 * 1024, maxRate = 128 * 1024 * 1024, targetMs = 50, lowMs = 20, baseWindowMs = 30_000 } = {}) {
    this.now = now;
    this.rate = startRate;          // bytes per second for bulk UDP
    this.minRate = minRate;
    this.maxRate = maxRate;
    this.targetMs = targetMs;       // queueing delay above the baseline that counts as congestion
    this.lowMs = lowMs;             // below this the path is clear and the rate may grow
    this.baseWindowMs = baseWindowMs;
    this.samples = [];              // [at, rttMs] within the baseline window
    this.base = null;               // the quietest recent round trip
    this.lastRtt = null;
    this.growing = true;            // fast growth until the first sign of congestion
    this.tokens = this.#burst();
    this.at = now();
    this.used = 0;                  // bytes passed since the last sample (grow only while the allowance is used)
    this.demand = false;            // something was held back since the last sample
    this.sampleAt = now();
    this.cutAt = 0;
    this.stats = { passed: 0, shaped: 0, cuts: 0 };
  }

  #burst() { return Math.max(16 * 1024, this.rate / 20); } // 50 ms worth: small bursts keep the queue short

  /** May `bytes` of bulk UDP go now? */
  take(bytes) {
    const now = this.now();
    this.tokens = Math.min(this.#burst(), this.tokens + (now - this.at) * this.rate / 1000);
    this.at = now;
    if (this.tokens >= bytes) { this.tokens -= bytes; this.used += bytes; this.stats.passed++; return true; }
    this.demand = true;
    this.stats.shaped++;
    return false;
  }

  /** A round-trip probe has been waiting `ms`: once that is clearly more than the baseline, slow down without waiting. */
  waiting(ms) {
    if (this.base === null || ms - this.base <= this.targetMs) return;
    if (this.now() - this.cutAt < 200) return;
    this.#cut(ms - this.base > 4 * this.targetMs ? 0.5 : 0.75);
  }

  /** One round-trip sample of the session (null: no answer in time, which counts as heavy congestion). */
  sample(rttMs) {
    const now = this.now();
    if (rttMs === null) { this.#cut(0.5); return; }
    this.lastRtt = rttMs;
    this.samples.push([now, rttMs]);
    while (this.samples.length && now - this.samples[0][0] > this.baseWindowMs) this.samples.shift();
    if (this.samples.length > 512) this.samples.splice(0, this.samples.length - 512);
    this.base = Math.min(...this.samples.map(s => s[1]));
    const queue = rttMs - this.base;
    // Grow only when the allowance was used (or traffic was held back); an idle allowance proves nothing about the path.
    const span = Math.max(1, now - this.sampleAt);
    const busy = this.demand || this.used >= this.rate * span / 1000 / 2;
    this.used = 0;
    this.demand = false;
    this.sampleAt = now;
    if (queue > this.targetMs) this.#cut(queue > 4 * this.targetMs ? 0.5 : 0.75);
    else if (queue < this.lowMs && busy) this.rate = Math.min(this.maxRate, this.growing ? this.rate * 1.5 : this.rate + Math.max(32 * 1024, this.rate * 0.05));
  }

  #cut(factor) {
    this.cutAt = this.now();
    this.growing = false;
    this.rate = Math.max(this.minRate, Math.floor(this.rate * factor));
    this.tokens = Math.min(this.tokens, this.#burst());
    this.stats.cuts++;
  }

  view() { return { rateKBs: Math.round(this.rate / 1024), baseRttMs: this.base, lastRttMs: this.lastRtt, ...this.stats }; }
}
