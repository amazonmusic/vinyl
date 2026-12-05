//! ADTS (Audio Data Transport Stream) AAC frame parsing.

use alloc::vec::Vec;

use crate::bytes::at;

/// One ADTS frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AdtsFrame {
    /// Offset of the frame within the source buffer.
    pub offset: usize,
    /// Total frame size including the header.
    pub frame_length: usize,
    /// 7, or 9 with a CRC.
    pub header_size: usize,
    /// AAC audio object type (1 = Main, 2 = LC, ...).
    pub audio_object_type: u8,
    /// Sampling frequency index (0-12).
    pub sampling_frequency_index: u8,
    /// Channel configuration (1 = mono, 2 = stereo, ...).
    pub channel_configuration: u8,
}

impl AdtsFrame {
    /// The raw AAC data, without the ADTS header.
    #[inline]
    pub fn payload<'a>(&self, data: &'a [u8]) -> &'a [u8] {
        crate::bytes::sub(data, self.offset + self.header_size, self.offset + self.frame_length)
    }
}

const ADTS_SAMPLING_RATES: [u32; 13] =
    [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/// The sample rate of a sampling frequency index, or 0 for an unknown one.
pub fn adts_sample_rate(index: u8) -> u32 {
    match ADTS_SAMPLING_RATES.get(usize::from(index)) {
        Some(r) => *r,
        None => 0,
    }
}

/// Whether an ADTS sync word starts at `i`.
#[inline]
pub fn is_adts_sync(data: &[u8], i: usize) -> bool {
    at(data, i) == 0xff && at(data, i + 1) & 0xf6 == 0xf0
}

/// Finds the ADTS frames in `data`, skipping bytes before a sync word and stopping at a
/// truncated frame.
pub fn parse_adts_frames(data: &[u8]) -> Vec<AdtsFrame> {
    let mut frames = Vec::with_capacity(data.len() / 256 + 1);
    let mut offset = 0;
    while offset + 7 <= data.len() {
        if !is_adts_sync(data, offset) {
            offset += 1;
            continue;
        }
        let b2 = at(data, offset + 2);
        let b3 = at(data, offset + 3);
        let has_crc = at(data, offset + 1) & 0x01 == 0;
        let header_size = if has_crc { 9 } else { 7 };
        let frame_length = (usize::from(b3 & 0x03) << 11)
            | (usize::from(at(data, offset + 4)) << 3)
            | usize::from(at(data, offset + 5) >> 5);
        if frame_length < header_size {
            // A false sync word.
            offset += 1;
            continue;
        }
        if offset + frame_length > data.len() {
            break;
        }
        frames.push(AdtsFrame {
            offset,
            frame_length,
            header_size,
            audio_object_type: ((b2 >> 6) & 0x03) + 1,
            sampling_frequency_index: (b2 >> 2) & 0x0f,
            channel_configuration: ((b2 & 0x01) << 2) | ((b3 >> 6) & 0x03),
        });
        offset += frame_length;
    }
    frames
}

/// The 2-byte AudioSpecificConfig of a frame (ISO 14496-3).
pub fn audio_specific_config(frame: &AdtsFrame) -> [u8; 2] {
    [
        (frame.audio_object_type << 3) | ((frame.sampling_frequency_index & 0x0e) >> 1),
        ((frame.sampling_frequency_index & 0x01) << 7) | (frame.channel_configuration << 3),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_false_sync_and_stops_at_truncation() {
        let mut data = alloc::vec![0xff, 0xf1, 0, 0, 0, 0, 0, 0];
        data.extend_from_slice(&[0xff, 0xf1, 0x50, 0x80, 0x01, 0x00, 0xfc, 0xab]);
        let frames = parse_adts_frames(&data);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].offset, 8);
        assert_eq!(frames[0].frame_length, 8);
        assert_eq!(frames[0].audio_object_type, 2);
        assert_eq!(frames[0].sampling_frequency_index, 4);
        assert_eq!(frames[0].channel_configuration, 2);
        assert_eq!(audio_specific_config(&frames[0]), [0x12, 0x10]);
        // Truncated.
        assert!(parse_adts_frames(&data[8..14]).is_empty());
    }
}
