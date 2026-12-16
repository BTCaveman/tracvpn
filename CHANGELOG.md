# Changelog

## 0.6.1

- **Exits online:** AgentHub's TracVPN page shows how many exits are listed in the directory right now, and so does
  the dashboard's Connection page. TracVPN only looks the number up, every 10 minutes; it announces nothing, so it
  never shows your computer to anyone. People who use TracVPN without running a listed exit are not counted, so
  their IP addresses stay private.

## 0.6.0

- **Dashboard:** a page for you on 127.0.0.1 (AgentHub's Dashboard tab, or `tracvpn open`): connection status with
  Connect, Disconnect and Check my IP; Find exits with filters, sorting, deposits and exit pages; Plans with parts,
  renewals and refunds; Tips; Set up apps (Firefox, Chrome-based browsers, macOS, terminal); Settings. Payments use
  one review screen and the total typed back, and are not counted as agent spending. Same sign-in and security model
  as Gib Job's and Agent Credit's dashboards (shared code from trac-kit).
- `tracvpn open` prints the one-time sign-in link; `dashboard.port` sets the port (default 47331, `off` turns it off).
- The control API can check what websites see through the running proxy (`checkIp`; the dashboard uses it).

## 0.5.1

- Dollar prices: Gator's agent token now comes only from the `GATOR_API_TOKEN` secret you set
  (`agent-hub secret set tracvpn GATOR_API_TOKEN`); TracVPN no longer opens Gator's files, which AgentHub does not
  allow. `usd.gatorPort` sets Gator's port (default 7420). Without the token, amounts are in TNK only.

## 0.5.0

Dollar values
- Dollar values next to TNK in quotes, tips and the directory, from your own Gator node (the intercom-gator app),
  used only when Gator confirms the price (green). Never on testnet. `usd.source off` turns it off.
- Exits can price plans in dollars (`exit.pricesUsd.day|month`): each quote fixes the TNK amount at that moment. Without
  a confirmed price a dollar-priced plan is not offered.
- `vpn_tip_quote` takes `amountUsd`. New `vpn_usd`.

Agent spending limits
- MCP money tools, and the CLI outside a terminal, run within rolling daily and weekly limits, in total and per agent
  (default 10 and 30 TNK on mainnet; none on testnet). `tracvpn spend`, `vpn_spend`, `agentSpend.*` settings.

Directory deposits
- Listed exits sign their payout address over their exit key; the directory shows the TNK held there (`bondTnk`).
  `directory.minBondTnk` hides exits holding less. Off by default.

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
