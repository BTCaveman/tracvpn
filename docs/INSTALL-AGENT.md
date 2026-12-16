# After install

1. Optional but recommended, before the first start: the user sets a wallet password in their terminal with
   `agent-hub secret set tracvpn TRACVPN_WALLET_PASSWORD`. It cannot be added to a wallet later. Never ask for it in
   chat.
2. Start TracVPN from AgentHub. On first start it creates a Trac **testnet** wallet and a device key in
   `~/.tracvpn`.
3. Call `vpn_doctor` and go through what it reports with the user. Usually that leaves two steps:
   - **A chain node.** TracVPN needs a Trac node with native HTLC escrow (MSB 0.3). The user sets it in a terminal
     with `tracvpn config rpcUrl <url>`, then restarts TracVPN. The README section "Get a Trac node" explains the
     options.
   - **Test TNK.** The user sends test TNK to the address `vpn_status` shows (README "Get test TNK").
4. Ask the user to back up the wallet and the plan store on the AgentHub Keys page. The plan store holds the secrets
   that activate later weeks of a monthly plan and allow refunds.
5. To buy a plan the user needs an exit key from an exit operator. Follow the money rules in the manual
   (`agent-hub://tracvpn/skill`): quote first, show every line, then buy with the approved total.

The **exit** feature (selling plans from this computer) stays off unless the user turns it on in AgentHub. Do not
suggest it.
