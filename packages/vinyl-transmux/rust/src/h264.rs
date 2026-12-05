//! H.264 Annex B parsing: NAL units, access units and the SPS fields the init segment needs.

use alloc::vec::Vec;

use crate::bytes::at;

/// A NAL unit within an Annex B byte stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Nalu {
    /// Where the unit's start code begins.
    pub start_code: usize,
    /// The unit, header byte first: `data[start..end]`.
    pub start: usize,
    pub end: usize,
}

impl Nalu {
    #[inline]
    pub fn kind(&self, data: &[u8]) -> u8 {
        at(data, self.start) & 0x1f
    }
    #[inline]
    pub fn bytes<'a>(&self, data: &'a [u8]) -> &'a [u8] {
        crate::bytes::sub(data, self.start, self.end)
    }
}

/// Splits an Annex B byte stream into NAL units, trimming trailing zero bytes.
pub fn nal_units(data: &[u8]) -> Vec<Nalu> {
    let mut nalus: Vec<Nalu> = Vec::with_capacity(data.len() / 1024 + 4);
    let n = data.len();
    let mut i = 0;
    let mut current: Option<(usize, usize)> = None;
    while i + 2 < n {
        // Fast skip: a start code needs a zero at i + 2 or i + 1.
        let b2 = data[i + 2];
        if b2 > 1 {
            i += 3;
            continue;
        }
        if data[i] == 0 && data[i + 1] == 0 && b2 == 1 {
            let start_code = if i > 0 && data[i - 1] == 0 { i - 1 } else { i };
            if let Some((sc, start)) = current.take() {
                push_nalu(&mut nalus, data, sc, start, start_code);
            }
            current = Some((start_code, i + 3));
            i += 3;
        } else {
            i += 1;
        }
    }
    if let Some((sc, start)) = current {
        push_nalu(&mut nalus, data, sc, start, n);
    }
    nalus
}

fn push_nalu(nalus: &mut Vec<Nalu>, data: &[u8], start_code: usize, start: usize, end: usize) {
    let mut end = end;
    while end > start && at(data, end - 1) == 0 {
        end -= 1;
    }
    if end > start {
        nalus.push(Nalu { start_code, start, end });
    }
}

pub const NAL_SLICE: u8 = 1;
pub const NAL_IDR: u8 = 5;
pub const NAL_SEI: u8 = 6;
pub const NAL_SPS: u8 = 7;
pub const NAL_PPS: u8 = 8;
pub const NAL_AUD: u8 = 9;

/// An access unit: a run of [`Nalu`]s in a [`nal_units`] list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AccessUnit {
    /// The first and one past the last NAL unit index.
    pub first: usize,
    pub last: usize,
    /// Where the access unit starts in the byte stream: the 3-byte start code prefix
    /// (`00 00 01`) of its first NAL unit, or its AUD's. A 4-byte start code's leading zero is
    /// left out: it may be the trailing zero of the previous PES packet.
    pub offset: usize,
    pub is_idr: bool,
}

/// Groups NAL units into access units. A unit starts at an access unit delimiter, or at the
/// first SEI/SPS/PPS or slice with `first_mb_in_slice == 0` after the previous unit's slices.
/// Delimiters, end of sequence/stream and filler units are dropped; units without a slice
/// are dropped.
pub fn access_units(data: &[u8], nalus: &[Nalu]) -> (Vec<AccessUnit>, Vec<Nalu>) {
    let mut kept: Vec<Nalu> = Vec::with_capacity(nalus.len());
    let mut units: Vec<AccessUnit> = Vec::with_capacity(nalus.len() / 2 + 1);
    let mut first = 0;
    let mut offset: Option<usize> = None;
    let mut has_slice = false;
    let mut is_idr = false;
    for nalu in nalus {
        let kind = nalu.kind(data);
        let (boundary, keep) = match kind {
            NAL_AUD => (true, false),
            NAL_SEI | NAL_SPS | NAL_PPS | 13..=18 => (has_slice, true),
            NAL_SLICE..=NAL_IDR => (has_slice && at(data, nalu.start + 1) & 0x80 != 0, true),
            _ => (false, false),
        };
        if boundary && has_slice {
            if let Some(offset) = offset {
                units.push(AccessUnit { first, last: kept.len(), offset, is_idr });
            }
            first = kept.len();
            offset = None;
            has_slice = false;
            is_idr = false;
        }
        if offset.is_none() && (keep || kind == NAL_AUD) {
            offset = Some(nalu.start.saturating_sub(3));
        }
        if keep {
            kept.push(*nalu);
            if (NAL_SLICE..=NAL_IDR).contains(&kind) {
                has_slice = true;
                is_idr |= kind == NAL_IDR;
            }
        }
    }
    if has_slice {
        if let Some(offset) = offset {
            units.push(AccessUnit { first, last: kept.len(), offset, is_idr });
        }
    }
    (units, kept)
}

/// The SPS fields an `avc1` sample entry needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpsInfo {
    pub profile_idc: u8,
    pub profile_compatibility: u8,
    pub level_idc: u8,
    /// The cropped picture size.
    pub width: u32,
    pub height: u32,
    /// `log2_max_frame_num_minus4 + 4`: the bit length of a slice header's `frame_num`.
    pub log2_max_frame_num: u8,
    /// `frame_mbs_only_flag`: no field pictures.
    pub frame_mbs_only: bool,
    pub separate_colour_plane: bool,
    /// The frame duration at 90 kHz from the VUI timing info (`2 * num_units_in_tick /
    /// time_scale`), if present and plausible (1 to 300 fps).
    pub frame_duration: Option<u32>,
}

/// Reads bits leniently: past the end reads zeros.
struct Bits<'a> {
    data: &'a [u8],
    bit: usize,
}

impl Bits<'_> {
    #[inline]
    fn bit(&mut self) -> u32 {
        let v = (at(self.data, self.bit >> 3) >> (7 - (self.bit & 7))) & 1;
        self.bit += 1;
        u32::from(v)
    }
    #[inline(never)]
    fn bits(&mut self, n: u32) -> u32 {
        let mut v = 0u32;
        for _ in 0..n {
            v = (v << 1) | self.bit();
        }
        v
    }
    /// Unsigned Exp-Golomb, saturating for codes longer than 31 bits.
    fn ue(&mut self) -> u32 {
        let mut zeros = 0;
        while self.bit() == 0 {
            zeros += 1;
            if zeros > 31 || self.bit > self.data.len() * 8 {
                return u32::MAX;
            }
        }
        if zeros == 0 {
            return 0;
        }
        ((1u64 << zeros) - 1 + u64::from(self.bits(zeros))).min(u64::from(u32::MAX)) as u32
    }
    fn se(&mut self) -> i64 {
        let v = i64::from(self.ue());
        if v & 1 == 1 {
            (v + 1) >> 1
        } else {
            -(v >> 1)
        }
    }
}

/// Removes emulation prevention bytes (`00 00 03` → `00 00`).
pub fn unescape(nalu: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nalu.len());
    let mut zeros = 0;
    for &b in nalu {
        if zeros >= 2 && b == 3 {
            zeros = 0;
            continue;
        }
        zeros = if b == 0 { zeros + 1 } else { 0 };
        out.push(b);
    }
    out
}

const HIGH_PROFILE_IDCS: [u32; 13] = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

/// Parses an SPS NAL unit (header byte first).
pub fn parse_sps(sps: &[u8]) -> Option<SpsInfo> {
    if sps.len() < 4 {
        return None;
    }
    let rbsp = unescape(sps);
    let mut r = Bits { data: &rbsp, bit: 8 };
    let profile_idc = r.bits(8);
    let profile_compatibility = r.bits(8);
    let level_idc = r.bits(8);
    r.ue(); // seq_parameter_set_id
    let mut chroma_format_idc = 1;
    let mut separate_colour_plane = false;
    if HIGH_PROFILE_IDCS.contains(&profile_idc) {
        chroma_format_idc = r.ue();
        if chroma_format_idc == 3 {
            separate_colour_plane = r.bit() == 1;
        }
        r.ue(); // bit_depth_luma_minus8
        r.ue(); // bit_depth_chroma_minus8
        r.bit(); // qpprime_y_zero_transform_bypass_flag
        if r.bit() == 1 {
            let count = if chroma_format_idc != 3 { 8 } else { 12 };
            for i in 0..count {
                if r.bit() == 1 {
                    let size = if i < 6 { 16 } else { 64 };
                    let (mut last, mut next) = (8i64, 8i64);
                    for _ in 0..size {
                        if next != 0 {
                            next = (last + r.se() + 256).rem_euclid(256);
                        }
                        if next != 0 {
                            last = next;
                        }
                    }
                }
            }
        }
    }
    let log2_max_frame_num = r.ue().saturating_add(4).min(16) as u8;
    let poc_type = r.ue();
    if poc_type == 0 {
        r.ue(); // log2_max_pic_order_cnt_lsb_minus4
    } else if poc_type == 1 {
        r.bit(); // delta_pic_order_always_zero_flag
        r.se(); // offset_for_non_ref_pic
        r.se(); // offset_for_top_to_bottom_field
        let n = r.ue().min(255);
        for _ in 0..n {
            r.se();
        }
    }
    r.ue(); // max_num_ref_frames
    r.bit(); // gaps_in_frame_num_value_allowed_flag
    let width_mbs = u64::from(r.ue()) + 1;
    let height_map_units = u64::from(r.ue()) + 1;
    let frame_mbs_only = u64::from(r.bit());
    if frame_mbs_only == 0 {
        r.bit(); // mb_adaptive_frame_field_flag
    }
    r.bit(); // direct_8x8_inference_flag
    let mut width = width_mbs * 16;
    let mut height = (2 - frame_mbs_only) * height_map_units * 16;
    if r.bit() == 1 {
        let (left, right, top, bottom) = (u64::from(r.ue()), u64::from(r.ue()), u64::from(r.ue()), u64::from(r.ue()));
        let chroma_array_type = if separate_colour_plane { 0 } else { chroma_format_idc };
        let (crop_x, crop_y) = if chroma_array_type == 0 {
            (1, 2 - frame_mbs_only)
        } else {
            let sub_width = if chroma_format_idc == 3 { 1 } else { 2 };
            let sub_height = if chroma_format_idc == 1 { 2 } else { 1 };
            (sub_width, sub_height * (2 - frame_mbs_only))
        };
        width = width.saturating_sub(crop_x * left.saturating_add(right));
        height = height.saturating_sub(crop_y * top.saturating_add(bottom));
    }
    let frame_duration = if r.bit() == 1 { vui_frame_duration(&mut r) } else { None };
    Some(SpsInfo {
        profile_idc: profile_idc as u8,
        profile_compatibility: profile_compatibility as u8,
        level_idc: level_idc as u8,
        width: width.min(u64::from(u16::MAX)) as u32,
        height: height.min(u64::from(u16::MAX)) as u32,
        log2_max_frame_num,
        frame_mbs_only: frame_mbs_only == 1,
        separate_colour_plane,
        frame_duration,
    })
}

/// Reads `vui_parameters()` up to the timing info: the frame duration at 90 kHz.
fn vui_frame_duration(r: &mut Bits<'_>) -> Option<u32> {
    if r.bit() == 1 && r.bits(8) == 255 {
        r.bits(32); // sar_width, sar_height
    }
    if r.bit() == 1 {
        r.bit(); // overscan_appropriate_flag
    }
    if r.bit() == 1 {
        r.bits(4); // video_format, video_full_range_flag
        if r.bit() == 1 {
            r.bits(24); // colour_primaries, transfer_characteristics, matrix_coefficients
        }
    }
    if r.bit() == 1 {
        r.ue(); // chroma_sample_loc_type_top_field
        r.ue(); // chroma_sample_loc_type_bottom_field
    }
    if r.bit() == 0 {
        return None;
    }
    let num_units_in_tick = u64::from(r.bits(32));
    let time_scale = u64::from(r.bits(32));
    if num_units_in_tick == 0 || time_scale == 0 {
        return None;
    }
    let duration = (2 * num_units_in_tick * 90_000 + time_scale / 2) / time_scale;
    (300..=90_000).contains(&duration).then_some(duration as u32)
}

/// A field picture's `(frame_num, bottom_field_flag)` from its slice header, or `None` for a
/// frame picture (or a NAL unit that isn't a slice with a header).
fn slice_field(data: &[u8], nalu: &Nalu, sps: &SpsInfo) -> Option<(u32, bool)> {
    if sps.frame_mbs_only || !matches!(nalu.kind(data), NAL_SLICE | 2 | NAL_IDR) {
        return None;
    }
    let bytes = nalu.bytes(data);
    // The header fields needed sit in the first few bytes.
    let rbsp = unescape(crate::bytes::sub(bytes, 0, bytes.len().min(32)));
    let mut r = Bits { data: &rbsp, bit: 8 };
    r.ue(); // first_mb_in_slice
    r.ue(); // slice_type
    r.ue(); // pic_parameter_set_id
    if sps.separate_colour_plane {
        r.bits(2); // colour_plane_id
    }
    let frame_num = r.bits(u32::from(sps.log2_max_frame_num));
    if r.bit() == 0 {
        return None; // field_pic_flag
    }
    Some((frame_num, r.bit() == 1))
}

/// Merges the two fields of each complementary field pair (consecutive field pictures of
/// opposite parity with the same `frame_num`) into one access unit: an MP4 sample holds a
/// whole frame. `units` must be contiguous runs of `kept`, as [`access_units`] returns them.
pub fn merge_field_pairs(data: &[u8], units: &mut Vec<AccessUnit>, kept: &[Nalu], sps: &SpsInfo) {
    if sps.frame_mbs_only {
        return;
    }
    let field_of = |unit: &AccessUnit| {
        kept.get(unit.first..unit.last)?
            .iter()
            .find(|n| (NAL_SLICE..=NAL_IDR).contains(&n.kind(data)))
            .and_then(|n| slice_field(data, n, sps))
    };
    // Compacts in place: `n` units are kept.
    let mut n = 0usize;
    // The last kept unit's first field, while it is still unpaired.
    let mut open: Option<(u32, bool)> = None;
    for k in 0..units.len() {
        let unit = units[k];
        let field = field_of(&unit);
        match (open, field) {
            (Some((frame_num, bottom)), Some((f, b))) if n > 0 && f == frame_num && b != bottom => {
                units[n - 1].last = unit.last;
                units[n - 1].is_idr |= unit.is_idr;
                open = None;
            }
            _ => {
                units[n] = unit;
                n += 1;
                open = field;
            }
        }
    }
    units.truncate(n);
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn splits_nal_units_with_3_and_4_byte_start_codes() {
        let data = [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 0, 1, 0x65, 4, 0];
        let nalus = nal_units(&data);
        assert_eq!(nalus.len(), 3);
        assert_eq!(nalus[0].bytes(&data), &[0x67, 1, 2]);
        assert_eq!(nalus[1].bytes(&data), &[0x68, 3]);
        assert_eq!(nalus[2].start_code, 13);
        assert_eq!(nalus[2].bytes(&data), &[0x65, 4]);
    }

    #[test]
    fn unescapes() {
        assert_eq!(unescape(&[0, 0, 3, 1, 0, 0, 3, 0, 0, 3]), [0, 0, 1, 0, 0, 0, 0]);
    }

    #[test]
    fn groups_slices_of_one_picture() {
        // AUD, SPS, PPS, IDR slice (first_mb 0), IDR slice (first_mb != 0), AUD, P slice.
        let data = [
            0, 0, 1, 0x09, 0xf0, 0, 0, 1, 0x67, 0x42, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 0x88, 0, 0, 1, 0x65, 0x40, 0,
            0, 1, 0x09, 0xf0, 0, 0, 1, 0x41, 0x9a,
        ];
        let nalus = nal_units(&data);
        let (units, kept) = access_units(&data, &nalus);
        assert_eq!(units.len(), 2);
        assert_eq!((units[0].first, units[0].last, units[0].offset, units[0].is_idr), (0, 4, 0, true));
        assert_eq!((units[1].first, units[1].last, units[1].offset, units[1].is_idr), (4, 5, 25, false));
        assert_eq!(kept[4].kind(&data), NAL_SLICE);
        // Without delimiters, a slice with first_mb_in_slice 0 starts the next unit.
        let data = [0, 0, 1, 0x65, 0x88, 0, 0, 1, 0x41, 0x9a, 0, 0, 1, 0x41, 0x9a];
        let (units, _) = access_units(&data, &nal_units(&data));
        assert_eq!(units.len(), 3);
    }

    #[test]
    fn parses_sps_with_cropping() {
        // Baseline 1920x1080: 120x68 macroblocks, frame_cropping bottom 4 (8 rows).
        let mut w = BitWriter::default();
        w.bits(0x67, 8);
        w.bits(66, 8);
        w.bits(0xc0, 8);
        w.bits(40, 8);
        w.ue(0); // sps id
        w.ue(0); // log2_max_frame_num_minus4
        w.ue(0); // poc type
        w.ue(0); // log2_max_poc_lsb_minus4
        w.ue(1); // max_num_ref_frames
        w.bits(0, 1);
        w.ue(119);
        w.ue(67);
        w.bits(1, 1); // frame_mbs_only
        w.bits(1, 1); // direct_8x8
        w.bits(1, 1); // cropping
        w.ue(0);
        w.ue(0);
        w.ue(0);
        w.ue(4);
        w.bits(1, 1); // vui absent... stop bit
        let sps = w.finish();
        let info = parse_sps(&sps).unwrap();
        assert_eq!((info.width, info.height), (1920, 1080));
        assert_eq!((info.profile_idc, info.profile_compatibility, info.level_idc), (66, 0xc0, 40));
    }

    #[test]
    fn parses_high_profile_sps_with_emulation_prevention() {
        let mut w = BitWriter::default();
        w.bits(0x67, 8);
        w.bits(100, 8);
        w.bits(0, 8);
        w.bits(0, 8); // level 0 makes 00 00 runs
        w.ue(63); // seq_parameter_set_id: six leading zero bits, so 00 00 02 needs escaping
        w.ue(1); // chroma 4:2:0
        w.ue(0);
        w.ue(0);
        w.bits(0, 1);
        w.bits(0, 1); // no scaling matrix
        w.ue(0);
        w.ue(2); // poc type 2
        w.ue(0);
        w.bits(0, 1);
        w.ue(79); // 1280
        w.ue(44); // 720
        w.bits(1, 1);
        w.bits(1, 1);
        w.bits(0, 1);
        w.bits(1, 1);
        let rbsp = w.finish();
        // Escape it.
        let mut escaped = alloc::vec![];
        let mut zeros = 0;
        for &b in &rbsp {
            if zeros >= 2 && b <= 3 {
                escaped.push(3);
                zeros = 0;
            }
            zeros = if b == 0 { zeros + 1 } else { 0 };
            escaped.push(b);
        }
        assert_ne!(escaped, rbsp);
        let info = parse_sps(&escaped).unwrap();
        assert_eq!((info.width, info.height), (1280, 720));
    }

    #[test]
    fn tolerates_garbage_sps() {
        let _ = parse_sps(&[0x67, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0]);
        let _ = parse_sps(&[0x67, 100, 0, 0, 0, 0]);
        assert_eq!(parse_sps(&[0x67]), None);
    }

    #[derive(Default)]
    pub(crate) struct BitWriter {
        out: Vec<u8>,
        bit: usize,
    }

    impl BitWriter {
        pub(crate) fn bits(&mut self, v: u32, n: u32) {
            for i in (0..n).rev() {
                if self.bit.is_multiple_of(8) {
                    self.out.push(0);
                }
                let b = (v >> i) & 1;
                let last = self.out.len() - 1;
                self.out[last] |= (b as u8) << (7 - (self.bit % 8));
                self.bit += 1;
            }
        }
        pub(crate) fn ue(&mut self, v: u32) {
            let x = v + 1;
            let len = 32 - x.leading_zeros();
            self.bits(0, len - 1);
            self.bits(x, len);
        }
        pub(crate) fn finish(self) -> Vec<u8> {
            self.out
        }
    }
}
