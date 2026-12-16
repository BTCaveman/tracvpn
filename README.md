<img src="assets/icon.svg" width="72" alt="VPN TNK icon: a tank with a keyhole on its turret">

# VPN TNK

> Community app on Trac Network. It is not made by, or affiliated with, Trac Systems.

A peer-to-peer VPN on Trac Network. Clients buy **day passes** or **monthly plans** from exit operators and pay
in TNK through Trac's native HTLC escrow. Traffic runs over end-to-end encrypted HyperDHT connections, with no
servers or accounts in between.

> **Status:** testnet only. Mainnet needs Trac's MSB 0.3 (native HTLC). As of 2026-12-15 the public mainnet RPC
> (`tracapi.trac.network`) does not serve HTLC, so mainnet plans cannot be bought yet.

## How it works

- **A plan is one HTLC escrow.** The client locks the price for the operator (`ca`), adds a 5% platform fee
  (`fa`/`fr`), and signs the plan into the lock's metadata: plan, start epoch, and up to 3 device keys. Nobody can
  change these after locking.
- **Activation.** The client hands the lock's secret to the exit. The exit checks the escrow on chain (payee, price,
  fee, plan, timing, device) and claims it. From then on, any exit of that operator admits the plan's devices until
  the plan ends (day: 480 epochs; month: 14,400 epochs, at 3-minute epochs) plus ~9 minutes of grace.
- **Refunds.** If the exit never activates the plan, the client takes the full price and fee back after the claim
  window (~1 hour). Only the 0.03 TNK network fee for the lock is spent.
- **Costs.** Locking pays one MSB network fee (0.03 TNK). Claim and refund pay none. Example: a 1.5 TNK day pass costs
  the client 1.5 + 0.075 fee + 0.03 network = **1.605 TNK**; the operator receives **1.5**, the platform **0.075**.
- **Tunnels.** Each TCP connection is its own Noise-encrypted HyperDHT connection to the exit, authenticated by the
  device key. The client exposes a SOCKS5 proxy on 127.0.0.1. Names are resolved at the exit, so there are no local
  DNS leaks for apps that use `socks5h` or `--socks5-hostname`.

## Safety

**Exit operators**
- An exit is off until `vpntnk config exit.enabled true`. It forwards other people's traffic from your internet
  connection, so only run one where you are allowed to.
- It never connects to private, loopback, link-local, CGNAT, multicast, reserved or cloud-metadata addresses
  (IPv4 and IPv6, including IPv4-mapped, NAT64, 6to4 and Teredo forms), nor to its own public address.
- It resolves names itself and connects to the exact address it checked, so DNS rebinding can't get round the
  block list. A name with any blocked address is refused.
- It refuses mail ports 25, 465 and 587.
- It limits connections per device and in total, and the handshake has a timeout.
- It logs no destinations, secrets or payloads. It keeps byte counts per device only.

**Clients**
- The SOCKS proxy listens only on 127.0.0.1 or ::1.

**Local data** (`~/.vpn-tnk`, or `$VPNTNK_HOME`)
- The folder is 0700 and every file is 0600.
- Plan secrets are encrypted at rest with a key derived from the wallet.
- Key files that other users can read are refused.
- Set `VPNTNK_WALLET_PASSWORD` to password-protect the wallet. Back up `~/.vpn-tnk/wallet/keypair.json`.

## Use (testnet)

You need a Trac MSB 0.3 RPC node for testnet. Run your own, bound to localhost only:

```sh
cd node_modules/trac-msb
node msb.mjs --stores-directory ~/.vpn-tnk/msb-testnet --rpc --host 127.0.0.1 --port 5170 --network testnet
```

Then:

```sh
vpntnk init                                   # wallet + device key (prints your testtrac1… address)

# exit operator
vpntnk config exit.prices.day 1.5
vpntnk config exit.prices.month 20
vpntnk config exit.enabled true
vpntnk exit                                   # prints the exit key to give clients

# client
vpntnk info <exit key>
vpntnk buy <exit key> --plan day --max-price 2          # shows the cost, pays nothing
vpntnk buy <exit key> --plan day --max-price 2 --yes    # pays and activates
vpntnk connect --port 1080
curl --socks5-hostname 127.0.0.1:1080 https://example.com
vpntnk plans
vpntnk refund <lock id>                       # only for a plan the exit never activated
```

## Development

```sh
npm ci
npm test     # unit + end-to-end tests; all local (127.0.0.1 HyperDHT testnet and a mock MSB), no internet
```

The 5% platform fee goes to `trac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gs5h25m7` on mainnet, and
to the same key as `testtrac16qdfd6327q8w2p38qk48nv5ksumpx47e2mqa72u8hm4lvsjau0gsthyfnt` on testnet
(`src/fee.mjs`).

## Not built yet

- Full-device VPN (TUN)
- Pay-per-GB plans
- Operator bonds and slashing
- Exit discovery and listings
- Mainnet (waits for MSB 0.3 on mainnet)
- AgentHub packaging
