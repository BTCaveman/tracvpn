# Threat model

The **client** pays for traffic carried by the **exit operator**. The payment network (Ethereum or Trac) holds
escrow. Service-test requests go from the exit to public HTTPS sites. TracVPN has no central server.

## What TracVPN protects

| Threat | Protection |
|--------|-----------|
| Exit accepts payment requests but carries no traffic | Each part has its own lock. The client tests certificate-validated HTTPS through the exit and checks recent TCP flow outcomes before handing over that part's secret. A withheld lock can be refunded from its refund epoch. |
| Exit changes prices after a sale | The price is a quote signed by the exit's key and written into the lock. Exits verify plans against the signed quote, never current prices. |
| Someone else uses a paid plan | Only device keys committed in the lock (as a salted hash) are admitted; each connection is authenticated by the device key (Noise, HyperDHT). |
| Client tries to use the exit without paying | Paid admission requires an on-chain claim. A verified pending lock can grant a short TCP trial (one at a time, at most three per lock) with limits on bytes, time, concurrent flows and trials per device. Normal destination policy applies. |
| Client abuses the exit to reach its network | The exit refuses private, loopback, link-local, CGNAT, multicast, reserved and metadata addresses (all IPv6 embeddings included) and every address and subnet of its own machine. It resolves names itself and connects to the checked address. |
| Buying twice by accident | A purchase is saved before broadcast; an unfinished one blocks buying until recovered. Money tools need the exact approved amount and stay within a limit only the owner can raise. |
| Stolen data folder | The folder and files are owner-only; plan secrets are encrypted with a key derived from the wallet; the wallet can have a password. |
| A lying chain RPC | Exits can cross-check a second RPC (`checkRpcUrl`). Clients should use a node they trust. |
| Malicious text from an exit | Text from exits is stripped of control and bidi characters, and agents are told to treat it as data. |

## What TracVPN does not protect

- **The exit sees your traffic's destinations, and any traffic you do not encrypt yourself.** Use HTTPS. Choose exits
  you trust, as with any VPN.
- **The exit operator sees your IP address**, as any VPN provider does: the connection to the exit is a direct
  peer-to-peer one (or, through a relay, the exit still learns it while the connection is set up). Websites see the
  exit's address instead.
- **Only apps that use the proxy are covered.** Other apps and DNS lookups outside the proxy use your normal connection.
  Only TCP goes through the proxy: UDP, and so peer-to-peer apps such as Trac nodes, keep your own address.
- **Browsers leak your address through WebRTC** unless it is restricted (README, "Point an app at the proxy").
- **On chain, anyone can see** that your address paid an operator's address, when, and how much. Device keys are not
  on chain (only a salted hash).
- **An exit can pass the test and then stop serving.** For an exit that stops carrying traffic, the loss is bounded
  by the paid part, which is 7.5 days of a monthly plan. An exit can also selectively forward the test destinations.
  When there is enough user TCP activity, repeated failures on the user's flows can block the next payment.
  HTTPS probes cannot guarantee that UDP or every destination works. Legacy exits can skip the initial test if
  the user turns off `plans.testBeforePaying`.
- **The exit operator's IP address** is what websites see. Operators carry the legal exposure of relaying traffic.
- **Timing and traffic volume** can be observed by the exit and by network observers. TracVPN is not an anonymity
  network like Tor.

## Ethereum and relays (since 0.5)

- **The Ethereum RPC** answers reads (balances, swaps, block numbers) and relays signed transactions. It cannot move
  money (transactions are signed locally, contract and token addresses are pinned in code, and the chain enforces the
  escrow rules), but a dishonest RPC could lie about a lock's state or the block number. An exit that accepts a lock
  still has to claim it on chain to be paid, and a client never hands over a secret before the lock is mined. Use your
  own RPC (AgentHub setting) if you do not want to depend on public ones.
- **Public RPCs** see your IP address together with the wallet address and the transactions it sends, like any
  Ethereum wallet's RPC does. RPC requests do not go through the VPN (a plan is bought before the VPN is up). Your own
  RPC avoids this.
- **On chain**, a plan is public: the buyer's and the operator's addresses, amounts and times. The device keys and the
  plan metadata are not (only the metadata's hash is).
- **Gas**: an exit without ETH cannot activate plans; the TAP stays in escrow and is refundable after the claim window.
- **The exit record** shows confirmed TAP escrow activity for the advertised payout address. It includes CrossDEX
  swaps to that address. Distinct maker addresses can belong to the same person, and operators can buy from
  themselves by funding locks and paying gas. A new payout address begins with an empty record. A claim proves the
  escrow paid out. A refund shows an unclaimed lock was returned to its refund address, and can follow buyer
  inactivity, a full exit, or a connection failure. The record depends on the Ethereum RPC's answers and the local
  cache's scan progress and retention. Use it as evidence of escrow activity alongside your own trust in the exit.
- **Relays** cannot read relayed traffic (it stays end-to-end encrypted), but see which two peers connect through them,
  when, and how much. Clients use relays only when a direct connection fails; `tracvpn config relays off` disables them.

## Everything mode (since 0.7)

- **The system helper runs with administrator rights.** It is installed once with the operating system's prompt and
  runs only its own copy from a system folder normal users cannot write. Only the installing account (and
  administrators) can talk to it, over a local named pipe or socket. It takes a fixed set of requests (up, keep-alive,
  down, status), checks every field, and never runs anything a client sends.
- **What it changes, and restores:** a virtual network adapter, routes (all IPv4 into the adapter except the local
  network and TracVPN's own physical address), DNS (public resolvers reached through the exit), IPv6 blocking. It
  records every change and undoes it on down, when keep-alives stop (20 s), and at its next start after a crash.
- **Fail-open:** when TracVPN stops or the helper restores the network, traffic goes out directly again. There is no
  kill switch yet; the dashboard and `vpn_status` show when Everything mode is on but not active.
- **The exit sees more:** in Everything mode it carries all of the computer's traffic, including background apps and
  P2P nodes. Their destinations are visible to the exit like any web destination.
- **UDP at the exit:** one UDP socket per app port and association; answers only from addresses that app sent to; the
  same destination policy as TCP (no private, own or LAN addresses; blocked ports); limits on associations and
  datagrams per second, and the same daily caps.
- **DNS:** queries go to public resolvers (1.1.1.1 by default) through the exit, so neither the local network nor the
  ISP sees them; the resolver sees them coming from the exit.

