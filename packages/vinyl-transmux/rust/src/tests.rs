//! End-to-end transmuxer tests over synthesized MPEG-TS and ADTS.

use alloc::vec;
use alloc::vec::Vec;

use crate::h264::tests::BitWriter;
use crate::transmux::{TRACK_AUDIO, TRACK_VIDEO};
use crate::Transmuxer;

const VIDEO_PID: u16 = 0x100;
const AUDIO_PID: u16 = 0x101;
const PMT_PID: u16 = 0x1000;

fn ts_packets(pid: u16, data: &[u8], out: &mut Vec<u8>) {
    let mut first = true;
    let mut rest = data;
    loop {
        let mut pkt = vec![0x47, ((pid >> 8) as u8 & 0x1f) | if first { 0x40 } else { 0 }, pid as u8];
        let room = 184;
        if rest.len() >= room {
            pkt.push(0x10);
            pkt.extend_from_slice(&rest[..room]);
            rest = &rest[room..];
        } else {
            // Adaptation field stuffing.
            let stuffing = room - rest.len();
            pkt.push(0x30);
            pkt.push((stuffing - 1) as u8);
            if stuffing > 1 {
                pkt.push(0);
                pkt.extend(core::iter::repeat_n(0xff, stuffing - 2));
            }
            pkt.extend_from_slice(rest);
            rest = &[];
        }
        assert_eq!(pkt.len(), 188);
        out.extend_from_slice(&pkt);
        first = false;
        if rest.is_empty() {
            break;
        }
    }
}

fn psi(table_id: u8, body: &[u8]) -> Vec<u8> {
    let length = body.len() + 5 + 4;
    let mut s = vec![0, table_id, 0xb0 | (length >> 8) as u8, length as u8, 0, 1, 0xc1, 0, 0];
    s.extend_from_slice(body);
    s.extend_from_slice(&[0, 0, 0, 0]); // CRC (not checked)
    s
}

fn pat_pmt(streams: &[(u16, u8)], out: &mut Vec<u8>) {
    ts_packets(0, &psi(0x00, &[0, 1, 0xe0 | (PMT_PID >> 8) as u8, PMT_PID as u8]), out);
    let mut body = vec![0xe0 | (streams[0].0 >> 8) as u8, streams[0].0 as u8, 0xf0, 0];
    for &(pid, stream_type) in streams {
        body.extend_from_slice(&[stream_type, 0xe0 | (pid >> 8) as u8, pid as u8, 0xf0, 0]);
    }
    ts_packets(PMT_PID, &psi(0x02, &body), out);
}

fn timestamp(marker: u8, t: u64) -> [u8; 5] {
    [
        marker | (((t >> 29) & 0x0e) as u8) | 1,
        (t >> 22) as u8,
        (((t >> 14) & 0xfe) as u8) | 1,
        (t >> 7) as u8,
        (((t << 1) & 0xfe) as u8) | 1,
    ]
}

fn pes(stream_id: u8, pts: Option<u64>, dts: Option<u64>, payload: &[u8]) -> Vec<u8> {
    let mut h = vec![0, 0, 1, stream_id, 0, 0, 0x80];
    match (pts, dts) {
        (Some(p), Some(d)) => {
            h.extend_from_slice(&[0xc0, 10]);
            h.extend_from_slice(&timestamp(0x30, p));
            h.extend_from_slice(&timestamp(0x10, d));
        }
        (Some(p), None) => {
            h.extend_from_slice(&[0x80, 5]);
            h.extend_from_slice(&timestamp(0x20, p));
        }
        _ => h.extend_from_slice(&[0, 0]),
    }
    h.extend_from_slice(payload);
    h
}

/// A Baseline 1920x1080 SPS (1088 coded, cropped).
fn sps() -> Vec<u8> {
    let mut w = BitWriter::default();
    w.bits(0x67, 8);
    w.bits(66, 8);
    w.bits(0xc0, 8);
    w.bits(40, 8);
    w.ue(0);
    w.ue(0);
    w.ue(0);
    w.ue(0);
    w.ue(1);
    w.bits(0, 1);
    w.ue(119);
    w.ue(67);
    w.bits(1, 1);
    w.bits(1, 1);
    w.bits(1, 1);
    w.ue(0);
    w.ue(0);
    w.ue(0);
    w.ue(4);
    w.bits(0, 1);
    w.bits(1, 1);
    w.finish()
}

const PPS: [u8; 4] = [0x68, 0xce, 0x38, 0x80];

/// An access unit: AUD, (SPS, PPS,) one slice.
fn access_unit(idr: bool) -> Vec<u8> {
    let mut au = vec![0, 0, 0, 1, 0x09, 0xf0];
    if idr {
        au.extend_from_slice(&[0, 0, 0, 1]);
        au.extend_from_slice(&sps());
        au.extend_from_slice(&[0, 0, 0, 1]);
        au.extend_from_slice(&PPS);
        au.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88]);
    } else {
        au.extend_from_slice(&[0, 0, 0, 1, 0x41, 0x9a]);
    }
    au.extend(core::iter::repeat_n(0x55, 300));
    au
}

fn adts_frame(payload: usize) -> Vec<u8> {
    let len = 7 + payload;
    let mut f = vec![0xff, 0xf1, (1 << 6) | (4 << 2), (2 << 6) | ((len >> 11) & 3) as u8, (len >> 3) as u8];
    f.push((((len & 7) << 5) | 0x1f) as u8);
    f.push(0xfc);
    f.extend(core::iter::repeat_n(0xab, payload));
    f
}

/// Boxes: (type, body).
fn boxes(data: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = vec![];
    let mut pos = 0;
    while pos + 8 <= data.len() {
        let size = u32::from_be_bytes(data[pos..pos + 4].try_into().unwrap()) as usize;
        assert!(size >= 8 && pos + size <= data.len(), "bad box size");
        out.push((data[pos + 4..pos + 8].try_into().unwrap(), &data[pos + 8..pos + size]));
        pos += size;
    }
    assert_eq!(pos, data.len());
    out
}

fn child<'a>(data: &'a [u8], path: &[&[u8; 4]]) -> &'a [u8] {
    let mut current = data;
    for t in path {
        current = boxes(current).into_iter().find(|(bt, _)| bt == *t).unwrap_or_else(|| panic!("no box")).1;
    }
    current
}

fn be32(d: &[u8], p: usize) -> u32 {
    u32::from_be_bytes(d[p..p + 4].try_into().unwrap())
}

/// A `trun` sample: (duration, size, flags, composition time offset).
type TrunSample = (u32, u32, u32, i32);

/// Per fragment: (track id, base decode time, samples).
fn fragments(media: &[u8]) -> Vec<(u32, u64, Vec<TrunSample>)> {
    let top = boxes(media);
    let mut out = vec![];
    for (i, (t, body)) in top.iter().enumerate() {
        if t != b"moof" {
            continue;
        }
        assert_eq!(&top[i + 1].0, b"mdat");
        let traf = child(body, &[b"traf"]);
        let tfhd = child(traf, &[b"tfhd"]);
        let tfdt = child(traf, &[b"tfdt"]);
        assert_eq!(tfdt[0], 1, "64-bit tfdt");
        let trun = child(traf, &[b"trun"]);
        let flags = be32(trun, 0) & 0xffffff;
        let count = be32(trun, 4) as usize;
        let data_offset = be32(trun, 8) as usize;
        assert_eq!(data_offset, body.len() + 8 + 8);
        let with_extra = flags & 0x800 != 0;
        let mut samples = vec![];
        let mut p = 12;
        let mut total = 0;
        for _ in 0..count {
            let (d, s) = (be32(trun, p), be32(trun, p + 4));
            p += 8;
            let (f, c) = if with_extra {
                p += 8;
                (be32(trun, p - 8), be32(trun, p - 4) as i32)
            } else {
                (0, 0)
            };
            total += s as usize;
            samples.push((d, s, f, c));
        }
        assert_eq!(total, top[i + 1].1.len());
        out.push((be32(tfhd, 4), u64::from_be_bytes(tfdt[4..12].try_into().unwrap()), samples));
    }
    out
}

fn video_segment(units: &[(Option<u64>, Option<u64>, Vec<u8>)], audio: Option<(u64, usize)>) -> Vec<u8> {
    let mut out = vec![];
    let mut streams = vec![(VIDEO_PID, 0x1b)];
    if audio.is_some() {
        streams.push((AUDIO_PID, 0x0f));
    }
    pat_pmt(&streams, &mut out);
    for (pts, dts, data) in units {
        ts_packets(VIDEO_PID, &pes(0xe0, *pts, *dts, data), &mut out);
    }
    if let Some((pts, frames)) = audio {
        let mut payload = vec![];
        for _ in 0..frames {
            payload.extend(adts_frame(100));
        }
        ts_packets(AUDIO_PID, &pes(0xc0, Some(pts), None, &payload), &mut out);
    }
    out
}

#[test]
fn muxes_video_and_audio_into_one_init_and_media_segment() {
    let seg = video_segment(
        &[(Some(900_000), None, access_unit(true)), (Some(903_003), None, access_unit(false))],
        Some((900_000, 10)),
    );
    let mut t = Transmuxer::new();
    let out = t.transmux(&seg).unwrap();
    assert_eq!(t.codecs(), b"avc1.42c028,mp4a.40.2");

    let init = t.init_segment().unwrap();
    let top = boxes(init);
    assert_eq!(top.iter().map(|b| b.0).collect::<Vec<_>>(), [*b"ftyp", *b"moov"]);
    let moov = boxes(top[1].1);
    let kinds: Vec<[u8; 4]> = moov.iter().map(|b| b.0).collect();
    assert_eq!(kinds, [*b"mvhd", *b"trak", *b"trak", *b"mvex"]);
    let trex: Vec<u32> = boxes(moov[3].1).iter().map(|(_, body)| be32(body, 4)).collect();
    assert_eq!(trex, [1, 2]);
    // tkhd width/height (16.16), cropped.
    let tkhd = child(moov[1].1, &[b"tkhd"]);
    assert_eq!((be32(tkhd, 76) >> 16, be32(tkhd, 80) >> 16), (1920, 1080));
    let audio_mdhd = child(moov[2].1, &[b"mdia", b"mdhd"]);
    assert_eq!(be32(audio_mdhd, 12), 44100);

    let frags = fragments(&out.media_segment);
    assert_eq!(frags.len(), 2);
    assert_eq!((frags[0].0, frags[0].1), (1, 900_000));
    assert_eq!(frags[0].2.len(), 2);
    assert_eq!(frags[0].2[0].2, crate::mp4::SYNC_SAMPLE_FLAGS);
    assert_eq!(frags[0].2[1].2, crate::mp4::NON_SYNC_SAMPLE_FLAGS);
    assert_eq!((frags[1].0, frags[1].1), (2, 441_000));
    assert_eq!(frags[1].2.len(), 10);
    assert!((out.duration - 10.0 * 1024.0 / 44100.0).abs() < 1e-9);

    // The init segment stays and later segments continue.
    let again = t.transmux(&seg).unwrap();
    assert_eq!(fragments(&again.media_segment).len(), 2);
}

#[test]
fn keeps_only_the_requested_tracks() {
    let seg = video_segment(
        &[(Some(900_000), None, access_unit(true)), (Some(903_003), None, access_unit(false))],
        Some((900_000, 10)),
    );

    let mut video = Transmuxer::with_tracks(TRACK_VIDEO);
    let out = video.transmux(&seg).unwrap();
    assert_eq!(video.codecs(), b"avc1.42c028");
    let moov = boxes(boxes(video.init_segment().unwrap())[1].1);
    assert_eq!(moov.iter().map(|b| b.0).collect::<Vec<_>>(), [*b"mvhd", *b"trak", *b"mvex"]);
    let frags = fragments(&out.media_segment);
    assert_eq!(frags.len(), 1);
    assert_eq!(frags[0].0, 1);

    let mut audio = Transmuxer::with_tracks(TRACK_AUDIO);
    let out = audio.transmux(&seg).unwrap();
    assert_eq!(audio.codecs(), b"mp4a.40.2");
    let frags = fragments(&out.media_segment);
    assert_eq!(frags.len(), 1);
    assert_eq!(frags[0].2.len(), 10);

    // Packed audio without the audio track has nothing to keep.
    let mut adts = vec![];
    for _ in 0..3 {
        adts.extend(adts_frame(100));
    }
    assert!(Transmuxer::with_tracks(TRACK_VIDEO).transmux(&adts).is_err());
}

#[test]
fn uses_pts_and_dts_for_b_frames() {
    // Decode order I P B; presentation order I B P.
    let seg = video_segment(
        &[
            (Some(906_006), Some(900_000), access_unit(true)),
            (Some(912_012), Some(903_003), access_unit(false)),
            (Some(909_009), Some(906_006), access_unit(false)),
        ],
        None,
    );
    let mut t = Transmuxer::new();
    let out = t.transmux(&seg).unwrap();
    assert_eq!(t.codecs(), b"avc1.42c028");
    let frags = fragments(&out.media_segment);
    assert_eq!(frags[0].1, 900_000);
    let samples: Vec<(u32, i32)> = frags[0].2.iter().map(|s| (s.0, s.3)).collect();
    assert_eq!(samples, [(3003, 6006), (3003, 9009), (3003, 3003)]);
    assert!((out.duration - 3.0 * 3003.0 / 90000.0).abs() < 1e-9);
}

#[test]
fn extrapolates_access_units_sharing_a_pes() {
    // Two PES packets of three access units each, 29.97 fps.
    let three = |idr: bool| {
        let mut payload = access_unit(idr);
        payload.extend(access_unit(false));
        payload.extend(access_unit(false));
        payload
    };
    let seg = video_segment(&[(Some(90_000), None, three(true)), (Some(90_000 + 3 * 3003), None, three(false))], None);
    let mut t = Transmuxer::new();
    let out = t.transmux(&seg).unwrap();
    let frags = fragments(&out.media_segment);
    assert_eq!(frags[0].1, 90_000);
    assert_eq!(frags[0].2.len(), 6);
    assert!(frags[0].2.iter().all(|s| s.0 == 3003 && s.3 == 0), "{:?}", frags[0].2);
    assert!((out.duration - 6.0 * 3003.0 / 90000.0).abs() < 1e-9);

    // A following segment without timestamps continues it.
    let seg = video_segment(&[(None, None, access_unit(false))], None);
    let frags = fragments(&t.transmux(&seg).unwrap().media_segment);
    assert_eq!(frags[0].1, 90_000 + 6 * 3003);
    assert_eq!(frags[0].2[0].0, 3003);
}

#[test]
fn interpolates_access_units_between_timestamps_without_overshooting() {
    // 23.976 fps: 3753.75 ticks a frame, PES packets of 4 and 3 access units, then one.
    let units = |n: usize, idr: bool| {
        let mut payload = access_unit(idr);
        for _ in 1..n {
            payload.extend(access_unit(false));
        }
        payload
    };
    let seg = video_segment(
        &[
            (Some(90_000), None, units(4, true)),
            (Some(90_000 + 15_015), None, units(3, false)),
            (Some(90_000 + 26_276), None, units(1, false)),
        ],
        None,
    );
    let frags = fragments(&Transmuxer::new().transmux(&seg).unwrap().media_segment);
    let durations: Vec<u32> = frags[0].2.iter().map(|s| s.0).collect();
    assert_eq!(durations.len(), 8);
    assert_eq!(durations[..4].iter().sum::<u32>(), 15_015);
    assert_eq!(durations[4..7].iter().sum::<u32>(), 11_261);
    assert!(durations.iter().all(|&d| (3753..=3754).contains(&d)), "{durations:?}");
}

/// An SPS with VUI timing `num_units_in_tick` / `time_scale`.
fn sps_with_timing(num_units_in_tick: u32, time_scale: u32) -> Vec<u8> {
    let mut w = BitWriter::default();
    w.bits(0x67, 8);
    w.bits(77, 8);
    w.bits(0x40, 8);
    w.bits(31, 8);
    w.ue(0);
    w.ue(0);
    w.ue(0);
    w.ue(0);
    w.ue(1);
    w.bits(0, 1);
    w.ue(79); // 1280
    w.ue(44); // 720
    w.bits(1, 1); // frame_mbs_only
    w.bits(1, 1);
    w.bits(0, 1); // no cropping
    w.bits(1, 1); // vui_parameters_present_flag
    w.bits(1, 1); // aspect_ratio_info_present_flag
    w.bits(255, 8); // Extended_SAR
    w.bits(1, 16);
    w.bits(1, 16);
    w.bits(0, 1); // overscan
    w.bits(1, 1); // video_signal_type_present_flag
    w.bits(5, 3);
    w.bits(0, 1);
    w.bits(1, 1); // colour_description_present_flag
    w.bits(0x010101, 24);
    w.bits(0, 1); // chroma_loc
    w.bits(1, 1); // timing_info_present_flag
    w.bits(num_units_in_tick, 32);
    w.bits(time_scale, 32);
    w.bits(1, 1); // fixed_frame_rate_flag
    w.bits(1, 1); // stop bit (the rest of the VUI isn't read)
    w.finish()
}

#[test]
fn takes_the_frame_duration_from_the_sps_timing_info() {
    let mut payload = vec![0, 0, 0, 1];
    payload.extend(sps_with_timing(1001, 60_000));
    payload.extend_from_slice(&[0, 0, 0, 1]);
    payload.extend_from_slice(&PPS);
    payload.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88, 0x55]);
    payload.extend(access_unit(false));
    payload.extend(access_unit(false));
    let seg = video_segment(&[(Some(90_000), None, payload)], None);
    let mut t = Transmuxer::new();
    let frags = fragments(&t.transmux(&seg).unwrap().media_segment);
    assert_eq!(t.codecs(), b"avc1.4d401f");
    assert_eq!(frags[0].2.len(), 3);
    assert!(frags[0].2.iter().all(|s| s.0 == 3003), "{:?}", frags[0].2);
}

/// An interlaced (PAFF) Baseline SPS: 1920x1088 as 120x34 map units of field pairs.
fn interlaced_sps() -> Vec<u8> {
    let mut w = BitWriter::default();
    w.bits(0x67, 8);
    w.bits(66, 8);
    w.bits(0xc0, 8);
    w.bits(40, 8);
    w.ue(0);
    w.ue(0); // log2_max_frame_num_minus4: 4-bit frame_num
    w.ue(0);
    w.ue(0);
    w.ue(1);
    w.bits(0, 1);
    w.ue(119);
    w.ue(33);
    w.bits(0, 1); // frame_mbs_only_flag
    w.bits(0, 1); // mb_adaptive_frame_field_flag
    w.bits(1, 1);
    w.bits(0, 1); // no cropping
    w.bits(0, 1); // no VUI
    w.bits(1, 1);
    w.finish()
}

/// A field slice NAL unit: first_mb_in_slice 0, `frame_num`, `bottom_field_flag`.
fn field_slice(nal_header: u8, frame_num: u32, bottom: bool) -> Vec<u8> {
    let mut w = BitWriter::default();
    w.bits(u32::from(nal_header), 8);
    w.ue(0); // first_mb_in_slice
    w.ue(if nal_header & 0x1f == 5 { 7 } else { 5 }); // slice_type
    w.ue(0); // pic_parameter_set_id
    w.bits(frame_num, 4);
    w.bits(1, 1); // field_pic_flag
    w.bits(u32::from(bottom), 1);
    w.bits(0xaa, 8);
    w.bits(1, 1);
    let mut nalu = vec![0, 0, 0, 1];
    nalu.extend(w.finish());
    nalu.extend(core::iter::repeat_n(0x55, 50));
    nalu
}

/// One PAFF frame: AUD, (SPS, PPS,) top field, AUD, bottom field.
fn paff_frame(frame: u32) -> (Vec<u8>, Vec<u8>) {
    let (first, second) = if frame == 0 { (0x65, 0x41) } else { (0x41, 0x41) };
    let mut top = vec![0, 0, 0, 1, 0x09, 0xf0];
    if frame == 0 {
        top.extend_from_slice(&[0, 0, 0, 1]);
        top.extend(interlaced_sps());
        top.extend_from_slice(&[0, 0, 0, 1]);
        top.extend_from_slice(&PPS);
    }
    top.extend(field_slice(first, frame % 16, false));
    let mut bottom = vec![0, 0, 0, 1, 0x09, 0xf0];
    bottom.extend(field_slice(second, frame % 16, true));
    (top, bottom)
}

#[test]
fn makes_one_sample_of_each_paff_field_pair() {
    // 6 frames at 29.97 fps, both fields in one PES packet.
    let frames: Vec<_> = (0..6u32)
        .map(|f| {
            let (mut top, bottom) = paff_frame(f);
            top.extend(bottom);
            (Some(900_000 + u64::from(f) * 3003), None, top)
        })
        .collect();
    let mut t = Transmuxer::new();
    let out = t.transmux(&video_segment(&frames, None)).unwrap();
    let frags = fragments(&out.media_segment);
    assert_eq!(frags[0].1, 900_000);
    assert_eq!(frags[0].2.len(), 6);
    assert!(frags[0].2.iter().all(|s| s.0 == 3003), "{:?}", frags[0].2);
    assert_eq!(frags[0].2[0].2, crate::mp4::SYNC_SAMPLE_FLAGS);
    assert!(frags[0].2[1..].iter().all(|s| s.2 == crate::mp4::NON_SYNC_SAMPLE_FLAGS));
    assert!((out.duration - 18018.0 / 90000.0).abs() < 1e-9);
    // Each sample holds both fields' slices (length-prefixed), the first also the SPS and PPS.
    let field = field_slice(0x41, 1, false).len() - 4 + 4;
    assert_eq!(frags[0].2[1].1 as usize, 2 * field);

    // One PES packet per field, timestamped at the field rate.
    let mut fields = vec![];
    for f in 0..6u32 {
        let (top, bottom) = paff_frame(f);
        let pts = 900_000 + u64::from(f) * 3003;
        fields.push((Some(pts), None, top));
        fields.push((Some(pts + 1501), None, bottom));
    }
    let frags = fragments(&Transmuxer::new().transmux(&video_segment(&fields, None)).unwrap().media_segment);
    assert_eq!(frags[0].2.len(), 6);
    assert!(frags[0].2.iter().all(|s| s.0 == 3003), "{:?}", frags[0].2);

    // Fields that aren't a complementary pair (same parity, or another frame_num) stay apart.
    let mut payload = paff_frame(0).0;
    payload.extend(field_slice(0x41, 1, false));
    payload.extend(field_slice(0x41, 2, true));
    let frags = fragments(
        &Transmuxer::new().transmux(&video_segment(&[(Some(0), None, payload)], None)).unwrap().media_segment,
    );
    assert_eq!(frags[0].2.len(), 3);
}

#[test]
fn timestamps_pes_packets_starting_with_a_3_byte_start_code_after_a_trailing_zero() {
    // Decode order I P B B P B B; each PES payload ends with a zero byte and the next starts
    // with 00 00 01, which reads as a 4-byte start code across the PES boundary.
    let d = 3003u64;
    let b = 900_000u64;
    let frames = [
        (0x65u8, b + d, b),
        (0x41, b + 4 * d, b + d),
        (0x01, b + 2 * d, b + 2 * d),
        (0x01, b + 3 * d, b + 3 * d),
        (0x41, b + 7 * d, b + 4 * d),
        (0x01, b + 5 * d, b + 5 * d),
        (0x01, b + 6 * d, b + 6 * d),
    ];
    let units: Vec<_> = frames
        .iter()
        .enumerate()
        .map(|(i, &(kind, pts, dts))| {
            let mut es = vec![0, 0, 1, 0x09, 0xf0];
            if i == 0 {
                es.extend_from_slice(&[0, 0, 1]);
                es.extend(sps());
                es.extend_from_slice(&[0, 0, 1]);
                es.extend_from_slice(&PPS);
            }
            es.extend_from_slice(&[0, 0, 1, kind, 0x88, 0x84, 0x21, 0x00]);
            (Some(pts), Some(dts), es)
        })
        .collect();
    let frags = fragments(&Transmuxer::new().transmux(&video_segment(&units, None)).unwrap().media_segment);
    assert_eq!(frags[0].1, b);
    let offsets: Vec<i32> = frags[0].2.iter().map(|s| s.3).collect();
    assert_eq!(offsets, [3003, 9009, 0, 0, 9009, 0, 0]);
    assert!(frags[0].2.iter().all(|s| s.0 == 3003));
}

/// An ADTS frame of AAC-LC with a sampling frequency index and channel configuration.
fn adts_frame_with(payload: usize, sampling_frequency_index: u8, channels: u8) -> Vec<u8> {
    let mut f = adts_frame(payload);
    f[2] = (1 << 6) | (sampling_frequency_index << 2) | (channels >> 2);
    f[3] = (f[3] & 0x3f) | ((channels & 3) << 6);
    f
}

/// A High profile SPS of another size.
fn high_sps() -> Vec<u8> {
    let mut w = BitWriter::default();
    w.bits(0x67, 8);
    w.bits(100, 8);
    w.bits(0, 8);
    w.bits(31, 8);
    w.ue(0);
    w.ue(1); // chroma 4:2:0
    w.ue(0);
    w.ue(0);
    w.bits(0, 1);
    w.bits(0, 1);
    w.ue(0);
    w.ue(2);
    w.ue(1);
    w.bits(0, 1);
    w.ue(79); // 1280
    w.ue(44); // 720
    w.bits(1, 1);
    w.bits(1, 1);
    w.bits(0, 1);
    w.bits(0, 1);
    w.bits(1, 1);
    w.finish()
}

#[test]
fn rebuilds_the_init_segment_when_the_codec_configuration_changes() {
    let mut t = Transmuxer::new();
    assert_eq!(t.init_version(), 0);
    let seg = video_segment(
        &[(Some(900_000), None, access_unit(true)), (Some(903_003), None, access_unit(false))],
        Some((900_000, 4)),
    );
    t.transmux(&seg).unwrap();
    let first = t.init_segment().unwrap().to_vec();
    assert_eq!((t.init_version(), t.codecs()), (1, &b"avc1.42c028,mp4a.40.2"[..]));

    // The same configuration: the same init segment.
    t.transmux(&seg).unwrap();
    assert_eq!(t.init_version(), 1);
    assert_eq!(t.init_segment().unwrap(), &first[..]);

    // After a discontinuity: 48 kHz mono audio, a High profile 720p SPS.
    let mut out = vec![];
    pat_pmt(&[(VIDEO_PID, 0x1b), (AUDIO_PID, 0x0f)], &mut out);
    let mut au = vec![0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1];
    au.extend(high_sps());
    au.extend_from_slice(&[0, 0, 0, 1]);
    au.extend_from_slice(&PPS);
    au.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88, 0x55]);
    ts_packets(VIDEO_PID, &pes(0xe0, Some(1_800_000), None, &au), &mut out);
    let mut audio = vec![];
    for _ in 0..3 {
        audio.extend(adts_frame_with(100, 3, 1));
    }
    ts_packets(AUDIO_PID, &pes(0xc0, Some(1_800_000), None, &audio), &mut out);
    let frags = fragments(&t.transmux(&out).unwrap().media_segment);
    assert_eq!((t.init_version(), t.codecs()), (2, &b"avc1.64001f,mp4a.40.2"[..]));
    let moov = boxes(boxes(t.init_segment().unwrap())[1].1);
    let tkhd = child(moov[1].1, &[b"tkhd"]);
    assert_eq!((be32(tkhd, 76) >> 16, be32(tkhd, 80) >> 16), (1280, 720));
    assert_eq!(be32(child(moov[2].1, &[b"mdia", b"mdhd"]), 12), 48000);
    assert_eq!(frags[1].1, 960_000, "audio in the new timescale");

    // Back to the first configuration.
    t.transmux(&seg).unwrap();
    assert_eq!(t.init_version(), 3);
    assert_eq!(t.init_segment().unwrap(), &first[..]);

    // Packed audio too.
    let mut t = Transmuxer::new();
    t.transmux(&adts_frame(50)).unwrap();
    t.transmux(&adts_frame(50)).unwrap();
    assert_eq!(t.init_version(), 1);
    let frags = fragments(&t.transmux(&adts_frame_with(50, 3, 2)).unwrap().media_segment);
    assert_eq!(t.init_version(), 2);
    assert_eq!(be32(child(boxes(boxes(t.init_segment().unwrap())[1].1)[1].1, &[b"mdia", b"mdhd"]), 12), 48000);
    // 2048 samples at 44.1 kHz continue at 48 kHz.
    assert_eq!(frags[0].1, 2048 * 48000 / 44100);

    // A track the init segment doesn't have stays out.
    let mut t = Transmuxer::new();
    t.transmux(&video_segment(&[(Some(0), None, access_unit(true))], None)).unwrap();
    t.transmux(&seg).unwrap();
    assert_eq!((t.init_version(), t.codecs()), (1, &b"avc1.42c028"[..]));
}

#[test]
fn waits_for_the_sps_before_building_an_init_segment_with_video() {
    // A muxed segment whose video has no SPS/PPS (it starts mid-GOP).
    let no_sps = video_segment(&[(Some(900_000), None, access_unit(false))], Some((900_000, 4)));
    let mut t = Transmuxer::new();
    assert_eq!(t.transmux(&no_sps).unwrap_err().0, "No H.264 SPS and PPS found in the first segment with video");
    assert!(t.init_segment().is_none());
    assert_eq!(t.init_version(), 0);
    // The next one with an SPS builds an init segment with both tracks.
    let seg = video_segment(&[(Some(903_003), None, access_unit(true))], Some((903_003, 4)));
    t.transmux(&seg).unwrap();
    assert_eq!((t.init_version(), t.codecs()), (1, &b"avc1.42c028,mp4a.40.2"[..]));
    // Then segments without one are fine.
    t.transmux(&no_sps).unwrap();
    assert_eq!(t.init_version(), 1);

    // Without the video track, the audio is enough.
    let mut audio = Transmuxer::with_tracks(TRACK_AUDIO);
    audio.transmux(&no_sps).unwrap();
    assert_eq!(audio.codecs(), b"mp4a.40.2");
}

#[test]
fn unwraps_timestamp_rollover() {
    let wrap = 1u64 << 33;
    let mut t = Transmuxer::new();
    let seg = video_segment(
        &[(Some(wrap - 3003), None, access_unit(true)), (Some(wrap - 3003 + 3003 - wrap), None, access_unit(false))],
        Some((wrap - 3003, 2)),
    );
    let frags = fragments(&t.transmux(&seg).unwrap().media_segment);
    assert_eq!(frags[0].1, wrap - 3003);
    assert_eq!(frags[0].2[0].0, 3003, "the wrapped next DTS continues");
    let seg = video_segment(&[(Some(3003), None, access_unit(false))], Some((3003, 2)));
    let frags = fragments(&t.transmux(&seg).unwrap().media_segment);
    assert_eq!(frags[0].1, wrap + 3003);
    assert_eq!(frags[1].1, (((wrap + 3003) as u128 * 44100 + 45000) / 90000) as u64);
}

fn id3_priv_timestamp(pts: u64) -> Vec<u8> {
    let owner = b"com.apple.streaming.transportStreamTimestamp\0";
    let mut body = owner.to_vec();
    body.extend_from_slice(&pts.to_be_bytes());
    let mut frame = b"PRIV".to_vec();
    frame.extend_from_slice(&(body.len() as u32).to_be_bytes()); // v2.4 synchsafe == plain here (< 128)
    frame.extend_from_slice(&[0, 0]);
    frame.extend_from_slice(&body);
    let mut tag = vec![b'I', b'D', b'3', 4, 0, 0, 0, 0, 0, frame.len() as u8];
    tag.extend_from_slice(&frame);
    tag
}

#[test]
fn timestamps_packed_audio_from_its_id3_priv_frame() {
    let mut seg = id3_priv_timestamp(900_000);
    for _ in 0..4 {
        seg.extend(adts_frame(50));
    }
    let mut t = Transmuxer::new();
    let out = t.transmux(&seg).unwrap();
    assert_eq!(t.codecs(), b"mp4a.40.2");
    let frags = fragments(&out.media_segment);
    assert_eq!((frags[0].0, frags[0].1), (1, 441_000));
    assert_eq!(frags[0].2.len(), 4);
    assert!(frags[0].2.iter().all(|s| s.0 == 1024 && s.1 == 50));

    // Without a timestamp, the next segment continues.
    let mut seg = vec![];
    seg.extend(adts_frame(50));
    let frags = fragments(&t.transmux(&seg).unwrap().media_segment);
    assert_eq!(frags[0].1, 441_000 + 4 * 1024);

    // Without one at the start, it starts at 0.
    let mut t = Transmuxer::new();
    let frags = fragments(&t.transmux(&adts_frame(50)).unwrap().media_segment);
    assert_eq!(frags[0].1, 0);
}

#[test]
fn reports_errors() {
    let mut t = Transmuxer::new();
    assert_eq!(t.transmux(&[0, 0, 0, 0]).unwrap_err().0, "Unsupported segment format: expected MPEG-TS or ADTS");
    assert_eq!(t.transmux(&[0xff, 0xf1, 0, 0, 0, 0, 0]).unwrap_err().0, "No ADTS frames found in segment");
    let mut seg = vec![];
    pat_pmt(&[(VIDEO_PID, 0x1b)], &mut seg);
    assert_eq!(t.transmux(&seg).unwrap_err().0, "No supported track found in segment");
    assert!(t.transmux(&[]).is_err());
}

#[test]
fn never_panics_on_malformed_input() {
    let seg = video_segment(
        &[(Some(900_000), Some(899_000), access_unit(true)), (Some(903_003), None, access_unit(false))],
        Some((900_000, 5)),
    );
    // Every truncation, and corruptions.
    for len in 0..seg.len() {
        let _ = Transmuxer::new().transmux(&seg[..len]);
    }
    let mut state = 0x1234_5678u32;
    let mut rand = || {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        state
    };
    for _ in 0..2000 {
        let mut corrupt = seg.clone();
        for _ in 0..8 {
            let i = rand() as usize % corrupt.len();
            corrupt[i] = rand() as u8;
        }
        let mut t = Transmuxer::new();
        let _ = t.transmux(&corrupt);
        let _ = t.transmux(&seg);
    }
    for n in [1usize, 7, 188, 189, 1000, 5000] {
        let noise: Vec<u8> = (0..n).map(|i| if i % 188 == 0 { 0x47 } else { rand() as u8 }).collect();
        let _ = Transmuxer::new().transmux(&noise);
        let mut adts = vec![0xff, 0xf1];
        adts.extend((0..n).map(|_| rand() as u8));
        let _ = Transmuxer::new().transmux(&adts);
        let mut id3 = b"ID3\x03\x00\x40".to_vec();
        id3.extend((0..n).map(|_| rand() as u8));
        let _ = Transmuxer::new().transmux(&id3);
    }
}
