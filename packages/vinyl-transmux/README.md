# @amazon/vinyl-transmux

[![Website](https://img.shields.io/badge/website-amazonmusic.github.io%2Fvinyl-blue)](https://amazonmusic.github.io/vinyl)
[![npm](https://img.shields.io/npm/v/@amazon/vinyl-transmux.svg)](https://www.npmjs.com/package/@amazon/vinyl-transmux)
[![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-transmux.svg?label=size)](https://bundlejs.com/?q=@amazon/vinyl-transmux)

Converts MPEG-TS and raw ADTS (HLS packed audio) segments into fragmented MP4
(fMP4) for playback via Media Source Extensions. The transmuxer runs in
WebAssembly, compiled from Rust; the package has no other dependencies.

It also reads what an MSE `video/mp2t` SourceBuffer needs to take MPEG-TS as-is,
where the platform supports it: a segment's initialization data and its time
range.

## Install

```shell
npm install @amazon/vinyl-transmux
```

## Requirements

Transmuxing needs WebAssembly (the 1.0 feature set only, so any engine with
WebAssembly runs it). Without it, `transmux()` rejects. The module (about 64 KB,
20 KB gzipped) is embedded in the package, so there's nothing to host. It's
imported dynamically on the first `transmux()` (or `preloadTransmuxer()`), so a
bundler that splits code puts it in its own chunk, which pages that never
transmux don't load. `getMpegTsInitSegment` and `getMpegTsTimeRange` are plain
JavaScript.

## Usage

```typescript
import { createTransmuxer } from '@amazon/vinyl-transmux'

const transmuxer = createTransmuxer()

// For each segment of a stream (an ArrayBuffer of MPEG-TS or ADTS), in order:
const result = await transmuxer.transmux(segmentData)

// result.initSegment — ftyp + moov, the same ArrayBuffer for every segment
// result.mediaSegment — a moof + mdat per track, video first
// result.duration — the segment's duration in seconds
// result.codecs — e.g. ['avc1.4d401f', 'mp4a.40.2'], video first

// Optionally, when done with the stream:
transmuxer.dispose()
```

The transmuxer is stateful: create one per stream and call `transmux()` for its
segments in order (a seek may skip segments). Muxed MPEG-TS becomes one init
segment declaring every track, for one SourceBuffer whose MIME type lists every
codec (`video/mp4; codecs="avc1.4d401f,mp4a.40.2"`). To output only some of a
stream's tracks, e.g. for a video SourceBuffer when the audio comes from
elsewhere, pass them: `createTransmuxer({ tracks: ['video'] })`.

The first segment with codec configuration fixes the stream's tracks: a track
type that only appears in a later segment is dropped, since the init segment
declaring the tracks has already been handed out.

The WebAssembly module is compiled on the first `transmux()` and shared by every
transmuxer. `preloadTransmuxer()` compiles it ahead of time.

### Timestamps

Media segments are timestamped from the input, so they keep the stream's own
timeline across seeks and discontinuities:

- Video decode times, durations and composition offsets come from each access
  unit's PES PTS and DTS (90 kHz). Access units sharing a PES packet are spaced
  by the stream's frame duration.
- Audio in MPEG-TS starts at its PES PTS, in a sample-rate timescale.
- Raw ADTS starts at its ID3 `com.apple.streaming.transportStreamTimestamp` when
  it has one, else where the previous segment ended (0 for the first).
- 33-bit PTS rollover is unwrapped, so time keeps increasing.

### Appending MPEG-TS as-is

```typescript
import {
    getMpegTsInitSegment,
    getMpegTsTimeRange,
} from '@amazon/vinyl-transmux'

// The segment's first PAT and PMT packets, a valid transport stream on their own.
const init = getMpegTsInitSegment(segmentData)
// { start, end } in seconds of the segment's PES timestamps.
const range = getMpegTsTimeRange(segmentData)
```

## Supported formats

| Input                    | Output                          |
| ------------------------ | ------------------------------- |
| ADTS AAC (packed audio)  | fMP4 audio (`mp4a`)             |
| MPEG-TS with AAC         | fMP4 audio (`mp4a`)             |
| MPEG-TS with H.264       | fMP4 video (`avc1`)             |
| MPEG-TS with H.264 + AAC | fMP4 video + audio (two tracks) |

Leading ID3v2 tags are skipped. The H.264 SPS parser handles Baseline, Main and
High profiles (chroma format, scaling matrices), emulation prevention and frame
cropping. Encrypted segments must be decrypted first.

## Building the WebAssembly

The Rust sources are in [`rust/`](./rust). The compiled module is committed, as
`src/wasm/transmuxWasmBinary.ts`, so building, testing and linting the package
don't need Rust. After changing the Rust sources:

```shell
rustup target add wasm32v1-none   # once
npm run wasm:build                # builds rust/ and regenerates the module
npm run test:rust                 # the Rust unit tests
```

`wasm32v1-none` restricts the module to WebAssembly 1.0, for older browsers and
TVs.

## License

Apache-2.0
