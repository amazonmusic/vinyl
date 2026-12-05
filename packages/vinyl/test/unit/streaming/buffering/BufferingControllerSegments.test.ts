/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMockTime } from '@amazon/vinyl-util/browserTestUtil'
import {
    MockMediaSourceController,
    MockPlaybackController,
    MockSegmentController,
    MockSourceBufferController,
} from '@amazon/vinyl/vinylTestUtil'
import {
    BACK_BUFFER_MARGIN,
    BufferingControllerImpl,
    type BufferingControllerImplOptions,
    type ChangeEvent,
    createEmptyMediaQualityMetadata,
    MAX_ALIGN_STEPS,
    MAX_ANCHOR_SHIFT,
    MIN_ANCHOR_SHIFT,
    type MediaQualityMetadata,
    POLL_BUFFER_THROTTLE,
    SEGMENT_START_AFFORDANCE,
    type SegmentReference,
} from '@amazon/vinyl'
import {
    getFragmentTimeRange,
    getMp4InitTiming,
    type Mp4InitTiming,
    type Task,
} from '@amazon/vinyl-util'
import { Abort } from '@amazon/vinyl-util'
import { getMpegTsTimeRange } from '@amazon/vinyl-transmux'
import { useMockLogger } from '@amazon/vinyl-util/testUtil'

const TIMESCALE = 1000
const MIN_BUFFER_TIME = 2

const timeUpdateEvent: ChangeEvent<number> = { previous: null, current: 0 }

function concat(...parts: readonly Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
    let offset = 0
    for (const part of parts) {
        out.set(part, offset)
        offset += part.length
    }
    return out
}

function uint32(...values: readonly number[]): Uint8Array {
    const out = new Uint8Array(values.length * 4)
    const view = new DataView(out.buffer)
    values.forEach((v, i) => view.setUint32(i * 4, v))
    return out
}

function box(type: string, ...payload: readonly Uint8Array[]): Uint8Array {
    const body = concat(...payload)
    const typeBytes = new Uint8Array(
        [0, 1, 2, 3].map((i) => type.charCodeAt(i))
    )
    return concat(uint32(8 + body.length), typeBytes, body)
}

function fullBox(
    type: string,
    flags: number,
    ...payload: readonly Uint8Array[]
): Uint8Array {
    return box(type, uint32(flags), ...payload)
}

/** An init segment whose track has the test timescale. */
function createInit(): ArrayBuffer {
    const mdhd = fullBox('mdhd', 0, uint32(0, 0, TIMESCALE, 0, 0))
    return box('moov', box('trak', box('mdia', mdhd))).buffer as ArrayBuffer
}

/**
 * The media times of the keyframes of the media segments created, for the
 * simulated browser.
 */
const segmentKeyframes = new WeakMap<ArrayBuffer, readonly number[]>()

/** Sample flags: a non-sync sample depending on others. */
const NON_SYNC = 0x01010000

/** The sample duration of fragments with keyframes, in seconds. */
const SAMPLE_DURATION = 0.5

/**
 * A media segment with one fragment covering `[start, end)` seconds of media
 * time, padded to `size` bytes. With `keyframes`, its samples are
 * {@link SAMPLE_DURATION} long and sync samples only at those media times;
 * otherwise it is one (sync) sample.
 */
function createFragment(
    start: number,
    end: number,
    size = 0,
    compositionOffset = 0,
    keyframes?: readonly number[]
): ArrayBuffer {
    const tfdt = fullBox('tfdt', 0, uint32(Math.round(start * TIMESCALE)))
    const duration = Math.round((end - start) * TIMESCALE)
    if (keyframes) {
        // Durations and flags (0x100 | 0x400) per sample.
        const count = Math.round((end - start) / SAMPLE_DURATION)
        const samples = Array.from({ length: count }, (_, i) => [
            SAMPLE_DURATION * TIMESCALE,
            keyframes.some(
                (k) => Math.abs(k - (start + i * SAMPLE_DURATION)) < 1e-6
            )
                ? 0
                : NON_SYNC,
        ]).flat()
        const moof = box(
            'moof',
            box(
                'traf',
                fullBox('tfhd', 0, uint32(1)),
                tfdt,
                fullBox('trun', 0x500, uint32(count, ...samples))
            )
        )
        const data = concat(moof, box('mdat', new Uint8Array(0)))
            .buffer as ArrayBuffer
        segmentKeyframes.set(data, keyframes)
        return data
    }
    // One sample, with its duration (flag 0x100) and, if any, its composition
    // time offset (flag 0x800) present.
    const trun = compositionOffset
        ? fullBox(
              'trun',
              0x900,
              uint32(1, duration, Math.round(compositionOffset * TIMESCALE))
          )
        : fullBox('trun', 0x100, uint32(1, duration))
    const moof = box(
        'moof',
        box('traf', fullBox('tfhd', 0, uint32(1)), tfdt, trun)
    )
    const padding = Math.max(0, size - moof.length - 8)
    const data = concat(moof, box('mdat', new Uint8Array(padding)))
        .buffer as ArrayBuffer
    segmentKeyframes.set(data, [start + compositionOffset])
    return data
}

/** A TS packet on `pid` whose payload is `payload`, stuffed to 188 bytes. */
function tsPacket(pid: number, payload: readonly number[]): Uint8Array {
    const packet = new Uint8Array(188).fill(0xff)
    packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, ...payload])
    return packet
}

/** A 5-byte PES PTS field (90 kHz). */
function ptsBytes(seconds: number): number[] {
    const pts = Math.round(seconds * 90_000)
    const high = Math.floor(pts / 2 ** 30)
    return [
        0x21 | (high << 1),
        (pts >> 22) & 0xff,
        ((pts >> 14) & 0xfe) | 1,
        (pts >> 7) & 0xff,
        ((pts << 1) & 0xfe) | 1,
    ]
}

/**
 * An MPEG-TS segment of H.264 video (PID 0x100) with one PES packet, an IDR
 * frame, per second of media in `[start, end)`.
 */
function createTsSegment(start: number, end: number): ArrayBuffer {
    // prettier-ignore
    const pat = tsPacket(0, [
        0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
        0x00, 0x01, 0xf0, 0x00, 0x00, 0x00, 0x00, 0x00,
    ])
    // prettier-ignore
    const pmt = tsPacket(0x1000, [
        0x00, 0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00,
        0xe1, 0x00, 0xf0, 0x00, 0x1b, 0xe1, 0x00, 0xf0, 0x00,
        0x00, 0x00, 0x00, 0x00,
    ])
    const pes: Uint8Array[] = []
    for (let t = start; t < end; t++) {
        pes.push(
            tsPacket(0x100, [
                0x00,
                0x00,
                0x01,
                0xe0,
                0x00,
                0x00,
                0x80,
                0x80,
                0x05,
                ...ptsBytes(t),
                // An IDR slice NAL unit.
                0x00,
                0x00,
                0x01,
                0x65,
                0x88,
            ])
        )
    }
    const data = concat(pat, pmt, ...pes).buffer as ArrayBuffer
    segmentKeyframes.set(
        data,
        Array.from({ length: Math.ceil(end - start) }, (_, i) => start + i)
    )
    return data
}

interface SegmentSpec {
    /** Manifest start and end times. */
    readonly start: number
    readonly end: number
    /** Media decode times of the segment's samples; null for non-mp4 data. */
    readonly media: readonly [number, number] | null
    /** The media is MPEG-TS, appended natively. */
    readonly mpegTs?: boolean
    /** The samples' composition time offset, in seconds. */
    readonly compositionOffset?: number
    /**
     * The media times of its keyframes: the fragment has a sample every
     * {@link SAMPLE_DURATION}, sync samples only at these.
     */
    readonly keyframes?: readonly number[]
    readonly mediaTimeOffset?: number
    readonly decoderId?: string
    readonly size?: number
}

type MockSegment = SegmentReference<ArrayBuffer>

describe('BufferingControllerImpl in segments mode', () => {
    let mediaSourceController: MockMediaSourceController
    let playbackController: MockPlaybackController
    let segmentController: MockSegmentController
    let sourceBufferController: MockSourceBufferController
    let bufferingController: BufferingControllerImpl
    let segments: MockSegment[]
    /**
     * How much earlier the simulated browser presents media than its computed
     * time range, in seconds (e.g. timing the parser doesn't model).
     */
    let presentationError: number
    /** The presentation times of the buffered keyframes, ascending. */
    let bufferedKeyframes: number[]
    const inits = new Map<string, ArrayBuffer>()

    const clock = useMockTime()
    useMockLogger()

    function quality(decoderId: string): MediaQualityMetadata {
        return {
            ...createEmptyMediaQualityMetadata(),
            qualityId: decoderId,
            decoderId,
            bandwidth: 1,
            contentType: 'video',
            mimeType: 'video/mp4',
        }
    }

    function setSegments(specs: readonly SegmentSpec[]) {
        segments = specs.map((spec) => {
            const decoderId = spec.decoderId ?? 'a'
            let initData = inits.get(decoderId)
            if (!initData) {
                initData = createInit()
                inits.set(decoderId, initData)
            }
            const segment: MockSegment = {
                initData,
                data: spec.mpegTs
                    ? createTsSegment(spec.media![0], spec.media![1])
                    : spec.media
                      ? createFragment(
                            spec.media[0],
                            spec.media[1],
                            spec.size,
                            spec.compositionOffset,
                            spec.keyframes
                        )
                      : new ArrayBuffer(spec.size ?? 1),
                timestampOffset: spec.start,
                ...(spec.mediaTimeOffset != null
                    ? { mediaTimeOffset: spec.mediaTimeOffset }
                    : {}),
                startTime: spec.start,
                endTime: spec.end,
                quality: spec.mpegTs
                    ? { ...quality(decoderId), mimeType: 'video/mp2t' }
                    : quality(decoderId),
            }
            return segment
        })
    }

    /**
     * Two 10 s HLS segments whose media timestamps start at 100, each `size`
     * bytes.
     */
    function setHlsSegments(size?: number) {
        setSegments([
            { start: 0, end: 10, media: [100, 110], ...(size && { size }) },
            { start: 10, end: 20, media: [110, 120], ...(size && { size }) },
        ])
    }

    /** The timestamp offsets set on the source buffer, in order. */
    function timestampOffsets(): number[] {
        return sourceBufferController.setTimestampOffset.calls
            .allArgs()
            .map(([offset]) => offset)
    }

    /** Segments every `manifest` seconds whose media is `media` seconds long. */
    function setApproximateSegments(
        count: number,
        manifest: number,
        media: number,
        mediaTimeOffset: number | undefined = 0
    ) {
        setSegments(
            Array.from({ length: count }, (_, i) => ({
                start: i * manifest,
                end: (i + 1) * manifest,
                media: [i * media, (i + 1) * media],
                mediaTimeOffset,
            }))
        )
    }

    /**
     * Simulates a segments-mode source buffer: each append is buffered at the
     * timestamp offset plus its media timestamps, less `presentationError`. A
     * fragment (one keyframe) starting before the append window start (0) is
     * dropped. A removal, as Chromium's, continues to the next keyframe: the
     * frames decoded from what it removed.
     */
    function createSourceBufferController(): MockSourceBufferController {
        const controller = new MockSourceBufferController()
        let offset = 0
        let timing: Mp4InitTiming | null = null
        controller.enqueue.and.callFake(<T>(task: Task<T>) =>
            Promise.resolve(task(new Abort()))
        )
        controller.clear.and.callFake(() => {
            controller.buffered.clear()
            bufferedKeyframes = []
            return Promise.resolve()
        })
        controller.remove.and.callFake((start: number, end: number) => {
            const next =
                bufferedKeyframes.find((k) => k >= end) ??
                Number.POSITIVE_INFINITY
            controller.buffered.remove(start, next)
            bufferedKeyframes = bufferedKeyframes.filter(
                (k) => k < start || k >= next
            )
            return Promise.resolve()
        })
        controller.appendInit.and.callFake((initData: ArrayBuffer) => {
            timing = getMp4InitTiming(initData)
            return Promise.resolve()
        })
        controller.setTimestampOffset.and.callFake((value: number) => {
            offset = value
            return Promise.resolve()
        })
        controller.append.and.callFake((data: ArrayBuffer) => {
            const range =
                new Uint8Array(data)[0] === 0x47
                    ? getMpegTsTimeRange(data)
                    : timing && getFragmentTimeRange(data, timing)
            const start = range && offset + range.start - presentationError
            if (range && start! >= 0) {
                controller.buffered.add(
                    start!,
                    offset + range.end - presentationError
                )
                const keyframes = segmentKeyframes.get(data) ?? []
                bufferedKeyframes = [
                    ...bufferedKeyframes,
                    ...keyframes.map((k) => offset + k - presentationError),
                ].sort((a, b) => a - b)
            }
            return Promise.resolve()
        })
        return controller
    }

    function createBufferingController(
        options?: Partial<BufferingControllerImplOptions>
    ) {
        return new BufferingControllerImpl(
            {
                mediaSourceController,
                playbackController,
                segmentController,
                sourceBufferControllerFactory: () => {
                    sourceBufferController = createSourceBufferController()
                    return sourceBufferController
                },
            },
            'video',
            { minBuffer: MIN_BUFFER_TIME, ...options }
        )
    }

    beforeEach(() => {
        inits.clear()
        presentationError = 0
        bufferedKeyframes = []
        mediaSourceController = new MockMediaSourceController()
        playbackController = new MockPlaybackController()
        segmentController = new MockSegmentController()
        // Mirrors SegmentControllerImpl: the segment whose manifest start is at or
        // before the time plus the affordance.
        segmentController.getSegment.and.callFake((time: number) => {
            const t = Math.max(0, time) + SEGMENT_START_AFFORDANCE
            const segment = [...segments]
                .reverse()
                .find((s) => s.startTime <= t)
            return Promise.resolve(
                segment && time < segment.endTime ? { ...segment } : null
            )
        })
        bufferingController = createBufferingController()
        bufferingController.activate()
    })

    afterEach(() => {
        if (!bufferingController.disposed) bufferingController.dispose()
    })

    async function open(): Promise<void> {
        mediaSourceController.readyState = 'open'
        mediaSourceController.dispatch('sourceOpen', {})
        await clock.tick(0)
    }

    async function setTime(value: number): Promise<void> {
        playbackController.currentTime = value
        playbackController.dispatch('timeUpdate', timeUpdateEvent)
        await clock.tick(POLL_BUFFER_THROTTLE)
    }

    it('is the default append mode', () => {
        expect(bufferingController.options.appendMode).toBe('segments')
    })

    describe('with a manifest media time offset (DASH)', () => {
        it('places media by its timestamps and sets the offset once', async () => {
            // Manifest segments are 10 s; the media's are 10 s too, starting at 0.
            setApproximateSegments(6, 10, 10)
            await open()
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 10]])
            await setTime(9)
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 20]])
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(0)
        })

        it('steps forward when the manifest segment ends before the playhead', async () => {
            // Manifest says 10 s per segment; the media is 8 s per segment.
            setApproximateSegments(6, 10, 8)
            playbackController.currentTime = 25
            await open()
            // Manifest segment 2 (20–30) is media 16–24; segment 3 is 24–32.
            expect(sourceBufferController.buffered.ranges).toEqual([[24, 32]])
            expect(bufferingController.getBufferedTime()).toBe(7)
        })

        it('steps back when the manifest segment starts after the playhead', async () => {
            // Manifest says 10 s per segment; the media is 12 s per segment.
            setApproximateSegments(6, 10, 12)
            playbackController.currentTime = 21
            await open()
            // Manifest segment 2 (20–30) is media 24–36; segment 1 is 12–24.
            expect(sourceBufferController.buffered.ranges).toEqual([[12, 24]])
            expect(bufferingController.getBufferedTime()).toBe(3)
        })

        it('steps over several segments', async () => {
            setApproximateSegments(10, 10, 6)
            playbackController.currentTime = 50
            await open()
            // Media segment 8 is 48–54.
            expect(sourceBufferController.buffered.ranges).toEqual([[48, 54]])
        })

        it('continues contiguously after aligning', async () => {
            setApproximateSegments(6, 10, 8)
            playbackController.currentTime = 25
            await open()
            await setTime(31)
            expect(sourceBufferController.buffered.ranges).toEqual([[24, 40]])
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(0)
        })

        it('keeps the offset across a decoder change', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 8], mediaTimeOffset: 0 },
                {
                    start: 10,
                    end: 20,
                    media: [8, 16],
                    mediaTimeOffset: 0,
                    decoderId: 'b',
                },
            ])
            await open()
            await setTime(7)
            expect(sourceBufferController.appendInit).toHaveBeenCalledTimes(2)
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(0)
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 16]])
        })

        it('changes the offset with the media time offset (e.g. a new Period)', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 10], mediaTimeOffset: 0 },
                // A Period at 10 s whose media starts at 60 s.
                { start: 10, end: 20, media: [60, 70], mediaTimeOffset: -50 },
            ])
            await open()
            await setTime(9)
            expect(
                sourceBufferController.setTimestampOffset.calls.allArgs()
            ).toEqual([[0], [-50]])
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 20]])
        })

        it('reports the playback quality at the media boundary', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 6], mediaTimeOffset: 0 },
                {
                    start: 10,
                    end: 20,
                    media: [6, 16],
                    mediaTimeOffset: 0,
                    decoderId: 'b',
                },
            ])
            await open()
            await setTime(5)
            expect(bufferingController.playbackQuality?.decoderId).toBe('a')
            await setTime(6.5)
            expect(bufferingController.playbackQuality?.decoderId).toBe('b')
        })
    })

    describe('without a manifest media time offset (HLS)', () => {
        it('anchors the media timestamps at the manifest time', async () => {
            // Media timestamps start at 100 s (e.g. MPEG-TS PTS).
            setHlsSegments()
            await open()
            await setTime(9)
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(-100)
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 20]])
        })

        it('anchors the first presented frame at the manifest time', async () => {
            // B-frames without an edit list: the first frame is presented one
            // frame after its decode time (e.g. Apple's HLS interstitials
            // sample after a preroll).
            setSegments([
                {
                    start: 0,
                    end: 10,
                    media: [100, 110],
                    compositionOffset: 0.04,
                },
                {
                    start: 10,
                    end: 20,
                    media: [110, 120],
                    compositionOffset: 0.04,
                },
            ])
            await open()
            await setTime(0)
            await setTime(9)
            const [[start, end]] = sourceBufferController.buffered.ranges
            expect(start).toBeCloseTo(0, 6)
            expect(end).toBeCloseTo(20, 6)
            expect(sourceBufferController.clear).not.toHaveBeenCalled()
            // Anchored by presentation time (MSE's buffered ranges), not the
            // decode time.
            const offsets = timestampOffsets()
            expect(offsets.length).toBe(1)
            expect(offsets[0]).toBeCloseTo(-100.04, 6)
        })

        it('keeps the anchor within the tolerance', async () => {
            setSegments([
                { start: 0, end: 10, media: [100, 110] },
                // Manifest time drifts; media continues.
                { start: 10.5, end: 20, media: [110, 120] },
            ])
            await open()
            await setTime(9)
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(-100)
        })

        it('re-anchors after a discontinuity in the media timestamps', async () => {
            setSegments([
                { start: 0, end: 10, media: [100, 110] },
                { start: 10, end: 20, media: [500, 510] },
            ])
            await open()
            await setTime(9)
            expect(
                sourceBufferController.setTimestampOffset.calls.allArgs()
            ).toEqual([[-100], [-490]])
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 20]])
        })

        it('re-anchors after clearing', async () => {
            setHlsSegments()
            await open()
            bufferingController.clear()
            await clock.tick(0)
            await clock.tick(0)
            // Offset is set again even though the value is unchanged.
            expect(
                sourceBufferController.setTimestampOffset.calls.allArgs()
            ).toEqual([[-100], [-100]])
        })

        it('re-places a first segment the browser drops later', async () => {
            // The browser presents the first frame 0.04 s before the computed
            // range, before the append window.
            presentationError = 0.04
            setHlsSegments()
            await open()
            for (let i = 0; i < 5; i++) await setTime(0)
            expect(sourceBufferController.clear).toHaveBeenCalledTimes(1)
            expect(timestampOffsets()).toEqual([-100, -100 + MIN_ANCHOR_SHIFT])
            const [[start]] = sourceBufferController.buffered.ranges
            expect(start).toBeCloseTo(MIN_ANCHOR_SHIFT - 0.04, 6)
        })

        it('doubles the shift until the browser keeps the segment', async () => {
            presentationError = 0.15
            setHlsSegments()
            await open()
            for (let i = 0; i < 5; i++) await setTime(0)
            expect(timestampOffsets()).toEqual([-100, -99.95, -99.9, -99.8])
            expect(sourceBufferController.clear).toHaveBeenCalledTimes(3)
            const [[start]] = sourceBufferController.buffered.ranges
            expect(start).toBeCloseTo(0.05, 6)
        })

        it(`stops re-placing after shifting ${MAX_ANCHOR_SHIFT} s`, async () => {
            presentationError = 1
            setHlsSegments()
            await open()
            for (let i = 0; i < 10; i++) await setTime(0)
            // Re-placed at each shift, then back at the manifest time so the
            // track isn't left shifted.
            expect(timestampOffsets()).toEqual([
                -100, -99.95, -99.9, -99.8, -100,
            ])
            expect(sourceBufferController.clear).toHaveBeenCalledTimes(4)
            // Buffering continued with the next segment instead of refetching
            // the dropped one.
            const firstSegmentFetches = segmentController.getSegment.calls
                .allArgs()
                .filter(([time]) => time < 10)
            expect(firstSegmentFetches.length).toBe(5)
            const [[start, end]] = sourceBufferController.buffered.ranges
            expect(start).toBeCloseTo(9, 6)
            expect(end).toBeCloseTo(19, 6)
        })

        it('does not clear when the browser presents the media later than placed', async () => {
            // E.g. a leading empty edit the browser applies and the parser
            // doesn't.
            presentationError = -0.05
            setHlsSegments()
            await open()
            for (let i = 0; i < 5; i++) await setTime(0)
            expect(sourceBufferController.clear).not.toHaveBeenCalled()
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(-100)
            const [[start]] = sourceBufferController.buffered.ranges
            expect(start).toBeCloseTo(0.05, 6)
        })

        it('does not re-place a dropped segment away from the timeline start', async () => {
            presentationError = 11
            setSegments([
                { start: 0, end: 10, media: [100, 110] },
                { start: 10, end: 20, media: [110, 120] },
                { start: 20, end: 30, media: [120, 130] },
            ])
            playbackController.currentTime = 10
            await open()
            for (let i = 0; i < 5; i++) await setTime(10)
            expect(sourceBufferController.clear).not.toHaveBeenCalled()
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(-100)
        })

        it('does not align by media time', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 8] },
                { start: 10, end: 20, media: [8, 16] },
            ])
            playbackController.currentTime = 9
            await open()
            // The playlist time is the reference: segment 0 is placed at 0–8.
            expect(segmentController.getSegment).toHaveBeenCalledTimes(1)
        })
    })

    describe('with MPEG-TS segments (HLS)', () => {
        it('anchors their PTS at the manifest time', async () => {
            setSegments([
                { start: 0, end: 10, media: [100, 110], mpegTs: true },
                { start: 10, end: 20, media: [110, 120], mpegTs: true },
            ])
            await open()
            await setTime(9)
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(-100)
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 20]])
        })
    })

    describe('without media timestamps', () => {
        it('places segments at their manifest timestamp offset', async () => {
            setSegments([
                { start: 0, end: 10, media: null },
                { start: 10, end: 20, media: null },
            ])
            await open()
            await setTime(9)
            expect(
                sourceBufferController.setTimestampOffset.calls.allArgs()
            ).toEqual([[0], [10]])
        })
    })

    describe('alignment edge cases', () => {
        it('keeps the later segment when the media has a gap at the playhead', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 9], mediaTimeOffset: 0 },
                { start: 10, end: 20, media: [11, 20], mediaTimeOffset: 0 },
            ])
            playbackController.currentTime = 10
            await open()
            expect(sourceBufferController.buffered.ranges).toEqual([[11, 20]])
        })

        it('keeps the later segment when a forward step overshoots a gap', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 4], mediaTimeOffset: 0 },
                { start: 10, end: 20, media: [6, 20], mediaTimeOffset: 0 },
            ])
            playbackController.currentTime = 5
            await open()
            expect(sourceBufferController.buffered.ranges).toEqual([[6, 20]])
        })

        it('starts at the first segment even if its media starts later', async () => {
            setSegments([
                { start: 0, end: 10, media: [0.05, 10], mediaTimeOffset: 0 },
            ])
            await open()
            expect(segmentController.getSegment).toHaveBeenCalledTimes(1)
            expect(sourceBufferController.buffered.ranges).toEqual([[0.05, 10]])
        })

        it('accepts a segment starting at the playhead', async () => {
            setApproximateSegments(3, 10, 10)
            playbackController.currentTime = 10
            await open()
            expect(segmentController.getSegment).toHaveBeenCalledTimes(1)
            expect(sourceBufferController.buffered.ranges).toEqual([[10, 20]])
        })

        it('stops when there is no next segment', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 5], mediaTimeOffset: 0 },
            ])
            playbackController.currentTime = 7
            await open()
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 5]])
        })

        it('stops when the previous segment does not precede it', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 10], mediaTimeOffset: 0 },
                { start: 10, end: 20, media: [15, 25], mediaTimeOffset: 0 },
            ])
            playbackController.currentTime = 12
            // The lookup for the previous segment returns the same segment.
            segmentController.getSegment.and.callFake((time: number) =>
                Promise.resolve(time >= 20 ? null : { ...segments[1] })
            )
            await open()
            expect(segmentController.getSegment).toHaveBeenCalledTimes(2)
            expect(sourceBufferController.buffered.ranges).toEqual([[15, 25]])
        })

        it('stops when the next segment does not follow it', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 5], mediaTimeOffset: 0 },
            ])
            playbackController.currentTime = 7
            segmentController.getSegment.and.callFake(() =>
                Promise.resolve({ ...segments[0] })
            )
            await open()
            expect(segmentController.getSegment).toHaveBeenCalledTimes(2)
        })

        it(`steps at most ${MAX_ALIGN_STEPS} segments`, async () => {
            setApproximateSegments(30, 10, 1)
            playbackController.currentTime = 25
            await open()
            expect(segmentController.getSegment).toHaveBeenCalledTimes(
                MAX_ALIGN_STEPS + 1
            )
        })
    })

    it('ignores a sliver the browser leaves buffered', async () => {
        setApproximateSegments(6, 10, 10)
        playbackController.currentTime = 42
        // Firefox leaves nanoseconds buffered at a changeType boundary.
        sourceBufferController.buffered.add(10.007791, 10.0078)
        await open()
        expect(sourceBufferController.buffered.ranges).toEqual([
            [10.007791, 10.0078],
            [40, 50],
        ])
        await setTime(42.5)
        expect(sourceBufferController.clear).not.toHaveBeenCalled()
    })

    describe('a gap before the buffer', () => {
        it('counts as buffered from the playhead when small', async () => {
            // The browser presents the media 0.05 s later than placed.
            presentationError = -0.05
            setApproximateSegments(10, 2, 2)
            await open()
            // Up to the minimum buffer, not the whole stream.
            expect(sourceBufferController.append).toHaveBeenCalledTimes(1)
            expect(bufferingController.getBufferedTime()).toBeCloseTo(2.05, 6)
        })

        it('is not cleared at the start of the media', async () => {
            setSegments([
                { start: 0, end: 10, media: [0.05, 10], mediaTimeOffset: 0 },
            ])
            await open()
            for (let i = 0; i < 5; i++) await setTime(0)
            expect(sourceBufferController.clear).not.toHaveBeenCalled()
            // Buffering started from the playhead once.
            const starts = segmentController.getSegment.calls
                .allArgs()
                .filter(([time]) => time < 0)
            expect(starts.length).toBe(1)
            expect(sourceBufferController.buffered.ranges).toEqual([[0.05, 10]])
        })

        it('is not cleared when the media has a gap at the playhead', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 9], mediaTimeOffset: 0 },
                { start: 10, end: 20, media: [11, 20], mediaTimeOffset: 0 },
            ])
            playbackController.currentTime = 10
            await open()
            for (let i = 0; i < 5; i++) await setTime(10.5)
            expect(sourceBufferController.clear).not.toHaveBeenCalled()
            expect(sourceBufferController.buffered.ranges).toEqual([[11, 20]])
        })

        it('is cleared after a seek before where buffering started', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 9], mediaTimeOffset: 0 },
                { start: 10, end: 20, media: [11, 20], mediaTimeOffset: 0 },
            ])
            playbackController.currentTime = 10
            await open()
            await setTime(2)
            await clock.tick(0)
            await clock.tick(0)
            expect(sourceBufferController.clear).toHaveBeenCalledTimes(1)
            expect(sourceBufferController.buffered.ranges[0]).toEqual([0, 9])
        })

        it('is cleared when the buffer no longer starts where it was placed', async () => {
            setSegments([
                { start: 0, end: 10, media: [0, 10], mediaTimeOffset: 0 },
                { start: 10, end: 20, media: [10, 20], mediaTimeOffset: 0 },
            ])
            await open()
            await setTime(9)
            // The browser evicted the start of the buffer.
            sourceBufferController.buffered.clear()
            sourceBufferController.buffered.add(5, 20)
            await setTime(1)
            expect(sourceBufferController.clear).toHaveBeenCalledTimes(1)
        })
    })

    describe('back buffer', () => {
        function useBackBuffer(backBuffer: number) {
            bufferingController.dispose()
            bufferingController = createBufferingController({ backBuffer })
            bufferingController.activate()
        }

        /**
         * 4 s segments from `start`, of `media` media time (DASH), with a
         * keyframe every 2 s.
         */
        function setKeyframeSegments(count: number, start = 0, media = start) {
            setSegments(
                Array.from({ length: count }, (_, i) => ({
                    start: start + i * 4,
                    end: start + (i + 1) * 4,
                    media: [media + i * 4, media + (i + 1) * 4] as const,
                    mediaTimeOffset: start - media,
                    keyframes: [media + i * 4, media + i * 4 + 2],
                }))
            )
        }

        /** The ends of the removals. */
        function removalEnds(): number[] {
            return sourceBufferController.remove.calls
                .allArgs()
                .map(([, end]) => end)
        }

        /**
         * Expects the buffer to hold the keyframe at or before the playhead,
         * and at least `backBuffer` before it from the keyframe at or before
         * then.
         */
        function expectPlayable(backBuffer: number) {
            const time = playbackController.currentTime
            const [[start, end]] = sourceBufferController.buffered.ranges
            expect(end).toBeGreaterThan(time)
            const keyframe = (t: number) =>
                bufferedKeyframes.filter((k) => k <= t).at(-1)
            expect(keyframe(time))
                .withContext(`a keyframe at or before ${time}`)
                .toBeDefined()
            const kept = keyframe(time - backBuffer)
            expect(start)
                .withContext(`the buffer start at ${time}`)
                .toBeLessThanOrEqual(kept ?? keyframe(time)!)
        }

        it('keeps all the buffered media by default', async () => {
            expect(bufferingController.options.backBuffer).toBe(
                Number.POSITIVE_INFINITY
            )
            setKeyframeSegments(10)
            await open()
            for (let t = 1; t <= 36; t++) await setTime(t)
            expect(sourceBufferController.remove).not.toHaveBeenCalled()
            expect(sourceBufferController.buffered.ranges[0][0]).toBe(0)
        })

        for (const backBuffer of [0, 3, 7]) {
            it(`keeps ${backBuffer} s from a keyframe behind the playhead`, async () => {
                useBackBuffer(backBuffer)
                setKeyframeSegments(10)
                await open()
                for (let t = 0.5; t <= 36; t += 0.5) {
                    await setTime(t)
                    expectPlayable(backBuffer)
                }
                expect(sourceBufferController.remove).toHaveBeenCalled()
                // Each removal ends the margin before a keyframe.
                for (const end of removalEnds()) {
                    expect((end + BACK_BUFFER_MARGIN) % 2).toBeCloseTo(0, 6)
                }
                const [[start]] = sourceBufferController.buffered.ranges
                expect(start).toBeGreaterThan(36 - backBuffer - 2 - 4)
            })
        }

        it('removes at least a second at a time', async () => {
            useBackBuffer(3)
            setKeyframeSegments(10)
            await open()
            for (let t = 0.5; t <= 36; t += 0.5) await setTime(t)
            const ends = removalEnds()
            for (let i = 1; i < ends.length; i++) {
                expect(ends[i] - ends[i - 1]).toBeGreaterThanOrEqual(1)
            }
        })

        it('places keyframes where the browser buffers media earlier than computed', async () => {
            // The browser presents the media 0.5 s earlier than placed.
            presentationError = 0.5
            useBackBuffer(0)
            setKeyframeSegments(8, 10)
            playbackController.currentTime = 10
            await open()
            for (let t = 10.5; t <= 36; t += 0.5) {
                await setTime(t)
                expectPlayable(0)
            }
            expect(sourceBufferController.remove).toHaveBeenCalled()
            for (const end of removalEnds()) {
                expect((end + BACK_BUFFER_MARGIN + 0.5) % 2).toBeCloseTo(0, 6)
            }
        })

        it('does not remove into a segment starting mid-group', async () => {
            useBackBuffer(0)
            setSegments([
                {
                    start: 0,
                    end: 4,
                    media: [0, 4],
                    mediaTimeOffset: 0,
                    keyframes: [0, 2],
                },
                // Continues the group of frames from 2 s.
                {
                    start: 4,
                    end: 8,
                    media: [4, 8],
                    mediaTimeOffset: 0,
                    keyframes: [6],
                },
                {
                    start: 8,
                    end: 12,
                    media: [8, 12],
                    mediaTimeOffset: 0,
                    keyframes: [8, 10],
                },
                {
                    start: 12,
                    end: 16,
                    media: [12, 16],
                    mediaTimeOffset: 0,
                    keyframes: [12, 14],
                },
            ])
            await open()
            for (let t = 0.5; t < 8; t += 0.5) {
                await setTime(t)
                expectPlayable(0)
            }
            // The keyframes at 2 and 6 s aren't known to start their groups.
            expect(removalEnds()).toEqual([])
            for (let t = 8; t <= 15; t += 0.5) {
                await setTime(t)
                expectPlayable(0)
            }
            expect(removalEnds()).toEqual(
                [8, 12].map((k) => k - BACK_BUFFER_MARGIN)
            )
        })

        it('does not remove media whose keyframes are unknown', async () => {
            useBackBuffer(0)
            setApproximateSegments(10, 4, 4)
            // Without timestamps (e.g. WebM), nothing is buffered by the
            // simulation; the controller still must not remove.
            segments.forEach((segment) => {
                ;(segment as { data: ArrayBuffer }).data = new ArrayBuffer(1)
            })
            await open()
            for (let t = 1; t <= 30; t++) await setTime(t)
            expect(sourceBufferController.remove).not.toHaveBeenCalled()
        })

        it('removes natively appended MPEG-TS before an IDR frame', async () => {
            useBackBuffer(2)
            setSegments(
                Array.from({ length: 6 }, (_, i) => ({
                    start: i * 4,
                    end: (i + 1) * 4,
                    media: [100 + i * 4, 100 + (i + 1) * 4] as const,
                    mpegTs: true,
                }))
            )
            await open()
            for (let t = 0.5; t <= 20; t += 0.5) {
                await setTime(t)
                expectPlayable(2)
            }
            expect(sourceBufferController.remove).toHaveBeenCalled()
            for (const end of removalEnds()) {
                expect((end + BACK_BUFFER_MARGIN) % 1).toBeCloseTo(0, 6)
            }
        })

        it('forgets the keyframes of cleared media', async () => {
            useBackBuffer(1)
            setKeyframeSegments(10)
            await open()
            for (let t = 0.5; t <= 20; t += 0.5) await setTime(t)
            const removals = sourceBufferController.remove.calls.count()
            expect(removals).toBeGreaterThan(0)
            // Seeks back before the buffer: it's cleared and buffered again.
            await setTime(1)
            await clock.tick(0)
            expect(sourceBufferController.clear).toHaveBeenCalled()
            expect(sourceBufferController.buffered.ranges[0][0]).toBe(0)
            await setTime(1.5)
            expect(sourceBufferController.remove.calls.count()).toBe(removals)
            expectPlayable(1)
        })

        it('records keyframes ascending when the browser buffers a segment earlier', async () => {
            useBackBuffer(0)
            setKeyframeSegments(6)
            await open()
            // The next segment is buffered 2.5 s earlier than placed,
            // overlapping the first: its keyframes supersede those after them.
            presentationError = 2.5
            await setTime(2)
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 5.5]])
            presentationError = 0
            for (let t = 2.5; t <= 9; t += 0.5) await setTime(t)
            const ends = removalEnds()
            expect(ends.length).toBeGreaterThan(0)
            expect([...ends].sort((a, b) => a - b)).toEqual(ends)
            // Not past the first segment's keyframe at 2 s before the
            // earlier-buffered one at 1.5 s was removed.
            expect(ends[0]).toBeCloseTo(1.5 - BACK_BUFFER_MARGIN, 6)
        })

        it('does not remove when the buffer was emptied', async () => {
            useBackBuffer(0)
            setKeyframeSegments(6)
            await open()
            for (let t = 0.5; t <= 3.5; t += 0.5) await setTime(t)
            // The browser evicted everything.
            sourceBufferController.buffered.clear()
            await setTime(4.5)
            expect(sourceBufferController.remove).not.toHaveBeenCalled()
        })

        it('does not remove once the media source has ended', async () => {
            useBackBuffer(0)
            setKeyframeSegments(3)
            await open()
            for (let t = 0.5; t <= 6; t += 0.5) await setTime(t)
            const removals = sourceBufferController.remove.calls.count()
            mediaSourceController.readyState = 'ended'
            // A seek reopens buffering.
            playbackController.dispatch('seeking', {})
            for (let t = 6.5; t <= 11; t += 0.5) await setTime(t)
            expect(sourceBufferController.remove.calls.count()).toBe(removals)
        })
    })

    describe('partial appends', () => {
        beforeEach(() => {
            bufferingController.dispose()
            bufferingController = createBufferingController({
                maxAppendSize: { video: 600 },
            })
            bufferingController.activate()
        })

        it('does not clear between chunks when the browser presents the media later than placed', async () => {
            presentationError = -0.05
            setHlsSegments(1000)
            await open()
            expect(sourceBufferController.append).toHaveBeenCalledTimes(1)
            for (let i = 0; i < 5; i++) await setTime(0)
            expect(sourceBufferController.clear).not.toHaveBeenCalled()
        })

        it('re-places a dropped first segment once all its chunks are appended', async () => {
            presentationError = 0.04
            setHlsSegments(1000)
            await open()
            expect(sourceBufferController.append).toHaveBeenCalledTimes(1)
            expect(sourceBufferController.clear).not.toHaveBeenCalled()
            for (let i = 0; i < 5; i++) await setTime(0)
            expect(sourceBufferController.clear).toHaveBeenCalledTimes(1)
            expect(timestampOffsets()).toEqual([-100, -100 + MIN_ANCHOR_SHIFT])
            const [[start]] = sourceBufferController.buffered.ranges
            expect(start).toBeCloseTo(MIN_ANCHOR_SHIFT - 0.04, 6)
        })

        it('sets the offset on the first chunk only', async () => {
            setSegments([
                {
                    start: 0,
                    end: 10,
                    media: [0, 10],
                    mediaTimeOffset: 0,
                    size: 1000,
                },
            ])
            await open()
            expect(sourceBufferController.append).toHaveBeenCalledTimes(1)
            // The rest is appended once the buffer drops below the minimum.
            await setTime(8.5)
            expect(sourceBufferController.append).toHaveBeenCalledTimes(2)
            expect(
                sourceBufferController.setTimestampOffset
            ).toHaveBeenCalledOnceWith(0)
            expect(sourceBufferController.buffered.ranges).toEqual([[0, 10]])
        })
    })
})
