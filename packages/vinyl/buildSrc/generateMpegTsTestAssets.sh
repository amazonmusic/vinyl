#!/usr/bin/env bash
#
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Generates the small muxed MPEG-TS HLS streams the integ tests serve locally
# (test/jasmine/resources/hls-mpegts, copied to dist/test). They are committed;
# rerun this (needs ffmpeg with libx264 and libmp3lame) only to change them.
# Segments are .m2ts: tooling (tsc, oxlint, prettier) takes .ts for TypeScript.
#
#   muxed/                 Two muxed H.264 + AAC variants (ABR), plus an
#                          audio-only variant that must be left out.
#   muxed_discontinuity/   Content, a discontinuity to an "ad" with another
#                          resolution, H.264 profile, AAC sample rate and
#                          channel count, and timestamps, then content again.
#   muxed_mp3/             H.264 muxed with MP3 audio (not carried: video only).
#   muxed_pts_rollover/    Timestamps that wrap past 2^33 mid-stream.
#   muxed_long/            30 s of one muxed variant, for changes mid-playback.

set -euo pipefail

cd "$(dirname "$0")/.."
out=test/jasmine/resources/hls-mpegts
mkdir -p "$out"

# Video: a test pattern at 15 fps with a keyframe every 2 s (one per segment).
# Audio: a tone. Each segment is 2 s.
encode() {
    local dir=$1 name=$2 duration=$3 size=$4 profile=$5 rate=$6 channels=$7 \
        acodec=$8 offset=$9 tone=${10}
    mkdir -p "$out/$dir"
    ffmpeg -hide_banner -loglevel error -y \
        -f lavfi -i "testsrc2=size=$size:rate=15:duration=$duration" \
        -f lavfi -i "sine=frequency=$tone:sample_rate=$rate:duration=$duration" \
        -c:v libx264 -profile:v "$profile" -level 3.0 -pix_fmt yuv420p \
        -preset veryfast -b:v 40k -maxrate 60k -bufsize 60k -g 30 -keyint_min 30 -sc_threshold 0 \
        -c:a "$acodec" -b:a 32k -ac "$channels" -ar "$rate" \
        -output_ts_offset "$offset" \
        -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type mpegts \
        -hls_flags independent_segments \
        -hls_segment_filename "$out/$dir/${name}_%02d.m2ts" \
        "$out/$dir/$name.m3u8"
}

encode muxed v180 12 320x180 main 44100 2 aac 0 440
encode muxed v360 12 640x360 main 44100 2 aac 0 440
mkdir -p "$out/muxed"
ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=12" \
    -c:a aac -b:a 48k -ac 2 \
    -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type mpegts \
    -hls_segment_filename "$out/muxed/a_%02d.m2ts" "$out/muxed/a.m3u8"

# The discontinuity stream: content (0-6 s), an ad (4 s, unrelated
# timestamps), then content resuming its timestamps (6-12 s).
encode muxed_discontinuity c1 6 320x180 main 44100 2 aac 0 440
encode muxed_discontinuity ad 4 256x144 baseline 48000 1 aac 5000 880
encode muxed_discontinuity c2 6 320x180 main 44100 2 aac 6 440

encode muxed_mp3 v 12 320x180 main 44100 2 libmp3lame 0 440

# 2^33 / 90 kHz = 95443.7175 s: the timestamps wrap 3.7 s in.
encode muxed_pts_rollover v 12 320x180 main 44100 2 aac 95440 440

encode muxed_long v 30 320x180 main 44100 2 aac 0 440

# Joins the discontinuity stream's three parts into one playlist.
{
    echo '#EXTM3U'
    echo '#EXT-X-VERSION:3'
    echo '#EXT-X-TARGETDURATION:2'
    echo '#EXT-X-PLAYLIST-TYPE:VOD'
    echo '#EXT-X-INDEPENDENT-SEGMENTS'
    first=1
    for part in c1 ad c2; do
        [ $first = 1 ] || echo '#EXT-X-DISCONTINUITY'
        first=0
        grep -E '^#EXTINF|\.m2ts$' "$out/muxed_discontinuity/$part.m3u8"
    done
    echo '#EXT-X-ENDLIST'
} > "$out/muxed_discontinuity/v.m3u8"

# The main playlists. CODECS are what the transmuxer reads from the
# segments (see the printed codecs below), video first.
codecs() {
    node --input-type=module -e "
        import { createTransmuxer } from '@amazon/vinyl-transmux'
        import { readFileSync } from 'node:fs'
        const bytes = readFileSync(process.argv[1])
        const t = createTransmuxer()
        const { codecs } = await t.transmux(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
        console.log(codecs.join(','))
    " "$1"
}

c180=$(codecs "$out/muxed/v180_00.m2ts")
c360=$(codecs "$out/muxed/v360_00.m2ts")
cat > "$out/muxed/main.m3u8" <<EOF
#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=250000,CODECS="$c180",RESOLUTION=320x180,FRAME-RATE=15.000
v180.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="$c360",RESOLUTION=640x360,FRAME-RATE=15.000
v360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=60000,CODECS="mp4a.40.2"
a.m3u8
EOF

cdisc=$(codecs "$out/muxed_discontinuity/c1_00.m2ts")
cat > "$out/muxed_discontinuity/main.m3u8" <<EOF
#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=250000,CODECS="$cdisc",RESOLUTION=320x180,FRAME-RATE=15.000
v.m3u8
EOF

# The transmuxer doesn't carry MP3, so it reports the video only.
cmp3="$(codecs "$out/muxed_mp3/v_00.m2ts"),mp4a.40.34"
cat > "$out/muxed_mp3/main.m3u8" <<EOF
#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=250000,CODECS="$cmp3",RESOLUTION=320x180,FRAME-RATE=15.000
v.m3u8
EOF

croll=$(codecs "$out/muxed_pts_rollover/v_00.m2ts")
cat > "$out/muxed_pts_rollover/main.m3u8" <<EOF
#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=250000,CODECS="$croll",RESOLUTION=320x180,FRAME-RATE=15.000
v.m3u8
EOF

clong=$(codecs "$out/muxed_long/v_00.m2ts")
cat > "$out/muxed_long/main.m3u8" <<EOF
#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=250000,CODECS="$clong",RESOLUTION=320x180,FRAME-RATE=15.000
v.m3u8
EOF

echo "muxed: $c180 / $c360; discontinuity: $cdisc; mp3: $cmp3; rollover: $croll"
du -sh "$out"
