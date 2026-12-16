# TracVPN protocol

This is the protocol between TracVPN clients and exits, for other implementations and for auditors. The code is the
reference (`src/exit.mjs`, `src/client.mjs`, `src/quote.mjs`, `src/subscription.mjs`, `src/plans.mjs`,
`src/directory.mjs`, `src/io.mjs`). Where this text and the code disagree, the code wins.

## 1. Keys and transport

- **Exit key:** an ed25519 key pair (HyperDHT). Its 32-byte public key, as 64 hex characters, is the exit's address.
  It also signs quotes.
- **Device key:** an ed25519 key pair for each client device, and by default a fresh one for each plan. It
  authenticates the client in the HyperDHT handshake, so the exit always knows which device it is talking to.
- **Wallet:** a Trac address that pays and receives refunds (client), or receives payment (the operator's `ca`).
- **Transport:** every connection is a HyperDHT (Noise IK) end-to-end encrypted stream from a device key to the exit
  key, and every TCP flow gets its own connection.
- **First frame:** the first thing on each connection is one request frame: a 2-byte big-endian length, then UTF-8
  JSON, at most 4 KiB. The exit answers with one frame `{ ok: true, … }` or `{ ok: false, code, error }`.

## 2. Requests

| op | request | answer |
|---|---|---|
| `info` | `{ op: "info" }` | `{ ok, v: 2, operator, prices, fee: { bps, recipient }, epochSeconds, epoch, quotes, free?, label?, pricesUsd?, bond? }` |
| `free` | `{ op: "free" }` | admits this device key for `free.sessionMinutes` if access is `open`, or `invite` and the key is invited |
| `subscribe` | `{ op: "subscribe", lockId, secret?, devices, salt }` | activates a PENDING tranche (with its secret), or joins a CLAIMED one |
| `connect` | `{ op: "connect", host, port }` | then raw bytes both ways: one TCP flow, only for an admitted device |

- `free` is `{ access: "open"|"invite", sessionMinutes?, dailyBytes? }`.
- `label` (since 0.4) is the operator's own text, at most 40 characters. It is shown, never trusted.
- `pricesUsd` (since 0.5): `{ day?, month? }` in US dollars ("3.50"), for plans the exit prices in dollars. `prices`
  and the signed `quotes` are always in TNK: the exit converts at its confirmed price when it answers. Shown, never
  trusted; the client pays only what the signed quote says.
- `bond` (since 0.5): `{ address, sig }`, an ed25519 signature by `address`'s Trac key over
  `"tracvpn/bond/v1\n<exit key hex>\n<address>"`. Valid only when `address` equals `operator`. Clients show the TNK
  held at that address and may hide exits below a minimum (see §6).
- An exit with no working chain answers `info` with free terms only (no prices, no quotes).

## 3. Quotes

A quote is the exit's signed offer for a plan:

```
terms = { net, ca, plan, price, bps, fr, n, p, exp }
sig   = ed25519(exitKey, JSON.stringify(["tracvpn/quote/1", net, ca, plan, price, bps, fr|null, n, p, exp]))
```

| field | meaning |
|---|---|
| `net` | address prefix: `trac` or `testtrac` |
| `ca` | operator payout address |
| `price` | in base units (10⁻¹⁸ TNK), as a string |
| `bps` / `fr` | platform fee in basis points, and its recipient |
| `n` / `p` | number of tranches, and epochs per tranche |
| `exp` | the epoch after which the quote can't start a plan (now + 10) |

- **Plans:** `day` is 480 epochs in 1 tranche; `month` is 14,400 epochs in 4 tranches. One epoch is about 180 s.
- **Platform fee:**
  - 0.4 exits quote `bps: 0, fr: null`.
  - 0.3 exits quote `bps: 500` to the published recipient.
  - Clients from 0.4 accept either; any other fee terms are refused.

## 4. Locks (paid plans)

Each tranche is one native Trac HTLC lock. Its MSB-signed metadata binds everything:

- `ca`: payee; `am`: this tranche's share of the price; `fa` / `fr`: fee and its recipient; `ra`: the client.
- `hl = sha256(secret)`: each tranche has its own random secret.
- `re`: the refund epoch, which is the tranche start plus its claim window: 20 epochs for the first tranche, 480 for
  later ones.
- `md = { v, plan, s, k, n, p, price, bps, exp, dc, sig }`: the plan start, the tranche index, the quote and its
  signature, and `dc`.
- `dc = sha256(salt ‖ sorted device keys)`: a commitment to up to 3 device keys. The salt stays with the client, so
  device keys never appear on chain.

**How a lock is checked and used**
- An exit checks a lock against the quote signed into it, never against its current prices. So price changes or
  restarts can't lock out a paid plan.
- It refuses a lock with a short price, a short fee, a bad quote signature or a wrong window.
- It claims the lock with the secret and admits the plan's devices until the tranche ends, plus 3 epochs of grace.
- The client hands over each later tranche's secret only 5 epochs before that tranche starts. An exit that stops
  serving therefore gets at most the tranche in progress. Every later lock refunds to `ra` after its `re`.

## 5. Free access

- `exit.free` is `off`, `invite` (only listed device keys) or `open` (any device key).
- Free devices are judged by wall-clock time, not by chain epochs. Each admission lasts `sessionMinutes`, and the
  client renews it while connected.
- Each device has a daily byte cap, and there is a limit on free devices at once.
- No payment and no chain are involved.

## 6. Directory (since 0.4)

- An exit with `exit.listed` announces its exit key on the HyperDHT topic `sha256("tracvpn/directory/v1/<net>")`. It
  re-announces every 10 minutes (DHT records expire after about 20 minutes), and unannounces when it stops.
- A client looks the topic up and sends each key an `info` request (§2). Only exits that answer, with valid terms,
  for the client's network, are shown.
- A listing is only a key. Everything shown about it comes from the exit and is checked like any `info` answer.
- Deposits (since 0.5): for an exit whose `info` carries a valid `bond`, the client reads the TNK held at `operator`
  from a Trac RPC and shows it. With `directory.minBondTnk` set, it hides exits holding less, or with no valid bond.
  Nothing is locked: the deposit stays in the operator's wallet.

## 7. Tips (since 0.4)

- A tip is a plain Trac transfer (not an HTLC) to an exit's `operator`, or to the published platform address. It is
  sent through a Trac RPC: on mainnet `https://tracapi.trac.network` by default.
- Tips are not part of the client–exit protocol. They are recorded only in the sender's `tips.json`.

## 8. Compatibility

- **New features** add an `op`, an optional answer field, or a new quote fee value that clients accept. Old clients
  ignore unknown answer fields.
- **Incompatible changes** need a new quote tag (`tracvpn/quote/2`), or a new `v` in `info`.
- **0.3 and 0.4:** 0.3 clients refuse 0.4 exits' fee-free quotes. Paid plans are testnet-only, and clients update
  through AgentHub. Free access and `info` are unchanged.
