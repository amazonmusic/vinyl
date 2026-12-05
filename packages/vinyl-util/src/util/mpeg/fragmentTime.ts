/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reads media timestamps from ISO-BMFF (fragmented MP4) segments.
 * @module
 */

/**
 * A presentation time range in a track's media timeline, in seconds.
 *
 * Sample presentation times are their decode times plus their composition
 * time offsets, less the edit list's media time, as MSE reports buffered
 * ranges.
 */
export interface MediaTimeRange {
    /**
     * The earliest presentation time of the samples.
     */
    readonly start: number

    /**
     * The latest presentation end time (presentation time plus duration) of
     * the samples.
     */
    readonly end: number
}

/**
 * Timing defaults from an initialization segment.
 */
export interface Mp4InitTiming {
    /**
     * The track's media timescale (`mdhd`), in units per second.
     */
    readonly timescale: number

    /**
     * The default sample duration (`trex`), used when a fragment declares none.
     */
    readonly defaultSampleDuration: number

    /**
     * The default sample flags (`trex`), used when a fragment declares none:
     * whether a sample is a sync sample. 0 (every sample a sync sample)
     * without a `trex`.
     */
    readonly defaultSampleFlags?: number

    /**
     * The media time the presentation starts at, in timescale units: the
     * `media_time` of the first non-empty edit list (`elst`) entry, or 0
     * without one. Encoders use it to shift out the composition delay of
     * B-frames, so the first frame presents at 0. Matches how Chromium and
     * WebKit apply a single-entry edit list; empty edits (presentation delays)
     * and media rates aren't applied.
     */
    readonly editMediaTime: number

    /**
     * The timing of each track, by `track_ID`, when the init segment declares
     * several (e.g. muxed audio and video). The fields above are the first
     * track's.
     */
    readonly tracks?: ReadonlyMap<number, Mp4TrackTiming>
}

/**
 * One track's timing defaults (see {@link Mp4InitTiming}).
 */
export type Mp4TrackTiming = Omit<Mp4InitTiming, 'tracks'>

const CONTAINERS = new Set([
    'moov',
    'trak',
    'edts',
    'mdia',
    'mvex',
    'moof',
    'traf',
])

interface Box {
    readonly type: string
    /** Offset of the box payload (after the header). */
    readonly start: number
    /** Offset after the box. */
    readonly end: number
}

function readType(view: DataView, offset: number): string {
    return String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3)
    )
}

/**
 * Reads a 64-bit unsigned integer as a number, without BigInt (unavailable on
 * some legacy platforms). Exact below 2^53.
 */
function readUint64(view: DataView, offset: number): number {
    return view.getUint32(offset) * 0x100000000 + view.getUint32(offset + 4)
}

/**
 * Reads a 64-bit signed integer as a number, without BigInt. Exact within
 * ±2^53.
 */
function readInt64(view: DataView, offset: number): number {
    return view.getInt32(offset) * 0x100000000 + view.getUint32(offset + 4)
}

/**
 * Lists the child boxes in `[start, end)`.
 */
function children(view: DataView, start: number, end: number): Box[] {
    const out: Box[] = []
    let p = start
    while (p + 8 <= end) {
        let size = view.getUint32(p)
        const type = readType(view, p + 4)
        let header = 8
        if (size === 1) {
            size = readUint64(view, p + 8)
            header = 16
        } else if (size === 0) {
            size = end - p
        }
        if (size < header || p + size > end) break
        out.push({ type, start: p + header, end: p + size })
        p += size
    }
    return out
}

/**
 * Finds the first box at the given path, e.g. `['moov', 'trak', 'mdia']`.
 */
function find(
    view: DataView,
    path: readonly string[],
    start = 0,
    end = view.byteLength
): Box | null {
    const [type, ...rest] = path
    for (const box of children(view, start, end)) {
        if (box.type !== type) continue
        if (!rest.length) return box
        if (CONTAINERS.has(type)) {
            const found = find(view, rest, box.start, box.end)
            if (found) return found
        }
    }
    return null
}

/**
 * Returns the `media_time` of the first non-empty entry of an edit list
 * (`elst`), or 0 if it has none.
 */
function readEditMediaTime(view: DataView, elst: Box): number {
    const version = view.getUint8(elst.start)
    if (version > 1) return 0 // Unknown layout.
    const entryCount = view.getUint32(elst.start + 4)
    const entrySize = version === 1 ? 20 : 12
    let p = elst.start + 8
    for (let i = 0; i < entryCount && p + entrySize <= elst.end; i++) {
        // segment_duration, then media_time; -1 marks an empty edit.
        const mediaTime =
            version === 1 ? readInt64(view, p + 8) : view.getInt32(p + 4)
        if (mediaTime >= 0) return mediaTime
        p += entrySize
    }
    return 0
}

/**
 * Returns the track_ID of a track (`tkhd`), or null without one.
 */
function readTrackId(view: DataView, trak: Box): number | null {
    const tkhd = find(view, ['tkhd'], trak.start, trak.end)
    if (!tkhd) return null
    // version/flags, then creation and modification times.
    const version = view.getUint8(tkhd.start)
    return view.getUint32(tkhd.start + 4 + (version === 1 ? 16 : 8))
}

/**
 * Returns the track extends box (`trex`) for a track, or the first one if
 * none matches or the track ID is unknown.
 */
function findTrex(view: DataView, trackId: number | null): Box | null {
    const mvex = find(view, ['moov', 'mvex'])
    if (!mvex) return null
    let first: Box | null = null
    for (const box of children(view, mvex.start, mvex.end)) {
        if (box.type !== 'trex') continue
        // version/flags, then track_ID.
        if (trackId === null || view.getUint32(box.start + 4) === trackId) {
            return box
        }
        if (!first) first = box
    }
    return first
}

/**
 * Reads the timescale, default sample duration, and edit list media time of a
 * track, or null without a timescale.
 */
function readTrackTiming(view: DataView, trak: Box): Mp4TrackTiming | null {
    const mdhd = find(view, ['mdia', 'mdhd'], trak.start, trak.end)
    if (!mdhd) return null
    const version = view.getUint8(mdhd.start)
    // version/flags, then creation and modification times.
    const timescale = view.getUint32(mdhd.start + 4 + (version === 1 ? 16 : 8))
    if (!timescale) return null
    const trex = findTrex(view, readTrackId(view, trak))
    // version/flags, track_ID, default_sample_description_index
    const defaultSampleDuration = trex ? view.getUint32(trex.start + 12) : 0
    // ...default_sample_duration, default_sample_size
    const defaultSampleFlags = trex ? view.getUint32(trex.start + 20) : 0
    const elst = find(view, ['edts', 'elst'], trak.start, trak.end)
    const editMediaTime = elst ? readEditMediaTime(view, elst) : 0
    return {
        timescale,
        defaultSampleDuration,
        defaultSampleFlags,
        editMediaTime,
    }
}

/**
 * Reads the timescale, default sample duration, and edit list media time of
 * the first track in an initialization segment, and of every track by
 * `track_ID` when there are several. Returns null if it isn't an ISO-BMFF init
 * segment.
 */
export function getMp4InitTiming(init: ArrayBuffer): Mp4InitTiming | null {
    try {
        const view = new DataView(init)
        const moov = find(view, ['moov'])
        if (!moov) return null
        let first: Mp4TrackTiming | null = null
        const tracks = new Map<number, Mp4TrackTiming>()
        for (const trak of children(view, moov.start, moov.end)) {
            if (trak.type !== 'trak') continue
            const timing = readTrackTiming(view, trak)
            // Read every field from the same (first) track.
            if (!first) {
                if (!timing) return null
                first = timing
            }
            const trackId = readTrackId(view, trak)
            if (timing && trackId !== null) tracks.set(trackId, timing)
        }
        if (!first) return null
        return tracks.size > 1 ? { ...first, tracks } : first
    } catch {
        return null
    }
}

/**
 * Returns the media presentation time range covered by the fragments (`moof`)
 * in a media segment, in seconds. Returns null if the data has no fragments or
 * can't be read (e.g. WebM).
 *
 * Each track fragment is timed with its track's timing ({@link
 * Mp4InitTiming.tracks}, by `tfhd` track_ID). With several tracks (muxed audio
 * and video), the range is the first track's (video, for muxed MPEG-TS
 * transmuxed to fMP4): one clock, so consecutive segments' ranges continue
 * each other, which the other tracks' frame boundaries don't. A segment without
 * the first track uses the first track fragment it has.
 */
export function getFragmentTimeRange(
    segment: ArrayBuffer,
    timing: Mp4InitTiming
): MediaTimeRange | null {
    try {
        const view = new DataView(segment)
        const ranges = new Map<number, [number, number]>()
        for (const moof of children(view, 0, view.byteLength)) {
            if (moof.type !== 'moof') continue
            for (const traf of children(view, moof.start, moof.end)) {
                if (traf.type !== 'traf') continue
                const trackId = readFragmentTrackId(view, traf)
                const trackTiming =
                    (trackId !== null && timing.tracks?.get(trackId)) || timing
                const range = readTrackFragment(view, traf, trackTiming)
                if (!range) continue
                const { editMediaTime, timescale } = trackTiming
                const start = (range[0] - editMediaTime) / timescale
                const end = (range[1] - editMediaTime) / timescale
                // Without per-track timing, every fragment is the one track.
                const key = timing.tracks ? (trackId ?? 0) : 0
                const prior = ranges.get(key)
                ranges.set(
                    key,
                    prior
                        ? [Math.min(prior[0], start), Math.max(prior[1], end)]
                        : [start, end]
                )
            }
        }
        if (ranges.size === 0) return null
        const firstTrackId = timing.tracks?.keys().next().value ?? 0
        const [start, end] =
            ranges.get(firstTrackId) ?? ranges.values().next().value!
        return { start, end }
    } catch {
        return null
    }
}

/**
 * Returns a track fragment's track_ID (`tfhd`), or null without one.
 */
function readFragmentTrackId(view: DataView, traf: Box): number | null {
    const tfhd = find(view, ['tfhd'], traf.start, traf.end)
    // version/flags, then track_ID.
    return tfhd ? view.getUint32(tfhd.start + 4) : null
}

/**
 * A track fragment's decode time (`tfdt`), sample defaults (`tfhd`, else the
 * track's), and runs (`trun`), or null without a decode time.
 */
function readTrackFragmentHeader(
    view: DataView,
    traf: Box,
    timing: Mp4TrackTiming
): {
    readonly baseDecodeTime: number
    readonly defaultDuration: number
    readonly defaultFlags: number
    readonly truns: readonly Box[]
} | null {
    let baseDecodeTime: number | null = null
    let defaultDuration = timing.defaultSampleDuration
    let defaultFlags = timing.defaultSampleFlags ?? 0
    const truns: Box[] = []
    for (const box of children(view, traf.start, traf.end)) {
        const versionAndFlags = view.getUint32(box.start)
        const version = versionAndFlags >>> 24
        const flags = versionAndFlags & 0xffffff
        if (box.type === 'tfdt') {
            baseDecodeTime =
                version === 1
                    ? readUint64(view, box.start + 4)
                    : view.getUint32(box.start + 4)
        } else if (box.type === 'tfhd') {
            let p = box.start + 8 // version/flags, track_ID
            if (flags & 0x01) p += 8 // base_data_offset
            if (flags & 0x02) p += 4 // sample_description_index
            if (flags & 0x08) {
                defaultDuration = view.getUint32(p)
                p += 4
            }
            if (flags & 0x10) p += 4 // default_sample_size
            if (flags & 0x20) defaultFlags = view.getUint32(p)
        } else if (box.type === 'trun') {
            truns.push(box)
        }
    }
    if (baseDecodeTime === null) return null
    return { baseDecodeTime, defaultDuration, defaultFlags, truns }
}

/**
 * Returns a track fragment's `[start, end]` presentation time in timescale
 * units.
 */
function readTrackFragment(
    view: DataView,
    traf: Box,
    timing: Mp4InitTiming
): [number, number] | null {
    const header = readTrackFragmentHeader(view, traf, timing)
    if (!header) return null
    const { baseDecodeTime, defaultDuration, truns } = header
    let decodeTime = baseDecodeTime
    let start = Number.POSITIVE_INFINITY
    let end = Number.NEGATIVE_INFINITY
    for (const trun of truns) {
        const versionAndFlags = view.getUint32(trun.start)
        const version = versionAndFlags >>> 24
        const flags = versionAndFlags & 0xffffff
        const sampleCount = view.getUint32(trun.start + 4)
        let p = trun.start + 8
        if (flags & 0x01) p += 4 // data_offset
        if (flags & 0x04) p += 4 // first_sample_flags
        const hasDuration = (flags & 0x100) !== 0
        const hasOffset = (flags & 0x800) !== 0
        if (!hasDuration && !hasOffset) {
            // Every sample starts at its decode time.
            if (sampleCount) {
                start = Math.min(start, decodeTime)
                decodeTime += sampleCount * defaultDuration
                end = Math.max(end, decodeTime)
            }
            continue
        }
        for (let i = 0; i < sampleCount; i++) {
            let duration = defaultDuration
            if (hasDuration) {
                duration = view.getUint32(p)
                p += 4
            }
            if (flags & 0x200) p += 4 // sample_size
            if (flags & 0x400) p += 4 // sample_flags
            let offset = 0
            if (hasOffset) {
                // Signed in version 1, unsigned in version 0.
                offset = version === 1 ? view.getInt32(p) : view.getUint32(p)
                p += 4
            }
            const presentationTime = decodeTime + offset
            start = Math.min(start, presentationTime)
            end = Math.max(end, presentationTime + duration)
            decodeTime += duration
        }
    }
    if (start === Number.POSITIVE_INFINITY) {
        // No samples: an empty range at the decode time.
        return [baseDecodeTime, baseDecodeTime]
    }
    return [start, end]
}

/**
 * `sample_is_non_sync_sample` in ISO-BMFF sample flags.
 */
const SAMPLE_IS_NON_SYNC = 0x10000

/**
 * A sample's presentation time (seconds) and whether it is a sync sample.
 */
interface SampleSync {
    readonly time: number
    readonly sync: boolean
}

/**
 * Returns where media before a media segment's random access points can be
 * removed, in seconds (as {@link getFragmentTimeRange}), ascending. Each is the
 * earliest presentation time of a group of samples in decode order from a sync
 * sample to the next: removing media presented before it removes nothing the
 * group (samples presented before its sync sample, like B-frames, included)
 * decodes from, so playback from it is unaffected. Samples are sync samples
 * unless their flags (`trun`, else `tfhd`, else `trex`) mark them otherwise,
 * as audio's usually are. Of a muxed segment, the track with non-sync samples
 * (its video) is read.
 *
 * Returns null if the data has no fragments or can't be read (e.g. WebM), more
 * than one track has non-sync samples, or the track doesn't start with a sync
 * sample (its first samples belong to the previous segment's group).
 */
export function getFragmentRandomAccessTimes(
    segment: ArrayBuffer,
    timing: Mp4InitTiming
): readonly number[] | null {
    try {
        const view = new DataView(segment)
        const tracks = new Map<number | null, SampleSync[]>()
        for (const moof of children(view, 0, view.byteLength)) {
            if (moof.type !== 'moof') continue
            for (const traf of children(view, moof.start, moof.end)) {
                if (traf.type !== 'traf') continue
                const trackId = readFragmentTrackId(view, traf)
                const trackTiming =
                    (trackId !== null && timing.tracks?.get(trackId)) || timing
                const samples = tracks.get(trackId) ?? []
                if (!readSampleSyncs(view, traf, trackTiming, samples)) continue
                tracks.set(trackId, samples)
            }
        }
        const all = [...tracks.values()]
        if (all.length === 0) return null
        const dependent = all.filter((samples) =>
            samples.some((sample) => !sample.sync)
        )
        if (dependent.length > 1) return null
        const samples = dependent[0] ?? all[0]
        if (samples.length > 0 && !samples[0].sync) return null
        const times: number[] = []
        for (const { time, sync } of samples) {
            if (sync) times.push(time)
            else times[times.length - 1] = Math.min(times.at(-1)!, time)
        }
        return times.sort((a, b) => a - b)
    } catch {
        return null
    }
}

/**
 * Adds a track fragment's samples, in decode order, to `samples`. Returns
 * false without a decode time.
 */
function readSampleSyncs(
    view: DataView,
    traf: Box,
    timing: Mp4TrackTiming,
    samples: SampleSync[]
): boolean {
    const header = readTrackFragmentHeader(view, traf, timing)
    if (!header) return false
    const { baseDecodeTime, defaultDuration, defaultFlags, truns } = header
    const { editMediaTime, timescale } = timing
    let decodeTime = baseDecodeTime
    for (const trun of truns) {
        const versionAndFlags = view.getUint32(trun.start)
        const version = versionAndFlags >>> 24
        const flags = versionAndFlags & 0xffffff
        const sampleCount = view.getUint32(trun.start + 4)
        let p = trun.start + 8
        if (flags & 0x01) p += 4 // data_offset
        let firstSampleFlags: number | null = null
        if (flags & 0x04) {
            firstSampleFlags = view.getUint32(p)
            p += 4
        }
        for (let i = 0; i < sampleCount; i++) {
            let duration = defaultDuration
            if (flags & 0x100) {
                duration = view.getUint32(p)
                p += 4
            }
            if (flags & 0x200) p += 4 // sample_size
            let sampleFlags =
                i === 0 && firstSampleFlags !== null
                    ? firstSampleFlags
                    : defaultFlags
            if (flags & 0x400) {
                sampleFlags = view.getUint32(p)
                p += 4
            }
            let offset = 0
            if (flags & 0x800) {
                // Signed in version 1, unsigned in version 0.
                offset = version === 1 ? view.getInt32(p) : view.getUint32(p)
                p += 4
            }
            samples.push({
                time: (decodeTime + offset - editMediaTime) / timescale,
                sync: (sampleFlags & SAMPLE_IS_NON_SYNC) === 0,
            })
            decodeTime += duration
        }
    }
    return true
}
