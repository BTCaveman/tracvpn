use std::io;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::Path;
use std::time::Duration;

use tokio::{net::UdpSocket, task::JoinHandle};
use tun::AbstractDevice;
use tun2proxy::{ArgDns, Args, CancellationToken};

#[cfg(any(windows, target_os = "macos", test))]
use crate::protocol::Lan;
use crate::protocol::{Ipv6, Up};

mod device;
#[cfg(any(windows, target_os = "linux", test))]
mod egress;
mod udp;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;
#[cfg(unix)]
use unix as host;
#[cfg(windows)]
use windows as host;

pub const ADDRESS: Ipv4Addr = Ipv4Addr::new(198, 18, 0, 2);
const NETMASK: Ipv4Addr = Ipv4Addr::new(255, 255, 255, 252);
const MTU: u16 = 1400;
pub(crate) const LAN_PREFIXES: [(Ipv4Addr, u8); 5] = [
    (Ipv4Addr::new(10, 0, 0, 0), 8),
    (Ipv4Addr::new(172, 16, 0, 0), 12),
    (Ipv4Addr::new(192, 168, 0, 0), 16),
    (Ipv4Addr::new(169, 254, 0, 0), 16),
    (Ipv4Addr::new(224, 0, 0, 0), 4),
];

pub struct StartError {
    pub code: &'static str,
    pub message: &'static str,
    pub event: &'static str,
}

pub struct Tunnel {
    pub udp_port: u16,
    cancel: CancellationToken,
    task: JoinHandle<tun2proxy::Result<usize>>,
    closed: tokio::sync::oneshot::Receiver<()>,
}

impl Tunnel {
    pub async fn start(directory: &Path, up: &Up) -> Result<Self, StartError> {
        recover(directory).map_err(|_| StartError {
            code: "cleanup_failed",
            message: "Previous tunnel settings could not be restored.",
            event: "preflight recovery failed",
        })?;
        let preparation = host::prepare(directory, up)?;
        let mut config = tun::Configuration::default();
        config.address(ADDRESS).netmask(NETMASK).mtu(MTU).up();
        host::configure(&mut config, &preparation, up).map_err(|_| StartError {
            code: "setup_failed",
            message: "The tunnel adapter could not be configured.",
            event: "device configuration failed",
        })?;

        let result = Self::activate(directory, up, preparation, config).await;
        if result.is_err() && recover(directory).is_err() {
            return Err(StartError {
                code: "cleanup_failed",
                message: "Setup failed and some tunnel settings could not be restored.",
                event: "rollback after setup failure failed",
            });
        }
        result
    }

    async fn activate(
        directory: &Path,
        up: &Up,
        preparation: host::Preparation,
        config: tun::Configuration,
    ) -> Result<Self, StartError> {
        let proxy = format!("socks5://{}", up.socks)
            .as_str()
            .try_into()
            .map_err(|_| StartError {
                code: "invalid_request",
                message: "The SOCKS address is invalid.",
                event: "proxy initialization failed",
            })?;
        let relay = async {
            let socket = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)).await?;
            socket.connect(up.udp_relay).await?;
            let port = socket.local_addr()?.port();
            Ok::<_, io::Error>((socket, port))
        }
        .await
        .map_err(|_| StartError {
            code: "udp_relay_failed",
            message: "The helper could not open its loopback UDP relay socket.",
            event: "UDP relay socket setup failed",
        })?;
        host::arm(directory, &preparation)?;
        let device = tun::create_as_async(&config).map_err(|_| StartError {
            code: "adapter_failed",
            message: "The tunnel adapter could not be opened.",
            event: "adapter creation failed",
        })?;
        let name = device.tun_name().map_err(|_| StartError {
            code: "adapter_failed",
            message: "The tunnel adapter could not be identified.",
            event: "adapter lookup failed",
        })?;
        host::apply(directory, preparation, &name, &device, up)?;

        let args = Args {
            proxy,
            setup: false,
            dns: ArgDns::Direct,
            ipv6_enabled: up.ipv6 == Ipv6::Tunnel,
            verbosity: tun2proxy::LevelFilter::Off,
            mtu: MTU,
            ..Args::default()
        };
        let (socket, udp_port) = relay;
        let (device, closed) = device::PacketDevice::new(device, up, socket);
        let cancel = CancellationToken::new();
        let task = tokio::spawn(tun2proxy::run(device, MTU, args, cancel.clone()));
        Ok(Self {
            udp_port,
            cancel,
            task,
            closed,
        })
    }

    pub fn finished(&self) -> bool {
        self.task.is_finished()
    }

    pub async fn stop(mut self) -> io::Result<()> {
        self.cancel.cancel();
        if tokio::time::timeout(Duration::from_secs(3), &mut self.task)
            .await
            .is_err()
        {
            self.task.abort();
            let _ = self.task.await;
        }
        // The engine aborts its packet task on drop. Wait for the operating
        // system handle before running the persisted recovery steps.
        let _dropped = tokio::time::timeout(Duration::from_secs(3), self.closed).await?;
        Ok(())
    }
}

#[cfg(windows)]
pub use windows::uninstall_driver;

pub fn recover(directory: &Path) -> io::Result<()> {
    host::recover(directory)
}

pub fn needs_cleanup(directory: &Path) -> bool {
    directory.join(host::JOURNAL).try_exists().unwrap_or(true)
}

pub fn physical_sources() -> io::Result<Vec<Ipv4Addr>> {
    let mut sources = host::physical_sources()?;
    sources.sort_unstable();
    sources.dedup();
    Ok(sources)
}

#[cfg(any(windows, target_os = "macos", test))]
fn ipv4_routes(lan: Lan) -> Vec<(Ipv4Addr, u8)> {
    let mut excluded = vec![(u32::from(Ipv4Addr::LOCALHOST) & 0xff00_0000, 8)];
    // macOS resolves an interface-scoped lookup (the bypass socket bound to the physical address) by falling back
    // to the route keyed 0.0.0.0. A tunnel route such as 0.0.0.0/5 shares that key and hides the physical default
    // route, so scoped lookups fail with "no such route". 0.0.0.0/8 is never a valid destination; leave it out.
    #[cfg(target_os = "macos")]
    excluded.push((0, 8));
    if lan == Lan::Direct {
        excluded.extend(LAN_PREFIXES.map(|(ip, bits)| (u32::from(ip), bits)));
    }
    let mut pending = vec![(0u32, 1u8), (1 << 31, 1)];
    let mut routes = Vec::new();
    while let Some((base, bits)) = pending.pop() {
        let mask = u32::MAX << (32 - bits);
        if excluded.iter().any(|&(address, prefix)| {
            bits >= prefix && (base & (u32::MAX << (32 - prefix))) == address
        }) {
            continue;
        }
        if excluded
            .iter()
            .any(|&(address, prefix)| prefix > bits && address & mask == base)
        {
            let child = bits + 1;
            pending.push((base | (1 << (32 - child)), child));
            pending.push((base, child));
        } else {
            routes.push((Ipv4Addr::from(base), bits));
        }
    }
    routes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_partition_preserves_loopback_and_requested_lan() {
        for lan in [Lan::Direct, Lan::Tunnel] {
            let routes = ipv4_routes(lan);
            let captured = |ip: &str| {
                let address = u32::from(ip.parse::<Ipv4Addr>().unwrap());
                routes.iter().any(|&(base, bits)| {
                    let mask = u32::MAX << (32 - bits);
                    address & mask == u32::from(base)
                })
            };
            for address in ["1.1.1.1", "8.8.8.8", "198.18.0.1", "223.9.9.9", "240.0.0.1"] {
                assert!(captured(address), "{lan:?} {address}");
            }
            assert!(!captured("127.0.0.1"));
            for address in [
                "10.0.2.15",
                "172.16.0.1",
                "192.168.1.1",
                "169.254.4.4",
                "224.1.1.1",
            ] {
                assert_eq!(captured(address), lan == Lan::Tunnel, "{address}");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_routes_never_share_the_default_route_key() {
        for lan in [Lan::Direct, Lan::Tunnel] {
            let routes = ipv4_routes(lan);
            assert!(
                routes.iter().all(|&(base, _)| base != Ipv4Addr::UNSPECIFIED),
                "{lan:?} {routes:?}"
            );
            for (address, bits) in [("1.0.0.0", 8), ("2.0.0.0", 7), ("4.0.0.0", 6)] {
                assert!(
                    routes.contains(&(address.parse().unwrap(), bits)),
                    "{lan:?} {address}/{bits}"
                );
            }
        }
    }
}
