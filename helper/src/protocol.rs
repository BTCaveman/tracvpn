use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4};

use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_FRAME: usize = 4096;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Version {},
    Status {},
    Up(Up),
    Keepalive {},
    Down {},
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Up {
    pub socks: SocketAddr,
    pub udp_relay: SocketAddrV4,
    pub bypass_source: Ipv4Addr,
    pub lan: Lan,
    pub ipv6: Ipv6,
    #[serde(default = "default_dns")]
    pub dns: Vec<Ipv4Addr>,
    pub revert_after_sec: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Lan {
    Direct,
    Tunnel,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Ipv6 {
    Block,
    Tunnel,
}

impl Up {
    pub fn validate(&self) -> Result<(), &'static str> {
        let local = match self.socks {
            SocketAddr::V4(address) => *address.ip() == Ipv4Addr::LOCALHOST,
            SocketAddr::V6(address) => {
                *address.ip() == Ipv6Addr::LOCALHOST
                    && address.scope_id() == 0
                    && address.flowinfo() == 0
            }
        };
        if !local || self.socks.port() < 1024 {
            return Err("Use 127.0.0.1 or [::1] with a port from 1024 through 65535.");
        }
        if *self.udp_relay.ip() != Ipv4Addr::LOCALHOST || self.udp_relay.port() == 0 {
            return Err("Use 127.0.0.1 with a nonzero port for the UDP relay.");
        }
        if !(1..=4).contains(&self.dns.len()) || !self.dns.iter().copied().all(public_ipv4) {
            return Err("Specify one to four public IPv4 DNS servers.");
        }
        let source = self.bypass_source;
        if source.is_unspecified()
            || source.is_loopback()
            || source.is_multicast()
            || source.is_broadcast()
        {
            return Err("The bypass source must be a local unicast IPv4 address.");
        }
        if self.revert_after_sec != 0 && !(30..=3600).contains(&self.revert_after_sec) {
            return Err("The revert timer must be zero or 30 through 3600 seconds.");
        }
        Ok(())
    }
}

fn default_dns() -> Vec<Ipv4Addr> {
    vec![Ipv4Addr::new(1, 1, 1, 1), Ipv4Addr::new(1, 0, 0, 1)]
}

pub(crate) fn public_ipv4(address: Ipv4Addr) -> bool {
    !matches!(
        address.octets(),
        [0 | 10 | 127 | 224..=255, ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 0, 0, 0..=8 | 11..=255]
            | [192, 0, 2, _]
            | [192, 88, 99, _]
            | [192, 168, ..]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
    )
}

pub async fn read_frame(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Vec<u8>> {
    let mut reader = BufReader::new(stream);
    let mut frame = Vec::new();
    loop {
        let pending = reader.fill_buf().await?;
        if pending.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Missing newline",
            ));
        }
        let newline = pending.iter().position(|byte| *byte == b'\n');
        let used = newline.map_or(pending.len(), |index| index + 1);
        if frame.len() + used > MAX_FRAME {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Frame is too large",
            ));
        }
        frame.extend_from_slice(&pending[..used]);
        reader.consume(used);
        if newline.is_some() {
            return Ok(frame);
        }
    }
}

pub async fn write_frame(
    stream: &mut (impl AsyncWrite + Unpin),
    value: &serde_json::Value,
) -> io::Result<()> {
    let mut frame = serde_json::to_vec(value)?;
    frame.push(b'\n');
    stream.write_all(&frame).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_unknown_or_duplicate_fields() {
        for text in [
            r#"{"op":"status","extra":0}"#,
            r#"{"op":"version","op":"down"}"#,
            r#"{"op":"up","socks":"127.0.0.1:1024","udpRelay":"127.0.0.1:1081","bypassSource":"10.0.2.15","lan":"direct","ipv6":"block","revertAfterSec":30,"bad":true}"#,
        ] {
            assert!(serde_json::from_str::<Request>(text).is_err(), "{text}");
        }
    }

    #[test]
    fn validates_loopback_and_timer_bounds() {
        let mut up = Up {
            socks: "[::1]:65535".parse().unwrap(),
            udp_relay: "127.0.0.1:1081".parse().unwrap(),
            bypass_source: "10.0.2.15".parse().unwrap(),
            lan: Lan::Direct,
            ipv6: Ipv6::Block,
            dns: default_dns(),
            revert_after_sec: 3600,
        };
        assert!(up.validate().is_ok());
        up.revert_after_sec = 29;
        assert!(up.validate().is_err());
        up.revert_after_sec = 0;
        up.socks = "127.0.0.2:1024".parse().unwrap();
        assert!(up.validate().is_err());
        up.socks = std::net::SocketAddrV6::new(Ipv6Addr::LOCALHOST, 1080, 0, 5).into();
        assert!(up.validate().is_err());
        up.socks = "127.0.0.1:1080".parse().unwrap();
        up.udp_relay = "127.0.0.2:1081".parse().unwrap();
        assert!(up.validate().is_err());
        up.udp_relay = "127.0.0.1:0".parse().unwrap();
        assert!(up.validate().is_err());
        up.udp_relay = "127.0.0.1:53".parse().unwrap();
        assert!(up.validate().is_ok());
    }

    #[test]
    fn defaults_dns_and_requires_public_resolvers() {
        let Request::Up(mut up) = serde_json::from_str(
            r#"{"op":"up","socks":"127.0.0.1:1080","udpRelay":"127.0.0.1:1081","bypassSource":"10.0.2.15","lan":"direct","ipv6":"block","revertAfterSec":0}"#,
        )
        .unwrap() else { panic!("expected up") };
        assert_eq!(up.dns, default_dns());
        assert!(up.validate().is_ok());
        for value in [
            "10.0.0.53",
            "100.64.0.1",
            "192.0.2.1",
            "198.19.0.1",
            "240.0.0.1",
        ] {
            up.dns = vec![value.parse().unwrap()];
            assert!(up.validate().is_err(), "{value}");
        }
        up.dns.clear();
        assert!(up.validate().is_err());
        up.dns = vec![Ipv4Addr::new(1, 1, 1, 1); 5];
        assert!(up.validate().is_err());
    }

    #[tokio::test]
    async fn requires_a_bounded_newline_terminated_frame() {
        assert_eq!(read_frame(&mut &b"{}\n"[..]).await.unwrap(), b"{}\n");
        assert!(read_frame(&mut &b"{}"[..]).await.is_err());
        assert!(read_frame(&mut &[b'a'; MAX_FRAME + 1][..]).await.is_err());
    }
}
