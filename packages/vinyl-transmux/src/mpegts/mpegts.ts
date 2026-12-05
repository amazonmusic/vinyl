/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MPEG transport stream inspection for appending MPEG-TS to an MSE
 * `video/mp2t` SourceBuffer as-is: its initialization data and its time range.
 * These read packet and PES headers only; transmuxing is in WebAssembly (see
 * `createTransmuxer`).
 *
 * @module
 */

export const TS_PACKET_SIZE = 188
export const TS_SYNC_BYTE = 0x47

/** PMT stream types. */
export const STREAM_TYPE_AAC = 0x0f
export const STREAM_TYPE_H264 = 0x1b
export const STREAM_TYPE_H265 = 0x24
export const STREAM_TYPE_ID3 = 0x15

/** A presentation time range, in seconds. */
export interface MpegTsTimeRange {
    readonly start: number
    readonly end: number
}

const MPEG_TIMESCALE = 90000
const TIMESTAMP_WRAP = 2 ** 33

/** PMT stream types of video elementary streams. */
const VIDEO_STREAM_TYPES: ReadonlySet<number> = new Set([
    0x01, 0x02, 0x10, 0x1b, 0x24,
])

/** PMT stream types of audio elementary streams. */
const AUDIO_STREAM_TYPES: ReadonlySet<number> = new Set([
    0x03, 0x04, 0x0f, 0x11, 0x81, 0x87,
])

/** Where the first packet starts: a sync byte with another one packet later. */
function findSync(data: Uint8Array): number {
    const limit = Math.min(data.length, TS_PACKET_SIZE * 2)
    for (let i = 0; i < limit; i++) {
        if (
            data[i] === TS_SYNC_BYTE &&
            (i + TS_PACKET_SIZE >= data.length ||
                data[i + TS_PACKET_SIZE] === TS_SYNC_BYTE)
        )
            return i
    }
    return -1
}

function packetPid(data: Uint8Array, i: number): number {
    return ((data[i + 1] & 0x1f) << 8) | data[i + 2]
}

function isUnitStart(data: Uint8Array, i: number): boolean {
    return (data[i + 1] & 0x40) !== 0
}

/** The payload start of the packet at `i`, or -1 if it has no payload. */
function payloadStart(data: Uint8Array, i: number): number {
    const afc = (data[i + 3] >> 4) & 0x03
    if ((afc & 0x01) === 0) return -1
    const start = afc === 3 ? i + 5 + data[i + 4] : i + 4
    return start < i + TS_PACKET_SIZE ? start : -1
}

/** Visits each packet with a payload: (offset, pid, payload start). */
function forEachPacket(
    data: Uint8Array,
    visit: (offset: number, pid: number, payload: number) => boolean | void
): void {
    const first = findSync(data)
    if (first < 0) return
    for (let i = first; i + TS_PACKET_SIZE <= data.length;) {
        if (data[i] !== TS_SYNC_BYTE) {
            i++
            continue
        }
        const payload = payloadStart(data, i)
        if (payload >= 0 && visit(i, packetPid(data, i), payload) === true)
            return
        i += TS_PACKET_SIZE
    }
}

/** The PMT PID of the PAT section at `p` (its first program), or -1. */
function parsePat(data: Uint8Array, p: number, end: number): number {
    const s = p + 1 + data[p]
    if (data[s] !== 0x00) return -1
    const length = ((data[s + 1] & 0x0f) << 8) | data[s + 2]
    // Programs from the first: a CRC after them is never read as one.
    const sectionEnd = Math.min(s + 3 + length, end)
    for (let pos = s + 8; pos + 4 <= sectionEnd; pos += 4) {
        const program = (data[pos] << 8) | data[pos + 1]
        if (program !== 0) return ((data[pos + 2] & 0x1f) << 8) | data[pos + 3]
    }
    return -1
}

/** The elementary streams of the PMT section at `p`, by PID: stream type. */
function parsePmt(
    data: Uint8Array,
    p: number,
    end: number
): Map<number, number> {
    const streams = new Map<number, number>()
    const s = p + 1 + data[p]
    if (data[s] !== 0x02) return streams
    const length = ((data[s + 1] & 0x0f) << 8) | data[s + 2]
    const sectionEnd = Math.min(s + 3 + length - 4, end)
    const programInfoLength = ((data[s + 10] & 0x0f) << 8) | data[s + 11]
    for (let pos = s + 12 + programInfoLength; pos + 5 <= sectionEnd;) {
        const pid = ((data[pos + 1] & 0x1f) << 8) | data[pos + 2]
        streams.set(pid, data[pos])
        pos += 5 + (((data[pos + 3] & 0x0f) << 8) | data[pos + 4])
    }
    return streams
}

interface ProgramInfo {
    /** The offsets of the PAT and PMT packets. */
    readonly patPacket: number
    readonly pmtPacket: number
    /** The elementary streams, by PID: stream type. */
    readonly streams: Map<number, number>
}

/** Finds the segment's first PAT and the PMT it points to. */
function findProgram(data: Uint8Array): ProgramInfo | null {
    let patPacket = -1
    let pmtPid = -1
    forEachPacket(data, (offset, pid, payload) => {
        if (pid !== 0 || !isUnitStart(data, offset)) return
        pmtPid = parsePat(data, payload, offset + TS_PACKET_SIZE)
        if (pmtPid < 0) return
        patPacket = offset
        return true
    })
    if (patPacket < 0) return null
    let result: ProgramInfo | null = null
    forEachPacket(data, (offset, pid, payload) => {
        if (pid !== pmtPid || !isUnitStart(data, offset)) return
        const streams = parsePmt(data, payload, offset + TS_PACKET_SIZE)
        if (streams.size === 0) return
        result = { patPacket, pmtPacket: offset, streams }
        return true
    })
    return result
}

/**
 * Returns a segment's initialization data for an MSE `video/mp2t`
 * SourceBuffer: its first PAT and PMT packets, a valid transport stream on
 * their own. Null if the segment has none.
 */
export function getMpegTsInitSegment(data: ArrayBuffer): ArrayBuffer | null {
    const bytes = new Uint8Array(data)
    const program = findProgram(bytes)
    if (!program) return null
    const init = new Uint8Array(TS_PACKET_SIZE * 2)
    init.set(
        bytes.subarray(program.patPacket, program.patPacket + TS_PACKET_SIZE),
        0
    )
    init.set(
        bytes.subarray(program.pmtPacket, program.pmtPacket + TS_PACKET_SIZE),
        TS_PACKET_SIZE
    )
    return init.buffer
}

/** A 33-bit PES timestamp at `p`. */
function readTimestamp(data: Uint8Array, p: number): number {
    return (
        ((data[p] & 0x0e) >> 1) * 2 ** 30 +
        (data[p + 1] << 22) +
        ((data[p + 2] & 0xfe) << 14) +
        (data[p + 3] << 7) +
        (data[p + 4] >> 1)
    )
}

/** The PTS of the PES header at `p`, or -1 without one. */
function readPesPts(data: Uint8Array, p: number, end: number): number {
    if (p + 14 > end) return -1
    if (data[p] !== 0 || data[p + 1] !== 0 || data[p + 2] !== 1) return -1
    if ((data[p + 7] & 0x80) === 0) return -1
    return readTimestamp(data, p + 9)
}

/** `timestamp` unwrapped to be nearest `reference`. */
function unwrap(timestamp: number, reference: number): number {
    let value = timestamp
    while (value - reference > TIMESTAMP_WRAP / 2) value -= TIMESTAMP_WRAP
    while (reference - value > TIMESTAMP_WRAP / 2) value += TIMESTAMP_WRAP
    return value
}

/** Median of the positive deltas between consecutive timestamps, or 0. */
function medianDelta(timestamps: number[]): number {
    const deltas: number[] = []
    for (let i = 1; i < timestamps.length; i++) {
        const delta = timestamps[i] - timestamps[i - 1]
        if (delta > 0) deltas.push(delta)
    }
    if (deltas.length === 0) return 0
    deltas.sort((a, b) => a - b)
    return deltas[deltas.length >> 1]
}

/**
 * Returns the presentation time range of a segment, in seconds of its PES
 * timestamps (the 90 kHz clock): from its video's earliest PTS (its audio's,
 * without video) to its latest PTS plus that stream's typical frame duration.
 * Timestamps that wrap within the segment (at 2^33) are unwrapped. Reads
 * packet and PES headers only. Null if the segment has no timestamps.
 */
export function getMpegTsTimeRange(data: ArrayBuffer): MpegTsTimeRange | null {
    const bytes = new Uint8Array(data)
    const program = findProgram(bytes)
    if (!program) return null
    const video: number[] = []
    const audio: number[] = []
    let reference = -1
    forEachPacket(bytes, (offset, pid, payload) => {
        if (!isUnitStart(bytes, offset)) return
        const streamType = program.streams.get(pid)
        if (streamType === undefined) return
        const isVideo = VIDEO_STREAM_TYPES.has(streamType)
        if (!isVideo && !AUDIO_STREAM_TYPES.has(streamType)) return
        let pts = readPesPts(bytes, payload, offset + TS_PACKET_SIZE)
        if (pts < 0) return
        pts = reference < 0 ? pts : unwrap(pts, reference)
        reference = pts
        ;(isVideo ? video : audio).push(pts)
    })
    const timestamps = video.length > 0 ? video : audio
    if (timestamps.length === 0) return null
    let start = Infinity
    let end = -Infinity
    for (const pts of timestamps) {
        if (pts < start) start = pts
        if (pts > end) end = pts
    }
    // Presentation order differs from decode order with B-frames; the deltas
    // between sorted timestamps are frame durations.
    const sorted = timestamps.slice().sort((a, b) => a - b)
    end += medianDelta(sorted)
    return { start: start / MPEG_TIMESCALE, end: end / MPEG_TIMESCALE }
}

/**
 * How many bytes of each video PES payload are searched for its first slice:
 * past the access unit delimiter, parameter sets and SEI that precede it.
 */
const RANDOM_ACCESS_SEARCH_BYTES = 4096

/**
 * Whether a NAL unit, by the first byte of its header, is a slice that starts
 * a random access point (H.264 IDR, H.265 IRAP), another slice (false), or not
 * a slice (null).
 */
function sliceRandomAccess(header: number, hevc: boolean): boolean | null {
    if (hevc) {
        const type = (header >> 1) & 0x3f
        return type <= 31 ? type >= 16 && type <= 23 : null
    }
    const type = header & 0x1f
    return type === 1 || type === 5 ? type === 5 : null
}

/**
 * Returns where media before the segment's random access points can be
 * removed, in seconds of its PES timestamps (as {@link getMpegTsTimeRange}),
 * ascending. Each is the earliest presentation time of a group of video
 * access units in decode order from one starting with an H.264 IDR or H.265
 * IRAP slice to the next: removing media presented before it removes nothing
 * the group (frames presented before its random access point, like B-frames,
 * included) decodes from, so playback from it is unaffected. A segment without
 * video (every audio frame is a random access point) returns the start of its
 * time range, and one without video access units none. Null if the segment has
 * no timestamps, its video isn't H.264 or H.265, or it doesn't start with a
 * random access point (its first frames belong to the previous segment's
 * group).
 */
export function getMpegTsRandomAccessTimes(
    data: ArrayBuffer
): readonly number[] | null {
    const bytes = new Uint8Array(data)
    const program = findProgram(bytes)
    if (!program) return null
    let videoPid = -1
    let hevc = false
    for (const [pid, type] of program.streams) {
        if (!VIDEO_STREAM_TYPES.has(type)) continue
        if (type !== STREAM_TYPE_H264 && type !== STREAM_TYPE_H265) return null
        videoPid = pid
        hevc = type === STREAM_TYPE_H265
        break
    }
    if (videoPid < 0) {
        const range = getMpegTsTimeRange(data)
        return range && [range.start]
    }
    // The video access units in decode order: their PTS, and whether they
    // start with a random access slice.
    const units: { readonly pts: number; random: boolean }[] = []
    let reference = -1
    // The current PES's payload so far, until its first slice.
    let payload: number[] = []
    let scanned = 0
    let decided = true
    const search = () => {
        // A start code (the zero_byte of a 4-byte one is before it), then the
        // NAL header.
        for (; scanned + 3 < payload.length; scanned++) {
            const i = scanned
            if (
                payload[i] !== 0 ||
                payload[i + 1] !== 0 ||
                payload[i + 2] !== 1
            )
                continue
            const random = sliceRandomAccess(payload[i + 3], hevc)
            if (random === null) continue
            units[units.length - 1].random = random
            decided = true
            return
        }
        if (payload.length >= RANDOM_ACCESS_SEARCH_BYTES) decided = true
    }
    forEachPacket(bytes, (offset, pid, start) => {
        const end = offset + TS_PACKET_SIZE
        const unitStart = isUnitStart(bytes, offset)
        if (pid !== videoPid) {
            // Every stream's timestamps unwrap together, as in
            // getMpegTsTimeRange.
            const type = program.streams.get(pid)
            if (
                unitStart &&
                type !== undefined &&
                AUDIO_STREAM_TYPES.has(type)
            ) {
                const audioPts = readPesPts(bytes, start, end)
                if (audioPts >= 0)
                    reference =
                        reference < 0 ? audioPts : unwrap(audioPts, reference)
            }
            return
        }
        let p = start
        if (unitStart) {
            const headerPts = readPesPts(bytes, start, end)
            if (headerPts < 0) {
                decided = true
                return
            }
            const pts = reference < 0 ? headerPts : unwrap(headerPts, reference)
            reference = pts
            units.push({ pts, random: false })
            // The PES header: 9 bytes, then its optional fields.
            p = start + 9 + bytes[start + 8]
            payload = []
            scanned = 0
            decided = false
        }
        if (decided) return
        for (; p < end; p++) payload.push(bytes[p])
        search()
    })
    if (units.length > 0 && !units[0].random) return null
    const times: number[] = []
    for (const unit of units) {
        if (unit.random) times.push(unit.pts)
        else times[times.length - 1] = Math.min(times.at(-1)!, unit.pts)
    }
    return times.map((t) => t / MPEG_TIMESCALE).sort((a, b) => a - b)
}
