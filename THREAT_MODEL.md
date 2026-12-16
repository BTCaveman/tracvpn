# Threat model

TracVPN connects three parties: the **client** (pays, browses), the **exit operator** (gets paid, relays traffic)
and the **Trac Network** (holds escrow). Nobody else is involved: there is no TracVPN server.

## What TracVPN protects

| Threat | Protection |
|--------|-----------|
| Exit takes the money and never serves | Each part of a plan is its own lock; the exit can claim it only with its secret, which the client releases when that part starts. Parts never activated refund to the client after their refund epoch. |
| Exit changes prices after a sale | The price is a quote signed by the exit's key and written into the lock. Exits verify plans against the signed quote, never current prices. |
| Someone else uses a paid plan | Only device keys committed in the lock (as a salted hash) are admitted; each connection is authenticated by the device key (Noise, HyperDHT). |
| Client tries to use the exit without paying | The exit claims the lock on chain before admitting anyone. Strangers get a small, short-lived connection budget per key and in total. |
| Client abuses the exit to reach its network | The exit refuses private, loopback, link-local, CGNAT, multicast, reserved and metadata addresses (all IPv6 embeddings included) and every address and subnet of its own machine. It resolves names itself and connects to the checked address. |
| Buying twice by accident | A purchase is saved before broadcast; an unfinished one blocks buying until recovered. Money tools need the exact approved amount and stay within a limit only the owner can raise. |
| Stolen data folder | The folder and files are owner-only; plan secrets are encrypted with a key derived from the wallet; the wallet can have a password. |
| A lying chain RPC | Exits can cross-check a second RPC (`checkRpcUrl`). Clients should use a node they trust. |
| Malicious text from an exit | Text from exits is stripped of control and bidi characters, and agents are told to treat it as data. |

## What TracVPN does not protect

- **The exit sees your traffic's destinations, and any traffic you do not encrypt yourself.** Use HTTPS. Choose exits
  you trust, as with any VPN.
- **Only apps that use the proxy are covered.** Other apps and DNS lookups outside the proxy use your normal connection.
- **On chain, anyone can see** that your address paid an operator's address, when, and how much. Device keys are not
  on chain (only a salted hash).
- **An activated part is spent** even if the exit then stops serving. The most at risk is one week of a monthly plan.
- **The exit operator's IP address** is what websites see. Operators carry the legal exposure of relaying traffic.
- **Timing and traffic volume** can be observed by the exit and by network observers. TracVPN is not an anonymity
  network like Tor.
