//! Fragmented MP4 (ISO BMFF) writing: the init segment (`ftyp` + `moov`) and fragments
//! (`moof` + `mdat`).

use alloc::vec::Vec;

use crate::bytes::{begin_box, begin_full_box, end_box, patch_u32, Put};

/// The MPEG-TS clock rate, the video timescale.
pub const MPEG_TIMESCALE: u32 = 90_000;

const UNITY_MATRIX: [u32; 9] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];
const LANGUAGE_UNDETERMINED: u16 = 0x55c4;
const RESOLUTION_72_DPI: u32 = 0x0048_0000;

/// An AAC track's configuration, from its first ADTS frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioConfig {
    pub audio_object_type: u8,
    pub sampling_frequency_index: u8,
    pub channel_configuration: u8,
    pub sample_rate: u32,
    pub audio_specific_config: [u8; 2],
}

/// An H.264 track's configuration, from its SPS and PPS.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VideoConfig {
    pub width: u32,
    pub height: u32,
    pub sps: Vec<u8>,
    pub pps: Vec<u8>,
    pub profile_idc: u8,
    pub profile_compatibility: u8,
    pub level_idc: u8,
}

/// A track of the init segment.
pub enum Track<'a> {
    Video(u32, &'a VideoConfig),
    Audio(u32, &'a AudioConfig),
}

/// Writes the init segment: `ftyp` then a `moov` with the tracks and one `mvex`.
pub fn init_segment(tracks: &[Track<'_>]) -> Vec<u8> {
    let mut w = Vec::with_capacity(1024);
    let ftyp = begin_box(&mut w, b"ftyp");
    w.put_type(b"isom");
    w.put_u32(0x200);
    w.put_type(b"isom");
    w.put_type(b"iso6");
    w.put_type(b"mp41");
    end_box(&mut w, ftyp);

    let moov = begin_box(&mut w, b"moov");
    mvhd(&mut w);
    for track in tracks {
        match track {
            Track::Video(id, config) => video_trak(&mut w, *id, config),
            Track::Audio(id, config) => audio_trak(&mut w, *id, config),
        }
    }
    let mvex = begin_box(&mut w, b"mvex");
    for track in tracks {
        let id = match track {
            Track::Video(id, _) | Track::Audio(id, _) => *id,
        };
        let trex = begin_full_box(&mut w, b"trex", 0, 0);
        w.put_u32(id);
        w.put_u32(1); // default_sample_description_index
        w.put_zeros(12); // default duration, size, flags
        end_box(&mut w, trex);
    }
    end_box(&mut w, mvex);
    end_box(&mut w, moov);
    w
}

fn mvhd(w: &mut Vec<u8>) {
    let b = begin_full_box(w, b"mvhd", 0, 0);
    w.put_u32(0); // creation_time
    w.put_u32(0); // modification_time
    w.put_u32(MPEG_TIMESCALE);
    w.put_u32(0); // duration
    w.put_u32(0x0001_0000); // rate 1.0
    w.put_u16(0x0100); // volume 1.0
    w.put_zeros(10);
    for v in UNITY_MATRIX {
        w.put_u32(v);
    }
    w.put_zeros(24);
    w.put_u32(0xffff_ffff); // next_track_ID
    end_box(w, b);
}

fn tkhd(w: &mut Vec<u8>, track_id: u32, width: u32, height: u32, volume: u16) {
    let b = begin_full_box(w, b"tkhd", 0, 0x000003);
    w.put_u32(0); // creation_time
    w.put_u32(0); // modification_time
    w.put_u32(track_id);
    w.put_u32(0); // reserved
    w.put_u32(0); // duration
    w.put_zeros(8);
    w.put_u16(0); // layer
    w.put_u16(0); // alternate_group
    w.put_u16(volume);
    w.put_u16(0);
    for v in UNITY_MATRIX {
        w.put_u32(v);
    }
    w.put_u32(width << 16);
    w.put_u32(height << 16);
    end_box(w, b);
}

fn mdhd(w: &mut Vec<u8>, timescale: u32) {
    let b = begin_full_box(w, b"mdhd", 0, 0);
    w.put_u32(0);
    w.put_u32(0);
    w.put_u32(timescale);
    w.put_u32(0); // duration
    w.put_u16(LANGUAGE_UNDETERMINED);
    w.put_u16(0);
    end_box(w, b);
}

fn hdlr(w: &mut Vec<u8>, handler_type: &[u8; 4], name: &[u8]) {
    let b = begin_full_box(w, b"hdlr", 0, 0);
    w.put_u32(0);
    w.put_type(handler_type);
    w.put_zeros(12);
    w.extend_from_slice(name);
    w.put_u8(0);
    end_box(w, b);
}

fn dinf(w: &mut Vec<u8>) {
    let b = begin_box(w, b"dinf");
    let dref = begin_full_box(w, b"dref", 0, 0);
    w.put_u32(1);
    let url = begin_full_box(w, b"url ", 0, 1);
    end_box(w, url);
    end_box(w, dref);
    end_box(w, b);
}

/// An `stbl` with one sample entry, written by `entry`, and empty sample tables.
fn stbl(w: &mut Vec<u8>, entry: impl FnOnce(&mut Vec<u8>)) {
    let b = begin_box(w, b"stbl");
    let stsd = begin_full_box(w, b"stsd", 0, 0);
    w.put_u32(1);
    entry(w);
    end_box(w, stsd);
    for t in [b"stts", b"stsc", b"stco"] {
        let e = begin_full_box(w, t, 0, 0);
        w.put_u32(0);
        end_box(w, e);
    }
    let stsz = begin_full_box(w, b"stsz", 0, 0);
    w.put_u32(0);
    w.put_u32(0);
    end_box(w, stsz);
    end_box(w, b);
}

fn video_trak(w: &mut Vec<u8>, track_id: u32, config: &VideoConfig) {
    let trak = begin_box(w, b"trak");
    tkhd(w, track_id, config.width, config.height, 0);
    let mdia = begin_box(w, b"mdia");
    mdhd(w, MPEG_TIMESCALE);
    hdlr(w, b"vide", b"VideoHandler");
    let minf = begin_box(w, b"minf");
    let vmhd = begin_full_box(w, b"vmhd", 0, 1);
    w.put_zeros(8);
    end_box(w, vmhd);
    dinf(w);
    stbl(w, |w| avc1(w, config));
    end_box(w, minf);
    end_box(w, mdia);
    end_box(w, trak);
}

fn audio_trak(w: &mut Vec<u8>, track_id: u32, config: &AudioConfig) {
    let trak = begin_box(w, b"trak");
    tkhd(w, track_id, 0, 0, 0x0100);
    let mdia = begin_box(w, b"mdia");
    mdhd(w, config.sample_rate);
    hdlr(w, b"soun", b"SoundHandler");
    let minf = begin_box(w, b"minf");
    let smhd = begin_full_box(w, b"smhd", 0, 0);
    w.put_u32(0);
    end_box(w, smhd);
    dinf(w);
    stbl(w, |w| mp4a(w, config));
    end_box(w, minf);
    end_box(w, mdia);
    end_box(w, trak);
}

fn avc1(w: &mut Vec<u8>, config: &VideoConfig) {
    let b = begin_box(w, b"avc1");
    w.put_zeros(6);
    w.put_u16(1); // data_reference_index
    w.put_zeros(16);
    w.put_u16(config.width as u16);
    w.put_u16(config.height as u16);
    w.put_u32(RESOLUTION_72_DPI);
    w.put_u32(RESOLUTION_72_DPI);
    w.put_u32(0);
    w.put_u16(1); // frame_count
    w.put_zeros(32); // compressorname
    w.put_u16(0x0018); // depth
    w.put_i16(-1); // pre_defined
    let avcc = begin_box(w, b"avcC");
    w.extend_from_slice(&[1, config.profile_idc, config.profile_compatibility, config.level_idc, 0xff, 0xe1]);
    w.put_u16(config.sps.len() as u16);
    w.extend_from_slice(&config.sps);
    w.put_u8(1);
    w.put_u16(config.pps.len() as u16);
    w.extend_from_slice(&config.pps);
    end_box(w, avcc);
    end_box(w, b);
}

fn mp4a(w: &mut Vec<u8>, config: &AudioConfig) {
    let b = begin_box(w, b"mp4a");
    w.put_zeros(6);
    w.put_u16(1); // data_reference_index
    w.put_zeros(8);
    w.put_u16(u16::from(config.channel_configuration));
    w.put_u16(16); // sample_size
    w.put_u32(0); // pre_defined, reserved
    w.put_u32(config.sample_rate.min(0xffff) << 16); // 16.16
                                                     // esds
    let asc = &config.audio_specific_config;
    let esds = begin_full_box(w, b"esds", 0, 0);
    let dsi_len = 2 + asc.len();
    let dcd_len = 2 + 13 + dsi_len;
    let es_len = 3 + dcd_len + 3;
    w.extend_from_slice(&[0x03, es_len as u8]);
    w.put_u16(1); // ES_ID
    w.put_u8(0); // flags
    w.extend_from_slice(&[0x04, (13 + dsi_len) as u8, 0x40, 0x15, 0, 0, 0]);
    w.put_u32(0); // maxBitrate
    w.put_u32(0); // avgBitrate
    w.extend_from_slice(&[0x05, asc.len() as u8]);
    w.extend_from_slice(asc);
    w.extend_from_slice(&[0x06, 1, 0x02]);
    end_box(w, esds);
    end_box(w, b);
}

/// A `trun` sample.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Sample {
    pub duration: u32,
    pub size: u32,
    pub flags: u32,
    pub composition_time_offset: i32,
}

/// The flags of a sync sample (depends on no other sample).
pub const SYNC_SAMPLE_FLAGS: u32 = 0x0200_0000;
/// The flags of a non-sync sample.
pub const NON_SYNC_SAMPLE_FLAGS: u32 = 0x0101_0000;

/// Appends a fragment, `moof` then `mdat`, for one track. `write_data` appends the samples'
/// data, which must total the samples' sizes.
pub fn fragment(
    w: &mut Vec<u8>,
    sequence_number: u32,
    track_id: u32,
    base_decode_time: u64,
    samples: &[Sample],
    with_flags_and_cto: bool,
    write_data: impl FnOnce(&mut Vec<u8>),
) {
    let moof = begin_box(w, b"moof");
    let mfhd = begin_full_box(w, b"mfhd", 0, 0);
    w.put_u32(sequence_number);
    end_box(w, mfhd);
    let traf = begin_box(w, b"traf");
    // default-base-is-moof
    let tfhd = begin_full_box(w, b"tfhd", 0, 0x020000);
    w.put_u32(track_id);
    end_box(w, tfhd);
    let tfdt = begin_full_box(w, b"tfdt", 1, 0);
    w.put_u64(base_decode_time);
    end_box(w, tfdt);
    // data-offset, sample-duration, sample-size (+ sample-flags, composition offsets)
    let mut flags = 0x000001 | 0x000100 | 0x000200;
    if with_flags_and_cto {
        flags |= 0x000400 | 0x000800;
    }
    let trun = begin_full_box(w, b"trun", if with_flags_and_cto { 1 } else { 0 }, flags);
    w.put_u32(samples.len() as u32);
    let data_offset_pos = w.len();
    w.put_u32(0);
    w.reserve(samples.len() * 16);
    for s in samples {
        w.put_u32(s.duration);
        w.put_u32(s.size);
        if with_flags_and_cto {
            w.put_u32(s.flags);
            w.put_i32(s.composition_time_offset);
        }
    }
    end_box(w, trun);
    end_box(w, traf);
    end_box(w, moof);
    let moof_size = (w.len() - moof) as u32;
    patch_u32(w, data_offset_pos, moof_size + 8);
    let size: usize = samples.iter().map(|s| s.size as usize).sum();
    let mdat = begin_box(w, b"mdat");
    w.reserve(size);
    write_data(w);
    end_box(w, mdat);
}
