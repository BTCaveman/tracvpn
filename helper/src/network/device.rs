use std::collections::VecDeque;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::pin::Pin;
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::UdpSocket;
use tokio::sync::oneshot;
#[cfg(windows)]
use windows_sys::Win32::Foundation::ERROR_BUFFER_OVERFLOW;

use super::{ADDRESS, LAN_PREFIXES, MTU, udp};
use crate::protocol::{Ipv6, Lan, Up};

pub struct PacketDevice {
    device: tun::AsyncDevice,
    bypass: Ipv4Addr,
    lan: Lan,
    ipv6: Ipv6,
    relay: UdpSocket,
    frame: Vec<u8>,
    incoming: [u8; MTU as usize],
    pending: usize,
    // Answers the helper writes back itself (resets for blocked IPv6 connections), ahead of relayed UDP.
    replies: VecDeque<Vec<u8>>,
    // Struct fields drop in declaration order. The receiver therefore wakes
    // after the underlying device is released, even if the engine is aborted.
    _closed: oneshot::Sender<()>,
}

impl PacketDevice {
    pub fn new(
        device: tun::AsyncDevice,
        up: &Up,
        relay: UdpSocket,
    ) -> (Self, oneshot::Receiver<()>) {
        let (sender, receiver) = oneshot::channel();
        (
            Self {
                device,
                bypass: up.bypass_source,
                lan: up.lan,
                ipv6: up.ipv6,
                relay,
                frame: vec![0; 65507], // Largest IPv4 UDP payload, including malformed relay frames.
                incoming: [0; MTU as usize],
                pending: 0,
                replies: VecDeque::new(),
                _closed: sender,
            },
            receiver,
        )
    }

    fn poll_injection(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if self.pending == 0 {
            if let Some(reply) = self.replies.pop_front() {
                self.incoming[..reply.len()].copy_from_slice(&reply);
                self.pending = reply.len();
            }
        }
        if self.pending == 0 {
            let mut frame = ReadBuf::new(&mut self.frame);
            match self.relay.poll_recv(cx, &mut frame) {
                Poll::Ready(Ok(())) => {
                    // Poll again for queued datagrams while the TUN reader waits for traffic.
                    cx.waker().wake_by_ref();
                    self.pending = udp::to_packet(frame.filled(), &mut self.incoming, self.bypass)
                        .unwrap_or_default();
                }
                // UDP peer errors can occur while the daemon is exiting. The watchdog
                // handles a missing daemon; TCP and the adapter can continue meanwhile.
                Poll::Ready(Err(error))
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionRefused
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    cx.waker().wake_by_ref();
                }
                Poll::Ready(Err(error)) => return Err(error),
                Poll::Pending => {}
            }
        }
        if self.pending != 0 {
            match Pin::new(&mut self.device).poll_write(cx, &self.incoming[..self.pending]) {
                Poll::Pending => {}
                Poll::Ready(Ok(written)) if written == self.pending => {
                    self.pending = 0;
                    cx.waker().wake_by_ref();
                }
                #[cfg(windows)]
                Poll::Ready(Err(error))
                    if error.raw_os_error() == Some(ERROR_BUFFER_OVERFLOW as i32) =>
                {
                    // Wintun's send ring is full. UDP can tolerate a dropped packet.
                    self.pending = 0;
                    cx.waker().wake_by_ref();
                }
                Poll::Ready(Ok(_)) => return Err(io::ErrorKind::WriteZero.into()),
                Poll::Ready(Err(error)) => return Err(error),
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for PacketDevice {
    fn drop(&mut self) {
        // Wintun's writer shutdown signals any outstanding blocking read.
        let mut context = Context::from_waker(std::task::Waker::noop());
        let _ = Pin::new(&mut self.device).poll_shutdown(&mut context);
    }
}

impl AsyncRead for PacketDevice {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        output: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        this.poll_injection(cx)?;
        let start = output.filled().len();
        // Keep a stream of filtered packets from monopolizing a Tokio worker.
        for _ in 0..16 {
            match Pin::new(&mut this.device).poll_read(cx, output) {
                Poll::Ready(Ok(())) => {}
                outcome => return outcome,
            }
            let packet = &output.filled()[start..];
            if packet.is_empty() {
                return Poll::Ready(Ok(()));
            }
            match transport(packet, this.bypass, this.lan, this.ipv6) {
                Transport::Tcp => return Poll::Ready(Ok(())),
                Transport::Udp(ip_header) => {
                    if let Some(length) = udp::from_packet(packet, ip_header, &mut this.frame) {
                        let _ = this.relay.try_send(&this.frame[..length]);
                    }
                }
                Transport::Refuse => {
                    // Bounded: a flood of blocked connection attempts only loses some of the resets.
                    if this.replies.len() < 32 {
                        if let Some(reset) = ipv6_reset(packet) {
                            this.replies.push_back(reset);
                            cx.waker().wake_by_ref();
                        }
                    }
                }
                Transport::Drop => {}
            }
            output.set_filled(start);
        }
        cx.waker().wake_by_ref();
        Poll::Pending
    }
}

impl AsyncWrite for PacketDevice {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.device).poll_write(cx, data)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.device).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.device).poll_shutdown(cx)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Transport {
    Tcp,
    Udp(usize),
    // An IPv6 TCP connection attempt while IPv6 is blocked: answered with a reset, so the app falls back to IPv4 at
    // once instead of waiting for a timeout.
    Refuse,
    Drop,
}

/// A TCP reset (RST+ACK) answering the IPv6 SYN `packet` (fixed header followed directly by TCP).
fn ipv6_reset(packet: &[u8]) -> Option<Vec<u8>> {
    let tcp = packet.get(40..)?;
    if packet[6] != 6 || tcp.len() < 20 {
        return None;
    }
    let payload = usize::from(u16::from_be_bytes([packet[4], packet[5]]));
    let data = payload.checked_sub(usize::from(tcp[12] >> 4) * 4)?;
    let ack = u32::from_be_bytes(tcp[4..8].try_into().ok()?)
        .wrapping_add(1)
        .wrapping_add(data as u32);
    let mut reply = vec![0; 60];
    reply[0] = 0x60;
    reply[4..6].copy_from_slice(&20u16.to_be_bytes());
    reply[6] = 6;
    reply[7] = 64;
    reply[8..24].copy_from_slice(&packet[24..40]);
    reply[24..40].copy_from_slice(&packet[8..24]);
    let (header, segment) = reply.split_at_mut(40);
    segment[0..2].copy_from_slice(&tcp[2..4]);
    segment[2..4].copy_from_slice(&tcp[0..2]);
    segment[8..12].copy_from_slice(&ack.to_be_bytes());
    segment[12] = 0x50;
    segment[13] = 0x14; // RST, ACK
    let mut sum: u32 = 0;
    for chunk in header[8..40].chunks(2).chain(segment.chunks(2)) {
        sum += u32::from(u16::from_be_bytes([chunk[0], chunk[1]]));
    }
    sum += 20 + 6; // pseudo-header: TCP length and next header
    while sum > 0xffff {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    segment[16..18].copy_from_slice(&(!(sum as u16)).to_be_bytes());
    Some(reply)
}

fn transport(packet: &[u8], bypass: Ipv4Addr, lan: Lan, ipv6: Ipv6) -> Transport {
    match packet[0] >> 4 {
        4 if packet.len() >= 20 => {
            let header_len = usize::from(packet[0] & 15) * 4;
            let total_len = usize::from(u16::from_be_bytes([packet[2], packet[3]]));
            let flags_and_offset = u16::from_be_bytes([packet[6], packet[7]]);
            if header_len < 20
                || header_len > total_len
                || total_len != packet.len()
                || flags_and_offset & 0x3fff != 0
            {
                return Transport::Drop;
            }
            let from = Ipv4Addr::new(packet[12], packet[13], packet[14], packet[15]);
            let to = Ipv4Addr::new(packet[16], packet[17], packet[18], packet[19]);
            let tun_broadcast = Ipv4Addr::from(u32::from(ADDRESS) | 3);
            // Windows sends discovery to every interface, including Wintun.
            // Those packets must not reach the proxy in LAN-direct mode.
            if from == bypass
                || to.is_loopback()
                || to.is_broadcast()
                || to == tun_broadcast
                || (lan == Lan::Direct
                    && LAN_PREFIXES.iter().any(|&(address, bits)| {
                        u32::from(to) & (u32::MAX << (32 - bits)) == u32::from(address)
                    }))
            {
                return Transport::Drop;
            }
            match packet[9] {
                6 => Transport::Tcp,
                17 => Transport::Udp(header_len),
                _ => Transport::Drop,
            }
        }
        6 if packet.len() >= 40 && ipv6 == Ipv6::Tunnel => {
            let to = Ipv6Addr::from(<[u8; 16]>::try_from(&packet[24..40]).unwrap());
            if to.is_loopback()
                || to.is_unicast_link_local()
                || to.is_multicast() && to.octets()[1] & 15 <= 2
            {
                return Transport::Drop;
            }
            let mut next = packet[6];
            let mut payload = &packet[40..];
            // Hop-by-hop, routing, and destination options share this header layout.
            while matches!(next, 0 | 43 | 60) && payload.len() >= 8 {
                next = payload[0];
                let Some(rest) = payload.get((usize::from(payload[1]) + 1) * 8..) else {
                    return Transport::Drop;
                };
                payload = rest;
            }
            if next == 6 {
                Transport::Tcp
            } else {
                Transport::Drop
            }
        }
        6 if packet.len() >= 60 && ipv6 == Ipv6::Block => {
            let to = Ipv6Addr::from(<[u8; 16]>::try_from(&packet[24..40]).unwrap());
            let flags = packet[40 + 13];
            if packet[6] == 6
                && flags & 0x02 != 0
                && flags & 0x10 == 0
                && !to.is_loopback()
                && !to.is_unicast_link_local()
                && !to.is_multicast()
            {
                Transport::Refuse
            } else {
                Transport::Drop
            }
        }
        _ => Transport::Drop,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cannot_proxy_packets_that_belong_on_the_underlay() {
        let bypass = Ipv4Addr::new(10, 0, 2, 15);
        let inspect = |packet: &[u8], lan| transport(packet, bypass, lan, Ipv6::Block);
        let mut packet = [0; 20];
        packet[0] = 0x45;
        packet[3] = 20;
        packet[9] = 6;
        packet[12..16].copy_from_slice(&ADDRESS.octets());
        packet[16..20].copy_from_slice(&[224, 0, 0, 251]);
        assert_eq!(inspect(&packet, Lan::Direct), Transport::Drop);
        assert_eq!(inspect(&packet, Lan::Tunnel), Transport::Tcp);
        packet[16..20].copy_from_slice(&[198, 18, 0, 3]);
        assert_eq!(inspect(&packet, Lan::Tunnel), Transport::Drop);
        packet[16..20].copy_from_slice(&[1, 1, 1, 1]);
        assert_eq!(inspect(&packet, Lan::Direct), Transport::Tcp);
        packet[9] = 17;
        assert_eq!(inspect(&packet, Lan::Direct), Transport::Udp(20));
        packet[6] = 0x20;
        assert_eq!(inspect(&packet, Lan::Direct), Transport::Drop);
        packet[6] = 0;
        packet[9] = 1;
        assert_eq!(inspect(&packet, Lan::Direct), Transport::Drop);
        packet[9] = 6;
        packet[12..16].copy_from_slice(&bypass.octets());
        assert_eq!(inspect(&packet, Lan::Direct), Transport::Drop);

        let mut packet = [0; 40];
        packet[0] = 0x60;
        packet[6] = 6;
        packet[24] = 0x20;
        assert_eq!(inspect(&packet, Lan::Direct), Transport::Drop);
        let inspect = |packet: &[u8]| transport(packet, bypass, Lan::Tunnel, Ipv6::Tunnel);
        assert_eq!(inspect(&packet), Transport::Tcp);
        packet[6] = 17;
        assert_eq!(inspect(&packet), Transport::Drop);
        packet[6] = 6;
        packet[24..26].copy_from_slice(&[0xfe, 0x80]);
        assert_eq!(inspect(&packet), Transport::Drop);
    }

    // An IPv6 SYN from [2001:db8::1]:50000 to [2001:db8::2]:443, seq 1000.
    fn ipv6_syn() -> [u8; 60] {
        let mut packet = [0; 60];
        packet[0] = 0x60;
        packet[5] = 20;
        packet[6] = 6;
        packet[7] = 64;
        packet[8..10].copy_from_slice(&[0x20, 0x01]);
        packet[10..12].copy_from_slice(&[0x0d, 0xb8]);
        packet[23] = 1;
        packet[24..26].copy_from_slice(&[0x20, 0x01]);
        packet[26..28].copy_from_slice(&[0x0d, 0xb8]);
        packet[39] = 2;
        packet[40..42].copy_from_slice(&50000u16.to_be_bytes());
        packet[42..44].copy_from_slice(&443u16.to_be_bytes());
        packet[44..48].copy_from_slice(&1000u32.to_be_bytes());
        packet[52] = 0x50;
        packet[53] = 0x02;
        packet
    }

    #[test]
    fn blocked_ipv6_connection_attempts_are_refused_with_a_valid_reset() {
        let bypass = Ipv4Addr::new(10, 0, 2, 15);
        let mut syn = ipv6_syn();
        assert_eq!(transport(&syn, bypass, Lan::Direct, Ipv6::Block), Transport::Refuse);
        assert_eq!(transport(&syn, bypass, Lan::Direct, Ipv6::Tunnel), Transport::Tcp);
        let reset = ipv6_reset(&syn).unwrap();
        assert_eq!(reset.len(), 60);
        assert_eq!(&reset[8..24], &syn[24..40], "from the address the app called");
        assert_eq!(&reset[24..40], &syn[8..24], "to the app");
        assert_eq!(u16::from_be_bytes([reset[40], reset[41]]), 443);
        assert_eq!(u16::from_be_bytes([reset[42], reset[43]]), 50000);
        assert_eq!(u32::from_be_bytes(reset[48..52].try_into().unwrap()), 1001, "acknowledges the SYN");
        assert_eq!(reset[53], 0x14);
        // A valid checksum sums (with the pseudo-header) to 0xffff.
        let mut sum: u32 = 20 + 6;
        for chunk in reset[8..60].chunks(2) {
            sum += u32::from(u16::from_be_bytes([chunk[0], chunk[1]]));
        }
        while sum > 0xffff {
            sum = (sum & 0xffff) + (sum >> 16);
        }
        assert_eq!(sum, 0xffff);
        syn[53] = 0x12; // SYN+ACK: not a new connection attempt
        assert_eq!(transport(&syn, bypass, Lan::Direct, Ipv6::Block), Transport::Drop);
        syn[53] = 0x02;
        syn[24..26].copy_from_slice(&[0xfe, 0x80]);
        assert_eq!(transport(&syn, bypass, Lan::Direct, Ipv6::Block), Transport::Drop, "link-local stays quiet");
    }
}
