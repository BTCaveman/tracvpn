# Security

## Reporting

Please report vulnerabilities privately through GitHub:
**Security → Report a vulnerability** on https://github.com/BTCaveman/tracvpn. Do not open a public issue.

Include what you found, how to reproduce it, and what an attacker gains. We aim to reply within a week.

## Scope

In scope: anything that lets someone take or lock up a user's TNK, read or forge plan secrets or keys, use an exit
without paying, make an exit reach its own machine or private networks, or make TracVPN read or write files outside
its data folder.

Out of scope: an exit operator seeing the destinations and unencrypted traffic of its clients (that is how any VPN
exit works; see THREAT_MODEL.md), denial of service needing more traffic than the attacker pays for, and issues in
Trac Network itself (report those to Trac Systems).

## Supported versions

Only the latest release gets fixes. TracVPN is testnet software.
