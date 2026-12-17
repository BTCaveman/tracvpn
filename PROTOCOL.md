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
  key. Since 0.6 a client carries all its TCP flows in one connection (a session, section 11); with older exits every
  TCP flow gets its own connection.
- **First frame:** the first thing on each connection is one request frame: a 2-byte big-endian length, then UTF-8
  JSON, at most 4 KiB. The exit answers with one frame `{ ok: true, … }` or `{ ok: false, code, error }`.

## 2. Requests

| op | request | answer |
|---|---|---|
| `info` | `{ op: "info" }` | `{ ok, v: 2, operator, prices, fee: { bps, recipient }, epochSeconds, epoch, quotes, free?, label?, features? }` |
| `free` | `{ op: "free" }` | admits this device key for `free.sessionMinutes` if access is `open`, or `invite` and the key is invited |
| `subscribe` | `{ op: "subscribe", lockId, secret?, devices, salt }` | activates a PENDING tranche (with its secret), or joins a CLAIMED one |
| `connect` | `{ op: "connect", host, port }` | then raw bytes both ways: one TCP flow for a paid, free, or trial device |
| `session` | `{ op: "session", window? }` | since 0.7: `{ ok, mux: 1, window, maxFlows }`, then session frames (section 11) |

- `free` is `{ access: "open"|"invite", sessionMinutes?, dailyBytes? }`.
- `label` (since 0.4) is the operator's own text, at most 40 characters. It is shown, never trusted.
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
- The client begins trying each later tranche five epochs before it starts and checks service before sending its
  secret (§13). Every lock the exit never claims can be refunded to `ra` from its `re`.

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

## 9. Ethereum (since 0.5)

On the `ethereum` and `sepolia` networks, a tranche lock is a TapEthHTLC swap (`createSwap(token, amount, claimant,
refundAddress, hashlock, refundBlock, counterpartyHash)`), with:

- `token` = the TAP contract pinned for the network; `amount` = the tranche's share of the quoted price (18 decimals);
  no fee fields (quotes on Ethereum have `bps` 0 and `fr` null).
- `claimant` = the operator address in the quote (`ca`, lowercase 0x); `refundAddress` = the buyer.
- `hashlock` = SHA-256 of the tranche secret (32 bytes), as on Trac.
- Time: an epoch is 15 blocks (`floor(block / 15)`), 180 s like an MSB epoch. `refundBlock` = refund epoch x 15.
- `counterpartyHash` = SHA-256 of the lock metadata `md` (section 4). The contract does not store `md`, so the client
  sends it in `subscribe` as hex (`md`); the exit accepts the lock only if the hash matches. Exits refuse Ethereum
  subscribes without `md`.
- The lock ID is the contract's swap ID (keccak of chain, contract, maker, nonce), read from the `SwapCreated` log of
  the mined transaction. Before mining, a client journals the signed transaction hash.
- Quotes name the network as `net` = `eth` or `sepolia`; the directory topic is `tracvpn/directory/v1/<net>`.
- The exit claims with `claim(id, secret)` and pays the gas; the TAP always goes to the claimant. `refund(id)` works
  from `refundBlock` on and always pays the refund address.

## 10. Relays (since 0.5)

Blind relays use the blind-relay protocol HyperDHT uses for `relayThrough`. Relays may announce themselves on the
topic SHA-256(`tracvpn/relays/v1`). A client tries a direct connection first and uses a relay only after
HOLEPUNCH_ABORTED, HOLEPUNCH_DOUBLE_RANDOMIZED_NATS or REMOTE_NOT_HOLEPUNCHABLE.

## 11. Sessions (since 0.7)

A session is one connection that carries all of a device's TCP flows, so a new flow does not wait for a DHT lookup
and handshake. Paid, free, and trial devices can open sessions (at most 4 per device). The request names the client's receive window
per flow (`window`, 16 KiB to 1 MiB); the reply names the exit's. After the reply both sides send frames:

```
type u8 | flow id u32 BE | length u32 BE | payload
```

| type | name | direction | payload |
|---|---|---|---|
| 1 | OPEN | client to exit | JSON `{ host, port }`; flow ids are odd and chosen by the client |
| 2 | OPENED | exit to client | none: the exit reached the destination |
| 3 | REFUSE | exit to client | JSON `{ code, error }` (the same codes as a refused `connect`) |
| 4 | DATA | both | at most 64 KiB |
| 5 | FIN | both | none: the sender ends its half of the flow |
| 6 | RESET | both | none: abort the flow |
| 7 | WINDOW | both | u32 BE: credit returned |
| 8, 9 | PING, PONG | both, flow 0 | up to 8 bytes, echoed |

- Every OPEN is checked like a `connect`, including admission, destination policy, flow limits, and traffic caps.
- Flow control: a sender may have at most the receiver's window of a flow in flight that the receiver has not
  credited back with WINDOW. A peer that sends more ends the session. One slow destination holds up only its own flow.
- Unknown frame types are ignored, so later versions can add frames.
- A client that gets `bad_request` for `session` (an exit older than 0.6) uses one connection per flow.
- The session reply's `udp` says whether this device may use UDP (section 12). `info` lists `features`:
  `session`, `trial` (service test support), `udp` (UDP for paid plans) and `udp-free` (also for free devices).

## 12. UDP (since 0.7)

UDP rides the session. An association is opened with frames, and its datagrams travel as unreliable encrypted
messages on the same connection (UDX datagrams: no retransmission, no head-of-line blocking).

| type | name | direction | payload |
|---|---|---|---|
| 10 | UOPEN | client to exit | JSON `{}`; association ids are odd, chosen by the client (own number space) |
| 11 | UOPENED | exit to client | JSON `{}` |
| 12 | UREFUSE | exit to client | JSON `{ code, error }`; `udp_off` when this exit or plan has no UDP |
| 13 | UCLOSE | both | none |
| 14 | UDATA | both | address + datagram: a datagram too large for one unreliable message |

- Datagram message: `kind u8 (1) | association u32 BE | address | data`. Address: `atyp u8` (1 IPv4, 4 IPv6,
  3 name with a length byte) `| address | port u16 BE` (the SOCKS5 encoding). From the client it is the destination,
  from the exit the sender. Messages larger than 1320 bytes go as UDATA on the reliable stream instead.
- The exit uses one UDP socket per association for every destination (endpoint-independent mapping), and passes on
  datagrams only from addresses the association has sent to (address-dependent filtering). Peer-to-peer apps behind
  the VPN can still hole punch; strangers cannot reach the client.
- Destinations are checked by the same policy as TCP. Bytes count toward the same daily caps. Limits: associations per
  device and in total, datagrams per second per device, an idle timeout (2 minutes).
- Operators choose with `exit.udp`: `paid` (default: paid plans only), `all` (also free devices) or `off`.
- On the client, apps use SOCKS5 UDP ASSOCIATE (RFC 1928). The full-VPN mode feeds all UDP of the computer into it.

## 13. Service test before payment (since 0.7)

- An exit advertises `trial` in `info.features`. A secretless `subscribe` for a valid PENDING lock returns
  `needs_secret` and `admitted` (whether the device is already paid or free). The exit checks the lock in activation
  mode, verifies device membership, and checks and reserves paid capacity before offering a trial.
- When the device has no admission, the exit may include `trial: { seconds, bytes }` with the remaining budget.
  The trial accepts TCP through `session` (`trial: true`, `udp: false`) and `connect`, subject to normal destination
  policy. It permits up to 60 seconds, 2 MiB of payload across both directions and all flows, and four concurrent
  TCP flows per device. The reserved paid slot is held through the trial. Trial-only flows close when the budget
  runs out or the device is admitted. Trial traffic is excluded from paid and free accounting.
- The exit allows at most three trials per lock (so a test that failed during a short outage can be repeated) and
  at most three starts per device in a rolling hour. A repeat probe from
  the same device may see the remaining budget, which cannot increase. The in-memory lock records are capped and
  pruned at each lock's refund epoch. Restarting the exit clears trial state. A trial never creates a paid or free
  ledger entry.
- Before revealing a secret, the client uses the existing admission or trial to request HTTPS on port 443 from two
  randomly selected distinct hosts with normal hostname and certificate validation. Both must return a valid HTTP
  status line within 15 seconds. The client also withholds if fewer than 30% of at least ten recent user TCP flows
  received data. Its bounded history covers the last 30 minutes and excludes the probes themselves.
- A failed or unavailable test leaves the lock PENDING and refundable after its refund epoch. A running plan
  session tries again on its next tick while the claim margin allows. `plans.testBeforePaying` defaults to true.
  Setting it to false allows legacy exits without trial support to take a payment when the device has no admission.
  Older clients can ignore trial fields and use the existing subscription protocol.
