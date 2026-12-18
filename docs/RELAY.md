# Run a blind relay

A blind relay helps a client and an exit that cannot reach each other directly, for example when both are behind
carrier-grade or symmetric NATs and hole punching fails. Clients use a relay only then, and HyperDHT keeps trying to
punch through while the relay carries the connection, moving to the direct path when it can.

**What a relay sees.** The connection stays end-to-end encrypted between client and exit (Noise), so the relay cannot
read the traffic, the plan or any payment. It does see which two peers (DHT addresses) are connected through it, when,
and how much data flows. Run one only where you are happy to carry other people's encrypted traffic; it uses your
bandwidth.

## On your computer (AgentHub)

Turn on **Run a blind relay** on TracVPN's page in AgentHub (or `tracvpn config relay.enabled true` and restart). The
relay key appears in the dashboard and in `tracvpn status`. Keep the key file (`relay-key.json`, backed up by
AgentHub's key backups): the key is how people reach your relay.

## On a server (Linux, systemd)

A small VPS is enough. The relay needs Node.js 22.13+ and inbound UDP. Pick a fixed UDP port below the system's
ephemeral range (Linux: 32768-60999, see `sysctl net.ipv4.ip_local_port_range`), or another program can take it first.

```sh
sudo useradd --system --home /var/lib/tracvpn-relay --shell /usr/sbin/nologin tracvpn
sudo git clone --branch v0.7.3 https://github.com/BTCaveman/tracvpn /opt/tracvpn
cd /opt/tracvpn && sudo npm ci --omit=dev --ignore-scripts
sudo install -d -o tracvpn -g tracvpn -m 0700 /var/lib/tracvpn-relay
# Optional: list it in the public relay directory, and pin the UDP port for a firewall rule.
sudo -u tracvpn node bin/tracvpn.mjs config relay.listed true --data /var/lib/tracvpn-relay
sudo -u tracvpn node bin/tracvpn.mjs config relay.port 7435 --data /var/lib/tracvpn-relay    # then allow UDP 7435
sudo cp docs/tracvpn-relay.service /etc/systemd/system/   # edit ExecStart if node is not /usr/bin/node
sudo systemctl daemon-reload && sudo systemctl enable --now tracvpn-relay
journalctl -u tracvpn-relay -n 5   # prints the relay key
```

## Using relays

Clients fall back to the TracVPN project's relays by default. To choose your own:

```sh
tracvpn config relays <relay key>[,<relay key>]   # up to 16
tracvpn config relays default                     # the project's relays
tracvpn config relays off                         # never relay
tracvpn relays                                    # what you use, and relays listed in the public directory
```

Limits: `relay.maxSessions` (default 512 pairing connections at once). The relay also stops accepting new pairings
while 4096 relayed streams are in use.
