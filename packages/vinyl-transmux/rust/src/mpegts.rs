//! MPEG transport stream demuxing: PAT/PMT and PES reassembly, keeping each PES packet's
//! timestamps and where its payload starts in the elementary stream.

use alloc::vec::Vec;

use crate::bytes::at;

pub const TS_PACKET_SIZE: usize = 188;
pub const TS_SYNC_BYTE: u8 = 0x47;
pub const STREAM_TYPE_AAC: u8 = 0x0f;
pub const STREAM_TYPE_H264: u8 = 0x1b;

/// A PES packet of an elementary stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pes {
    /// The presentation timestamp (90 kHz, 33 bits), if present.
    pub pts: Option<u64>,
    /// The decode timestamp (90 kHz, 33 bits), if present.
    pub dts: Option<u64>,
    /// Where the packet's payload starts in [`ElementaryStream::data`].
    pub offset: usize,
}

/// An elementary stream reassembled from a segment's PES packets.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ElementaryStream {
    pub pid: u16,
    pub stream_type: u8,
    /// The PES payloads, concatenated.
    pub data: Vec<u8>,
    /// The PES packets, in order of [`Pes::offset`].
    pub pes: Vec<Pes>,
    started: bool,
}

/// The offset of the first packet: a sync byte followed, 188 bytes later, by another (or the
/// end of the data).
pub fn find_sync(data: &[u8]) -> Option<usize> {
    let limit = data.len().min(TS_PACKET_SIZE * 2);
    (0..limit).find(|&i| {
        at(data, i) == TS_SYNC_BYTE
            && (i + TS_PACKET_SIZE >= data.len() || at(data, i + TS_PACKET_SIZE) == TS_SYNC_BYTE)
    })
}

/// A packet's PID, payload unit start indicator and payload start, or `None` for a packet
/// without a payload.
#[inline]
fn packet_payload(data: &[u8], i: usize) -> Option<(u16, bool, usize)> {
    let b1 = at(data, i + 1);
    let pid = (u16::from(b1 & 0x1f) << 8) | u16::from(at(data, i + 2));
    let afc = (at(data, i + 3) >> 4) & 0x03;
    if afc & 0x01 == 0 {
        return None;
    }
    let mut start = i + 4;
    if afc == 3 {
        start += 1 + usize::from(at(data, i + 4));
    }
    if start >= i + TS_PACKET_SIZE {
        return None;
    }
    Some((pid, b1 & 0x40 != 0, start))
}

/// The PMT PID of the PAT's first program (skipping the network PID entry, program 0).
fn parse_pat(section: &[u8]) -> Option<u16> {
    let pointer = usize::from(at(section, 0));
    let s = 1 + pointer;
    if at(section, s) != 0x00 {
        return None;
    }
    let length = (usize::from(at(section, s + 1) & 0x0f) << 8) | usize::from(at(section, s + 2));
    // Programs from the first: a CRC after them is never read as one.
    let end = (s + 3 + length).min(section.len());
    let mut pos = s + 8;
    while pos + 4 <= end {
        let program = (u16::from(at(section, pos)) << 8) | u16::from(at(section, pos + 1));
        let pid = (u16::from(at(section, pos + 2) & 0x1f) << 8) | u16::from(at(section, pos + 3));
        if program != 0 {
            return Some(pid);
        }
        pos += 4;
    }
    None
}

/// The PMT's elementary streams: (pid, stream type).
fn parse_pmt(section: &[u8]) -> Vec<(u16, u8)> {
    let mut entries = Vec::new();
    let pointer = usize::from(at(section, 0));
    let s = 1 + pointer;
    if at(section, s) != 0x02 {
        return entries;
    }
    let length = (usize::from(at(section, s + 1) & 0x0f) << 8) | usize::from(at(section, s + 2));
    // Less the CRC32.
    let end = (s + 3 + length).saturating_sub(4).min(section.len());
    let program_info_length = (usize::from(at(section, s + 10) & 0x0f) << 8) | usize::from(at(section, s + 11));
    let mut pos = s + 12 + program_info_length;
    while pos + 5 <= end {
        let stream_type = at(section, pos);
        let pid = (u16::from(at(section, pos + 1) & 0x1f) << 8) | u16::from(at(section, pos + 2));
        let es_info_length = (usize::from(at(section, pos + 3) & 0x0f) << 8) | usize::from(at(section, pos + 4));
        entries.push((pid, stream_type));
        pos += 5 + es_info_length;
    }
    entries
}

/// A 33-bit timestamp at `p`.
#[inline]
fn read_timestamp(d: &[u8], p: usize) -> u64 {
    let b = |i: usize| u64::from(at(d, p + i));
    ((b(0) & 0x0e) << 29) | (b(1) << 22) | ((b(2) & 0xfe) << 14) | (b(3) << 7) | (b(4) >> 1)
}

/// Parses a PES header at the start of `payload`: (pts, dts, header length), or `None` without
/// a PES start code.
pub fn parse_pes_header(payload: &[u8]) -> Option<(Option<u64>, Option<u64>, usize)> {
    if at(payload, 0) != 0 || at(payload, 1) != 0 || at(payload, 2) != 1 {
        return None;
    }
    let stream_id = at(payload, 3);
    // Streams without the optional header (padding, private stream 2, ECM, ...).
    if matches!(stream_id, 0xbc | 0xbe | 0xbf | 0xf0 | 0xf1 | 0xf2 | 0xf8 | 0xff) {
        return Some((None, None, 6));
    }
    let flags = at(payload, 7);
    let header_length = 9 + usize::from(at(payload, 8));
    let pts = (flags & 0x80 != 0).then(|| read_timestamp(payload, 9));
    let dts = (flags & 0xc0 == 0xc0).then(|| read_timestamp(payload, 14));
    Some((pts, dts, header_length))
}

/// Demuxes a TS segment's elementary streams (in PMT order). Payload before a stream's first
/// payload unit start (the tail of a PES from the previous segment) is dropped.
pub fn demux(segment: &[u8]) -> Vec<ElementaryStream> {
    let mut streams: Vec<ElementaryStream> = Vec::new();
    let Some(first) = find_sync(segment) else { return streams };
    let mut pmt_pid: Option<u16> = None;
    let mut have_pmt = false;
    let mut i = first;
    while i + TS_PACKET_SIZE <= segment.len() {
        if at(segment, i) != TS_SYNC_BYTE {
            // Resynchronize.
            match find_sync(&segment[i..]) {
                Some(n) if n > 0 => {
                    i += n;
                    continue;
                }
                _ => {
                    i += 1;
                    continue;
                }
            }
        }
        let packet_end = i + TS_PACKET_SIZE;
        if let Some((pid, unit_start, start)) = packet_payload(segment, i) {
            let payload = &segment[start..packet_end];
            if pid == 0 {
                if unit_start && pmt_pid.is_none() {
                    pmt_pid = parse_pat(payload);
                }
            } else if Some(pid) == pmt_pid {
                if unit_start && !have_pmt {
                    for (pid, stream_type) in parse_pmt(payload) {
                        if !streams.iter().any(|s| s.pid == pid) {
                            streams.push(ElementaryStream { pid, stream_type, ..Default::default() });
                        }
                    }
                    have_pmt = !streams.is_empty();
                }
            } else if let Some(stream) = streams.iter_mut().find(|s| s.pid == pid) {
                if unit_start {
                    if let Some((pts, dts, header_length)) = parse_pes_header(payload) {
                        stream.started = true;
                        stream.pes.push(Pes { pts, dts: dts.or(pts), offset: stream.data.len() });
                        if header_length < payload.len() {
                            stream.data.extend_from_slice(&payload[header_length..]);
                        }
                    } else {
                        stream.started = false;
                    }
                } else if stream.started {
                    stream.data.extend_from_slice(payload);
                }
            }
        }
        i = packet_end;
    }
    streams
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_round_trip() {
        let pts: u64 = 0x1_2345_6789;
        let mut header = [0u8; 19];
        header[2] = 1;
        header[3] = 0xe0;
        header[6] = 0x80;
        header[7] = 0xc0;
        header[8] = 10;
        let write = |h: &mut [u8], p: usize, marker: u8, t: u64| {
            h[p] = marker | (((t >> 29) & 0x0e) as u8) | 1;
            h[p + 1] = (t >> 22) as u8;
            h[p + 2] = (((t >> 14) & 0xfe) as u8) | 1;
            h[p + 3] = (t >> 7) as u8;
            h[p + 4] = (((t << 1) & 0xfe) as u8) | 1;
        };
        write(&mut header, 9, 0x30, pts);
        write(&mut header, 14, 0x10, pts - 3000);
        assert_eq!(parse_pes_header(&header), Some((Some(pts), Some(pts - 3000), 19)));
    }

    #[test]
    fn no_sync_no_streams() {
        assert!(demux(&[0u8; 400]).is_empty());
        assert!(demux(&[]).is_empty());
    }
}
