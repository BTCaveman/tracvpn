use std::net::{Ipv4Addr, SocketAddrV4};

const VERSION: u8 = 1;
const IPV4_TYPE: u8 = 1;
const FRAME_HEADER: usize = 15;
const IP_HEADER: usize = 20;
const UDP_HEADER: usize = 8;
const UDP: u8 = 17;

pub fn from_packet(packet: &[u8], ip_header: usize, frame: &mut [u8]) -> Option<usize> {
    let datagram = packet.get(ip_header..)?;
    let header = datagram.get(..UDP_HEADER)?;
    let udp_len = usize::from(u16::from_be_bytes(header[4..6].try_into().ok()?));
    if udp_len != datagram.len() {
        return None;
    }
    let payload = &datagram[UDP_HEADER..];
    let length = FRAME_HEADER + payload.len();
    let frame = frame.get_mut(..length)?;
    frame[0] = VERSION;
    frame[1] = IPV4_TYPE;
    frame[2..6].copy_from_slice(&packet[12..16]);
    frame[6..8].copy_from_slice(&header[..2]);
    frame[8] = IPV4_TYPE;
    frame[9..13].copy_from_slice(&packet[16..20]);
    frame[13..15].copy_from_slice(&header[2..4]);
    frame[FRAME_HEADER..].copy_from_slice(payload);
    Some(length)
}

pub fn to_packet(frame: &[u8], packet: &mut [u8], bypass: Ipv4Addr) -> Option<usize> {
    let header = frame.get(..FRAME_HEADER)?;
    if header[0] != VERSION || header[1] != IPV4_TYPE || header[8] != IPV4_TYPE {
        return None;
    }
    let address = |offset| {
        let ip = <[u8; 4]>::try_from(&header[offset..offset + 4]).unwrap();
        let port = u16::from_be_bytes(header[offset + 4..offset + 6].try_into().unwrap());
        SocketAddrV4::new(ip.into(), port)
    };
    let app = address(2);
    let remote = address(9);
    if *app.ip() == bypass
        || app.ip().is_loopback()
        || app.ip().is_unspecified()
        || app.ip().is_multicast()
        || app.ip().is_broadcast()
    {
        return None;
    }
    let payload = &frame[FRAME_HEADER..];
    let udp_len = UDP_HEADER + payload.len();
    let length = IP_HEADER + udp_len;
    let packet = packet.get_mut(..length)?;
    let (ip, datagram) = packet.split_at_mut(IP_HEADER);
    ip.fill(0);
    ip[0] = 0x45;
    ip[2..4].copy_from_slice(&(length as u16).to_be_bytes());
    ip[6] = 0x40; // Don't Fragment. The relay only injects complete packets within the MTU.
    ip[8] = 64;
    ip[9] = UDP;
    ip[12..16].copy_from_slice(&remote.ip().octets());
    ip[16..20].copy_from_slice(&app.ip().octets());
    let ip_checksum = checksum(&[ip]);
    ip[10..12].copy_from_slice(&ip_checksum.to_be_bytes());

    datagram[..2].copy_from_slice(&remote.port().to_be_bytes());
    datagram[2..4].copy_from_slice(&app.port().to_be_bytes());
    let udp_len = (udp_len as u16).to_be_bytes();
    datagram[4..6].copy_from_slice(&udp_len);
    datagram[6..8].fill(0);
    datagram[8..].copy_from_slice(payload);
    let udp_checksum = checksum(&[&ip[12..20], &[0, UDP, udp_len[0], udp_len[1]], datagram]);
    let udp_checksum = if udp_checksum == 0 {
        u16::MAX
    } else {
        udp_checksum
    };
    datagram[6..8].copy_from_slice(&udp_checksum.to_be_bytes());
    Some(length)
}

// Every part except the last ends on a 16-bit boundary.
fn checksum(parts: &[&[u8]]) -> u16 {
    let mut sum = 0u32;
    for part in parts {
        for word in part.chunks(2) {
            sum += u32::from(u16::from_be_bytes([word[0], *word.get(1).unwrap_or(&0)]));
        }
    }
    while sum >> 16 != 0 {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !(sum as u16)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_app_and_remote_in_wire_order_and_checks_datagram_length() {
        let mut packet = [0; 31];
        packet[12..20].copy_from_slice(&[198, 18, 0, 2, 1, 1, 1, 1]);
        packet[20..].copy_from_slice(&[0x12, 0x34, 0, 53, 0, 11, 0, 0, 9, 8, 7]);
        let mut frame = [0; 18];
        assert_eq!(from_packet(&packet, 20, &mut frame), Some(18));
        assert_eq!(
            frame,
            [
                1, 1, 198, 18, 0, 2, 0x12, 0x34, 1, 1, 1, 1, 1, 0, 53, 9, 8, 7
            ]
        );
        packet[25] = 12;
        assert_eq!(from_packet(&packet, 20, &mut frame), None);
    }

    #[test]
    fn injects_an_ipv4_reply_with_odd_length_and_valid_checksums() {
        let mut frame = [
            1, 1, 198, 18, 0, 2, 0x12, 0x34, 1, 1, 1, 1, 1, 0, 53, 9, 8, 7,
        ];
        let mut packet = [0; 31];
        let bypass = Ipv4Addr::new(192, 168, 0, 1);
        assert_eq!(to_packet(&frame, &mut packet, bypass), Some(31));
        assert_eq!(checksum(&[&packet[..20]]), 0);
        assert_eq!(
            checksum(&[&packet[12..20], &[0, 17, 0, 11], &packet[20..]]),
            0
        );
        assert_eq!(
            &packet[12..26],
            &[1, 1, 1, 1, 198, 18, 0, 2, 0, 53, 0x12, 0x34, 0, 11]
        );
        assert_eq!(&packet[28..], &[9, 8, 7]);
        assert_eq!(to_packet(&frame, &mut packet[..30], bypass), None);
        assert_eq!(
            to_packet(&frame, &mut packet, Ipv4Addr::new(198, 18, 0, 2)),
            None
        );
        frame[8] = 4;
        assert_eq!(to_packet(&frame, &mut packet, bypass), None);
        frame[0] = 2;
        frame[8] = 1;
        assert_eq!(to_packet(&frame, &mut packet, bypass), None);
    }
}
