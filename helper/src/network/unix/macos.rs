use std::fs;
use std::io;
use std::net::Ipv4Addr;
use std::path::Path;
use std::process::Output;

use super::super::{LAN_PREFIXES, StartError, ipv4_routes};
use super::{
    interface_with_source, invalid_source, ipv4_interfaces, run, setup_error, success,
    write_journal,
};
use crate::protocol::{Lan, Up};

const DNS_KEY: &str = "State:/Network/Service/network.tracvpn.helper/DNS";
pub const JOURNAL: &str = "macos-network-active";
// Evaluated by the system's /etc/pf.conf (anchor "com.apple/*"); holds only TracVPN's rules.
const PF_ANCHOR: &str = "com.apple/250.TracVPN";

pub struct Preparation {
    source_interface: String,
    // With the local network inside the tunnel: the physical interface's subnet, blocked on that interface.
    local_subnet: Option<(Ipv4Addr, u8)>,
    // Public resolvers macOS knows before the tunnel's own (read before it is added): macOS may upgrade them to
    // encrypted DNS on other ports, so nothing may reach them on the physical interface while the tunnel is up.
    resolvers: Vec<Ipv4Addr>,
}

// Public DNS services macOS may reach over encrypted DNS through a sibling address of the configured one (it upgrades
// 8.8.8.8 to DNS over HTTPS at 8.8.4.4, for example). Refused on the physical interface whatever is configured.
const PUBLIC_DNS: [[u8; 4]; 10] = [
    [8, 8, 8, 8], [8, 8, 4, 4],               // Google
    [1, 1, 1, 1], [1, 0, 0, 1],               // Cloudflare
    [9, 9, 9, 9], [149, 112, 112, 112],       // Quad9
    [208, 67, 222, 222], [208, 67, 220, 220], // OpenDNS
    [94, 140, 14, 14], [94, 140, 15, 15],     // AdGuard
];

/// The well-known public DNS services, then the other public IPv4 resolvers in `scutil --dns` output (at most 16
/// more; local and private ones are covered by the port rules).
fn public_resolvers(dns: &str) -> Vec<Ipv4Addr> {
    let mut found: Vec<Ipv4Addr> = PUBLIC_DNS.iter().map(|&octets| Ipv4Addr::from(octets)).collect();
    let known = found.len();
    for line in dns.lines() {
        let Some((key, value)) = line.split_once(':') else { continue };
        if !key.trim().starts_with("nameserver[") {
            continue;
        }
        let Ok(address) = value.trim().parse::<Ipv4Addr>() else { continue };
        if address.is_private() || address.is_loopback() || address.is_link_local() || address.is_unspecified()
            || address.is_multicast() || address.is_broadcast() || found.contains(&address)
        {
            continue;
        }
        if found.len() == known + 16 {
            break;
        }
        found.push(address);
    }
    found
}

/// The subnet (network address, prefix length) of the IPv4 address `source`, from the interface that holds it.
fn source_subnet(source: Ipv4Addr) -> io::Result<(Ipv4Addr, u8)> {
    struct Interfaces(*mut libc::ifaddrs);
    impl Drop for Interfaces {
        fn drop(&mut self) {
            unsafe { libc::freeifaddrs(self.0) };
        }
    }
    let mut list = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } == -1 {
        return Err(io::Error::last_os_error());
    }
    let list = Interfaces(list);
    let mut next = list.0;
    while let Some(entry) = unsafe { next.as_ref() } {
        next = entry.ifa_next;
        let (Some(address), Some(mask)) = (unsafe { entry.ifa_addr.as_ref() }, unsafe { entry.ifa_netmask.as_ref() }) else {
            continue;
        };
        if address.sa_family as i32 != libc::AF_INET {
            continue;
        }
        let address = unsafe { &*entry.ifa_addr.cast::<libc::sockaddr_in>() };
        let mask = unsafe { &*(mask as *const libc::sockaddr).cast::<libc::sockaddr_in>() };
        if Ipv4Addr::from(address.sin_addr.s_addr.to_ne_bytes()) == source {
            let mask = u32::from(Ipv4Addr::from(mask.sin_addr.s_addr.to_ne_bytes()));
            if mask.leading_ones() + mask.trailing_zeros() != 32 {
                return Err(crate::error("The interface netmask is not contiguous."));
            }
            let bits = mask.leading_ones() as u8;
            return Ok((Ipv4Addr::from(u32::from(source) & mask), bits));
        }
    }
    Err(crate::error("The bypass source has no IPv4 subnet."))
}

/// pf rules while the tunnel `tunnel` is up:
/// - loopback never leaves this computer and is never filtered;
/// - name lookups leave only through the tunnel. macOS also asks the resolvers of the
///   physical interfaces directly (interface-scoped queries, e.g. for IPv6 addresses) and upgrades known public
///   resolvers to encrypted DNS (HTTPS, TLS, QUIC). Refused at once, so nothing waits: plain and encrypted DNS ports
///   (53, 853) outside the tunnel, and on every other interface everything to public DNS services and to the
///   resolvers macOS knew before, and global IPv6 (TracVPN's own link is IPv4; IPv6 to the internet goes into the
///   tunnel or nowhere);
/// - with the local network inside the tunnel, `interface` is cut off from its subnet, except DHCP (to keep its
///   address). TracVPN's own link goes to the internet through the router, so it never has a local destination;
/// - an app that pins its connections to a physical interface (bypassing the routes) cannot open new TCP connections
///   to the internet outside the tunnel; local networks (and VMs on this computer) stay reachable, connections that
///   existed before Everything mode keep running, and TracVPN's own link is UDP.
fn pf_rules(tunnel: &str, interface: &str, resolvers: &[Ipv4Addr], local_subnet: Option<(Ipv4Addr, u8)>) -> String {
    let mut rules = format!(
        "pass out quick on lo0 all no state\n\
         pass out quick on {tunnel} proto {{ udp tcp }} from any to any port {{ 53 853 }}\n\
         block return out quick proto {{ udp tcp }} from any to any port {{ 53 853 }}\n"
    );
    // On every interface but the tunnel: a computer on Wi-Fi and Ethernet at once must not leak through the other one.
    if !resolvers.is_empty() {
        let list = resolvers.iter().map(Ipv4Addr::to_string).collect::<Vec<_>>().join(" ");
        rules += &format!("block return out quick on ! {tunnel} inet from any to {{ {list} }}\n");
    }
    rules += &format!("block return out quick on ! {tunnel} inet6 from any to 2000::/3\n");
    if let Some((network, bits)) = local_subnet {
        rules += &format!(
            "pass out quick on {interface} inet proto udp from any port 68 to any port 67\n\
             pass in quick on {interface} inet proto udp from any port 67 to any port 68\n\
             block drop out quick on {interface} inet from any to {network}/{bits}\n\
             block drop in quick on {interface} inet from {network}/{bits} to any\n"
        );
    }
    let local = LAN_PREFIXES
        .iter()
        .filter(|(address, _)| !address.is_multicast())
        .map(|(address, bits)| format!("{address}/{bits}"))
        .collect::<Vec<_>>()
        .join(" ");
    rules += &format!(
        "pass out quick on ! {tunnel} inet proto tcp from any to {{ {local} }} flags S/SA keep state\n\
         block return out quick on ! {tunnel} inet proto tcp from any to any flags S/SA\n"
    );
    rules
}

fn pfctl(args: &[&str], input: Option<&[u8]>) -> io::Result<Output> {
    run(Path::new("/sbin/pfctl"), args, input)
}

/// The token from "pfctl -E" (on either output stream): "Token : 1234".
fn pf_token(output: &Output) -> Option<String> {
    [&output.stdout, &output.stderr].into_iter().find_map(|stream| {
        String::from_utf8_lossy(stream).lines().find_map(|line| {
            let token = line.trim().strip_prefix("Token")?.trim().strip_prefix(':')?.trim();
            (!token.is_empty() && token.bytes().all(|b| b.is_ascii_digit())).then(|| token.to_owned())
        })
    })
}

fn scutil(input: &str) -> io::Result<String> {
    let output = success(run(
        Path::new("/usr/sbin/scutil"),
        &[],
        Some(input.as_bytes()),
    )?)?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn route(args: &[&str]) -> io::Result<String> {
    let output = success(run(Path::new("/sbin/route"), args, None)?)?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn scoped_route(interface: &str) -> io::Result<()> {
    let route = route(&["-n", "get", "-ifscope", interface, "1.1.1.1"])?;
    if route.lines().any(|line| {
        line.trim()
            .strip_prefix("interface:")
            .is_some_and(|name| name.trim() == interface)
    }) {
        Ok(())
    } else {
        Err(crate::error(
            "The source interface could not retain a scoped route.",
        ))
    }
}

pub fn prepare(_: &Path, up: &Up) -> Result<Preparation, StartError> {
    let source_interface = interface_with_source(up.bypass_source).map_err(invalid_source)?;
    scoped_route(&source_interface)
        .map_err(|_| setup_error("macOS interface-scoped route lookup failed"))?;
    let dns = scutil(&format!("show {DNS_KEY}\nquit\n"))
        .map_err(|_| setup_error("macOS DNS key lookup failed"))?;
    if !dns.contains("No such key") {
        return Err(setup_error("macOS tunnel DNS key already exists"));
    }
    let local_subnet = if up.lan == Lan::Tunnel {
        let subnet = source_subnet(up.bypass_source)
            .map_err(|_| setup_error("macOS local subnet lookup failed"))?;
        // A very large subnet (or none) would cut off the router or more than a local network.
        (subnet.1 >= 8 && subnet.1 <= 30).then_some(subnet)
    } else {
        None
    };
    let resolvers = public_resolvers(
        &String::from_utf8_lossy(
            &success(run(Path::new("/usr/sbin/scutil"), &["--dns"], None).map_err(|_| setup_error("macOS DNS list failed"))?)
                .map_err(|_| setup_error("macOS DNS list failed"))?
                .stdout,
        ),
    );
    Ok(Preparation { source_interface, local_subnet, resolvers })
}

pub fn physical_sources() -> io::Result<Vec<Ipv4Addr>> {
    let output = success(run(
        Path::new("/usr/sbin/netstat"),
        &["-rn", "-f", "inet"],
        None,
    )?)?;
    let routes = String::from_utf8_lossy(&output.stdout);
    let mut lines = routes.lines().map(str::split_whitespace);
    let index = lines
        .find_map(|mut row| {
            (row.next() == Some("Destination"))
                .then(|| row.position(|value| value == "Netif"))
                .flatten()
        })
        .ok_or_else(|| crate::error("The macOS routing table has no interface column."))?;
    let gateways: Vec<_> = lines
        .filter_map(|mut row| {
            if row.next() == Some("default") && row.next()?.parse::<Ipv4Addr>().is_ok() {
                row.nth(index.checked_sub(1)?)
            } else {
                None
            }
        })
        .collect();
    Ok(ipv4_interfaces()?
        .into_iter()
        .filter_map(|(name, address)| gateways.contains(&name.as_str()).then_some(address))
        .collect())
}

pub fn configure(config: &mut tun::Configuration, _: &Preparation, _: &Up) -> io::Result<()> {
    config.destination(Ipv4Addr::new(198, 18, 0, 1));
    Ok(())
}

pub fn arm(directory: &Path, _: &Preparation) -> Result<(), StartError> {
    write_journal(directory, &directory.join(JOURNAL), b"1\n")
        .map_err(|_| setup_error("network journal write failed"))
}

pub fn apply(
    directory: &Path,
    preparation: Preparation,
    name: &str,
    _: &tun::AsyncDevice,
    up: &Up,
) -> Result<(), StartError> {
    if !name
        .strip_prefix("utun")
        .is_some_and(|suffix| suffix.parse::<u32>().is_ok())
    {
        return Err(setup_error("unexpected macOS utun name"));
    }
    for (address, bits) in ipv4_routes(up.lan) {
        let prefix = format!("{address}/{bits}");
        route(&["-n", "add", "-inet", "-net", &prefix, "-interface", name])
            .map_err(|_| setup_error("macOS IPv4 tunnel route failed"))?;
    }
    success(
        run(
            Path::new("/sbin/ifconfig"),
            &[
                name,
                "inet6",
                "fd74:7261:6376:706e::2",
                "prefixlen",
                "64",
                "alias",
            ],
            None,
        )
        .map_err(|_| setup_error("macOS IPv6 adapter configuration failed"))?,
    )
    .map_err(|_| setup_error("macOS IPv6 adapter address failed"))?;
    for prefix in ["::/1", "8000::/1"] {
        route(&["-n", "add", "-inet6", "-net", prefix, "-interface", name])
            .map_err(|_| setup_error("macOS IPv6 tunnel route failed"))?;
    }
    {
        // Recorded before anything changes, so a rollback or a crash clears the anchor.
        write_journal(directory, &directory.join(JOURNAL), b"1\npf\n")
            .map_err(|_| setup_error("network journal write failed"))?;
        let rules = pf_rules(name, &preparation.source_interface, &preparation.resolvers, preparation.local_subnet);
        success(
            pfctl(&["-a", PF_ANCHOR, "-f", "-"], Some(rules.as_bytes()))
                .map_err(|_| setup_error("macOS packet filter rules failed"))?,
        )
        .map_err(|_| setup_error("macOS packet filter rules failed"))?;
        let enabled = pfctl(&["-E"], None).map_err(|_| setup_error("macOS packet filter start failed"))?;
        let token = pf_token(&enabled).ok_or_else(|| setup_error("macOS packet filter start failed"))?;
        write_journal(directory, &directory.join(JOURNAL), format!("1\npf {token}\n").as_bytes())
            .map_err(|_| setup_error("network journal write failed"))?;
    }
    scoped_route(&preparation.source_interface)
        .map_err(|_| setup_error("macOS source interface lost its scoped route"))?;
    let servers = up.dns.iter().map(Ipv4Addr::to_string).collect::<Vec<_>>();
    scutil(&format!(
        "d.init\nd.add ServerAddresses * {}\nd.add SupplementalMatchDomains * \"\"\nd.add SupplementalMatchOrders * # 0\nset {DNS_KEY}\nquit\n", servers.join(" ")
    )).map_err(|_| setup_error("macOS dynamic DNS setup failed"))?;
    // configd publishes the new resolver order asynchronously after the store write; wait for it (bounded).
    for attempt in 0..DNS_WAIT_STEPS {
        let output = success(
            run(Path::new("/usr/sbin/scutil"), &["--dns"], None)
                .map_err(|_| setup_error("macOS resolver lookup failed"))?,
        )
        .map_err(|_| setup_error("macOS resolver lookup failed"))?;
        if first_resolver_is(&String::from_utf8_lossy(&output.stdout), &servers[0]) {
            return Ok(());
        }
        if attempt + 1 < DNS_WAIT_STEPS {
            std::thread::sleep(DNS_WAIT_STEP);
        }
    }
    Err(setup_error("macOS tunnel DNS is not the first resolver"))
}

const DNS_WAIT_STEPS: u32 = 30;
const DNS_WAIT_STEP: std::time::Duration = std::time::Duration::from_millis(100);

fn first_resolver_is(dns: &str, server: &str) -> bool {
    dns.lines()
        .find(|line| line.trim().starts_with("nameserver["))
        .is_some_and(|line| {
            line.split_once(':')
                .is_some_and(|(_, address)| address.trim() == server)
        })
}

#[cfg(test)]
mod tests {
    use super::{PUBLIC_DNS, first_resolver_is, pf_rules, pf_token, public_resolvers};
    use std::net::Ipv4Addr;
    use std::os::unix::process::ExitStatusExt;
    use std::process::{ExitStatus, Output};

    const DNS_ONLY_THROUGH_THE_TUNNEL: [&str; 3] = [
        "pass out quick on lo0 all no state",
        "pass out quick on utun7 proto { udp tcp } from any to any port { 53 853 }",
        "block return out quick proto { udp tcp } from any to any port { 53 853 }",
    ];

    const NO_NEW_TCP_OUTSIDE_THE_TUNNEL: [&str; 2] = [
        "pass out quick on ! utun7 inet proto tcp from any to { 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 } flags S/SA keep state",
        "block return out quick on ! utun7 inet proto tcp from any to any flags S/SA",
    ];

    #[test]
    fn pf_rules_keep_name_lookups_in_the_tunnel() {
        let resolvers = [Ipv4Addr::new(8, 8, 8, 8), Ipv4Addr::new(9, 9, 9, 9)];
        let rules = pf_rules("utun7", "en0", &resolvers, None);
        let mut expected = DNS_ONLY_THROUGH_THE_TUNNEL.to_vec();
        expected.extend([
            "block return out quick on ! utun7 inet from any to { 8.8.8.8 9.9.9.9 }",
            "block return out quick on ! utun7 inet6 from any to 2000::/3",
        ]);
        expected.extend(NO_NEW_TCP_OUTSIDE_THE_TUNNEL);
        assert_eq!(rules.lines().collect::<Vec<_>>(), expected);
        let rules = pf_rules("utun7", "en0", &[], None);
        assert!(!rules.contains("inet from any to {"), "no resolver list without public resolvers");
    }

    #[test]
    fn pf_rules_block_the_local_subnet_but_keep_dhcp() {
        let rules = pf_rules("utun7", "en0", &[], Some((Ipv4Addr::new(192, 168, 178, 0), 24)));
        let lines: Vec<_> = rules.lines().collect();
        let mut expected = DNS_ONLY_THROUGH_THE_TUNNEL.to_vec();
        expected.extend([
            "block return out quick on ! utun7 inet6 from any to 2000::/3",
            "pass out quick on en0 inet proto udp from any port 68 to any port 67",
            "pass in quick on en0 inet proto udp from any port 67 to any port 68",
            "block drop out quick on en0 inet from any to 192.168.178.0/24",
            "block drop in quick on en0 inet from 192.168.178.0/24 to any",
        ]);
        expected.extend(NO_NEW_TCP_OUTSIDE_THE_TUNNEL);
        assert_eq!(lines, expected);
    }

    #[test]
    fn public_resolvers_are_read_from_scutil() {
        let dns = "resolver #1\n  nameserver[0] : 8.8.8.8\n  nameserver[1] : 192.168.178.1\n  nameserver[2] : fd00::1\n\
                   resolver #2\n  nameserver[0] : 8.8.8.8\n  nameserver[1] : 1.1.1.1\n  if_index : 15 (en0)\n  nameserver[0] : 127.0.0.1\n";
        let found = public_resolvers(dns);
        assert_eq!(found.len(), PUBLIC_DNS.len());
        assert!(found.contains(&Ipv4Addr::new(8, 8, 4, 4)), "a sibling of a configured resolver is refused too");
        let dns = "resolver #1\n  nameserver[0] : 203.0.113.53\n  nameserver[1] : 8.8.8.8\n";
        assert_eq!(public_resolvers(dns).last(), Some(&Ipv4Addr::new(203, 0, 113, 53)));
        assert_eq!(public_resolvers(dns).len(), PUBLIC_DNS.len() + 1);
    }

    #[test]
    fn pf_token_is_read_from_either_stream() {
        let out = |stdout: &str, stderr: &str| Output { status: ExitStatus::from_raw(0), stdout: stdout.into(), stderr: stderr.into() };
        assert_eq!(pf_token(&out("", "No ALTQ support in kernel\npf enabled\nToken : 1844674407\n")).as_deref(), Some("1844674407"));
        assert_eq!(pf_token(&out("Token : 42\n", "")).as_deref(), Some("42"));
        assert_eq!(pf_token(&out("pf enabled\n", "")), None);
        assert_eq!(pf_token(&out("Token : 4x2\n", "")), None);
    }

    #[test]
    fn first_resolver_is_read_from_the_first_nameserver_line() {
        let dns = "DNS configuration\n\nresolver #1\n  nameserver[0] : 1.1.1.1\n  nameserver[1] : 8.8.8.8\n\nresolver #2\n  nameserver[0] : 9.9.9.9\n";
        assert!(first_resolver_is(dns, "1.1.1.1"));
        assert!(!first_resolver_is(dns, "8.8.8.8"));
        assert!(!first_resolver_is(dns, "9.9.9.9"));
        assert!(!first_resolver_is("DNS configuration\n\nNo DNS configuration available\n", "1.1.1.1"));
    }
}

pub fn recover(directory: &Path) -> io::Result<()> {
    let journal = directory.join(JOURNAL);
    if !journal.try_exists()? {
        return Ok(());
    }
    // The kernel removes the utun and interface routes when the control socket closes.
    let recorded = fs::read_to_string(&journal)?;
    if let Some(pf) = recorded.lines().find(|line| *line == "pf" || line.starts_with("pf ")) {
        success(pfctl(&["-a", PF_ANCHOR, "-F", "all"], None)?)?;
        if let Some(token) = pf.strip_prefix("pf ") {
            // A token from before a restart is gone already; pf then has nothing of ours to release.
            let _ = pfctl(&["-X", token], None);
        }
    }
    scutil(&format!("remove {DNS_KEY}\nquit\n"))?;
    if !scutil(&format!("show {DNS_KEY}\nquit\n"))?.contains("No such key") {
        return Err(crate::error(
            "The macOS tunnel resolver could not be removed.",
        ));
    }
    fs::remove_file(journal)
}
