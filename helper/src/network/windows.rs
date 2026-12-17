use std::fs;
use std::io::{self, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::ptr::{NonNull, addr_of, null, null_mut};

use serde::Deserialize;
use serde_json::json;
use tun::AbstractDeviceExt;
use windows_sys::Win32::Foundation::{
    ERROR_BUFFER_OVERFLOW, ERROR_NO_DATA, ERROR_NOT_FOUND, ERROR_OBJECT_ALREADY_EXISTS, NO_ERROR,
};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    CreateIpForwardEntry2, CreateUnicastIpAddressEntry, FreeMibTable, GAA_FLAG_INCLUDE_GATEWAYS,
    GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses,
    GetBestRoute2, GetIpForwardTable2, IF_TYPE_PROP_VIRTUAL, IF_TYPE_SOFTWARE_LOOPBACK,
    IF_TYPE_TUNNEL, IP_ADAPTER_ADDRESSES_LH, InitializeUnicastIpAddressEntry, MIB_IPFORWARD_ROW2,
    MIB_IPFORWARD_TABLE2, MIB_UNICASTIPADDRESS_ROW,
};
use windows_sys::Win32::NetworkManagement::Ndis::{IfOperStatusUp, NET_LUID_LH, TUNNEL_TYPE_NONE};
use windows_sys::Win32::Networking::WinSock::{
    AF_INET, AF_INET6, IpDadStatePreferred, MIB_IPPROTO_LOCAL, SOCKADDR_IN, SOCKADDR_INET,
};

use super::{StartError, Up, egress, ipv4_routes};
use crate::platform::{powershell, script_exit};
use crate::protocol::Ipv6;

const SCRIPT: &str = include_str!("windows.ps1");
const GUID: &str = "{55a0ed83-0937-421c-b167-f2fdac849fad}";
const GUID_NUMBER: u128 = 0x55a0ed830937421cb167f2fdac849fad;
pub const JOURNAL: &str = "windows-network-active";
const DRIVER: &str = "windows-wintun-driver";
const IP6: Ipv6Addr = Ipv6Addr::new(0xfd74, 0x7261, 0x6376, 0x706e, 0, 0, 0, 2);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preparation {
    index: u32,
    has_driver: bool,
    configured_resolvers: Vec<Ipv4Addr>,
}

fn mark(directory: &Path, file: &str) -> io::Result<()> {
    let path = directory.join(file);
    match fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
    {
        Ok(mut file) => {
            file.write_all(b"1\n")?;
            file.sync_all()
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

pub fn prepare(directory: &Path, up: &Up) -> Result<Preparation, StartError> {
    let output = powershell(SCRIPT, &json!({
        "op":"prepare", "source":up.bypass_source, "guid":GUID
    })).map_err(|error| {
        match script_exit(&error) {
            Some(11) => setup_error("TracVPN Wintun adapter already exists"),
            Some(12) => StartError {
                code: "invalid_bypass_source",
                message: "The bypass source is not assigned to a connected non-tunnel IPv4 adapter.",
                event: "bypass source not found",
            },
            Some(13) => StartError {
                code: "weak_host",
                message: "A connected adapter uses Windows weak-host routing.",
                event: "weak host preflight failed",
            },
            Some(14) => setup_error("Windows DNS or firewall preflight query failed"),
            Some(15) => StartError {
                code: "dns_policy_conflict",
                message: "An existing Windows DNS namespace policy prevents a temporary resolver policy.",
                event: "DNS namespace conflict",
            },
            Some(16) => setup_error("Windows helper firewall policy already exists"),
            Some(17) => StartError {
                code: "firewall_disabled",
                message: "Enable Windows Defender Firewall for every profile before starting the tunnel.",
                event: "firewall profile disabled",
            },
            Some(18) => setup_error("Windows driver store query failed"),
            _ if error.kind() == io::ErrorKind::TimedOut => setup_error("Windows network preflight timed out"),
            _ => setup_error("Windows network preflight failed"),
        }
    })?;
    let preparation: Preparation = serde_json::from_slice(&output)
        .map_err(|_| setup_error("Windows network preflight output invalid"))?;
    if !preparation.has_driver {
        mark(directory, DRIVER).map_err(|_| setup_error("driver journal write failed"))?;
    }
    Ok(preparation)
}

pub fn configure(config: &mut tun::Configuration, _: &Preparation, up: &Up) -> io::Result<()> {
    let dll = std::env::current_exe()?.with_file_name("wintun.dll");
    config.tun_name("TracVPN").metric(1);
    config.platform_config(|platform| {
        platform.wintun_file(dll);
        platform.device_guid(GUID_NUMBER);
        platform.wait_for_interfaces(
            true,
            up.ipv6 == Ipv6::Tunnel,
            std::time::Duration::from_secs(8),
        );
    });
    Ok(())
}

pub fn apply(
    _: &Path,
    preparation: Preparation,
    name: &str,
    device: &tun::AsyncDevice,
    up: &Up,
) -> Result<(), StartError> {
    if name != "TracVPN" {
        return Err(setup_error("unexpected Wintun adapter name"));
    }
    let luid = device.tun_luid();
    if up.ipv6 == Ipv6::Tunnel {
        add_ipv6(luid).map_err(|_| setup_error("IPv6 adapter address failed"))?;
    }
    let ipv4 = ipv4_routes(up.lan)
        .into_iter()
        .map(|(address, prefix)| (IpAddr::from(address), prefix))
        .collect::<Vec<_>>();
    capture_routes(luid, AF_INET, ipv4).map_err(|_| setup_error("IPv4 tunnel route failed"))?;

    if up.ipv6 == Ipv6::Tunnel {
        let ipv6 = [
            Ipv6Addr::UNSPECIFIED,
            Ipv6Addr::new(0x8000, 0, 0, 0, 0, 0, 0, 0),
        ]
        .map(|address| (IpAddr::from(address), 1))
        .to_vec();
        capture_routes(luid, AF_INET6, ipv6)
            .map_err(|_| setup_error("IPv6 tunnel route failed"))?;
    }

    let bound = best_route(Some(up.bypass_source), up.dns[0])
        .map_err(|_| setup_error("source-bound route lookup failed"))?;
    if bound.InterfaceIndex != preparation.index {
        return Err(StartError {
            code: "bypass_unavailable",
            message: "Windows could not separate the bound bypass source from ordinary tunnel traffic.",
            event: "source bypass verification failed",
        });
    }
    let mut index = None;
    for &resolver in &up.dns {
        let route = best_route(None, resolver)
            .map_err(|_| setup_error("ordinary resolver route lookup failed"))?;
        if unsafe { route.InterfaceLuid.Value } != luid {
            return Err(setup_error("a public resolver route bypasses Wintun"));
        }
        index = Some(route.InterfaceIndex);
    }

    powershell(
        SCRIPT,
        &json!({
            "op":"dns", "index":index, "block":up.ipv6 == Ipv6::Block,
            "physicalIndex":preparation.index,
            "resolvers":up.dns, "otherDns":other_dns_addresses(&up.dns),
            "egress":egress::windows::rules(&preparation.configured_resolvers)
        }),
    )
    .map_err(|error| {
        let event = match script_exit(&error) {
            Some(20) => "Windows DNS policy creation failed",
            Some(21) => "Windows DNS policy is not effective",
            Some(22) => "Windows resolver firewall rule failed",
            Some(23) => "Windows IPv6 firewall rule failed",
            Some(24) => "Windows firewall rules are not effective",
            Some(25) => "Windows physical interface firewall rule failed",
            _ if error.kind() == io::ErrorKind::TimedOut => {
                "Windows DNS and firewall setup timed out"
            }
            _ => "Windows DNS and firewall setup failed",
        };
        setup_error(event)
    })?;
    Ok(())
}

fn other_dns_addresses(resolvers: &[Ipv4Addr]) -> Vec<String> {
    egress::windows::non_loopback_ranges(resolvers.iter().map(|&resolver| {
        let address = u32::from(resolver);
        (address, address)
    }))
}

pub fn physical_sources() -> io::Result<Vec<Ipv4Addr>> {
    let mut size = 15_360u32;
    let flags = GAA_FLAG_INCLUDE_GATEWAYS
        | GAA_FLAG_SKIP_ANYCAST
        | GAA_FLAG_SKIP_MULTICAST
        | GAA_FLAG_SKIP_DNS_SERVER;
    for _ in 0..3 {
        // The API writes aligned structures followed by their pointer targets in this buffer.
        let mut buffer = vec![0u64; (size as usize).div_ceil(size_of::<u64>())];
        let mut adapter = buffer.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
        match unsafe { GetAdaptersAddresses(AF_INET.into(), flags, null(), adapter, &mut size) } {
            ERROR_BUFFER_OVERFLOW => continue,
            ERROR_NO_DATA => return Ok(Vec::new()),
            result => status(result)?,
        }
        let mut sources = Vec::new();
        while let Some(entry) = unsafe { adapter.as_ref() } {
            adapter = entry.Next;
            if entry.OperStatus != IfOperStatusUp
                || entry.TunnelType != TUNNEL_TYPE_NONE
                || matches!(
                    entry.IfType,
                    IF_TYPE_TUNNEL | IF_TYPE_PROP_VIRTUAL | IF_TYPE_SOFTWARE_LOOPBACK
                )
                || entry.FirstGatewayAddress.is_null()
                || tunnel_description(entry.Description)
            {
                continue;
            }
            let mut gateway = entry.FirstGatewayAddress;
            let mut has_ipv4_gateway = false;
            while let Some(entry) = unsafe { gateway.as_ref() } {
                gateway = entry.Next;
                if ipv4_address(entry.Address).is_some_and(|address| !address.is_unspecified()) {
                    has_ipv4_gateway = true;
                    break;
                }
            }
            if !has_ipv4_gateway {
                continue;
            }
            let mut address = entry.FirstUnicastAddress;
            while let Some(entry) = unsafe { address.as_ref() } {
                address = entry.Next;
                if entry.DadState == IpDadStatePreferred
                    && let Some(ip) = ipv4_address(entry.Address)
                {
                    sources.push(ip);
                }
            }
        }
        return Ok(sources);
    }
    Err(io::Error::from_raw_os_error(ERROR_BUFFER_OVERFLOW as i32))
}

fn ipv4_address(
    address: windows_sys::Win32::Networking::WinSock::SOCKET_ADDRESS,
) -> Option<Ipv4Addr> {
    if address.iSockaddrLength < size_of::<SOCKADDR_IN>() as i32 {
        return None;
    }
    let inet = unsafe { address.lpSockaddr.cast::<SOCKADDR_IN>().as_ref() }?;
    (inet.sin_family == AF_INET)
        .then(|| Ipv4Addr::from(unsafe { inet.sin_addr.S_un.S_addr }.to_ne_bytes()))
}

fn tunnel_description(description: *const u16) -> bool {
    if description.is_null() {
        return false;
    }
    // IP Helper supplies a NUL-terminated UTF-16 description in the adapter buffer.
    let length = (0..)
        .take_while(|&index| unsafe { *description.add(index) != 0 })
        .count();
    let description =
        String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(description, length) })
            .to_ascii_lowercase();
    ["wintun", "wireguard", "tap-windows", "vpn", "tunnel"]
        .iter()
        .any(|name| description.contains(name))
}

pub fn arm(directory: &Path, _: &Preparation) -> Result<(), StartError> {
    mark(directory, JOURNAL).map_err(|_| setup_error("network journal write failed"))
}

pub fn recover(directory: &Path) -> io::Result<()> {
    let journal = directory.join(JOURNAL);
    if !journal.try_exists()? {
        return Ok(());
    }
    powershell(SCRIPT, &json!({"op":"recover","guid":GUID}))?;
    fs::remove_file(journal)
}

pub fn uninstall_driver(directory: &Path, dll: &Path) -> io::Result<()> {
    let journal = directory.join(DRIVER);
    if !journal.try_exists()? {
        return Ok(());
    }
    // The DLL is extracted from a pinned, hashed release and installed under Program Files.
    unsafe {
        use libloading::os::windows::{
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, Library,
        };
        let library = Library::load_with_flags(
            dll,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
        .map_err(|error| io::Error::other(error.to_string()))?;
        let delete = library
            .get::<unsafe extern "system" fn() -> i32>(b"WintunDeleteDriver\0")
            .map_err(|error| io::Error::other(error.to_string()))?;
        if delete() == 0 {
            let error = io::Error::last_os_error();
            // The driver can be absent, for example after a failed first setup.
            if !matches!(error.raw_os_error(), Some(2 | 1168)) {
                return Err(error);
            }
        }
    }
    fs::remove_file(journal)
}

fn setup_error(event: &'static str) -> StartError {
    StartError {
        code: "setup_failed",
        message: "Windows could not complete tunnel setup.",
        event,
    }
}

fn socket(address: IpAddr) -> SOCKADDR_INET {
    let mut result = SOCKADDR_INET::default();
    match address {
        IpAddr::V4(address) => {
            result.Ipv4.sin_family = AF_INET;
            result.Ipv4.sin_addr.S_un.S_addr = u32::from_ne_bytes(address.octets());
        }
        IpAddr::V6(address) => {
            result.Ipv6.sin6_family = AF_INET6;
            result.Ipv6.sin6_addr.u.Byte = address.octets();
        }
    }
    result
}

fn status(result: u32) -> io::Result<()> {
    if result == NO_ERROR {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(result as i32))
    }
}

fn add_ipv6(luid: u64) -> io::Result<()> {
    let mut entry = MIB_UNICASTIPADDRESS_ROW::default();
    unsafe { InitializeUnicastIpAddressEntry(&mut entry) };
    entry.Address = socket(IP6.into());
    entry.InterfaceLuid = NET_LUID_LH { Value: luid };
    entry.OnLinkPrefixLength = 64;
    entry.PrefixOrigin = 1;
    entry.SuffixOrigin = 1;
    status(unsafe { CreateUnicastIpAddressEntry(&entry) })
}

fn add_route(luid: u64, address: IpAddr, prefix: u8) -> io::Result<()> {
    let mut entry = MIB_IPFORWARD_ROW2::default();
    entry.InterfaceLuid = NET_LUID_LH { Value: luid };
    entry.DestinationPrefix.Prefix = socket(address);
    entry.DestinationPrefix.PrefixLength = prefix;
    entry.NextHop = socket(match address {
        IpAddr::V4(_) => Ipv4Addr::UNSPECIFIED.into(),
        IpAddr::V6(_) => Ipv6Addr::UNSPECIFIED.into(),
    });
    entry.Metric = 0;
    entry.Protocol = 3;
    entry.ValidLifetime = u32::MAX;
    entry.PreferredLifetime = u32::MAX;
    match unsafe { CreateIpForwardEntry2(&entry) } {
        ERROR_OBJECT_ALREADY_EXISTS => Ok(()), // For example, the adapter's own subnet.
        result => status(result),
    }
}

fn best_route(source: Option<Ipv4Addr>, target: Ipv4Addr) -> io::Result<MIB_IPFORWARD_ROW2> {
    let source = source.map(|address| socket(address.into()));
    let mut route = MIB_IPFORWARD_ROW2::default();
    let mut best_source = SOCKADDR_INET::default();
    status(unsafe {
        GetBestRoute2(
            null(),
            0,
            source.as_ref().map_or(null(), std::ptr::from_ref),
            &socket(target.into()),
            0,
            &mut route,
            &mut best_source,
        )
    })?;
    Ok(route)
}

fn capture_routes(luid: u64, family: u16, mut capture: Vec<(IpAddr, u8)>) -> io::Result<()> {
    struct Table(NonNull<MIB_IPFORWARD_TABLE2>);
    impl Drop for Table {
        fn drop(&mut self) {
            unsafe { FreeMibTable(self.0.as_ptr().cast()) };
        }
    }

    let mut pointer = null_mut();
    let result = unsafe { GetIpForwardTable2(family, &mut pointer) };
    if result != ERROR_NOT_FOUND {
        status(result)?;
        let table = Table(
            NonNull::new(pointer)
                .ok_or_else(|| crate::error("Windows returned an empty route table pointer."))?,
        );
        let entries = unsafe {
            let pointer = table.0.as_ptr();
            let rows = addr_of!((*pointer).Table).cast::<MIB_IPFORWARD_ROW2>();
            std::slice::from_raw_parts(rows, (*pointer).NumEntries as usize)
        };

        // A more-specific underlay route would otherwise outrank a split default.
        // Leave the system's own local addresses and scoped IPv6 routes alone.
        let mut more_specific = Vec::new();
        for route in entries {
            if unsafe { route.InterfaceLuid.Value } == luid {
                continue;
            }
            let prefix = route.DestinationPrefix.PrefixLength;
            let address = route.DestinationPrefix.Prefix;
            let ip = if family == AF_INET {
                let ip = Ipv4Addr::from(unsafe { address.Ipv4.sin_addr.S_un.S_addr }.to_ne_bytes());
                if prefix > 32
                    || (prefix == 32 && route.Protocol == MIB_IPPROTO_LOCAL)
                    || ip.is_broadcast()
                {
                    continue;
                }
                IpAddr::from(ip)
            } else {
                let ip = Ipv6Addr::from(unsafe { address.Ipv6.sin6_addr.u.Byte });
                if prefix > 128
                    || (prefix == 128 && route.Protocol == MIB_IPPROTO_LOCAL)
                    || ip.is_loopback()
                    || ip.is_unicast_link_local()
                    || ip.is_multicast()
                    || ip.is_unspecified()
                {
                    continue;
                }
                IpAddr::from(ip)
            };
            if capture.iter().any(|&(base, bits)| {
                let mask = u128::MAX << (128 - bits);
                prefix > bits && address_bits(ip) & mask == address_bits(base)
            }) {
                more_specific.push((ip, prefix));
            }
        }
        capture.extend(more_specific);
    }
    capture.sort_unstable();
    capture.dedup();
    for (address, prefix) in capture {
        add_route(luid, address, prefix)?;
    }
    Ok(())
}

fn address_bits(address: IpAddr) -> u128 {
    match address {
        IpAddr::V4(address) => u128::from(u32::from(address)) << 96,
        IpAddr::V6(address) => u128::from(address),
    }
}
