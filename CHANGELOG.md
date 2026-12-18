# Changelog

## 0.7.2

- `tracvpn tip --platform` now works on Ethereum: TAP tips to TracVPN go to
  0xE4a4AA10d8465c087c34E5E9c3e849C5cdfe2E6d (pinned in code). No change to payments or networking.

## 0.7.1

- Dashboard: a new FAQ tab with answers for buyers (costs, escrow and testing before paying, refunds, free exits,
  Everything mode, privacy) and for exit operators (earning with a VPS, legal exposure, blind relays, getting paid, limits, logging and
  how to reduce exposure to what clients do). Text only: no change to payments or networking.

## 0.7.0

This release is built on 0.4.0 and replaces 0.5.0 to 0.6.1. It moves paid plans to TAP on Ethereum (Trac stays
available) and adds Everything mode, its own dashboard, exit load, test-before-paying and escrow track records. Not
carried over from 0.5.0 to 0.6.1: dollar prices through Gator (`usd.*`, `exit.pricesUsd.*`, `vpn_usd`), the agent
spending windows (`agentSpend.*`, `tracvpn spend`, `vpn_spend`), directory deposits (`bondTnk`,
`directory.minBondTnk`), the 0.6.0 dashboard (`tracvpn open`, `dashboard.port`; this release has `tracvpn dashboard`)
and the exits-online count. Settings left over from those versions are ignored. Spending here is bounded by the
per-plan limits (`limits.*`) and an exact confirmed total for every payment.

- Paid plans now test two HTTPS destinations through the exit before releasing each part's secret. Exits advertise
  a short, capped TCP trial for new buyers. Failing the first test leaves only the first lock in escrow. Unpaid parts
  show refund timing in plan status and trigger an alarm. `plans.testBeforePaying` defaults to true and can be turned
  off to allow legacy exits without trials. An exit allows up to three tests per payment (one at a time), so a test
  that failed during a short outage can be repeated. Plans that stopped after their first part can be finished from
  the dashboard ("Pay the remaining parts"), `vpn_complete_quote` / `vpn_complete`, or `tracvpn plans --complete`,
  once the first part is active; the total is confirmed like every payment.
- Exits show a track record read by this device from the Ethereum escrow: how long the operator's address has been
  paid, parts paid and refunded in the last 90 days, buyers and returning buyers. The dashboard lists it next to the
  load; `tracvpn directory` / `tracvpn info` and the MCP tools return it as `record`.

Agents can drive everything
- New MCP tools: `vpn_exit_setup` (paid plans, free access invite/open, both; listing, label, UDP, caps, payout),
  `vpn_exit_status` (exit key, devices, earnings, ETH for activation fees), `vpn_exit_invites` / `vpn_exit_invite`,
  `vpn_relay_setup` / `vpn_relay_status` / `vpn_relays`, `vpn_settings` / `vpn_setting_set` (every setting except
  spending limits and secrets), `vpn_spending_limit` (money: only a limit the user names, `confirmLimit`),
  `vpn_plan_share` / `vpn_plan_add`, `vpn_exit_remove`, `vpn_dashboard_link`. Turning an exit on, open free access and
  a real-money network need `confirm` (the user's yes). Secrets (wallet password, own Ethereum RPC) stay in AgentHub.
- Exit, relay and tunnel changes apply at once on the running service (from MCP and the dashboard); only a network
  switch needs a restart. AgentHub's "Run an exit" switch now runs the exit by itself, like the relay switch.
- Everything mode options `vpn.lan` (`direct` | `tunnel`) and `vpn.ipv6` (`block` | `tunnel`).
- Exit prices are validated in the network's token (TAP on Ethereum; TNK minimum 0.6 only on Trac).
- Exit info and the directory show coarse load and separate paid and free capacity flags. The directory measures
  round-trip time and sorts by usable access, load, latency and label. Operators can set `exit.maxPaidDevices` and
  `exit.capacityMbps` and see their load in exit status.
- Exit info and the directory show payout addresses' TAP escrow history on Ethereum and Sepolia. The daemon keeps a
  bounded background cache of first observed locks, 90-day claim and refund counts, open locks and buyer addresses.
- Paid-full exits stop offering quotes. Buyers recheck capacity before locking funds and probe before sending the
  activation secret. If the exit fills after the first lock, it stays refundable after its refund time, and later
  parts are left unfunded. Devices already admitted can activate later parts on a full exit.
- Dashboard: invited devices (add/remove, virtual list), UDP for free devices, data caps.
- SKILL.md, the MCP instructions and INSTALL-AGENT.md cover the whole surface; tested with real Claude and Codex runs.

Everything mode: all of the computer's traffic, TCP and UDP
- A system helper (`helper/`, Rust: tun2proxy for TCP, its own UDP path) creates a virtual network adapter while
  Everything mode is on, sends all IPv4 into TracVPN, points DNS at public resolvers through the exit, blocks IPv6, and
  restores the network on off, missed keep-alives or after a crash. Installed once with the operating system's
  administrator prompt; only the installing account controls it. Windows first; macOS and Linux paths included.
- The local network and TracVPN's own link to the exit stay direct (its P2P socket binds to the physical address).
- P2P apps on the computer keep working: one exit UDP association per app port (endpoint-independent mapping).
- Busy computers (found on the first macOS run against a remote exit): all DNS shares one exit association; other UDP
  waits for the exit's yes before sending (a refused association never puts traffic on the session's reliable stream);
  a refused app waits 10-60 s instead of asking on every datagram; the client stays within the exit's announced limit
  (exits now allow 256 associations per device, was 64) and gives the slot of the quietest app to a new one.
- With IPv6 blocked, IPv6 address lookups are answered locally with "no address", so apps use IPv4 at once.
- Everything mode associations drop UDP datagrams too big for one message (except DNS) in both directions instead of
  queueing them on the session's reliable stream, where big QUIC and P2P packets starved TCP flows and keep-alives.
  QUIC and UDX settle on a size that fits. SOCKS UDP keeps carrying big datagrams.
- Everything-mode UDP is paced by the session's round trip on both sides (src/shaper.mjs): when queueing delay rises,
  the bulk UDP rate shrinks at once; DNS is never paced. New associations are paced (20 a second, bursts of 40) so a
  computer full of P2P apps moving into the tunnel does not take every slot at once. Name lookups that stop being
  answered count as a lost link (the exit may still answer pings), and a link that fails again soon after coming back
  waits longer (30 s doubling to 10 min) before Everything mode returns. `vpn_status` shows the round trip and pacing.
- If the exit stops answering (about 15 s of reconnect attempts), TracVPN brings the normal internet back and turns
  Everything mode on again when the exit answers; `vpn.linkLoss block` keeps blocking instead (kill switch). Dashboard
  rows for the local network, IPv6 and this choice. UDP re-joins an exit that restarted (was: only TCP did).
  A session that stops answering without closing is replaced while the link counts as lost (it kept Everything mode
  off until the user reconnected by hand), and turning TracVPN off clears the "exit stopped answering" message and
  alert.
- `tracvpn dashboard` opens the browser. README and SKILL.md say how to open the dashboard and turn Everything mode off
  (`tracvpn-helper down` restores the network without an administrator password).
- macOS helper: tunnel routes never start at 0.0.0.0 (it hid the physical default route from TracVPN's own link), the
  DNS check waits for configd, an update replaces the installed helper under one prompt, and `vpn.lan tunnel` blocks
  the local subnet with a pf anchor (macOS keeps its own subnet route ahead of the tunnel).
- Everything mode DNS: answers are matched to their queries by the question section (real queries carry an EDNS
  record and real answers their records; a fixed byte window matched almost none). The link check counts the share of
  answered lookups, so a few answers that still get through cannot hide lost DNS.
- macOS: name lookups leave only through the tunnel. macOS also asks the physical interface's resolvers directly
  and upgrades known public resolvers to encrypted DNS (found on the owner's Mac: DNS over QUIC to 8.8.8.8 from the
  Wi-Fi address, real IPv6 answers while IPv6 was blocked). While Everything mode is on, the pf anchor refuses DNS
  ports 53/853 outside the tunnel, everything to the public resolvers macOS knew before and to the well-known public
  DNS services (Google, Cloudflare, Quad9, OpenDNS, AdGuard: macOS uses sibling addresses), and global IPv6 on every
  interface but the tunnel (a Mac on Wi-Fi and Ethernet at once leaks through neither).
- IPv6 blocked: the helper answers IPv6 connection attempts with a TCP reset, so apps fall back to IPv4 at once
  instead of timing out (all platforms).
- macOS: apps that pin connections to a physical interface (bypassing the routes) cannot open new TCP connections to
  the internet outside the tunnel while Everything mode is on; local networks and VMs stay reachable, connections
  that existed before keep running.
- Linux and Windows: the same policy (found on the test VMs: apps pinned to the physical interface sent plain DNS,
  encrypted DNS and HTTPS outside the tunnel). Linux uses a temporary nftables table (`nft` is now required);
  Windows uses Windows Defender Firewall rules on the adapters that are up when the tunnel starts. Local network
  addresses (IPv4 and IPv6) stay reachable. Windows limits: a blocked UDP DNS query times out instead of failing at
  once, and turning Everything mode on ends open internet connections on the physical adapter (apps reconnect
  through the tunnel; local connections such as SSH to the LAN keep running).
- Network changes (Wi-Fi to Ethernet, another network, a new address): checked every 5 s, also while the exit link
  counts as lost; TracVPN reconnects on the new address and retries (5 s doubling to 60 s) while the new network comes
  up, until it works, the user disconnects or Everything mode is turned off.
- MCP: `vpn_everything`, `vpn_helper_status`, `vpn_helper_install`, `vpn_helper_uninstall`, `vpn_leak_check`, and
  server instructions that walk an agent through the setup. CLI: `tracvpn everything`, `tracvpn helper`,
  `tracvpn leak-check`. AgentHub manifest declares `permissions.system: ["network"]` (needs AgentHub 0.2.49).
- Release builds package the helper for Windows, macOS and Linux on x64 and ARM64. Windows ZIPs include the
  verified Wintun 0.14.1 DLL and its license. AgentHub 0.2.49 uses the detached release manifest to verify and
  stage the matching archive. Tagged builds publish archive checksums and GitHub build provenance. Every checkout
  uses LF line endings (`.gitattributes`), so Windows builds embed the same helper script as the others, and the
  Windows builds stay offline like the others: the fetch step also fetches the own locked dependencies of the crates
  whose build scripts run `cargo metadata` on Windows (tun, tun2proxy, ipstack).

Sessions: one connection for all flows
- A device's TCP flows share one encrypted connection to the exit (`op: session`, PROTOCOL.md section 11) with
  per-flow flow control, instead of a new DHT lookup and handshake for every connection. Exits without sessions
  (before 0.7) are used as before.
- Both ends close a session that received nothing for 30 s (each side sends keep-alives every 5 s), so a connection
  that went dead frees its slot at the exit (4 sessions per device). Unanswered pings no longer leave listeners behind.

UDP through the exit
- SOCKS5 UDP ASSOCIATE; datagrams as unreliable encrypted messages (big ones on the reliable stream). The exit uses
  one UDP socket per association and passes on answers only from addresses the association sent to. Same policy and
  caps as TCP. Operators choose `exit.udp`: `paid` (default), `all`, `off`. PROTOCOL.md section 12.

Privacy notes
- THREAT_MODEL.md now says plainly that the exit sees your IP address, that only TCP went through the proxy before
  0.7, and that public RPCs see your IP address with your wallet. The dashboard, CLI and manual tell browsers to keep
  WebRTC behind the proxy.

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
  TracVPN is supported by tips only. Exits from 0.3 still quote 5% to the published recipient; 0.4 clients accept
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
