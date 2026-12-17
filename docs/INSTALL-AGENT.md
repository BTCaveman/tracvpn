# After install

1. Optional but recommended, before the first start: the user sets a wallet password in their terminal with
   `agent-hub secret set tracvpn TRACVPN_WALLET_PASSWORD`. It encrypts both wallets and cannot be added later. Never
   ask for it in chat. They may also set their own Ethereum RPC (`TRACVPN_ETH_RPC_URL`) the same way; without it,
   TracVPN uses free public RPCs.
2. Start TracVPN from AgentHub. On first start it creates an Ethereum wallet, a Trac wallet and a device key in its
   data folder. The default network is **Ethereum: real TAP and ETH**.
3. Call `vpn_doctor` and go through what it reports with the user. Usually that leaves:
   - **Funds.** TAP for plans and a little ETH for network fees, sent to the address `vpn_status` shows.
   - **A spending limit.** It starts at 0 on real networks, so nothing can be bought. Ask the user what the most is
     they want one plan to cost, and set exactly that with `vpn_spending_limit` (or they set it in the dashboard).
     Never raise it on your own, and never to make a purchase go through.
   Free exits need neither: the user can connect to one right away (`vpn_directory`, then `vpn_connect` with `exit`).
4. Ask the user to back up the wallets and the plan store on the AgentHub Keys page. The plan store holds the secrets
   that activate later weeks of a monthly plan and allow refunds.
5. To buy a plan the user picks an exit (`vpn_directory`, or a key from an operator). Follow the money rules in the
   manual (`agent-hub://tracvpn/skill`): quote first, show every line including the ETH network fees, then buy with
   the approved total (`confirmTotal`).

6. Ask the user how they want to be protected: **only chosen apps** (the proxy; nothing to install) or **everything**
   on this computer (all traffic, UDP included). For everything, follow "Everything mode" in the manual: check
   `vpn_helper_status`, explain the administrator prompt, and only with their yes run `vpn_helper_install`, then
   `vpn_everything` on, `vpn_connect`, and confirm with `vpn_leak_check`.

7. Everything else is yours to drive when the user asks, all from MCP tools and without a restart:
   - **Run an exit** (sell plans, offer free access to invited devices or to anyone, or both): `vpn_exit_setup`. Tell
     the user first that other people's traffic then leaves from their IP address; see "Run an exit" in the manual.
   - **Run a blind relay** for others: `vpn_relay_setup`.
   - **Share a plan** with their other devices: `vpn_plan_share` here, `vpn_plan_add` there.
   - **Any setting** (network, proxy port and password, local network / IPv6 in Everything mode, relays, ...):
     `vpn_settings`, `vpn_setting_set`. Secrets (wallet password, own Ethereum RPC) the user sets in AgentHub.
