# Changelog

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
