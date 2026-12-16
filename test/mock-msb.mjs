// An in-memory MSB 0.3 RPC for tests, following the apply rules read from trac-msb 0.3.0-beta.8:
//   HTLC_LOCK  debits the locker am + fa + network fee; needs re >= current epoch + 1 (HTLC_MIN_LOCK_DURATION_EPOCHS)
//   HTLC_CLAIM credits am to ca and fa to fr, charges no network fee; only before re, only with the right preimage
//   HTLC_REFUND returns am + fa to ra, charges no network fee; only at or after re
// Unknown routes answer {"error":"Not Found"} like the real router; a missing escrow answers "HTLC <id> not found.".
import { createHash } from 'node:crypto';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { WalletProvider } from 'trac-wallet';

export const NETWORK_FEE = 30_000_000_000_000_000n;
const sha = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const config = createConfig(ENV.TESTNET1);
export const newWallet = () => new WalletProvider(config).generate({ derivationPath: config.derivationPath });

export function mockMsb({ epoch = 1000n, balances = {}, htlc = true } = {}) {
  const state = { epoch: BigInt(epoch), balances: new Map(Object.entries(balances).map(([a, v]) => [a, BigInt(v)])), escrows: new Map(), posted: [] };
  const bal = a => state.balances.get(a) ?? 0n;
  const credit = (a, v) => state.balances.set(a, bal(a) + v);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const notFound = () => json({ error: 'Not Found' }, 404);

  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/v1/txv') return json({ txv: '07'.repeat(32) });
    if (path === '/v1/fee') return json({ fee: NETWORK_FEE.toString() });
    if (path.startsWith('/v1/balance/')) return json({ address: path.slice(12), balance: bal(path.slice(12)).toString() });
    if (!htlc) return notFound();
    if (path === '/v1/current-epoch') return json({ current_epoch: state.epoch.toString() });
    if (init.method === 'POST') {
      const payload = JSON.parse(Buffer.from(JSON.parse(init.body).payload, 'base64').toString());
      state.posted.push({ path, payload });
      if (path === '/v1/htlc') {
        const h = payload.hlo;
        const am = BigInt('0x' + h.am), fa = BigInt('0x' + h.fa), re = BigInt('0x' + h.re);
        if (re < state.epoch + 1n) return json({ error: 'refund epoch too soon' }, 400);
        if (fa > 0n && !h.fr) return json({ error: 'fee without recipient' }, 400);
        const total = am + fa + NETWORK_FEE;
        if (bal(payload.address) < total) return json({ error: 'insufficient balance' }, 400);
        credit(payload.address, -total);
        state.escrows.set(h.tx, {
          lockId: h.tx, status: 'PENDING', lockerAddress: payload.address,
          claimRecipientAddress: h.ca, refundRecipientAddress: h.ra,
          amount: am.toString(), additionalFeeAmount: fa.toString(), additionalFeeRecipientAddress: h.fr ?? null,
          hashLock: h.hl, refundEpoch: re.toString(), metadata: h.md ?? null, preimage: null,
        });
        return json({ result: { tx: h.tx } });
      }
      const m = /^\/v1\/htlc\/([0-9a-f]{64})\/(claim|refund)$/.exec(path);
      if (!m) return notFound();
      const e = state.escrows.get(m[1]);
      if (!e || e.status !== 'PENDING') return json({ error: 'not pending' }, 400);
      if (m[2] === 'claim') {
        const pi = payload.hco.pi;
        if (state.epoch >= BigInt(e.refundEpoch)) return json({ error: 'claim window expired' }, 400);
        if (sha(pi) !== e.hashLock) return json({ error: 'bad preimage' }, 400);
        credit(e.claimRecipientAddress, BigInt(e.amount));
        if (e.additionalFeeRecipientAddress) credit(e.additionalFeeRecipientAddress, BigInt(e.additionalFeeAmount));
        Object.assign(e, { status: 'CLAIMED', preimage: pi });
      } else {
        if (state.epoch < BigInt(e.refundEpoch)) return json({ error: 'refund epoch not reached' }, 400);
        credit(e.refundRecipientAddress, BigInt(e.amount) + BigInt(e.additionalFeeAmount));
        e.status = 'REFUNDED';
      }
      return json({ result: { ok: true } });
    }
    const g = /^\/v1\/htlc\/([0-9a-fA-F]{64})$/.exec(path);
    if (g) {
      const e = state.escrows.get(g[1].toLowerCase());
      return e ? json({ htlc: { ...e } }) : json({ error: `HTLC ${g[1].toLowerCase()} not found.` }, 404);
    }
    return notFound();
  };
  return { state, fetchImpl, bal };
}
