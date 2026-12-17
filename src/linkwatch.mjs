// Watches the link to the exit while Everything mode is up. When the exit stops answering (after reconnect attempts),
// the daemon either brings the computer's normal internet back (default) or keeps blocking (the kill switch setting),
// and turns Everything mode back on when the exit answers again.
import { EventEmitter } from 'node:events';

/**
 * probe(): resolves true when the exit answers (it reopens the session first when the old one closed, so failed probes
 * already include reconnect attempts). Emits 'lost' after `failAfter` failed probes in a row, then keeps probing every
 * `retryMs` and emits 'back' on the first answer. When the link is lost again soon after it came back (within `flapMs`),
 * it waits longer before trusting an answer (3x retryMs, doubling up to `maxHoldMs`), so a link that only works for a
 * moment does not switch the computer's network back and forth.
 */
export class LinkWatch extends EventEmitter {
  constructor({ probe, intervalMs = 3_000, probeTimeoutMs = 5_000, failAfter = 3, retryMs = 10_000, flapMs = 120_000, maxHoldMs = 600_000 }) {
    super();
    this.probe = probe;
    this.intervalMs = intervalMs;
    this.probeTimeoutMs = probeTimeoutMs;
    this.failAfter = failAfter;
    this.retryMs = retryMs;
    this.flapMs = flapMs;
    this.maxHoldMs = maxHoldMs;
    this.hold = 0;
    this.holdUntil = 0;
    this.backAt = 0;
    this.state = 'ok';
    this.fails = 0;
    this.timer = null;
    this.stopped = true;
  }

  start() {
    if (!this.stopped) return this;
    this.stopped = false;
    this.state = 'ok';
    this.fails = 0;
    this.#schedule(this.intervalMs);
    return this;
  }

  /** Treat the link as lost again (for example, turning Everything mode back on failed): keep retrying. */
  markLost() { if (!this.stopped) this.state = 'lost'; }

  view() { return { state: this.state, ...(this.hold && { holdS: Math.round(this.hold / 1000) }) }; }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  #schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#tick(), ms);
    this.timer.unref?.();
  }

  async #tick() {
    let ok = false;
    let timer;
    try {
      const late = new Promise(resolve => { timer = setTimeout(() => resolve(false), this.probeTimeoutMs); timer.unref?.(); });
      ok = (await Promise.race([Promise.resolve(this.probe()).catch(() => false), late])) === true;
    } finally { clearTimeout(timer); }
    if (this.stopped) return;
    if (ok) {
      this.fails = 0;
      if (this.state === 'lost' && Date.now() >= this.holdUntil) { this.state = 'ok'; this.backAt = Date.now(); this.emit('back'); }
    } else if (this.state === 'ok' && ++this.fails >= this.failAfter) {
      this.state = 'lost';
      const now = Date.now();
      const flapped = this.backAt && now - this.backAt < this.flapMs;
      this.hold = flapped ? Math.min(this.maxHoldMs, Math.max(this.retryMs * 3, this.hold * 2)) : 0;
      this.holdUntil = now + this.hold;
      this.emit('lost');
    }
    if (!this.stopped) this.#schedule(this.state === 'lost' ? this.retryMs : this.intervalMs);
  }
}
