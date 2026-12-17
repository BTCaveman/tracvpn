use std::fs;
use std::io;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::{LAN_PREFIXES, StartError, egress};
use super::{
    interface_with_source, invalid_source, ipv4_interfaces, run, setup_error, success,
    write_journal,
};
use crate::protocol::{Ipv6, Lan, Up};

const NAME: &str = "TracVPN";
const TABLE: &str = "23874";
const SOURCE_PRIORITY: &str = "1000";
const GUARD_PRIORITY: &str = "1001";
const TUNNEL_PRIORITY: &str = "1002";
pub const JOURNAL: &str = "linux-network.json";
const IPV6_ADDRESS: &str = "fd74:7261:6376:706e::2/64";
const IPV6_EXCLUSIONS: [&str; 3] = ["fe80::/10", "ff01::/16", "ff02::/16"];
const EGRESS_TABLE: &str = "tracvpn_egress";
const EGRESS_OWNER: &str = "TracVPN helper";

#[derive(Deserialize, Serialize)]
struct Journal {
    source: Ipv4Addr,
    lan_direct: bool,
    ipv6_tunnel: bool,
    #[serde(default)]
    egress: bool,
}

pub struct Preparation {
    journal: Journal,
    resolvers: Vec<Ipv4Addr>,
}

fn path(program: &str) -> io::Result<PathBuf> {
    ["/usr/sbin", "/usr/bin", "/sbin", "/bin"]
        .into_iter()
        .map(|dir| Path::new(dir).join(program))
        .find(|path| path.is_file())
        .ok_or_else(|| crate::error(format!("{program} is required.")))
}

fn ip(args: &[&str]) -> io::Result<Vec<u8>> {
    Ok(success(run(&path("ip")?, args, None)?)?.stdout)
}

fn resolved(args: &[&str]) -> io::Result<Vec<u8>> {
    Ok(success(run(&path("resolvectl")?, args, None)?)?.stdout)
}

fn ip_json(args: &[&str]) -> io::Result<Vec<Value>> {
    Ok(serde_json::from_slice(&ip(args)?)?)
}

fn egress_table() -> io::Result<Option<Value>> {
    let output = success(run(
        &path("nft")?,
        &["-j", "-a", "list", "tables", "inet"],
        None,
    )?)?;
    let result: Value = serde_json::from_slice(&output.stdout)?;
    let objects = result["nftables"]
        .as_array()
        .ok_or_else(|| crate::error("The nftables table list was invalid."))?;
    Ok(objects
        .iter()
        .filter_map(|object| object.get("table"))
        .find(|table| table["family"] == "inet" && table["name"] == EGRESS_TABLE)
        .cloned())
}

fn configured_resolvers(output: &str) -> Vec<Ipv4Addr> {
    egress::resolvers(
        output
            .lines()
            .filter_map(|line| line.split_once(':'))
            .flat_map(|(_, servers)| servers.split_whitespace())
            .filter_map(|server| server.split([':', '%', '#']).next()?.parse().ok()),
    )
}

pub fn prepare(_: &Path, up: &Up) -> Result<Preparation, StartError> {
    let interface = interface_with_source(up.bypass_source).map_err(invalid_source)?;
    let link = ip_json(&["-j", "-d", "link", "show", "dev", &interface])
        .map_err(|_| setup_error("source adapter lookup failed"))?;
    if link.iter().any(is_tunnel) {
        return Err(invalid_source(crate::error(
            "The source adapter is a tunnel.",
        )));
    }
    let links =
        ip_json(&["-j", "link", "show"]).map_err(|_| setup_error("adapter enumeration failed"))?;
    if links.iter().any(|link| link["ifname"] == NAME) {
        return Err(setup_error("TracVPN interface name is in use"));
    }
    for family in ["-4", "-6"] {
        let rules = ip_json(&[family, "-j", "rule", "show"])
            .map_err(|_| setup_error("route rule lookup failed"))?;
        let routes = ip_json(&[family, "-j", "route", "show", "table", "all"])
            .map_err(|_| setup_error("route table lookup failed"))?;
        if rules.iter().any(|rule| {
            (1..=1002).contains(&rule["priority"].as_u64().unwrap_or_default())
                || table_reserved(rule)
        }) || routes.iter().any(table_reserved)
        {
            return Err(setup_error(
                "routing policy conflicts with the tunnel policy",
            ));
        }
    }

    let resolv_conf = fs::read_to_string("/etc/resolv.conf")
        .map_err(|_| setup_error("resolver configuration could not be read"))?;
    if !resolv_conf.lines().any(|line| {
        let words = line.split_whitespace().collect::<Vec<_>>();
        words.as_slice() == ["nameserver", "127.0.0.53"]
    }) {
        return Err(setup_error("systemd-resolved stub required"));
    }
    let domains =
        resolved(&["domain"]).map_err(|_| setup_error("resolver domain lookup failed"))?;
    if String::from_utf8_lossy(&domains).lines().any(|line| {
        line.split_once(':')
            .is_some_and(|(_, domains)| !domains.trim().is_empty())
    }) {
        return Err(setup_error("existing DNS routing domains conflict"));
    }
    if egress_table()
        .map_err(|_| setup_error("Linux nftables preflight failed"))?
        .is_some()
    {
        return Err(setup_error("Linux helper nftables table already exists"));
    }
    let servers = resolved(&["dns"]).map_err(|_| setup_error("Linux resolver lookup failed"))?;
    Ok(Preparation {
        journal: Journal {
            source: up.bypass_source,
            lan_direct: up.lan == Lan::Direct,
            ipv6_tunnel: up.ipv6 == Ipv6::Tunnel,
            egress: true,
        },
        resolvers: configured_resolvers(&String::from_utf8_lossy(&servers)),
    })
}

fn is_tunnel(link: &Value) -> bool {
    matches!(
        link["linkinfo"]["info_kind"].as_str(),
        Some(
            "tun"
                | "wireguard"
                | "ipip"
                | "sit"
                | "gre"
                | "gretap"
                | "ip6gre"
                | "ip6tnl"
                | "vti"
                | "vti6"
                | "xfrm"
        )
    )
}

pub fn physical_sources() -> io::Result<Vec<Ipv4Addr>> {
    let defaults = ip_json(&["-4", "-j", "route", "show", "table", "all", "default"])?;
    let links = ip_json(&["-j", "-d", "link", "show"])?;
    let gateway_on = |route: &Value, name: &str| {
        route["dev"].as_str() == Some(name)
            && route["gateway"]
                .as_str()
                .is_some_and(|gateway| gateway != "0.0.0.0")
    };
    Ok(ipv4_interfaces()?
        .into_iter()
        .filter_map(|(name, address)| {
            let physical = links
                .iter()
                .any(|link| link["ifname"].as_str() == Some(&name) && !is_tunnel(link));
            let has_gateway = defaults.iter().any(|route| {
                gateway_on(route, &name)
                    || route["nexthops"]
                        .as_array()
                        .is_some_and(|paths| paths.iter().any(|path| gateway_on(path, &name)))
            });
            (physical && has_gateway).then_some(address)
        })
        .collect())
}

fn table_reserved(entry: &Value) -> bool {
    entry["table"] == TABLE || entry["table"] == 23874
}

pub fn configure(config: &mut tun::Configuration, _: &Preparation, _: &Up) -> io::Result<()> {
    config.tun_name(NAME);
    Ok(())
}

pub fn arm(directory: &Path, preparation: &Preparation) -> Result<(), StartError> {
    let journal = serde_json::to_vec(&preparation.journal)
        .map_err(|_| setup_error("journal encoding failed"))?;
    write_journal(directory, &directory.join(JOURNAL), &journal)
        .map_err(|_| setup_error("network journal write failed"))
}

pub fn apply(
    _: &Path,
    preparation: Preparation,
    name: &str,
    _: &tun::AsyncDevice,
    up: &Up,
) -> Result<(), StartError> {
    if name != NAME {
        return Err(setup_error("unexpected Linux tunnel adapter name"));
    }
    configure_routes(&preparation.journal, name)
        .map_err(|_| setup_error("Linux policy routing setup failed"))?;
    let servers: Vec<_> = up.dns.iter().map(Ipv4Addr::to_string).collect();
    let mut args = vec!["dns", name];
    args.extend(servers.iter().map(String::as_str));
    resolved(&args).map_err(|_| setup_error("Linux resolver setup failed"))?;
    resolved(&["domain", name, "~."])
        .map_err(|_| setup_error("Linux DNS routing domain setup failed"))?;
    resolved(&["default-route", name, "yes"])
        .map_err(|_| setup_error("Linux resolver default failed"))?;
    let rules = nft_rules(&preparation.resolvers);
    let result = run(
        &path("nft").map_err(|_| setup_error("Linux nftables is required"))?,
        &["-f", "-"],
        Some(rules.as_bytes()),
    )
    .and_then(success);
    result.map_err(|_| setup_error("Linux nftables rule setup failed"))?;
    Ok(())
}

fn nft_rules(resolvers: &[Ipv4Addr]) -> String {
    let resolvers = resolvers
        .iter()
        .map(Ipv4Addr::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let locals = egress::local_ipv4()
        .map(|(address, bits)| format!("{address}/{bits}"))
        .collect::<Vec<_>>()
        .join(", ");
    let [dns, tls] = egress::DNS_PORTS;
    let ipv6 = egress::GLOBAL_IPV6;
    let local_ipv6 = egress::LOCAL_IPV6.join(", ");
    let output = format!("inet {EGRESS_TABLE} output");
    // Match initial SYNs independently of conntrack, including the first packet
    // after a ruleset change. SYN-ACKs and established flows fall through.
    format!(
        "create table inet {EGRESS_TABLE} {{ comment \"{EGRESS_OWNER}\"; }}\n\
         add chain {output} {{ type filter hook output priority filter; policy accept; }}\n\
         add rule {output} oifname {{ \"{NAME}\", \"lo\" }} return\n\
         add rule {output} tcp dport {{ {dns}, {tls} }} reject with tcp reset\n\
         add rule {output} udp dport {{ {dns}, {tls} }} reject with icmpx type port-unreachable\n\
         add rule {output} ip daddr {{ {resolvers} }} meta l4proto tcp reject with tcp reset\n\
         add rule {output} ip daddr {{ {resolvers} }} reject with icmpx type port-unreachable\n\
         add rule {output} ip6 daddr {ipv6} meta l4proto tcp reject with tcp reset\n\
         add rule {output} ip6 daddr {ipv6} reject with icmpx type port-unreachable\n\
         add rule {output} ip daddr != {{ {locals} }} tcp flags & (syn | ack) == syn reject with tcp reset\n\
         add rule {output} ip6 daddr != {{ {local_ipv6} }} tcp flags & (syn | ack) == syn reject with tcp reset\n"
    )
}

fn configure_routes(preparation: &Journal, name: &str) -> io::Result<()> {
    let source = format!("{}/32", preparation.source);
    ip(&["-4", "route", "add", "default", "dev", name, "table", TABLE])?;
    if preparation.lan_direct {
        for (address, bits) in LAN_PREFIXES {
            ip(&[
                "-4",
                "route",
                "add",
                "throw",
                &format!("{address}/{bits}"),
                "table",
                TABLE,
            ])?;
        }
    }
    if preparation.ipv6_tunnel {
        ip(&["-6", "address", "add", IPV6_ADDRESS, "dev", name, "nodad"])?;
        ip(&["-6", "route", "add", "default", "dev", name, "table", TABLE])?;
    } else {
        ip(&[
            "-6",
            "route",
            "add",
            "unreachable",
            "default",
            "table",
            TABLE,
        ])?;
    }
    for prefix in IPV6_EXCLUSIONS {
        ip(&["-6", "route", "add", "throw", prefix, "table", TABLE])?;
    }
    ip(&[
        "-4",
        "rule",
        "add",
        "pref",
        SOURCE_PRIORITY,
        "from",
        &source,
        "lookup",
        "main",
    ])?;
    ip(&[
        "-4",
        "rule",
        "add",
        "pref",
        GUARD_PRIORITY,
        "from",
        &source,
        "unreachable",
    ])?;
    ip(&[
        "-4",
        "rule",
        "add",
        "pref",
        TUNNEL_PRIORITY,
        "lookup",
        TABLE,
    ])?;
    ip(&[
        "-6",
        "rule",
        "add",
        "pref",
        TUNNEL_PRIORITY,
        "lookup",
        TABLE,
    ])?;
    Ok(())
}

fn ignore_absent(args: &[&str]) -> io::Result<()> {
    let output = run(&path("ip")?, args, None)?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        if ![
            "No such file or directory",
            "No such process",
            "FIB table does not exist",
        ]
        .iter()
        .any(|expected| detail.contains(expected))
        {
            success(output)?;
        }
    }
    Ok(())
}

fn remove_egress_table() -> io::Result<()> {
    let Some(table) = egress_table()? else {
        return Ok(());
    };
    if table["comment"] != EGRESS_OWNER {
        return Ok(());
    }
    let handle = table["handle"]
        .as_u64()
        .ok_or_else(|| crate::error("The helper nftables table handle was invalid."))?;
    success(run(
        &path("nft")?,
        &["delete", "table", "inet", "handle", &handle.to_string()],
        None,
    )?)?;
    Ok(())
}

pub fn recover(directory: &Path) -> io::Result<()> {
    let path_name = directory.join(JOURNAL);
    let journal = match fs::read(&path_name) {
        Ok(journal) => serde_json::from_slice::<Journal>(&journal)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let source = format!("{}/32", journal.source);
    let mut result = Ok(());
    let mut try_cleanup = |args: &[&str]| {
        if let Err(error) = ignore_absent(args) {
            result = Err(error);
        }
    };
    try_cleanup(&[
        "-6",
        "rule",
        "del",
        "pref",
        TUNNEL_PRIORITY,
        "lookup",
        TABLE,
    ]);
    try_cleanup(&[
        "-4",
        "rule",
        "del",
        "pref",
        TUNNEL_PRIORITY,
        "lookup",
        TABLE,
    ]);
    try_cleanup(&[
        "-4",
        "rule",
        "del",
        "pref",
        GUARD_PRIORITY,
        "from",
        &source,
        "unreachable",
    ]);
    try_cleanup(&[
        "-4",
        "rule",
        "del",
        "pref",
        SOURCE_PRIORITY,
        "from",
        &source,
        "lookup",
        "main",
    ]);
    for prefix in IPV6_EXCLUSIONS {
        try_cleanup(&["-6", "route", "del", "throw", prefix, "table", TABLE]);
    }
    if !journal.ipv6_tunnel {
        try_cleanup(&[
            "-6",
            "route",
            "del",
            "unreachable",
            "default",
            "table",
            TABLE,
        ]);
    }
    if journal.lan_direct {
        for (address, bits) in LAN_PREFIXES {
            try_cleanup(&[
                "-4",
                "route",
                "del",
                "throw",
                &format!("{address}/{bits}"),
                "table",
                TABLE,
            ]);
        }
    }
    // The device is non-persistent. Its connected routes and resolved link
    // configuration disappear when its final descriptor closes.
    if journal.egress
        && let Err(error) = remove_egress_table()
    {
        result = Err(error);
    }
    result?;
    fs::remove_file(path_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_rules_keep_resolvers_and_new_internet_connections_in_the_tunnel() {
        let configured = configured_resolvers(
            "Global: 8.26.56.26:5353#example.net 8.8.8.8\nLink 2 (eth0): 192.168.5.2 fd00::53\n",
        );
        assert_eq!(
            nft_rules(&configured),
            concat!(
                "create table inet tracvpn_egress { comment \"TracVPN helper\"; }\n",
                "add chain inet tracvpn_egress output { type filter hook output priority filter; policy accept; }\n",
                "add rule inet tracvpn_egress output oifname { \"TracVPN\", \"lo\" } return\n",
                "add rule inet tracvpn_egress output tcp dport { 53, 853 } reject with tcp reset\n",
                "add rule inet tracvpn_egress output udp dport { 53, 853 } reject with icmpx type port-unreachable\n",
                "add rule inet tracvpn_egress output ip daddr { 1.0.0.1, 1.1.1.1, 8.8.4.4, 8.8.8.8, 8.26.56.26, 9.9.9.9, ",
                "94.140.14.14, 94.140.15.15, 149.112.112.112, 208.67.220.220, 208.67.222.222 } ",
                "meta l4proto tcp reject with tcp reset\n",
                "add rule inet tracvpn_egress output ip daddr { 1.0.0.1, 1.1.1.1, 8.8.4.4, 8.8.8.8, 8.26.56.26, 9.9.9.9, ",
                "94.140.14.14, 94.140.15.15, 149.112.112.112, 208.67.220.220, 208.67.222.222 } ",
                "reject with icmpx type port-unreachable\n",
                "add rule inet tracvpn_egress output ip6 daddr 2000::/3 meta l4proto tcp reject with tcp reset\n",
                "add rule inet tracvpn_egress output ip6 daddr 2000::/3 reject with icmpx type port-unreachable\n",
                "add rule inet tracvpn_egress output ip daddr != { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 } ",
                "tcp flags & (syn | ack) == syn reject with tcp reset\n",
                "add rule inet tracvpn_egress output ip6 daddr != { fc00::/7, fe80::/10 } tcp flags & (syn | ack) == syn reject with tcp reset\n",
            ),
        );
    }

    #[test]
    fn older_journals_do_not_own_an_egress_table() {
        let journal: Journal = serde_json::from_str(
            r#"{"source":"192.168.5.15","lan_direct":true,"ipv6_tunnel":false}"#,
        )
        .unwrap();
        assert!(!journal.egress);
    }
}
