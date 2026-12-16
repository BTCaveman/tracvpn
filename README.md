<img src="assets/icon.svg" width="72" alt="TracVPN icon: railroad tracks">

# TracVPN

> Community app on Trac Network. It is not made by, or affiliated with, Trac Systems.

A peer-to-peer VPN on Trac Network. You buy a **day pass** or a **monthly plan** from an exit operator and pay in
TNK through Trac's native hash-lock escrow (HTLC). Your apps then reach the internet through a SOCKS5 proxy on your
own computer, over end-to-end encrypted HyperDHT connections to the exit. There are no company servers and no
accounts: your Trac wallet pays and receives refunds.

> **Status.** Paid plans need Trac's MSB 0.3 (native HTLC). As of 2026-12-15 the public mainnet RPC does not serve
> HTLC, so paid plans run on testnet only, and the mainnet spending limit starts at 0 TNK. **Free exits** need no
> chain at all, so they work on mainnet now (see [Free exits](#free-exits)).

**What it is not.** TracVPN is a proxy, not a system-wide VPN. Only apps you set to use the proxy go through it.
Other apps, and DNS lookups in apps without remote DNS, use your normal connection.

## Quick start (testnet)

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
- **Chrome**: start it with `--proxy-server="socks5://127.0.0.1:1080"`

Other apps on your computer can use the proxy too. `tracvpn connect --auth` adds a generated username and password.

Without a terminal (scripts, agents), `buy` never asks: it needs `--yes` and `--max-total <TNK>`, and pays only if
the total is at most that.

## Plans and payment

| Plan | Length | Paid as | Locks (network fees) |
|------|--------|---------|----------------------|
| Day pass | 480 epochs (≈ 24 h) | one lock | 1 × 0.03 TNK |
| Monthly | 14,400 epochs (≈ 30 days) | four weekly locks, all paid up front | 4 × 0.03 TNK |

- **Total cost** = the operator's price + **0.03 TNK** Trac network fee per lock. TracVPN takes **no fee**: the
  operator receives the whole price. Example: a 1.5 TNK day pass costs 1.5 + 0.03 = **1.53 TNK**; a 20 TNK month
  costs 20 + 0.12 = **20.12 TNK**. TracVPN is supported by tips (`tracvpn tip --platform <TNK>`).
- Exits that have not updated from 0.3 still add a 5% platform fee. The quote shows it on its own line before you
  pay, and it comes back with a refund like the price.
- **The plan starts when you pay**, not when you first connect.
- **Activation.** Each lock has its own secret. Your computer gives the exit the secret of week 1 right away, and of
  each later week shortly before it begins. The exit checks the lock on chain and claims it. A monthly plan's later
  weeks are released only while TracVPN runs on one of your devices.
- **Signed prices.** Every price comes as a quote signed by the exit's key and is written into the lock. A paid plan
  keeps its terms even if the operator changes prices later.
- **Devices.** A plan covers this device plus up to 2 more, fixed when paying (`--device <key>`, where the key comes
  from `tracvpn address` on that device). Move the plan to them with `tracvpn plans share <planId>` here and
  `tracvpn plans add <token>` there. The token carries no secrets.
- **Refunds.** A lock the exit never activated returns to your wallet in full (price and fee) after its refund time:
  about 1 hour after it should have started. `tracvpn refund` shows exactly what comes back before doing anything.
  **Activated parts are not refundable**, even if the exit goes offline later. The 0.03 TNK network fees are never
  returned. Your wallet can refund your locks even if this computer lost its plan records.
- **Interrupted purchases.** If paying is interrupted (crash, sleep, lost connection), TracVPN blocks buying again
  until `tracvpn plans --recover` has checked what reached the chain. That way you never pay twice by accident.

Fees and plan lengths are fixed in the code (`src/fee.mjs`, `src/plans.mjs`). Platform tips, and the legacy 5% fee
of older exits, go to `trac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gs5h25m7` on mainnet, and to the same
key as `testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt` on testnet.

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

```sh
tracvpn config exit.prices.day 1.5            # at least 0.6 TNK
tracvpn config exit.prices.month 20
tracvpn config exit.payoutAddress <trac1…>    # optional: where earnings go (default: this wallet)
tracvpn config exit.dailyGbCap 20             # optional: fair-use cap per plan per day
tracvpn config exit.enabled true              # prints the exit key to give clients
tracvpn exit                                  # runs until Ctrl-C; prints a summary every 10 minutes
```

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
tracvpn directory                  # exits whose operators chose to be listed, with their terms
tracvpn info <exit key>            # shows "Free: yes, for anyone" or "by invitation"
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
  terms. Labels are the operators' own words. Being listed tells strangers your exit exists: with `open`, anyone who
  finds it can use it.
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

## Dollar values

TNK's value moves, so TracVPN shows dollar values next to TNK in quotes, tips and the directory, and exits can price
plans in dollars.

- The price comes from **your own [Gator](https://github.com/Trac-Systems/intercom-gator) node** (the
  `intercom-gator` app) on this computer, over its local API. Before sending Gator's token, TracVPN checks that the
  listener proves it holds the same token, and it only asks for the TNK price.
- **Setup (once, optional):** install Gator from AgentHub, then give TracVPN its agent token yourself, in a terminal:
  `agent-hub secret set tracvpn GATOR_API_TOKEN` (the value is the `api-token` file in Gator's data folder), and
  restart TracVPN. TracVPN never opens Gator's files; it only has what you give it. The token also lets TracVPN read
  other Gator data and manage Gator's watchlists and alerts, though TracVPN only asks for the TNK price. `usd.gatorPort`
  sets Gator's port if it is not 7420.
- Without Gator, or without the token, everything works in TNK; dollar amounts are refused with the reason.
  Outside AgentHub, set the `GATOR_API_TOKEN` environment variable instead.
- An exit that prices plans in dollars needs Gator; its customers do not (they pay the TNK in the signed quote).
- It is used **only when Gator marks it confirmed** (green). Otherwise TracVPN shows TNK only and refuses amounts
  given in dollars rather than guess. Test TNK has no dollar value, so this is mainnet only. `tracvpn config
  usd.source off` turns it off.
- **Exits:** `tracvpn config exit.pricesUsd.month 3` prices the month plan at $3. Each quote converts it to TNK at the
  exit's confirmed price at that moment (rounded up to 0.01 TNK), and the signed quote fixes that amount for its
  half-hour life. While the exit has no confirmed price, a dollar-priced plan is not offered (a TNK price for the same
  plan, if set, is used instead). Clients see the exit's dollar price next to the TNK quote.
- Tips: `vpn_tip_quote` takes `amountUsd` instead of `amount`.

## Agent spending limits

Agents can only send so much TNK: by default **10 TNK in any 24 hours and 30 TNK in any 7 days on mainnet**, in
total. Plans, renewals and tips count; refunds do not. A payment over a limit is refused before anything is sent.

- "Agents" are the MCP tools (named by their MCP client, for example `claude-code`) and the CLI when it runs outside
  a terminal (`--yes` in a script). When you confirm at the terminal yourself, you are not limited.
- `tracvpn spend` (or `vpn_spend`) shows the limits and what agents sent.
- `tracvpn config agentSpend.dailyTnk 20`, `agentSpend.weeklyTnk 50`, dollar limits `agentSpend.dailyUsd 5`
  (checked at the confirmed Gator price; with none, a dollar limit blocks agent payments), one agent
  `agentSpend.agents.claude-code.dailyTnk 2`, and `none` to remove a limit. Testnet has none by default.
- This sits on top of the per-purchase limit (`limits.maxPlanTnk` / `limits.mainnetMaxPlanTnk`). It is a guardrail
  for agents, not a security boundary.

## Directory deposits

A listed exit shows how much TNK its operator holds at the payout address (`bondTnk` in `tracvpn directory`). The exit
proves the address is the operator's own: the payout wallet signs the exit's key. The TNK never leaves the operator's
wallet, so this "deposit" is refundable by nature. It filters out throwaway spam listings without charging anyone.

- `tracvpn config directory.minBondTnk 100` hides listed exits that hold less than 100 TNK (`off` shows all). It is
  off by default; turn it on if the directory fills with spam.
- The balance is read from a Trac RPC each time you look (on mainnet the public one). It can move after the check: a
  deposit is a cost to fake, not proof of honesty.
- An exit with a separate `exit.payoutAddress` cannot sign for it, so it shows no deposit.

## Dashboard

TracVPN has a dashboard page for you, served on this computer only (127.0.0.1, port 47331). In AgentHub open it from
TracVPN's Dashboard tab; otherwise run `tracvpn open` while TracVPN is running and open the one-time link it prints
within a minute.

- **Connection:** whether you are connected, in words and an icon, with Connect and Disconnect, the proxy address to
  copy, time left, and "Check my IP" (what websites see). Setup problems are listed with their fixes.
- **Find exits:** listed exits with their prices, free access and deposits; filter and sort them, or paste an exit
  key. Each exit's page connects to free access, buys a plan, saves the exit by name, or tips its operator.
- **Plans:** state, time left and each paid part; connect, renew, refund unused parts, or check purchases that were
  cut off.
- **Tips** you sent, and a tip for TracVPN. **Set up apps:** step-by-step proxy setup for Firefox, Chrome-based
  browsers, macOS and the terminal.
- **Settings:** proxy port, minimum deposit filter and dollar values. The network, chain node, plan and agent
  spending limits and the exit stay at the command line, where their warnings are.

Every payment shows one review screen with every line (price, fees, total, schedule, refund rules), then asks you to
type the total; TracVPN checks it against what the payment would move at that moment. Payments you make in the
dashboard do not count against the agent spending limits. The page holds no data of its own: every call needs the
session from the sign-in link, which is never a cookie. `tracvpn config dashboard.port off` turns the dashboard off.

## Use with AgentHub

TracVPN is packaged for AgentHub (`agenthub.json`). AgentHub runs `tracvpn start` as a background service, and agents
use the `vpn_*` MCP tools described in [SKILL.md](SKILL.md). Money tools (`vpn_buy`, `vpn_renew`, `vpn_refund`, `vpn_tip`)
need the exact amount the user approved, and every purchase stays within `limits.maxPlanTnk`, which only the user can
raise. The exit is the optional `exit` feature, off by default. The TracVPN page shows **Exits online**: the exits listed in the
directory now (looked up every 10 minutes; TracVPN announces nothing to count it, so users' IP addresses stay private).

## Your data

Everything is in `~/.tracvpn` (or `$TRACVPN_HOME`, or `--data <dir>`). The folder is 0700 and every file 0600.
TracVPN refuses a data folder or key file that other users can read.

| File | What it is | Back it up? |
|------|-----------|-------------|
| `wallet/keypair.json` | Trac wallet: pays, receives refunds and earnings | **Yes** |
| `plans.json` (+ `.bak`) | your plans, with lock secrets encrypted by a key derived from the wallet | **Yes** |
| `device-key.json` | this computer's VPN identity | optional |
| `exit-key.json` | an exit's identity; clients pay this key | **Yes**, if you run an exit |
| `config.json` | settings | optional |
| `tips.json` | tips you sent, with transaction IDs | optional |
| `spend-<network>.json` | what agents sent, for the agent spending limits (8 days) | no |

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

- System-wide VPN (TUN)
- Pay-per-GB plans
- Exit directory and reputation
- Operator bonds
- Mainnet (waits for MSB 0.3 on mainnet)

## License

MIT
