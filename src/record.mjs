// Local, read-only record of TAP escrow activity by claimant. One daemon writes the chain snapshot. CLI and
// daemon share a separate, small address file, so an address seen during a pass is picked up by the next pass.
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync } from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { fromHex, quantity, toBigInt, words, wordToAddress, wordToBigInt } from './eth/core.mjs';
import { LogRangeError } from './eth/rpc.mjs';
import { isEvmAddress } from './networks.mjs';
import { SWAP_CREATED_TOPIC } from './rails/eth.mjs';
import { lockPrivateFile, privateDir, retryWindowsLocks, writeJsonPrivate } from './store.mjs';

const DAY = 86_400_000;
const CONFIRMATIONS = 12;
const MAX_LOCKS = 50_000;
const MAX_TRACKED = 500;
const MAX_LOG_RANGE = 5_000;
const MIN_LOG_RANGE = 100; // some free public RPCs allow only 100 blocks per log request
const MAX_LOG_CALLS = 20;
const MAX_STATUS_CALLS = 50;
const MAX_TIME_CALLS = 50; // UTC days and first lock dates, in addition to the retention search
const HEX_WORD = /^0x[0-9a-f]{64}$/i;
const SYNCING = Object.freeze({ status: 'syncing' });
const NONE = Object.freeze({ status: 'none' });

const blockTag = number => quantity(BigInt(number));
const tokenTopic = network => '0x' + network.token.address.slice(2).padStart(64, '0');
const final = lock => lock.status === 'CLAIMED' || lock.status === 'REFUNDED';

function safeNumber(hex) {
  const number = Number(toBigInt(hex));
  if (!Number.isSafeInteger(number)) throw new Error('Unreadable Ethereum block number or time.');
  return number;
}

/** Topic 3 is the indexed token. The claimant is the first unindexed ABI word. */
export function decodeSwapCreated(log, network) {
  const [signature, id, maker, token] = Array.isArray(log?.topics) ? log.topics : [];
  if (log?.removed || log?.address?.toLowerCase() !== network.htlc || signature?.toLowerCase() !== SWAP_CREATED_TOPIC
      || token?.toLowerCase() !== tokenTopic(network)) return null;
  const data = words(log.data);
  if (!HEX_WORD.test(id) || !HEX_WORD.test(maker) || data.length !== 6) throw new Error('Unreadable SwapCreated log.');
  return {
    id: id.slice(2).toLowerCase(), maker: wordToAddress(fromHex(maker)), claimant: wordToAddress(data[0]),
    amount: wordToBigInt(data[2]).toString(), refundBlock: wordToBigInt(data[4]).toString(), block: safeNumber(log.blockNumber),
  };
}

async function writeSnapshot(home, file, snapshot) {
  privateDir(home);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try { await fd.writeFile(JSON.stringify(snapshot)); await fd.sync(); } finally { await fd.close(); }
    retryWindowsLocks(() => renameSync(tmp, file));
    const dir = await open(home, 'r').catch(() => null);
    if (dir) {
      try { await dir.sync(); } catch {} finally { await dir.close(); }
    }
  } finally { await rm(tmp, { force: true }); }
}

export class EscrowRecord {
  #loading;
  #snapshot;
  #syncing = false;
  #logRange = MAX_LOG_RANGE;

  constructor({ home, network, now = Date.now, log = () => {} }) {
    this.home = home;
    this.network = network;
    this.now = now;
    this.log = log;
    this.file = join(home, `record-${network.id}.json`);
    this.trackedFile = join(home, `record-${network.id}-tracked.json`);
  }

  async #load() {
    this.#loading ??= (async () => {
      let disk;
      try { disk = JSON.parse(await readFile(this.file, 'utf8')); }
      catch (err) { if (err.code !== 'ENOENT') this.log(`escrow record cache could not be read: ${err.code ?? err.name}`); }
      const start = this.network.recordFromBlock - 1;
      const valid = disk?.v === 1 && Number.isSafeInteger(disk.syncedBlock) && disk.syncedBlock >= start
        && Array.isArray(disk.locks) && disk.locks.length <= MAX_LOCKS && disk.locks.every(lock => lock?.id && lock?.claimant)
        && Array.isArray(disk.stats) && disk.stats.length <= MAX_TRACKED && disk.stats.every(Array.isArray);
      this.#publish({
        v: 1, locks: valid ? disk.locks : [], stats: valid ? disk.stats : [], syncedBlock: valid ? disk.syncedBlock : start,
        caughtUp: valid && disk.caughtUp === true,
      });
    })();
    return this.#loading;
  }

  #publish(data) {
    this.#snapshot = {
      data, stats: new Map(data.stats), claimants: new Set(data.locks.map(lock => lock.claimant)),
    };
  }

  #tracked(now) {
    let pairs;
    try { pairs = JSON.parse(readFileSync(this.trackedFile, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
    const cutoff = now - 30 * DAY;
    return new Map((Array.isArray(pairs) ? pairs.slice(-MAX_TRACKED) : [])
      .filter(pair => Array.isArray(pair) && isEvmAddress(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] >= cutoff));
  }

  async lookup(addresses) {
    const seen = new Set(addresses.slice(0, MAX_TRACKED).filter(isEvmAddress).map(address => address.toLowerCase()));
    if (!seen.size) return new Map();
    await this.#load();
    try {
      privateDir(this.home);
      const release = lockPrivateFile(this.trackedFile + '.lock', 'The tracked address file is busy.', 100);
      try {
        const now = this.now();
        const tracked = this.#tracked(now);
        for (const address of seen) {
          tracked.delete(address);
          tracked.set(address, now);
          if (tracked.size > MAX_TRACKED) tracked.delete(tracked.keys().next().value);
        }
        writeJsonPrivate(this.trackedFile, [...tracked]);
      } finally { release(); }
    } catch (err) { this.log(`escrow record addresses could not be saved: ${err.message}`); }
    const { data, stats, claimants } = this.#snapshot;
    return new Map([...seen].map(address => [
      address, data.caughtUp ? stats.get(address) ?? (claimants.has(address) ? SYNCING : NONE) : SYNCING,
    ]));
  }

  async #scan(rpc, locks, cursor, head, signal) {
    for (let calls = 0; cursor.block < head && calls < MAX_LOG_CALLS; calls++) {
      signal?.throwIfAborted();
      const from = cursor.block + 1;
      const to = Math.min(head, from + this.#logRange - 1);
      const atFloor = to - from + 1 <= MIN_LOG_RANGE;
      let logs;
      try {
        logs = await rpc.call('eth_getLogs', [{
          address: this.network.htlc, fromBlock: blockTag(from), toBlock: blockTag(to),
          topics: [SWAP_CREATED_TOPIC, null, null, tokenTopic(this.network)],
        }], { allowLogRangeFallback: atFloor });
      } catch (err) {
        if (!(err instanceof LogRangeError) || atFloor) throw err;
        this.#logRange = Math.max(MIN_LOG_RANGE, Math.floor((to - from + 1) / 2));
        continue;
      }
      if (!Array.isArray(logs) || logs.length > MAX_LOCKS) throw new Error('Unreadable Ethereum escrow logs.');
      const batch = [];
      for (const log of logs) {
        const lock = decodeSwapCreated(log, this.network);
        if (!lock) continue;
        if (lock.block < from || lock.block > to) throw new Error('The Ethereum RPC returned a log outside the requested range.');
        batch.push(lock);
        if (batch.length % 1024 === 0) await yieldTurn();
      }
      batch.sort((a, b) => a.block - b.block);
      for (const lock of batch) {
        if (locks.has(lock.id)) continue;
        if (locks.size === MAX_LOCKS) locks.delete(locks.keys().next().value);
        locks.set(lock.id, lock);
      }
      cursor.block = to;
      await yieldTurn();
    }
  }

  /** True until the first scan has reached the confirmed head (the caller then runs passes back to back). */
  catchingUp() { return this.#snapshot ? this.#snapshot.data.caughtUp !== true : true; }

  /** One read-only pass. The cursor and successful reads are saved together even when a later request fails. */
  async sync(rail, { signal } = {}) {
    if (this.#syncing) return false;
    this.#syncing = true;
    try {
      await this.#load();
      signal?.throwIfAborted();
      const head = safeNumber(await rail.rpc.call('eth_blockNumber')) - CONFIRMATIONS;
      const { data } = this.#snapshot;
      if (head < this.network.recordFromBlock || head < data.syncedBlock) return false;
      const cursor = { block: data.syncedBlock };
      const locks = new Map(data.locks.map(lock => [lock.id, { ...lock }]));
      let failure;
      try { await this.#scan(rail.rpc, locks, cursor, head, signal); } catch (err) { failure = err; }
      signal?.throwIfAborted();

      const now = this.now();
      let retained = [...locks.values()];
      const times = new Map();
      for (const lock of retained) if (lock.time !== undefined) times.set(lock.block, lock.time);
      const timeOf = async lock => {
        signal?.throwIfAborted();
        if (!times.has(lock.block)) {
          const header = await rail.rpc.call('eth_getBlockByNumber', [blockTag(lock.block), false]);
          if (!header || safeNumber(header.number) !== lock.block) throw new Error('The Ethereum RPC returned the wrong record block.');
          const time = safeNumber(header.timestamp) * 1000;
          if (time > 8.64e15) throw new Error('Unreadable Ethereum block time.');
          times.set(lock.block, time);
        }
        return (lock.time = times.get(lock.block));
      };

      // Confirmed block timestamps increase with height. A binary search removes expired locks, even untracked ones.
      try {
        const cutoff = now - 365 * DAY;
        if (retained.length && await timeOf(retained[0]) < cutoff) {
          let left = 1, right = retained.length;
          while (left < right) {
            const middle = Math.floor((left + right) / 2);
            if (await timeOf(retained[middle]) < cutoff) left = middle + 1;
            else right = middle;
          }
          retained = retained.slice(left);
        }
      } catch (err) { failure ??= err; }

      const byClaimant = new Map();
      for (const address of this.#tracked(now).keys()) byClaimant.set(address, []);
      for (const lock of retained) byClaimant.get(lock.claimant)?.push(lock);
      // Resolve first-seen dates first, then the times needed for the 90-day counts. A timestamp serves all locks
      // in its block, and once an address's locks are too old their earlier blocks need no further time lookup.
      try {
        let timeCalls = 0;
        for (const group of byClaimant.values()) {
          const first = group[0];
          if (first && (times.has(first.block) || timeCalls < MAX_TIME_CALLS)) {
            if (!times.has(first.block)) timeCalls++;
            await timeOf(first);
          }
        }
        for (const group of byClaimant.values()) {
          for (let i = group.length - 1; i >= 0; i--) {
            const lock = group[i];
            if (!times.has(lock.block) && timeCalls >= MAX_TIME_CALLS) continue;
            if (!times.has(lock.block)) timeCalls++;
            if (await timeOf(lock) < now - 90 * DAY) break;
            if (i % 1024 === 0) await yieldTurn();
          }
        }
      } catch (err) { failure ??= err; }

      const checks = [];
      const refundHead = BigInt(head);
      for (const group of byClaimant.values()) for (const lock of group) {
        if (final(lock) || lock.checkedBlock >= head) continue;
        // Ethereum's slots are at least 12 seconds apart, so a gap of 7,200 blocks also establishes age.
        if (lock.time <= now - DAY || lock.block <= head - 7200 || BigInt(lock.refundBlock) <= refundHead) checks.push(lock);
      }
      // Read unchecked locks first, then rotate through pending locks by their last checked block.
      checks.sort((a, b) => (a.checkedBlock ?? -1) - (b.checkedBlock ?? -1) || a.block - b.block);
      try {
        for (const lock of checks.slice(0, MAX_STATUS_CALLS)) {
          signal?.throwIfAborted();
          const swap = await rail.get(lock.id, { block: blockTag(head) });
          if (swap) {
            if (swap.token !== this.network.token.address || swap.lockerAddress !== lock.maker
                || swap.claimRecipientAddress !== lock.claimant || swap.amount !== lock.amount || swap.refundBlock !== lock.refundBlock) {
              throw new Error('The Ethereum RPC returned a swap that disagrees with its creation log.');
            }
            lock.status = swap.status;
          }
          lock.checkedBlock = head;
        }
      } catch (err) { failure ??= err; }
      signal?.throwIfAborted();

      const stats = [];
      const syncedAt = new Date(this.now()).toISOString();
      for (const [address, group] of byClaimant) {
        const record = summarize(group, now, syncedAt, cursor.block);
        if (record) stats.push([address, record]);
        await yieldTurn();
      }
      signal?.throwIfAborted();
      const next = {
        v: 1, locks: retained, stats, syncedBlock: cursor.block,
        caughtUp: data.caughtUp || cursor.block === head,
      };
      await writeSnapshot(this.home, this.file, next);
      this.#publish(next);
      if (failure) throw failure;
      return true;
    } finally { this.#syncing = false; }
  }
}

function summarize(locks, now, syncedAt, syncedBlock) {
  if (!locks.length || locks[0].time === undefined) return null;
  const since = new Date(locks[0].time).toISOString();
  const buyers = new Map();
  let activated = 0, refunded = 0, open = 0;
  for (let i = locks.length - 1; i >= 0; i--) {
    const lock = locks[i];
    if (lock.time === undefined) return null; // dates still being resolved within the time budget
    if (lock.time < now - 90 * DAY) break;
    if (lock.status === 'CLAIMED') activated++;
    if (lock.status === 'REFUNDED') refunded++;
    if (lock.status === 'PENDING') open++;
    const day = Math.floor(lock.time / DAY);
    if (!buyers.has(lock.maker)) buyers.set(lock.maker, day);
    else if (buyers.get(lock.maker) !== day) buyers.set(lock.maker, null);
  }
  let returningBuyers = 0;
  for (const day of buyers.values()) if (day === null) returningBuyers++;
  const closed = activated + refunded;
  return { since, activated, refunded, open, buyers: buyers.size, returningBuyers,
    refundedShare: closed ? Math.round(refunded * 100 / closed) : null, syncedAt, syncedBlock };
}
