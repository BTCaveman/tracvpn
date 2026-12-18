# Changelog

## 0.7.3

- Security: moves to Trac MSB 0.3.0-beta.9 and its updated Bare runtime libraries (fix for a critical V8 JSON parser bug,
  CVE-2026-143945). TracVPN never starts Bare itself, so it was not exposed; this keeps its dependencies on the fixed
  versions. No change to payments or networking.

## 0.7.2

- Tips to TracVPN now work on Ethereum too (TAP). No change to payments or networking.

## 0.7.1

- Dashboard: a new FAQ tab for buyers and for exit operators. Text only: no change to payments or networking.

## 0.7.0

Built on 0.4.0; replaces 0.5.0 to 0.6.1. Paid plans move to TAP on Ethereum (Trac stays available). Settings that
only existed in 0.5.0 to 0.6.1 (dollar prices, agent spending windows, directory deposits, the old dashboard) are
ignored. Spending is bounded by the per-plan limits and an exact confirmed total for every payment.

Safer paid plans
- Paid plans test the exit before each part is paid; a failed first test leaves only the first part in escrow, which
  you can refund. Exits offer a short free trial to new buyers. Plans that stopped early can be finished later.
- Exits show a track record from the Ethereum escrow (how long they have been paid, parts paid and refunded, returning
  buyers) and their current load.
- A full exit stops offering plans, and buyers recheck capacity before paying.

Everything mode: all of the computer's traffic
- An optional system helper sends all TCP and UDP traffic through the exit, with DNS through the exit and IPv6
  blocked, and restores the network when it is turned off, loses the exit or crashes. Installed once with the
  operating system's administrator prompt. Windows, macOS and Linux, on x64 and ARM64.
- Leak protection on every platform: DNS and apps that bypass the tunnel can't reach the internet outside it while
  Everything mode is on; the local network stays reachable.
- If the exit stops answering, the normal internet comes back and Everything mode returns when the exit does
  (`vpn.linkLoss block` keeps blocking instead). Network changes (Wi-Fi to Ethernet and so on) reconnect by themselves.
- P2P and busy apps keep working; UDP is paced so it can't starve the connection.
- `tracvpn-helper down` restores the network without an administrator password.

Faster, more capable connections
- One encrypted connection per device for all its TCP traffic, instead of one per connection.
- UDP through the exit (SOCKS5 UDP ASSOCIATE). Operators choose who gets UDP with `exit.udp`.

Agents and the dashboard
- New MCP tools cover running an exit, relays, invites, settings, Everything mode and leak checks. Turning an exit
  on, open free access and real-money networks need your yes; spending limits change only to a limit you name.
- Exit, relay and tunnel changes apply at once; only a network switch needs a restart.
- `tracvpn dashboard` opens the dashboard.

Privacy notes
- THREAT_MODEL.md says plainly what the exit and public RPCs can see. The dashboard, CLI and manual tell browsers
  to keep WebRTC behind the proxy.

## 0.5.0

Pay with TAP on Ethereum (the new default network)
- Plans are paid in TAP on Ethereum mainnet through the TapEthHTLC hash-lock escrow (the contract CrossDEX uses), so
  paid plans work today, without waiting for native HTLC on Trac mainnet. Same plans, tranches, refunds and exit
  checks as on Trac; network fees are paid in ETH (one approval per purchase plus one transaction per lock).
- Networks: `ethereum` (default), `sepolia` (test), `mainnet` / `testnet` (TNK on Trac, unchanged). Contract and
  token addresses are pinned in code. Real networks start with a spending limit of 0.
- Ethereum access: your own RPC first (AgentHub setting "Your own Ethereum RPC", `TRACVPN_ETH_RPC_URL`, or
  `ethRpcUrl`), then free public RPCs, one at a time, with rate-limit cool-downs. No second RPC is consulted.
- A standard Ethereum wallet file (keystore v3, same password as the Trac wallet; MetaMask can import it), listed in
  AgentHub's Keys page with its address.
- Lock metadata stays off chain (the contract keeps its SHA-256); clients send it to the exit with `subscribe` (`md`).
- Purchases are journaled under the signed transaction before it is sent; `plans --recover` finds locks that were
  mined and resends ones that were lost. Exits check they hold ETH for claim gas before activating.
- Tips on Ethereum are TAP transfers to the exit's operator.

Dashboard
- A local dashboard (AgentHub opens it): connect, browse the directory, buy and refund with the exact amounts shown,
  plans, settings. Served by the daemon on 127.0.0.1 with one-time sign-in links and a strict CSP. Every list that
  can grow is a virtual list; plans and tips are paged.

Blind relays
- When a client and an exit cannot connect directly (both behind hard NATs), the connection goes through a blind relay
  that forwards encrypted traffic it cannot read. Anyone can run one: `tracvpn relay`, the AgentHub feature "Run a
  blind relay", or the systemd unit in docs/RELAY.md. Optional public relay directory.

Windows
- Windows is tested in CI. The data folder is made owner-only with an ACL; key files work on Windows (a missing key
  file is created; fsync on a writable handle); brief retries for files held by virus scanners.

Agents and tools
- Money tools take `confirmTotal` (in the quote's token; `confirmTnk` still accepted). Quotes and refunds report
  `token`, `total`, `refund` and, on Ethereum, `gas`; Trac networks keep the `*Tnk` fields.
- `vpn_plans` and `vpn_tips` are paged. The manifest declares no install scripts.

## 0.4.0

No platform fee
- TracVPN takes no fee on plans: the operator gets the whole price and the client pays price + network fees.
  TracVPN is supported by tips only. Exits from 0.3 still quote their 5% fee; 0.4 clients accept
  that and show it as its own line. 0.3 clients refuse 0.4 exits' fee-free quotes, so update clients too.

Exit directory and safer defaults
- Opt-in public directory with no server: `exit.listed true` (and an optional `exit.label`) announces the exit on a
  HyperDHT topic per network. `tracvpn directory` / `vpn_directory` list the listed exits with the terms each one
  gives itself. Exits are not listed by default.
- `exit.free open` now needs `--confirm-open` (or a yes when asked): it lets anyone with the key use your connection.
  Hints point to `invite` first.
- `PROTOCOL.md`: the exit protocol, quotes, locks, free access and the directory, written down.

Tips
- `tracvpn tip <exit> <TNK>` tips an exit's operator (the address comes from the exit); `tracvpn tip --platform
  <TNK>` tips TracVPN. `tracvpn tips` lists them. MCP tools: `vpn_tip_quote`, `vpn_tip` (money, `confirmTnk`),
  `vpn_tips`.
- A tip is a plain TNK transfer, sent at once and not refundable. On mainnet it goes through Trac's public RPC
  (`tracapi.trac.network`), so it works with free exits and no HTLC. Settings: `tips.rpcUrl`, `tips.maxTnk` (default
  5 TNK on mainnet, 10 on testnet, per tip).
- The same tip twice within 2 minutes is refused. Each tip is logged before it is sent.

## 0.3.0

Free exits: no payment, no chain
- An exit can offer free access with `exit.free invite` (only device keys in `exit.invites`) or `exit.free open`
  (anyone with the exit key). Free devices have a daily cap (`exit.freeDailyGbCap`, default 1 GB) and a limit on how
  many are admitted at once (`exit.freeMaxDevices`, default 50). Otherwise they get the same blocks and limits as
  paid devices.
- An exit with free access and no prices needs no Trac RPC. With prices, it starts free-only if the RPC is down.
- `tracvpn connect --exit <exit>` and `vpn_connect` with `exit` connect through a free exit. The admission renews
  itself while the proxy runs.
- `tracvpn info` / `vpn_exit_info` show free access. `doctor` marks the RPC and balance checks as "paid plans only".
- This is how TracVPN runs on mainnet before mainnet serves HTLC escrow.

## 0.2.0

Plans and payment
- Monthly plans are paid as four weekly locks, each with its own secret, released only when that week starts. At most one week is at risk if an exit stops serving.
- Prices come as quotes signed by the exit; plans are verified against the signed quote, so later price changes or restarts never cut off paid users.
- Lock metadata v2: no device keys on chain, only a salted commitment.
- `buy` shows the full cost and terms and asks before paying; `--max-total` replaces `--max-price`; a per-plan spending limit (`limits.maxPlanTnk`; 0 on mainnet until raised).
- Purchases are saved before broadcast; an interrupted one blocks buying again until `plans --recover`.
- `refund` shows the exact amount first and works from the chain even without local records.
- Multi-device: `--device`, `plans share` / `plans add`, and a fresh device key per plan.

Exit
- Blocks every address and subnet of its own machine, IPv4 only by default, Tor's default port block list, only fully qualified public names.
- Per-key and total limits for unpaid connections, per-device and per-plan flow caps, idle timeout, optional daily cap.
- A ledger keeps admitted plans across restarts; optional second RPC cross-check; does not share LAN addresses.

Client and CLI
- `status`, `doctor`, `check`, `exits`, per-command help, `--json` everywhere, exit codes, suggestions for typos.
- Optional proxy username and password (`connect --auth`); clear scope warning.
- Fixed: data sent right after the connect request, or an early close, could be lost.
- Wallet password from a 0600 file; atomic writes; plan store lock and backup.

AgentHub
- `agenthub.json`, `SKILL.md`, a background service with a loopback control API, and `vpn_*` MCP tools; money tools need the exact approved amount.

## 0.1.0

First testnet version.
