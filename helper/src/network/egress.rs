use std::net::Ipv4Addr;

use super::LAN_PREFIXES;
use crate::protocol::public_ipv4;

pub(super) const DNS_PORTS: [u16; 2] = [53, 853];
pub(super) const GLOBAL_IPV6: &str = "2000::/3";
// Unique local and link-local IPv6: the local network, like the IPv4 ranges in LAN_PREFIXES.
#[cfg(any(target_os = "linux", test))]
pub(super) const LOCAL_IPV6: [&str; 2] = ["fc00::/7", "fe80::/10"];

const PUBLIC_DNS: [Ipv4Addr; 10] = [
    Ipv4Addr::new(8, 8, 8, 8),
    Ipv4Addr::new(8, 8, 4, 4),
    Ipv4Addr::new(1, 1, 1, 1),
    Ipv4Addr::new(1, 0, 0, 1),
    Ipv4Addr::new(9, 9, 9, 9),
    Ipv4Addr::new(149, 112, 112, 112),
    Ipv4Addr::new(208, 67, 222, 222),
    Ipv4Addr::new(208, 67, 220, 220),
    Ipv4Addr::new(94, 140, 14, 14),
    Ipv4Addr::new(94, 140, 15, 15),
];

pub(super) fn resolvers(configured: impl IntoIterator<Item = Ipv4Addr>) -> Vec<Ipv4Addr> {
    let mut addresses = PUBLIC_DNS.to_vec();
    addresses.extend(
        configured
            .into_iter()
            .filter(|&address| public_ipv4(address)),
    );
    addresses.sort_unstable();
    addresses.dedup();
    addresses
}

pub(super) fn local_ipv4() -> impl Iterator<Item = (Ipv4Addr, u8)> {
    LAN_PREFIXES
        .into_iter()
        .filter(|(address, _)| !address.is_multicast())
}

#[cfg(any(windows, test))]
pub(super) mod windows {
    use std::net::Ipv4Addr;

    use serde_json::{Value, json};

    use super::{DNS_PORTS, GLOBAL_IPV6, local_ipv4, resolvers};

    const NON_LOOPBACK_IPV6: &str = "::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff";
    // NON_LOOPBACK_IPV6 without LOCAL_IPV6 (fc00::/7 and fe80::/10).
    const NON_LOCAL_IPV6: [&str; 3] = [
        "::2-fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        "fe00::-fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        "fec0::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    ];

    pub(in crate::network) fn rules(configured: &[Ipv4Addr]) -> Value {
        let excluded = local_ipv4().map(|(network, bits)| {
            let first = u32::from(network);
            (first, first | (u32::MAX >> bits))
        });
        json!([
            {
                "Name": "TracVPN.Egress.DNS.TCP", "Protocol": "TCP",
                "RemotePort": DNS_PORTS.map(|port| port.to_string()),
            },
            {
                "Name": "TracVPN.Egress.DNS.UDP", "Protocol": "UDP",
                "RemotePort": DNS_PORTS.map(|port| port.to_string()),
            },
            {
                "Name": "TracVPN.Egress.Resolver", "RemoteAddress": resolvers(configured.iter().copied()),
            },
            {
                "Name": "TracVPN.Egress.IPv6", "RemoteAddress": [GLOBAL_IPV6],
            },
            {
                "Name": "TracVPN.Egress.TCP", "Protocol": "TCP",
                "RemoteAddress": ipv4_ranges(excluded).into_iter()
                    .chain(NON_LOCAL_IPV6.map(String::from))
                    .collect::<Vec<_>>(),
            },
        ])
    }

    pub(in crate::network) fn non_loopback_ranges(
        excluded: impl IntoIterator<Item = (u32, u32)>,
    ) -> Vec<String> {
        let mut ranges = ipv4_ranges(excluded);
        ranges.push(NON_LOOPBACK_IPV6.into());
        ranges
    }

    fn ipv4_ranges(excluded: impl IntoIterator<Item = (u32, u32)>) -> Vec<String> {
        let mut excluded: Vec<_> = excluded.into_iter().collect();
        excluded.extend([(0, 0), (0x7f00_0000, 0x7fff_ffff)]);
        excluded.sort_unstable();
        let mut ranges = Vec::new();
        let mut start = 0;
        for (first, last) in excluded {
            if start < first {
                ranges.push(ipv4_range(start, first - 1));
            }
            start = start.max(last + 1);
        }
        ranges.push(ipv4_range(start, u32::MAX));
        ranges
    }

    fn ipv4_range(first: u32, last: u32) -> String {
        let first = Ipv4Addr::from(first);
        if u32::from(first) == last {
            first.to_string()
        } else {
            format!("{first}-{}", Ipv4Addr::from(last))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn resolver_ranges_keep_all_ipv6_but_loopback_and_new_tcp_spares_local_ipv6() {
            let ranges = non_loopback_ranges([(u32::from(Ipv4Addr::new(1, 1, 1, 1)), u32::from(Ipv4Addr::new(1, 1, 1, 1)))]);
            assert_eq!(ranges, ["0.0.0.1-1.1.1.0", "1.1.1.2-126.255.255.255", "128.0.0.0-255.255.255.255", NON_LOOPBACK_IPV6]);
            // NON_LOCAL_IPV6 is NON_LOOPBACK_IPV6 minus exactly the LOCAL_IPV6 prefixes.
            assert_eq!(super::super::LOCAL_IPV6, ["fc00::/7", "fe80::/10"]);
            assert_eq!(NON_LOCAL_IPV6[0], "::2-fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
            assert_eq!(NON_LOCAL_IPV6[1], "fe00::-fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
            assert_eq!(NON_LOCAL_IPV6[2], "fec0::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
        }

        #[test]
        fn interface_firewall_rules_cover_ports_resolvers_and_new_connections() {
            let configured = [
                Ipv4Addr::new(8, 26, 56, 26),
                Ipv4Addr::new(10, 0, 2, 3),
                Ipv4Addr::new(1, 1, 1, 1),
            ];
            assert_eq!(
                rules(&configured),
                json!([
                    {"Name": "TracVPN.Egress.DNS.TCP", "Protocol": "TCP", "RemotePort": ["53", "853"]},
                    {"Name": "TracVPN.Egress.DNS.UDP", "Protocol": "UDP", "RemotePort": ["53", "853"]},
                    {"Name": "TracVPN.Egress.Resolver", "RemoteAddress": [
                        "1.0.0.1", "1.1.1.1", "8.8.4.4", "8.8.8.8", "8.26.56.26", "9.9.9.9",
                        "94.140.14.14", "94.140.15.15", "149.112.112.112", "208.67.220.220",
                        "208.67.222.222",
                    ]},
                    {"Name": "TracVPN.Egress.IPv6", "RemoteAddress": ["2000::/3"]},
                    {"Name": "TracVPN.Egress.TCP", "Protocol": "TCP", "RemoteAddress": [
                        "0.0.0.1-9.255.255.255", "11.0.0.0-126.255.255.255",
                        "128.0.0.0-169.253.255.255", "169.255.0.0-172.15.255.255",
                        "172.32.0.0-192.167.255.255", "192.169.0.0-255.255.255.255",
                        "::2-fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                        "fe00::-fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                        "fec0::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                    ]},
                ]),
            );
        }
    }
}
