//! The stateful transmuxer: detects MPEG-TS or raw ADTS input, demuxes it, reads the codec
//! configuration and writes fMP4 init and media segments, timestamped from the input.

use alloc::vec::Vec;

use crate::adts::{adts_sample_rate, audio_specific_config, is_adts_sync, parse_adts_frames, AdtsFrame};
use crate::bytes::{at, sub};
use crate::h264::{access_units, merge_field_pairs, nal_units, parse_sps, SpsInfo, NAL_PPS, NAL_SPS};
use crate::mp4::{
    fragment, init_segment, AudioConfig, Sample, Track, VideoConfig, MPEG_TIMESCALE, NON_SYNC_SAMPLE_FLAGS,
    SYNC_SAMPLE_FLAGS,
};
use crate::mpegts::{demux, find_sync, ElementaryStream, Pes, STREAM_TYPE_AAC, STREAM_TYPE_H264, TS_SYNC_BYTE};

/// A transmux failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Error(pub &'static str);

/// One transmuxed segment.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Output {
    /// The media segment: a `moof` + `mdat` per track, video first.
    pub media_segment: Vec<u8>,
    /// The segment's duration in seconds.
    pub duration: f64,
}

const AAC_SAMPLES_PER_FRAME: u64 = 1024;
/// ~23.976 fps at 90 kHz.
const DEFAULT_VIDEO_FRAME_DURATION: u64 = 3754;
const TIMESTAMP_WRAP: u64 = 1 << 33;
const VIDEO_TRACK_ID: u32 = 1;

/// [`Transmuxer::with_tracks`] flag: keep the video track.
pub const TRACK_VIDEO: u32 = 1;
/// [`Transmuxer::with_tracks`] flag: keep the audio track.
pub const TRACK_AUDIO: u32 = 2;

/// Converts consecutive MPEG-TS or ADTS segments of one stream into fMP4. Call
/// [`Transmuxer::transmux`] for each segment in order. The init segment is built from the
/// first segment with codec configuration and fixes the stream's tracks: a track type that
/// first appears in a later segment is dropped. It is rebuilt when a later segment's codec
/// configuration (AudioSpecificConfig, SPS or PPS) differs, e.g. after a discontinuity.
#[derive(Clone, Debug)]
pub struct Transmuxer {
    /// The track types kept ([`TRACK_VIDEO`] | [`TRACK_AUDIO`]); the others are dropped.
    tracks: u32,
    init_segment: Option<Vec<u8>>,
    /// Incremented each time the init segment is built.
    init_version: u32,
    codecs: Vec<u8>,
    sequence_number: u32,
    audio_config: Option<AudioConfig>,
    video_config: Option<VideoConfig>,
    /// The parsed SPS of `video_config`.
    video_sps: Option<SpsInfo>,
    audio_track_id: Option<u32>,
    video_track_id: Option<u32>,
    /// The last timestamp seen (90 kHz, unwrapped), to unwrap 33-bit rollover.
    last_timestamp: Option<u64>,
    /// Where the next segment continues when it has no timestamps of its own.
    next_video_dts: u64,
    next_audio_time: u64,
    video_frame_duration: u64,
}

impl Default for Transmuxer {
    fn default() -> Self {
        Self::new()
    }
}

impl Transmuxer {
    /// A transmuxer keeping both tracks.
    pub fn new() -> Self {
        Self::with_tracks(TRACK_VIDEO | TRACK_AUDIO)
    }

    /// A transmuxer keeping only the track types in `tracks` ([`TRACK_VIDEO`] |
    /// [`TRACK_AUDIO`]), e.g. for a SourceBuffer that rejects an init segment declaring a track
    /// it wasn't created for.
    pub fn with_tracks(tracks: u32) -> Self {
        Transmuxer {
            tracks,
            init_segment: None,
            init_version: 0,
            codecs: Vec::new(),
            sequence_number: 1,
            audio_config: None,
            video_config: None,
            video_sps: None,
            audio_track_id: None,
            video_track_id: None,
            last_timestamp: None,
            next_video_dts: 0,
            next_audio_time: 0,
            video_frame_duration: DEFAULT_VIDEO_FRAME_DURATION,
        }
    }

    /// The init segment (`ftyp` + `moov`), once a segment has been transmuxed.
    pub fn init_segment(&self) -> Option<&[u8]> {
        self.init_segment.as_deref()
    }

    /// A counter that changes each time the init segment does (0 before the first).
    pub fn init_version(&self) -> u32 {
        self.init_version
    }

    /// The RFC 6381 codec strings of the init segment's tracks, comma-separated, video first
    /// (e.g. `avc1.4d401f,mp4a.40.2`).
    pub fn codecs(&self) -> &[u8] {
        &self.codecs
    }

    /// Transmuxes one segment. Leading ID3v2 tags are skipped (raw ADTS takes its timestamp
    /// from one).
    pub fn transmux(&mut self, data: &[u8]) -> Result<Output, Error> {
        let (id3_timestamp, offset) = read_id3_tags(data);
        let segment = sub(data, offset, data.len());
        if at(segment, 0) == TS_SYNC_BYTE || (!is_adts_sync(segment, 0) && find_sync(segment).is_some()) {
            self.transmux_mpeg_ts(segment)
        } else if is_adts_sync(segment, 0) {
            self.transmux_adts(segment, id3_timestamp)
        } else {
            Err(Error("Unsupported segment format: expected MPEG-TS or ADTS"))
        }
    }

    /// Unwraps a 33-bit timestamp to the 64-bit timeline nearest the last one seen.
    fn unwrap(&mut self, timestamp: u64) -> u64 {
        let timestamp = timestamp & (TIMESTAMP_WRAP - 1);
        let value = match self.last_timestamp {
            None => timestamp,
            Some(last) => {
                let base = last & !(TIMESTAMP_WRAP - 1);
                let mut best = base + timestamp;
                for candidate in
                    [(base + timestamp).checked_sub(TIMESTAMP_WRAP), Some(base + timestamp + TIMESTAMP_WRAP)]
                        .into_iter()
                        .flatten()
                {
                    if candidate.abs_diff(last) < best.abs_diff(last) {
                        best = candidate;
                    }
                }
                best
            }
        };
        self.last_timestamp = Some(value);
        value
    }

    fn build_init_segment(&mut self) {
        let mut tracks: Vec<Track<'_>> = Vec::with_capacity(2);
        let mut codecs: Vec<u8> = Vec::with_capacity(32);
        if let Some(video) = &self.video_config {
            self.video_track_id = Some(VIDEO_TRACK_ID);
            tracks.push(Track::Video(VIDEO_TRACK_ID, video));
            codecs.extend_from_slice(b"avc1.");
            for b in [video.profile_idc, video.profile_compatibility, video.level_idc] {
                push_hex(&mut codecs, b);
            }
        }
        if let Some(audio) = &self.audio_config {
            let id = tracks.len() as u32 + 1;
            self.audio_track_id = Some(id);
            tracks.push(Track::Audio(id, audio));
            if !codecs.is_empty() {
                codecs.push(b',');
            }
            codecs.extend_from_slice(b"mp4a.40.");
            push_decimal(&mut codecs, u32::from(audio.audio_object_type));
        }
        self.init_segment = Some(init_segment(&tracks));
        self.codecs = codecs;
        self.init_version = self.init_version.wrapping_add(1);
    }

    /// Takes a segment's codec configuration, (re)building the init segment if it is the first
    /// or differs from the current one. Once the init segment is built, only its tracks are
    /// updated.
    fn update_config(&mut self, video: Option<(VideoConfig, SpsInfo)>, audio: Option<AudioConfig>) {
        let first = self.init_segment.is_none();
        let mut changed = first;
        if let Some((config, sps)) = video {
            if (first || self.video_track_id.is_some()) && self.video_config.as_ref() != Some(&config) {
                self.video_config = Some(config);
                self.video_sps = Some(sps);
                changed = true;
            }
        }
        if let Some(config) = audio {
            if (first || self.audio_track_id.is_some()) && self.audio_config.as_ref() != Some(&config) {
                if let Some(old) = &self.audio_config {
                    // Continue in the new timescale.
                    if old.sample_rate != 0 && old.sample_rate != config.sample_rate {
                        self.next_audio_time = self.next_audio_time.saturating_mul(u64::from(config.sample_rate))
                            / u64::from(old.sample_rate);
                    }
                }
                self.audio_config = Some(config);
                changed = true;
            }
        }
        if changed {
            self.build_init_segment();
        }
    }

    fn next_sequence_number(&mut self) -> u32 {
        let n = self.sequence_number;
        self.sequence_number = self.sequence_number.wrapping_add(1);
        n
    }

    fn transmux_adts(&mut self, data: &[u8], id3_timestamp: Option<u64>) -> Result<Output, Error> {
        if self.tracks & TRACK_AUDIO == 0 {
            return Err(Error("ADTS segment in a stream without an audio track"));
        }
        let frames = parse_adts_frames(data);
        let Some(first) = frames.first() else { return Err(Error("No ADTS frames found in segment")) };
        if self.init_segment.is_none() || self.audio_track_id.is_some() {
            self.update_config(None, Some(audio_config(first)?));
        }
        let (Some(track_id), Some(config)) = (self.audio_track_id, self.audio_config.clone()) else {
            return Err(Error("ADTS segment in a stream without an audio track"));
        };
        let start = match id3_timestamp {
            Some(pts) => {
                let pts = self.unwrap(pts);
                to_timescale(pts, config.sample_rate)
            }
            None => self.next_audio_time,
        };
        let mut media = Vec::with_capacity(data.len() + 1024);
        let duration = self.write_audio(&mut media, track_id, &config, data, &frames, start);
        Ok(Output { media_segment: media, duration })
    }

    /// Appends an audio fragment of `frames` starting at `start` (in the audio timescale) and
    /// returns its duration in seconds.
    fn write_audio(
        &mut self,
        media: &mut Vec<u8>,
        track_id: u32,
        config: &AudioConfig,
        data: &[u8],
        frames: &[AdtsFrame],
        start: u64,
    ) -> f64 {
        let samples: Vec<Sample> = frames
            .iter()
            .map(|f| Sample {
                duration: AAC_SAMPLES_PER_FRAME as u32,
                size: f.payload(data).len() as u32,
                ..Default::default()
            })
            .collect();
        let sequence_number = self.next_sequence_number();
        fragment(media, sequence_number, track_id, start, &samples, false, |w| {
            for f in frames {
                w.extend_from_slice(f.payload(data));
            }
        });
        let n = frames.len() as u64 * AAC_SAMPLES_PER_FRAME;
        self.next_audio_time = start + n;
        if config.sample_rate == 0 {
            0.0
        } else {
            n as f64 / f64::from(config.sample_rate)
        }
    }

    fn transmux_mpeg_ts(&mut self, data: &[u8]) -> Result<Output, Error> {
        let streams = demux(data);
        let video = streams
            .iter()
            .find(|s| self.tracks & TRACK_VIDEO != 0 && s.stream_type == STREAM_TYPE_H264 && !s.data.is_empty());
        let audio = streams
            .iter()
            .find(|s| self.tracks & TRACK_AUDIO != 0 && s.stream_type == STREAM_TYPE_AAC && !s.data.is_empty());

        // Video access units and configuration.
        let video_nalus = video.map(|s| nal_units(&s.data));
        let video_units = match (video, &video_nalus) {
            (Some(s), Some(nalus)) => Some(access_units(&s.data, nalus)),
            _ => None,
        };
        let segment_video_config = match (video, &video_units) {
            (Some(s), Some((_, kept))) => video_config(&s.data, kept),
            _ => None,
        };

        // Audio frames and configuration.
        let audio_frames = audio.map(|s| parse_adts_frames(&s.data));
        let segment_audio_config = audio_frames.as_ref().and_then(|f| f.first()).and_then(|f| audio_config(f).ok());

        if self.init_segment.is_none() {
            if segment_video_config.is_none() && segment_audio_config.is_none() {
                return Err(Error("No supported track found in segment"));
            }
            // An init segment without the video track would drop it for good.
            if segment_video_config.is_none()
                && self.tracks & TRACK_VIDEO != 0
                && streams.iter().any(|s| s.stream_type == STREAM_TYPE_H264)
            {
                return Err(Error("No H.264 SPS and PPS found in the first segment with video"));
            }
        }
        self.update_config(segment_video_config, segment_audio_config);
        let mut video_units = video_units;
        if let (Some(s), Some((units, kept)), Some(sps)) = (video, &mut video_units, &self.video_sps) {
            merge_field_pairs(&s.data, units, kept, sps);
        }

        let mut media = Vec::with_capacity(data.len());
        let mut duration = 0.0f64;
        if let (Some(track_id), Some(s), Some((units, kept))) = (self.video_track_id, video, &video_units) {
            if !units.is_empty() {
                duration = self.write_video(&mut media, track_id, s, units, kept);
            }
        }
        if let (Some(track_id), Some(config), Some(s), Some(frames)) =
            (self.audio_track_id, self.audio_config.clone(), audio, &audio_frames)
        {
            if !frames.is_empty() {
                let start = self.audio_start(s, frames, &config);
                duration = duration.max(self.write_audio(&mut media, track_id, &config, &s.data, frames, start));
            }
        }
        if media.is_empty() {
            return Err(Error("No media samples found in segment"));
        }
        Ok(Output { media_segment: media, duration })
    }

    /// The audio timescale time of the first frame: from the PTS of the first PES packet a
    /// frame starts, less the frames before it, else continuing the previous segment.
    fn audio_start(&mut self, stream: &ElementaryStream, frames: &[AdtsFrame], config: &AudioConfig) -> u64 {
        let mut pes = stream.pes.iter().peekable();
        for (i, frame) in frames.iter().enumerate() {
            while pes.peek().is_some_and(|p| p.offset < frame.offset) {
                pes.next();
            }
            if let Some(Pes { pts: Some(pts), offset, .. }) = pes.peek() {
                if *offset == frame.offset {
                    let pts = self.unwrap(*pts);
                    return to_timescale(pts, config.sample_rate).saturating_sub(i as u64 * AAC_SAMPLES_PER_FRAME);
                }
            }
        }
        // No PES starts at a frame boundary: use the first PTS.
        if let Some(pts) = stream.pes.iter().find_map(|p| p.pts) {
            let pts = self.unwrap(pts);
            return to_timescale(pts, config.sample_rate);
        }
        self.next_audio_time
    }

    /// Appends the video fragment and returns its duration in seconds.
    fn write_video(
        &mut self,
        media: &mut Vec<u8>,
        track_id: u32,
        stream: &ElementaryStream,
        units: &[crate::h264::AccessUnit],
        kept: &[crate::h264::Nalu],
    ) -> f64 {
        let data = &stream.data;
        // Each PES packet's timestamps go to the first access unit starting in it.
        let mut times: Vec<Option<(u64, u64)>> = Vec::with_capacity(units.len());
        let mut p = 0usize;
        let mut consumed = usize::MAX;
        for unit in units {
            while p + 1 < stream.pes.len() && stream.pes[p + 1].offset <= unit.offset {
                p += 1;
            }
            let mut t = None;
            if let Some(pes) = stream.pes.get(p) {
                if pes.offset <= unit.offset && consumed != p {
                    if let Some(pts) = pes.pts {
                        let dts = self.unwrap(pes.dts.unwrap_or(pts));
                        let pts = self.unwrap(pts);
                        t = Some((dts, pts.max(dts)));
                        consumed = p;
                    }
                }
            }
            times.push(t);
        }

        // The timestamped units: (index, DTS).
        let timed: Vec<(usize, u64)> = times.iter().enumerate().filter_map(|(i, t)| t.map(|(d, _)| (i, d))).collect();

        // The frame duration: the median DTS delta per unit between consecutive timestamped
        // units (several units can share a PES packet), else the SPS's VUI timing, else the
        // last segment's.
        let mut deltas: Vec<u64> = timed
            .windows(2)
            .filter_map(|w| {
                let ((i, a), (j, b)) = (w[0], w[1]);
                let n = (j - i) as u64;
                (b > a).then(|| (b - a + n / 2) / n)
            })
            .collect();
        let frame_duration = if !deltas.is_empty() {
            median(&mut deltas)
        } else if let Some(d) = self.video_sps.and_then(|s| s.frame_duration) {
            u64::from(d)
        } else {
            self.video_frame_duration
        };
        self.video_frame_duration = frame_duration;

        // Fill in units without timestamps of their own: interpolated between timestamped
        // units, so never past the next one, else extrapolated by the frame duration.
        let mut dts: Vec<u64> = Vec::with_capacity(units.len());
        let mut pts: Vec<u64> = Vec::with_capacity(units.len());
        let mut cto = 0u64;
        let mut next_timed = 0usize;
        for (i, t) in times.iter().enumerate() {
            let (d, p) = match t {
                Some((d, p)) => {
                    next_timed += 1;
                    cto = p - d;
                    (*d, *p)
                }
                None => {
                    let previous = next_timed.checked_sub(1).map(|k| timed[k]);
                    let d = match (previous, timed.get(next_timed)) {
                        (None, None) => {
                            if i == 0 {
                                self.next_video_dts
                            } else {
                                dts[i - 1] + frame_duration
                            }
                        }
                        (None, Some(&(f, fd))) => fd.saturating_sub((f - i) as u64 * frame_duration),
                        (Some((a_i, a)), Some(&(b_i, b))) if b > a => {
                            a + (b - a).saturating_mul((i - a_i) as u64) / (b_i - a_i) as u64
                        }
                        _ => dts[i - 1] + frame_duration,
                    };
                    (d, d + cto)
                }
            };
            dts.push(d);
            pts.push(p);
        }

        let mut samples: Vec<Sample> = Vec::with_capacity(units.len());
        let mut total: u64 = 0;
        for (i, unit) in units.iter().enumerate() {
            let duration = match dts.get(i + 1) {
                Some(&next) if next > dts[i] => next - dts[i],
                _ => frame_duration,
            };
            total += duration;
            let size: usize = kept[unit.first..unit.last].iter().map(|n| 4 + (n.end - n.start)).sum();
            samples.push(Sample {
                duration: duration.min(u64::from(u32::MAX)) as u32,
                size: size as u32,
                flags: if unit.is_idr { SYNC_SAMPLE_FLAGS } else { NON_SYNC_SAMPLE_FLAGS },
                composition_time_offset: (pts[i] - dts[i]).min(i32::MAX as u64) as i32,
            });
        }
        let base = dts[0];
        self.next_video_dts = base + total;
        let sequence_number = self.next_sequence_number();
        fragment(media, sequence_number, track_id, base, &samples, true, |w| {
            for unit in units {
                for nalu in &kept[unit.first..unit.last] {
                    let bytes = nalu.bytes(data);
                    w.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
                    w.extend_from_slice(bytes);
                }
            }
        });
        total as f64 / f64::from(MPEG_TIMESCALE)
    }
}

/// The median of `values` (the upper one of an even count), partially reordering them. An
/// insertion sort: a segment has at most a few hundred frames, and it keeps the module small.
fn median(values: &mut [u64]) -> u64 {
    for i in 1..values.len() {
        let v = values[i];
        let mut j = i;
        while j > 0 && values[j - 1] > v {
            values[j] = values[j - 1];
            j -= 1;
        }
        values[j] = v;
    }
    values.get(values.len() / 2).copied().unwrap_or(0)
}

fn audio_config(frame: &AdtsFrame) -> Result<AudioConfig, Error> {
    let sample_rate = adts_sample_rate(frame.sampling_frequency_index);
    if sample_rate == 0 {
        return Err(Error("Unsupported ADTS sampling frequency"));
    }
    Ok(AudioConfig {
        audio_object_type: frame.audio_object_type,
        sampling_frequency_index: frame.sampling_frequency_index,
        channel_configuration: frame.channel_configuration,
        sample_rate,
        audio_specific_config: audio_specific_config(frame),
    })
}

fn video_config(data: &[u8], nalus: &[crate::h264::Nalu]) -> Option<(VideoConfig, SpsInfo)> {
    let sps = nalus.iter().find(|n| n.kind(data) == NAL_SPS)?.bytes(data);
    let pps = nalus.iter().find(|n| n.kind(data) == NAL_PPS)?.bytes(data);
    let info = parse_sps(sps)?;
    let config = VideoConfig {
        width: info.width,
        height: info.height,
        sps: sps.to_vec(),
        pps: pps.to_vec(),
        profile_idc: info.profile_idc,
        profile_compatibility: info.profile_compatibility,
        level_idc: info.level_idc,
    };
    Some((config, info))
}

/// A 90 kHz time in a `timescale`, rounded.
fn to_timescale(time: u64, timescale: u32) -> u64 {
    ((u128::from(time) * u128::from(timescale) + 45_000) / 90_000) as u64
}

fn push_hex(out: &mut Vec<u8>, b: u8) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(HEX[usize::from(b >> 4)]);
    out.push(HEX[usize::from(b & 0x0f)]);
}

fn push_decimal(out: &mut Vec<u8>, mut n: u32) {
    let mut digits = [0u8; 10];
    let mut len = 0;
    loop {
        digits[len] = b'0' + (n % 10) as u8;
        len += 1;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    for i in (0..len).rev() {
        out.push(digits[i]);
    }
}

const PRIV_TIMESTAMP_OWNER: &[u8] = b"com.apple.streaming.transportStreamTimestamp\0";

/// Skips leading ID3v2 tags, returning the HLS packed audio timestamp (the PRIV frame
/// `com.apple.streaming.transportStreamTimestamp`, a 33-bit 90 kHz PTS) if one has it, and
/// where the data after the tags starts.
fn read_id3_tags(data: &[u8]) -> (Option<u64>, usize) {
    let mut timestamp = None;
    let mut offset = 0;
    while offset + 10 <= data.len() && sub(data, offset, offset + 3) == b"ID3" {
        let version = at(data, offset + 3);
        let flags = at(data, offset + 5);
        let size = synchsafe(data, offset + 6);
        let end = offset.saturating_add(10).saturating_add(size).min(data.len());
        let mut pos = offset + 10;
        if flags & 0x40 != 0 {
            // Extended header.
            let ext = if version >= 4 { synchsafe(data, pos) } else { be_u32(data, pos).saturating_add(4) };
            pos = pos.saturating_add(ext);
        }
        while pos + 10 <= end {
            let id = sub(data, pos, pos + 4);
            if at(data, pos) == 0 {
                break; // padding
            }
            let frame_size = if version >= 4 { synchsafe(data, pos + 4) } else { be_u32(data, pos + 4) };
            let body = sub(data, pos + 10, pos.saturating_add(10).saturating_add(frame_size));
            if id == b"PRIV" && body.len() >= PRIV_TIMESTAMP_OWNER.len() + 8 && body.starts_with(PRIV_TIMESTAMP_OWNER) {
                let t = &body[PRIV_TIMESTAMP_OWNER.len()..PRIV_TIMESTAMP_OWNER.len() + 8];
                let mut v = 0u64;
                for b in t {
                    v = (v << 8) | u64::from(*b);
                }
                timestamp = Some(v & (TIMESTAMP_WRAP - 1));
            }
            pos = pos.saturating_add(10).saturating_add(frame_size);
        }
        offset = offset.saturating_add(10).saturating_add(size).saturating_add(if flags & 0x10 != 0 { 10 } else { 0 });
    }
    (timestamp, offset.min(data.len()))
}

fn synchsafe(data: &[u8], p: usize) -> usize {
    (usize::from(at(data, p) & 0x7f) << 21)
        | (usize::from(at(data, p + 1) & 0x7f) << 14)
        | (usize::from(at(data, p + 2) & 0x7f) << 7)
        | usize::from(at(data, p + 3) & 0x7f)
}

fn be_u32(data: &[u8], p: usize) -> usize {
    (usize::from(at(data, p)) << 24)
        | (usize::from(at(data, p + 1)) << 16)
        | (usize::from(at(data, p + 2)) << 8)
        | usize::from(at(data, p + 3))
}
