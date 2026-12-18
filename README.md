<img src="assets/icon.svg" width="72" alt="TracVPN icon: railroad tracks">

# TracVPN

> Community app on Trac Network. It is not made by, or affiliated with, Trac Systems.

A peer-to-peer VPN. You buy a **day pass** or a **monthly plan** from an exit operator and pay in **TAP on
Ethereum**, locked in a hash-lock escrow contract until the exit activates it (on Trac networks you pay TNK through
Trac's native escrow instead). Your apps then reach the internet through a SOCKS5 proxy on your own computer, over
end-to-end encrypted HyperDHT connections to the exit. There are no company servers and no accounts: your wallet pays
and receives refunds.

> **Status.** Paid plans run on Ethereum mainnet (TAP, through the TapEthHTLC escrow) and on Trac testnet. Trac
> mainnet waits for native HTLC on the public RPC. **Free exits** need no chain at all and work everywhere (see
> [Free exits](#free-exits)). On real networks the spending limit starts at 0: nothing can be bought until you raise it.

**Two modes.** By default only apps you set to use the proxy go through TracVPN; other apps, and DNS lookups in apps
without remote DNS, use your normal connection. **Everything mode** (since 0.7) sends all of your computer's traffic,
TCP and UDP, through TracVPN; it needs a small system helper installed once with an administrator prompt (see
[Everything mode](#everything-mode)).

## Quick start (Ethereum, TAP)

You need Node.js 22.13 or newer, some TAP and a little ETH (for network fees) on Ethereum.

```sh
git clone https://github.com/BTCaveman/tracvpn && cd tracvpn
npm ci --ignore-scripts
tracvpn init                                   # Ethereum and Trac wallets, device key; optional password
tracvpn doctor                                 # what is still missing, and how to fix it
tracvpn config limits.ethereumMaxPlanTap 25    # buying is off until you set a spending limit
tracvpn directory                              # listed exits; or get an exit key from its operator
tracvpn buy <exit key> --plan day              # shows the price, the ETH network fees and the terms; asks y/N
tracvpn connect                                # SOCKS5 proxy on 127.0.0.1:1080
```

Send TAP and a little ETH to the address `tracvpn init` printed. Your Ethereum wallet is a standard keystore file
(`eth-wallet.json`; MetaMask can import it). TracVPN reads Ethereum through free public RPCs, one at a time; to use your
own, set `TRACVPN_ETH_RPC_URL` (in AgentHub: Settings, "Your own Ethereum RPC") or `tracvpn config ethRpcUrl https://...`.
A day pass costs about 300,000 gas in all (one approval and one lock); the exit pays the gas of activating it.

In AgentHub, TracVPN opens on its dashboard: connect, browse exits, buy, refund and change settings there.

## Quick start on a Trac network (TNK)

You need Node.js 22.13 or newer.

```sh
git clone https://github.com/BTCaveman/tracvpn && cd tracvpn
npm ci --ignore-scripts                                # see "Dependencies" below
npm link                                               # optional: puts "tracvpn" on your PATH

tracvpn init        # wallet + device key; asks for an optional wallet password (recommended)
tracvpn doctor      # says what is still missing, and how to fix it
```

`doctor` usually leaves two steps:

1. **A Trac node.** `tracvpn config rpcUrl <url>` (see [Get a Trac node](#get-a-trac-node)).
2. **Test TNK.** Send some to the address `tracvpn init` printed (see [Get test TNK](#get-test-tnk)).

Then, with an exit key from an exit operator:

```sh
tracvpn info <exit key>                        # operator, prices, and the full cost of each plan
tracvpn exits add work <exit key>              # optional: a short name for it
tracvpn buy work --plan day                    # shows the full cost and the terms, asks y/N, then pays
tracvpn connect                                # SOCKS5 proxy on 127.0.0.1:1080, prints app settings
tracvpn check                                  # in another terminal: the address websites now see
```

Point an app at the proxy:

- **curl**: `curl --proxy socks5h://127.0.0.1:1080 https://example.com` (`socks5h` resolves names at the exit)
- **Firefox**: Settings → Network Settings → Manual proxy → SOCKS Host `127.0.0.1`, port `1080`, SOCKS v5, and tick
  "Proxy DNS when using SOCKS v5"
- **Chrome**: start it with `--proxy-server="socks5://127.0.0.1:1080" --force-webrtc-ip-handling-policy=disable_non_proxied_udp`

Browsers can still show a website your real IP address through WebRTC (calls and video), which uses UDP and skips
the proxy. The Chrome flag above stops that. In Firefox, set `media.peerconnection.enabled` to `false` in
`about:config`.

Other apps on your computer can use the proxy too. `tracvpn connect --auth` adds a generated username and password.

Without a terminal (scripts, agents), `buy` never asks: it needs `--yes` and `--max-total <amount>` (in the plan's token), and pays
only if the total is at most that.

## Plans and payment

| Plan | Length | Escrow locks |
|------|--------|--------------|
| Day pass | 480 epochs (≈ 24 h) | One lock |
| Monthly | 14,400 epochs (≈ 30 days) | Four locks of 7.5 days each |

- **Ethereum.** The plan price is in TAP. You pay network fees in ETH for each lock and for the token approval
  if one is needed. The quote shows the fees before you confirm.
- **Trac.** The price is in TNK and the network fee is **0.03 TNK** per lock. A 1.5 TNK day pass costs **1.53 TNK**
  and a 20 TNK month costs **20.12 TNK**. Current exits take no platform fee. A legacy exit that still quotes a
  5% platform fee lists it separately, and that fee comes back with a refund.
- **The plan starts when you fund its first lock.** TracVPN tests two HTTPS destinations through the exit before
  releasing each part's secret. The first test uses a short TCP trial. For later parts, TracVPN can use your existing
  admission and also checks whether your recent TCP connections received data.
- **If the test fails**, TracVPN keeps the secret and shows when the part can be refunded. A running plan session
  retries the test until the claim deadline approaches. If the first part fails during purchase, the later parts
  stay unfunded. `tracvpn plans` shows which parts were withheld and `tracvpn refund` shows when they can be refunded.
  The exit allows up to three tests per payment, so a test that failed during a short outage can be repeated. Once the
  first part is active, pay the missing parts with Plans, "Pay the remaining parts" (agents: `vpn_complete_quote`,
  then `vpn_complete`; CLI: `tracvpn plans --complete <planId>`).
- **Older exits.** `tracvpn info` and `tracvpn directory` show test support. By default, buying or renewing requires
  trial support. `tracvpn config plans.testBeforePaying false` allows legacy exits that cannot carry a trial before
  the first payment. TracVPN still tests when the exit provides a trial or the device is already admitted.
- **Signed prices.** Every price comes as a quote signed by the exit's key and is written into the lock. A paid plan
  keeps its terms even if the operator changes prices later.
- **Devices.** A plan covers this device plus up to 2 more, fixed when paying (`--device <key>`, where the key comes
  from `tracvpn address` on that device). Move the plan to them with `tracvpn plans share <planId>` here and
  `tracvpn plans add <token>` there. The token carries no secrets.
- **Refunds.** A lock the exit never activated can be refunded after its refund time, about 1 hour after the first
  part starts or about 1 day after a later part starts. `tracvpn refund` shows exactly what comes back.
  **Activated parts are not refundable**, even if the exit goes offline later. Network fees are never returned.
  Your wallet can refund your locks even if this computer lost its plan records.
- **Interrupted purchases.** If paying is interrupted (crash, sleep, lost connection), TracVPN blocks buying again
  until `tracvpn plans --recover` has checked what reached the chain. That way you never pay twice by accident.

Fees and plan lengths are fixed in the code (`src/fee.mjs`, `src/plans.mjs`). Platform tips, and the legacy 5% fee
of older exits, go to `trac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gs5h25m7` on mainnet, and to the same
key as `testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt` on testnet. On Ethereum (and Sepolia),
platform tips in TAP go to `0xE4a4AA10d8465c087c34E5E9c3e849C5cdfe2E6d` (`src/app.mjs`).

## Get a Trac node

TracVPN talks to the chain through an MSB 0.3 RPC endpoint with native HTLC. Use one you trust: it tells TracVPN the
state of your locks. You can run your own, bound to localhost only:

```sh
cd node_modules/trac-msb
node msb.mjs --stores-directory ~/.tracvpn/msb-testnet --rpc --host 127.0.0.1 --port 5170 --network testnet
tracvpn config rpcUrl http://127.0.0.1:5170
```

`tracvpn config checkRpcUrl <url>` adds a second, independent node. Exits then claim only when both agree.

## Get test TNK

Test TNK has no value. Get some from the Trac community's testnet faucet or channels (see tracsystems.io), and send
it to your `testtrac1…` address. `tracvpn balance` shows when it has arrived.

## Run an exit

An exit sells plans and forwards paying clients' traffic **from your internet connection**. Websites, abuse
desks and authorities will see your IP address. Only run one where you are allowed to: check your ISP's or host's
terms and your local law, and consider a VPS rented for the purpose. The operator is responsible for what they
relay.

With an agent, ask it to set up an exit: it uses `vpn_exit_setup` (paid plans, free access, or both) on the running
service and gives you the exit key; nothing needs a restart. In the dashboard: Settings, "Run an exit". In a terminal:

```sh
tracvpn config exit.prices.day 2              # TAP on Ethereum (the default network); on Trac: TNK, at least 0.6
tracvpn config exit.prices.month 25
tracvpn config exit.payoutAddress <0x…>       # optional: where earnings go (default: this wallet)
tracvpn config exit.dailyGbCap 20             # optional: fair-use cap per plan per day
tracvpn config exit.maxPaidDevices 100        # optional: concurrent paid devices (default 0, uncapped)
tracvpn config exit.capacityMbps 250          # optional: combined traffic capacity for load reporting (default 0, unknown)
tracvpn config exit.enabled true              # prints the exit key to give clients
tracvpn exit                                  # runs until Ctrl-C (or: tracvpn start, the background service)
```

On Ethereum the exit collects each plan payment with a transaction paid in ETH from its wallet, so keep a little ETH
there (`tracvpn status` warns when it runs low). Without ETH it can still offer free access.

An exit reports coarse load based on device caps and the last 30 seconds of TCP and UDP traffic. Load is medium at
50% and high at 80% of an available access mode's cap or the configured traffic capacity. The paid and free full flags
indicate which device caps have been reached. Overall load is full when every offered access mode is full.
Slots reserved during activation count toward the paid cap. Expired admissions clear at the exit's next sweep.
`capacityMbps` affects the signal only. Check your load and settings with `vpn_exit_status`.

A paid-full exit offers no quotes. A purchase stops before locking funds if it discovers the exit is full. If the
last slot fills after the first lock, the exit refuses activation, and the buyer can use `tracvpn refund` after that
lock's refund time. Already admitted devices can activate later parts of their plans even when the exit is full.

What the exit enforces:

- It never connects to private, loopback, link-local, CGNAT, multicast, reserved or cloud-metadata addresses, nor to
  any address or network of its own machine. This covers IPv4-mapped, NAT64, 6to4, Teredo and SIIT forms of IPv6.
- It resolves names itself and connects to the exact address it checked, so DNS rebinding cannot get round the block
  list. A name with any blocked address is refused, and only fully qualified public names are accepted.
- IPv4 only, unless `exit.ipv6 true`.
- It refuses the ports Tor exits refuse by default: mail (25, 465, 587), NNTP, Windows file sharing and common
  file-sharing ports.
- It limits connections per device, per plan and in total, caps handshakes from strangers, and times out idle flows.
- It logs no destinations, secrets or payloads. It keeps byte counts per device only.
- It keeps a ledger of the plans it admitted, so a restart does not cut paying clients off.

## Free exits

An operator can offer an exit **for free**: no plan, no payment, no platform fee, and no Trac RPC on either side.
That is how TracVPN runs on mainnet before mainnet serves HTLC escrow.

Client:

```sh
tracvpn directory                  # listed exits with their terms, load and response time
tracvpn info <exit key>            # shows load, prices and whether free access is open or by invitation
tracvpn connect --exit <exit key>  # SOCKS5 proxy on 127.0.0.1:1080; the admission renews itself while it runs
```

For an invite-only exit, first send the operator your **device key** (`tracvpn address`).

Operator (the same rules as [Run an exit](#run-an-exit) apply: the traffic leaves from your IP address):

```sh
tracvpn config exit.free invite                 # recommended; "open" (anyone with the key) asks you to confirm
tracvpn config exit.invites <key>,<key>         # device keys allowed when exit.free is invite
tracvpn config exit.freeDailyGbCap 1            # per free device per UTC day (default 1 GB; "off" for none)
tracvpn config exit.freeMaxDevices 50           # free devices at once (default 50)
tracvpn config exit.listed true                 # optional: appear in "tracvpn directory" (default: not listed)
tracvpn config exit.label "Berlin, home fiber"   # optional: a short name shown in the directory
tracvpn config exit.enabled true
tracvpn exit
```

- **The directory** has no server. A listed exit announces its key on the peer-to-peer network (HyperDHT) and
  re-announces every 10 minutes; `tracvpn directory` looks the listings up and asks each exit for its own signed
  terms. TracVPN shows the exit's load, whether paid or free admission is full, and its own measurement of the
  round-trip time in milliseconds. It sorts exits with available access first, then by load, round-trip time and
  label. Older exits show unknown load. Invitation-only access still requires an invitation from the operator.
  Labels are the operators' own words. With `open`, anyone who finds the listing can try to join.
- **Escrow track record.** On Ethereum and Sepolia, `tracvpn directory` and `tracvpn info` show the first observed
  TAP escrow lock for the exit's payout address, followed by 90 days of claimed, refunded and open locks and
  distinct buyer addresses. A returning buyer made locks on at least two UTC dates. Refund share is the percentage
  of closed locks that refunded. The running TracVPN service builds the cache in the background. The listing shows
  when it is syncing or has observed no locks. The cache keeps up to 50,000 locks per network for up to 365 days.
  The record includes CrossDEX swaps to the same address and is unavailable on Trac. Operators can buy from
  themselves at a cost, and a new payout address begins a new record. The record starts with TracVPN's first
  Ethereum payments (17 Dec 2026). Free public Ethereum RPCs serve only about the last day of history, so a computer
  that was off for longer fills the gap slowly or not at all; with your own Ethereum RPC it fills in at once.
- An exit with free access and **no prices** never contacts a Trac RPC. With prices too, it also sells plans; if the
  RPC is down it starts free-only and says why.
- **Invite** lets in only the device keys you listed. **Open** lets in anyone who has your exit key, so a stranger's
  traffic leaves from your IP address. Start with invite. Setting `open` needs `--confirm-open` (or a yes when
  asked), so it is never switched on by accident.
- A free admission lasts an hour and the client renews it. Removing a key, or turning `exit.free` off and restarting,
  cuts the device off at the next sweep (within a minute).
- Free devices get the same destination blocks, flow limits and no-logging as paying ones, plus the daily cap.

## Tips

Say thanks to an exit's operator (for example after using their free exit), or support TracVPN itself:

```
tracvpn tip <exit> 1          # tip the exit's operator 1 TNK (the address comes from the exit)
tracvpn tip --platform 1      # tip TracVPN
tracvpn tips                  # tips you sent and whether they confirmed
```

- A tip is a plain TNK transfer, sent at once. It **cannot be refunded or undone**. The 0.03 TNK network fee is added.
- TracVPN shows the total (tip + network fee) and your balance, and asks before sending.
- On mainnet, tips go through Trac's public RPC (`https://tracapi.trac.network`), which relays transfers. It needs
  no HTLC, so tips work today, with free exits. On testnet they use `rpcUrl`. To use another RPC:
  `tracvpn config tips.rpcUrl <url>` (`default` to go back).
- Each tip is capped at 5 TNK on mainnet and 10 on testnet. Change it with `tracvpn config tips.maxTnk <TNK>`.
- Sending the same tip again within 2 minutes is refused, so a double click never pays twice.
- Every tip is logged in `tips.json` before it is sent, with its transaction ID.

## Everything mode

All of the computer's traffic goes through TracVPN: TCP and UDP (DNS, calls, games, peer-to-peer apps), not only apps
set to use the proxy.

AgentHub 0.2.49 or later verifies and stages the native helper for Windows, macOS and Linux on x64 and ARM64.
With TracVPN running, choose **Install helper** in the dashboard or use the CLI and approve the system prompt.
See [the helper guide](docs/HELPER.md) for standalone builds, removal and platform verification.

```sh
tracvpn helper install     # once: your system asks for administrator approval
tracvpn everything on      # then connect as usual
tracvpn leak-check         # what the internet sees, inside and outside the proxy
```

- **The system helper** (`tracvpn-helper`, Rust, in `helper/`) is a small service. While Everything mode is on it
  creates a virtual network adapter (Wintun on Windows, utun on macOS, a TUN device on Linux), sends all traffic into
  it and from there into TracVPN, points DNS at public resolvers reached through the exit, and blocks IPv6. When
  Everything mode goes off, when TracVPN stops sending keep-alives, or after a crash, it restores the network exactly.
  Only your account can control it (a named pipe or socket restricted to you). `tracvpn helper uninstall` removes it.
- **What stays direct:** your local network (printers, the router), and TracVPN's own encrypted link to the exit (its
  peer-to-peer socket is bound to your physical network address, which the helper keeps out of the tunnel).
- **Peer-to-peer apps keep working.** UDP from each app port leaves the exit from one stable port (endpoint-independent
  mapping), and answers come back from any address the app has sent to, so hole punching works through the exit.
- **It needs UDP at the exit.** Exits carry UDP for paid plans by default (`exit.udp`: `paid`, `all` or `off`). On an
  exit without UDP for your connection, Everything mode stays off and the proxy keeps working.
- **Not carried:** ICMP (ping). IPv6 only with `vpn.ipv6 tunnel` on exits that have IPv6.
- **If the exit stops answering**, TracVPN tries to reconnect for about 15 seconds. Then, by default, it brings your
  normal internet back (not protected) and turns Everything mode on again by itself when the exit answers. To keep
  blocking instead (a kill switch: no internet until the exit answers or you turn Everything mode off), set
  `tracvpn config vpn.linkLoss block` or choose **If the exit stops answering > Keep blocking** in the dashboard.
- **If your network changes** (Wi-Fi to Ethernet, another network, a new address), TracVPN notices within a few
  seconds and reconnects on the new network, retrying while it comes up.
- **Name lookups stay in the tunnel.** On macOS, encrypted DNS that the system sets up by itself, lookups sent to the
  Wi-Fi's or Ethernet's own resolver, and new connections that an app pins to a network interface are refused outside
  the tunnel while Everything mode is on (your local network stays reachable).
- **If TracVPN itself stops**, the helper restores your normal connection within about 20 seconds.
- **Status:** Everything mode passed end-to-end checks on Windows x64 and ARM64 and Ubuntu ARM64 and x64. macOS: see
  [platform verification](docs/HELPER.md#platform-verification).

### Open the dashboard, turn Everything mode off

- **Dashboard:** from AgentHub (TracVPN's page), or run `tracvpn dashboard`: it opens your browser (the sign-in link
  works once, for 60 seconds). The dashboard runs on your own computer, so it opens even when the internet does not work.
- **Turn Everything mode off:** the **Protect** row in the dashboard (choose *Only chosen apps*), or
  `tracvpn everything off`, or `tracvpn disconnect`.
- **If nothing else works:** `tracvpn-helper down` takes the tunnel down at once and restores your network; it needs no
  administrator password. The helper lives at `/Library/PrivilegedHelperTools/tracvpn-helper` (macOS),
  `/usr/local/libexec/tracvpn-helper` (Linux) and in TracVPN's `.agenthub-bin` folder (Windows). Quitting TracVPN or
  restarting the computer also restores the network.

## Blind relays

When your computer and an exit cannot reach each other directly (both behind hard NATs), TracVPN goes through a
**blind relay**: it forwards the encrypted connection without being able to read it. Clients use the project's relays
by default (`tracvpn relays` shows them; `tracvpn config relays <key>` picks others; `off` disables relaying). Anyone
can run one: `tracvpn relay`, the AgentHub feature "Run a blind relay", or a server with the systemd unit in
[docs/RELAY.md](docs/RELAY.md).

## Use with AgentHub

TracVPN is packaged for AgentHub (`agenthub.json`). AgentHub runs `tracvpn start` as a background service, and agents
use the `vpn_*` MCP tools described in [SKILL.md](SKILL.md). An agent can do everything for its user: use free and paid
exits, install the system helper and turn on Everything mode, run an exit (paid, free or both) or a blind relay, share
a plan with the user's other devices and change any setting, all on the running service. Money tools (`vpn_buy`,
`vpn_renew`, `vpn_refund`, `vpn_tip`) need the exact amount the user approved, and every purchase stays within the
spending limit, which an agent changes only to a value the user names (`vpn_spending_limit`). Secrets (the wallet
password, your own Ethereum RPC) are set in AgentHub, never in chat. The exit and the relay also have AgentHub
switches ("Run an exit", "Run a blind relay"); either the switch or the setting turns them on.

## Your data

Everything is in `~/.tracvpn` (or `$TRACVPN_HOME`, or `--data <dir>`). The folder is 0700 and every file 0600.
TracVPN refuses a data folder or key file that other users can read.

| File | What it is | Back it up? |
|------|-----------|-------------|
| `eth-wallet.json` | Ethereum wallet (the default network): pays plans in TAP and fees in ETH, receives refunds and earnings | **Yes** |
| `wallet/keypair.json` | Trac wallet: pays on Trac networks; its key also encrypts the plan store | **Yes** |
| `plans.json` (+ `.bak`) | your plans, with lock secrets encrypted by a key derived from the wallet | **Yes** |
| `device-key.json` | this computer's VPN identity | optional |
| `exit-key.json` | an exit's identity; clients pay this key | **Yes**, if you run an exit |
| `exit-ledger.json` | the plans an exit admitted (survives restarts) | **Yes**, if you run an exit |
| `relay-key.json` | a blind relay's identity | optional |
| `config.json` | settings | optional |
| `tips.json` | tips you sent, with transaction IDs | optional |

Wallet password: set `TRACVPN_WALLET_PASSWORD_FILE` to a 0600 file holding it, or `TRACVPN_WALLET_PASSWORD`, or type
it when asked. TracVPN removes both variables from its environment once read.

## Commands

```
tracvpn init | address | balance | status | doctor
tracvpn config [<key> <value>]
tracvpn exits [add <name> <exitKey> | remove <name>]
tracvpn directory
tracvpn info <exit>
tracvpn buy <exit> --plan day|month [--max-total <TNK>] [--device <key>]... [--yes]
tracvpn connect [--plan-id <id>] [--port 1080] [--auth]
tracvpn check [--port 1080] [--auth <user:pass>]
tracvpn plans [--recover | --complete <planId> | share <planId> | add <token>]
tracvpn refund [<planId|lockId|all>] [--yes]
tracvpn tip <exit> <TNK> | tracvpn tip --platform <TNK> [--yes]
tracvpn tips
tracvpn exit
tracvpn start | stop | health | mcp | key info | version
tracvpn help [<command>]
```

Every command takes `--json`, `--data <dir>` and `--help`. Exit codes: 0 ok, 1 error, 2 usage, 10 paid but not
active yet, 11 paid only in part.

## Dependencies

`trac-msb` is pinned to an exact commit. `npm ci --ignore-scripts` installs without running any package's install
scripts; TracVPN does not need them (its native modules ship prebuilt). Use npm 11; npm 12 refuses the tarball
dependencies Trac packages use.

## Development

```sh
npm ci --ignore-scripts
npm test     # unit and end-to-end tests, all on this machine (127.0.0.1 HyperDHT testnet and a mock MSB)
```

See [SECURITY.md](SECURITY.md) to report a vulnerability, [THREAT_MODEL.md](THREAT_MODEL.md) for what TracVPN
protects against, and [CHANGELOG.md](CHANGELOG.md).

## Not built yet

- A kill switch for when TracVPN itself is down (the `vpn.linkLoss block` setting covers an exit that stops answering)
- Pay-per-GB plans
- Exit directory and reputation
- Operator bonds
- Mainnet (waits for MSB 0.3 on mainnet)

## License

MIT
