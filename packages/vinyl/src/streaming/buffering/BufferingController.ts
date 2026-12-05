/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    type AnyRecord,
    type Clearable,
    createAbortSlot,
    createDisposer,
    createLogPrefix,
    createTaskQueue,
    type Disposable,
    type Disposer,
    EventHostImpl,
    getFragmentRandomAccessTimes,
    getFragmentTimeRange,
    getLogLevel,
    getMp4InitTiming,
    isSilentError,
    LinkedList,
    logDebug,
    LogLevel,
    logVerbose,
    logWarn,
    type MediaTimeRange,
    type Mp4InitTiming,
    type ReadonlyEventHost,
    throttle,
} from '@amazon/vinyl-util'
import type { ReadonlyPlaybackController } from '../../playback/ReadonlyPlaybackController'
import type { SourceBufferController } from './SourceBufferController'
import type { ReadonlySegmentController } from '../SegmentController'
import type { SegmentReference } from '../SegmentReference'
import type { BasicErrorEvent } from '../../event/BasicErrorEvent'
import type { ChangeEvent } from '../../event/ChangeEvent'
import type { ContentType, MediaQualityMetadata } from '../MediaQualityMetadata'
import type { CodecUnsupportedEvent } from '../StreamingEventMap'
import { type MediaSourceController } from './MediaSourceController'
import { SEGMENT_START_AFFORDANCE } from '../SegmentController'
import { SourceBufferError } from './error/SourceBufferError'
import {
    denylistCodecsFromMimeType,
    denylistContainerFromMimeType,
} from './codecDenylist'
import type { AppendMode } from './AppendMode'
import {
    getMpegTsRandomAccessTimes,
    getMpegTsTimeRange,
} from '@amazon/vinyl-transmux'
import { mimeTypeEssence } from '../../util/media/containerOverrides'

/**
 * The interval to throttle polling the buffer.
 * Reset after a seek.
 * @private
 */
export const POLL_BUFFER_THROTTLE = 0.1

/**
 * If segments are too large to append, reduces the max append size.
 */
export const QUOTA_REACHED_SCALE = 0.8

/**
 * If quota exceeded errors are hit, the max append size will not be reduced below this value and the buffering
 * controller will be set to an erred state.
 */
export const MIN_APPEND_SIZE = 524288 // 512 * 1024

/**
 * If the content type does not match a config setting.
 */
export const DEFAULT_MAX_APPEND_SIZE = 10485760 // 10 * 1024 * 1024

/**
 * When buffering starts in 'segments' mode, a segment starting more than this
 * after the playhead, in seconds, is replaced by the previous segment.
 */
export const ALIGN_TOLERANCE = 0.001

/**
 * The maximum number of segments stepped over to find the one at the playhead
 * when buffering starts in 'segments' mode.
 */
export const MAX_ALIGN_STEPS = 8

/**
 * In 'segments' mode without a manifest-defined media time offset (HLS), the
 * anchored offset is kept while appended media continues the buffered range
 * within this tolerance, in seconds; otherwise it is re-anchored (e.g. at a
 * discontinuity).
 */
export const ANCHOR_TOLERANCE = 0.1

/**
 * In 'segments' mode without a manifest-defined media time offset (HLS), when
 * the browser buffers nothing of the first segment appended to an empty
 * buffer, it is re-placed this much later, in seconds, doubling on each retry
 * up to `MAX_ANCHOR_SHIFT`. A segment anchored at the start of the timeline
 * whose frames the browser presents slightly earlier than its computed time
 * range starts before the append window, and the browser drops its keyframe
 * and with it the whole GOP.
 */
export const MIN_ANCHOR_SHIFT = 0.05

/**
 * The largest shift applied to re-place a dropped segment, in seconds. See
 * `MIN_ANCHOR_SHIFT`.
 */
export const MAX_ANCHOR_SHIFT = 0.2

/**
 * A segment in the source buffer, with the presentation time range it was
 * appended at.
 */
interface BufferedSegment {
    readonly segment: SegmentReference<ArrayBuffer>

    /**
     * The presentation start time. In 'segments' mode this comes from the media
     * timestamps when they can be read; otherwise it's the manifest time.
     */
    readonly startTime: number

    /**
     * The presentation end time.
     */
    readonly endTime: number
}

/**
 * Where a segment is appended in 'segments' mode.
 */
interface SegmentPlacement {
    /**
     * The source buffer timestamp offset.
     */
    readonly offset: number
    readonly startTime: number
    readonly endTime: number

    /**
     * True if the segment is anchored at its manifest time (HLS) at the start
     * of the timeline from an empty buffer, and so can be re-placed later if
     * the browser drops it (see `MIN_ANCHOR_SHIFT`).
     */
    readonly retryable: boolean
}

/**
 * Parsed init segment timing, by init data.
 */
const initTimings = new WeakMap<ArrayBuffer, Mp4InitTiming | null>()

function getInitTiming(initData: ArrayBuffer): Mp4InitTiming | null {
    let timing = initTimings.get(initData)
    if (timing === undefined) {
        timing = getMp4InitTiming(initData)
        initTimings.set(initData, timing)
    }
    return timing
}

export interface BufferingControllerEventMap {
    /**
     * Dispatched when an error of severity warning or fatal occurred while buffering.
     */
    readonly error: BasicErrorEvent

    /**
     * Dispatched when the currently playing media encoding has changed.
     */
    readonly playbackQualityChange: ChangeEvent<MediaQualityMetadata | null>

    /**
     * Dispatched when the currently buffering quality changes.
     * This is dispatched before the segment is appended.
     */
    readonly bufferingQualityChange: ChangeEvent<MediaQualityMetadata | null>

    /**
     * The last segment has finished appending.
     */
    readonly bufferingEnded: AnyRecord

    /**
     * A codec the browser reported as supported failed to decode on append and
     * has been denylisted. Dispatched instead of `error` so the media can be
     * reloaded and fall back to a codec that decodes.
     */
    readonly codecUnsupported: CodecUnsupportedEvent
}

export interface BufferingController
    extends
        ReadonlyEventHost<BufferingControllerEventMap>,
        Clearable,
        Disposable {
    /**
     * The last error emitted.
     * Buffering will halt if this controller is in an error state.
     * Deactivating this controller will reset the error state.
     */
    readonly error: Error | null

    /**
     * The currently buffering media quality.
     * This is set immediately before a segment of a new quality is appended.
     *
     * Listen to {@link BufferingControllerEventMap.bufferingQualityChange} events for changes.
     */
    readonly bufferingQuality: MediaQualityMetadata | null

    /**
     * The currently playing media quality.
     *
     * Listen to {@link BufferingControllerEventMap.playbackQualityChange} events for changes.
     */
    readonly playbackQuality: MediaQualityMetadata | null

    /**
     * True if this buffering controller is active.
     */
    readonly active: boolean

    /**
     * True if the stream has buffered the last segment.
     */
    readonly bufferingEnded: boolean

    /**
     * Begins buffering.
     */
    activate(): void

    /**
     * Stops buffering.
     */
    deactivate(): void

    /**
     * If this controller is in an error state, resets and tries again.
     */
    reset(): void
}

/**
 * The measured source buffer quotas.
 */
const sourceBufferQuotas = new Map<string, number>()

/**
 * Clears the current estimated source buffer quota.
 * @private
 */
export function clearSourceBufferQuota() {
    sourceBufferQuotas.clear()
}

/**
 * Returns the measured source buffer quota for the given content type.
 * Will return null if the quota was never reached.
 *
 * @param contentType
 */
export function getSourceBufferQuota(contentType: ContentType): number | null {
    return sourceBufferQuotas.get(contentType) ?? null
}

/**
 * Returns where media before a segment's random access points can be removed
 * without affecting playback from them, in the media time of its timestamps:
 * the earliest presentation time of each group of frames decoded from one.
 * Null if they can't be read.
 */
function getRandomAccessTimes(
    segment: SegmentReference<ArrayBuffer>
): readonly number[] | null {
    if (mimeTypeEssence(segment.quality.mimeType) === 'video/mp2t') {
        return getMpegTsRandomAccessTimes(segment.data)
    }
    const timing = getInitTiming(segment.initData)
    return timing && getFragmentRandomAccessTimes(segment.data, timing)
}

export interface BufferingControllerImplDeps {
    readonly mediaSourceController: MediaSourceController
    readonly segmentController: ReadonlySegmentController
    readonly playbackController: ReadonlyPlaybackController
    readonly sourceBufferControllerFactory: () => SourceBufferController
}
export interface BufferingControllerImplOptions {
    /**
     * When the buffer falls below this time threshold, the next segment will be requested from the
     * segment controller and appended.
     * Default: 4s
     */
    readonly minBuffer: number

    /**
     * The maximum number of bytes to append at a time per content type.
     * Default: { audio: 10MiB, video: 150MiB }
     */
    readonly maxAppendSize: Partial<Record<ContentType, number>>

    /**
     * How appended media is positioned on the presentation timeline.
     * Default: 'segments'
     */
    readonly appendMode: AppendMode

    /**
     * Seconds of media to keep buffered behind the playhead. Media before it
     * is removed as buffering continues, freeing the browser's buffer quota.
     * The removal ends {@link BACK_BUFFER_MARGIN} before a random access point
     * (a keyframe) at least that margin before then, and before every frame
     * decoded from it, so nothing playback from it needs is removed: at least
     * this much stays buffered, more by up to the keyframe interval. Media
     * whose random access points can't be read (e.g. WebM, or video other than
     * H.264 and H.265 in MPEG-TS) isn't removed.
     * Default: Infinity (the browser evicts media once its quota is reached)
     */
    readonly backBuffer: number
}

/**
 * How far before a random access point a back buffer removal ends, and how
 * far before the back buffer that point is, in seconds: slack for where the
 * browser places media differing from its computed time (e.g. muxed tracks
 * ending apart, or 'sequence' mode). A browser removes the frames decoded from
 * removed ones up to the next random access point, so a removal ending late
 * would remove the start of the group of frames it ends in, and one recorded
 * early continues to the next.
 */
export const BACK_BUFFER_MARGIN = 0.2

/**
 * How far after the playhead the buffer may start and still count as buffered
 * from it, in seconds: e.g. the first frames presented a little after the
 * timeline start. Otherwise the buffered time is 0 there, and the whole stream
 * is appended before playback starts.
 */
const BUFFERED_TIME_TOLERANCE = 0.1

/**
 * The shortest buffered range, in seconds, the buffer clear check considers.
 */
const MIN_BUFFERED_RANGE = 0.001

/**
 * The least media, in seconds, a back buffer removal removes: smaller removals
 * are left for a later one.
 */
const MIN_BACK_BUFFER_REMOVAL = 1

const defaultBufferingControllerOptions = {
    minBuffer: 4.0,
    maxAppendSize: {
        audio: 10485760, // 10 * 1024 * 1024
        video: 157286400, // 150 * 1024 * 1024
    },
    appendMode: 'segments',
    backBuffer: Number.POSITIVE_INFINITY,
} as const satisfies BufferingControllerImplOptions

/**
 * The buffering controller is responsible for requesting and appending segments to the source
 * buffer controller.
 */
export class BufferingControllerImpl
    extends EventHostImpl<BufferingControllerEventMap>
    implements BufferingController, Disposable
{
    get [Symbol.toStringTag](): string {
        return `Buffering_${this.contentType}`
    }

    // Assigned in the constructor body: a field initializer runs before the
    // contentType param-property, so it would capture `undefined`.
    readonly logPrefix: string

    readonly options: BufferingControllerImplOptions
    private readonly mediaSourceController: MediaSourceController
    private readonly playbackController: ReadonlyPlaybackController
    private readonly segmentController: ReadonlySegmentController

    private sourceBufferController: SourceBufferController | null = null
    private decoderId: string | null = null

    /**
     * The currently buffered segments.
     */
    private buffered = new LinkedList<BufferedSegment>()
    private appendOffset = 0

    /**
     * The timestamp offset last set on the source buffer in 'segments' mode.
     */
    private timestampOffset: number | null = null

    /**
     * When buffering last started from an empty buffer: the playhead time,
     * and the start time the first segment was placed at.
     */
    private bufferedFrom: {
        readonly time: number
        readonly startTime: number
    } | null = null

    /**
     * Set when buffering starts from an empty buffer in 'segments' mode, until
     * an append leaves media in the source buffer: 'retry' while the first
     * segment may be re-placed later, otherwise 'check'.
     */
    private placementPending: 'retry' | 'check' | null = null

    /**
     * Added to the start of a retryable segment after the browser buffered
     * nothing of it (see `MIN_ANCHOR_SHIFT`), or null once the largest shift
     * failed and the segment was re-placed at its manifest time, until it is
     * appended.
     */
    private anchorShift: number | null = 0

    /**
     * Where the buffered media can be removed up to without affecting
     * playback from there (see {@link getRandomAccessTimes}), in presentation
     * time, ascending. Recorded only with a finite back buffer.
     */
    private randomAccessTimes: number[] = []

    /**
     * The currently buffering quality.
     */
    private _bufferingQuality: MediaQualityMetadata | null = null

    /**
     * If true and in a bufferingEnded state, the segment provider will be queried again.
     * This will be set to true after the segment controller reports a change event, indicating that there may be new
     * segments to append.
     */
    private reopen = false
    private _error: Error | null = null
    private _bufferingEnded = false

    private readonly queue = createTaskQueue()

    private disposer = createDisposer()
    private _active = false
    private activateDisposer: Disposer | null = null

    private readonly segmentAbort = createAbortSlot()

    constructor(
        readonly deps: BufferingControllerImplDeps,
        readonly contentType: ContentType,
        options?: Partial<BufferingControllerImplOptions>
    ) {
        super()
        this.logPrefix = createLogPrefix(`Buffering_${contentType}`)
        this.options = {
            ...defaultBufferingControllerOptions,
            ...options,
        }
        logDebug(this, 'constructed', this.options)
        this.mediaSourceController = deps.mediaSourceController
        this.playbackController = deps.playbackController
        this.segmentController = deps.segmentController
    }

    get active(): boolean {
        return this._active
    }

    /**
     * Activates the buffering controller, watching the playhead and segment controller.
     */
    activate() {
        if (this._active) return
        this._active = true
        logDebug(this, 'activate')
        this.activateDisposer = createDisposer()
        const { add } = this.activateDisposer
        this.sourceBufferController = add(
            this.deps.sourceBufferControllerFactory()
        )
        add(this.playbackController.on('timeUpdate', this.pollBuffer))
        add(
            this.playbackController.on('seeking', () => {
                this.reopen = true // prevents a no-op when 'ended'
                this.pollBufferImmediate()
            })
        )

        const onMediaSourceOpen = () => {
            logDebug(this, 'media source opened')
            this.pollBufferImmediate()
        }
        if (this.mediaSourceOpen) {
            onMediaSourceOpen()
        } else {
            add(this.mediaSourceController.on('sourceOpen', onMediaSourceOpen))
        }
        add(
            this.segmentController.on('change', () => {
                this.reopen = true
                this.pollBufferImmediate()
            })
        )
    }

    deactivate() {
        if (!this._active) return
        logDebug(this, 'deactivate')
        this.abortCurrentSegment()
        this.resetBufferedState()
        this.anchorShift = 0
        this.activateDisposer!.dispose()
        this.activateDisposer = null
        this.sourceBufferController = null
        this._active = false
    }

    reset(): void {
        if (!this._error) {
            logDebug(this, 'reset no-op')
            return
        }
        logDebug(this, 'reset')
        this._error = null
        this.pollBufferImmediate()
    }

    /**
     * Returns true if there are active operations.
     */
    get busy(): boolean {
        return this.queue.running > 0
    }

    /**
     * Resets the throttle and polls the buffer on the next frame.
     */
    private pollBufferImmediate = () => {
        if (!this.active) return
        this.pollBuffer.reset()
        setTimeout(() => {
            if (this.active) this.pollBuffer()
        })
    }

    /**
     * If buffered time reaches below minBuffer, request the segment for the next unbuffered
     * time and append.
     * @private
     */
    private readonly pollBuffer = this.disposer.add(
        throttle(
            () => {
                const time = this.playbackController.currentTime
                if (getLogLevel() === LogLevel.VERBOSE) {
                    logVerbose(
                        this,
                        `pollBuffer time: ${time}, bufferedTime: ${this.getBufferedTime()}, busy: ${this.busy}, error: ${this.error != null}, readyState: ${this.mediaSourceController.readyState}`
                    )
                }
                this.refreshHead()
                if (!this.shouldAppend()) return
                this.reopen = false
                if (this.needsBufferClear()) {
                    this.clear() // After the clear, the buffer state will reset and re-poll.
                    return
                }
                this.queue
                    .enqueue(() => this.appendNext())
                    .catch(this.handleError)
                    // An append has finished. Poll again on the next frame.
                    // The append either completed successfully, erred fatally (setting an error state),
                    // or erred silently (an abort).
                    .finally(this.pollBufferImmediate)
            },
            POLL_BUFFER_THROTTLE,
            {
                leading: true,
                trailing: true,
            }
        )
    )

    private shouldAppend(): boolean {
        return (
            this.active &&
            !this.busy &&
            !this.error &&
            !this.mediaSourceClosed &&
            (!this.bufferingEnded || this.reopen) &&
            // Return true if the current buffer is less than the minimum buffer and the playhead has not reached duration.
            this.getBufferedTime() <= this.options.minBuffer
        )
    }

    /**
     * The buffered segment at the playhead.
     */
    private get head(): BufferedSegment | undefined {
        return this.buffered.head?.value
    }

    /**
     * The most recently buffered segment.
     */
    private get tail(): BufferedSegment | undefined {
        return this.buffered.tail?.value
    }

    private get segmentsMode(): boolean {
        return this.options.appendMode === 'segments'
    }

    protected async appendNext(): Promise<void> {
        logVerbose(this, 'appendNext')
        const sourceBufferController = this.sourceBufferController!
        await this.removeBackBuffer()
        const time = this.playbackController.currentTime

        const tail = this.tail
        let streamingSegment: SegmentReference<ArrayBuffer> | null
        // If appendOffset is less than the last buffered segment size, this indicates a partial append, continue
        // buffering the last segment.
        if (tail && this.appendOffset < tail.segment.data.byteLength) {
            streamingSegment = tail.segment
        } else {
            streamingSegment = await this.segmentController.getSegment(
                // If buffering is a continuation from the previous segment, use its end time.
                // Otherwise, start streaming from slightly behind the playhead.
                tail?.segment.endTime ?? time - SEGMENT_START_AFFORDANCE,
                this.segmentAbort.value
            )
            // Align by media time where the manifest maps media time to
            // presentation time (DASH); otherwise (HLS) the playlist time is the
            // reference.
            if (
                streamingSegment?.mediaTimeOffset != null &&
                !tail &&
                this.segmentsMode
            ) {
                streamingSegment = await this.alignToTime(
                    streamingSegment,
                    time
                )
            }
            logVerbose(this, 'streamingSegment', streamingSegment)
            if (streamingSegment) this.appendOffset = 0
        }
        if (!streamingSegment) {
            await sourceBufferController.enqueue(() => {
                if (this.mediaSourceOpen) this.endBuffering()
            })
            return
        }
        this.bufferingQuality = streamingSegment.quality
        const reinitialized =
            this.decoderId !== streamingSegment.quality.decoderId
        if (reinitialized) {
            // Append the initialization segment before the media segment if the decoder
            // needs (re)-initialization.
            this.decoderId = null
            await sourceBufferController.appendInit(
                streamingSegment.initData,
                streamingSegment.quality.mimeType!
            )
            this.decoderId = streamingSegment.quality.decoderId
        }
        const firstAppend = this.appendOffset === 0
        let bufferedSegment: BufferedSegment = {
            segment: streamingSegment,
            startTime: streamingSegment.startTime,
            endTime: streamingSegment.endTime,
        }
        if (this.segmentsMode) {
            if (firstAppend) {
                const placement = this.placeSegment(streamingSegment, tail)
                if (placement.offset !== this.timestampOffset) {
                    await sourceBufferController.setTimestampOffset(
                        placement.offset
                    )
                    this.timestampOffset = placement.offset
                }
                bufferedSegment = {
                    segment: streamingSegment,
                    startTime: placement.startTime,
                    endTime: placement.endTime,
                }
                if (!tail) {
                    this.placementPending = placement.retryable
                        ? 'retry'
                        : 'check'
                }
            }
        } else if (!tail) {
            // Appending from an unbuffered position.
            await sourceBufferController.setTimestampOffset(
                streamingSegment.timestampOffset
            )
            // Record where the browser actually buffers it (see
            // checkPlacement), e.g. a muxed SourceBuffer whose buffered range
            // starts at its later track's first sample, so the gap before it
            // isn't cleared and re-appended in a loop.
            this.placementPending = 'check'
        } else if (reinitialized) {
            // Continue after the buffered segment, as sequence mode does. After a changeType, WebKit appends the next
            // segment at its media time instead, leaving a gap at a period boundary (see docs/ERRATA.md):
            // https://bugs.webkit.org/show_bug.cgi?id=327788
            await sourceBufferController.setTimestampOffset(tail.endTime)
        }

        const maxAppendSize = this.getMaxAppendSize(
            streamingSegment.quality.contentType!
        )

        const currentBitrate =
            streamingSegment.data.byteLength /
            (streamingSegment.endTime - streamingSegment.startTime)
        const appendSize =
            maxAppendSize - currentBitrate * this.getBufferedTime()
        if (appendSize <= 0) {
            // current buffered data is filling entire quota
            return
        }

        const byteLength = streamingSegment.data.byteLength
        // Measured against the bytes still to append rather than the whole
        // segment: the playhead draining the buffer widens the budget, which
        // would otherwise re-append what is already buffered.
        const remaining = byteLength - this.appendOffset
        if (remaining > appendSize) {
            const newOffset = this.appendOffset + appendSize
            const chunk = streamingSegment.data.slice(
                this.appendOffset,
                newOffset
            )
            await sourceBufferController.append(chunk)
            if (firstAppend) {
                this.buffered.push(bufferedSegment)
            }
            this.appendOffset = newOffset
            logVerbose(
                this,
                `appended chunk, this.appendOffset: ${this.appendOffset}`
            )
        } else {
            await sourceBufferController.append(
                firstAppend
                    ? streamingSegment.data
                    : streamingSegment.data.slice(this.appendOffset)
            )
            this.appendOffset = byteLength
            if (firstAppend) {
                this.buffered.push(bufferedSegment)
            }
        }
        if (this.appendOffset === byteLength) {
            this.recordRandomAccessTimes(this.tail!)
        }
        if (!tail) {
            if (firstAppend) {
                this.bufferedFrom = {
                    time,
                    startTime: bufferedSegment.startTime,
                }
            }
            this.refreshHead() // Update quality immediately if buffer was empty
        }
        if (this.placementPending) {
            this.checkPlacement(this.appendOffset === byteLength)
        }
    }

    /**
     * After an append while buffering from an empty buffer, checks that the
     * browser buffered the media (in 'sequence' mode, only records where). The browser's timing may
     * differ from the computed media time range (e.g. edit lists, rounding),
     * so the buffer may start other than where the segment was placed; the
     * buffer clear check uses where it actually starts, so re-appending
     * doesn't loop. If nothing was buffered once the segment is fully
     * appended, the browser dropped the media: an anchored first segment is
     * re-placed later, and otherwise buffering continues with the next
     * segment.
     *
     * @param complete True if the segment has been fully appended.
     */
    private checkPlacement(complete: boolean): void {
        const buffered = this.sourceBufferController!.buffered
        if (!buffered.empty) {
            this.placementPending = null
            this.anchorShift = 0
            this.bufferedFrom = {
                ...this.bufferedFrom!,
                startTime: buffered.ranges[0][0],
            }
            return
        }
        if (!complete) return
        const shift = this.anchorShift
        if (this.placementPending === 'retry' && shift !== null) {
            // Past the largest shift, don't leave the track shifted from the
            // others for nothing.
            this.anchorShift =
                shift >= MAX_ANCHOR_SHIFT
                    ? null
                    : shift > 0
                      ? shift * 2
                      : MIN_ANCHOR_SHIFT
            logWarn(
                this,
                `the segment placed at ${this.tail!.startTime.toFixed(4)} buffered nothing; re-placing it ` +
                    (this.anchorShift === null
                        ? 'at its manifest time and continuing with the next segment'
                        : `${this.anchorShift}s later`)
            )
            this.clear()
            return
        }
        this.anchorShift ??= 0
        this.placementPending = 'check'
    }

    /**
     * Returns the segment's media time range from its timestamps, or null if
     * they can't be read (e.g. WebM).
     */
    private getMediaTimeRange(
        segment: SegmentReference<ArrayBuffer>
    ): MediaTimeRange | null {
        if (mimeTypeEssence(segment.quality.mimeType) === 'video/mp2t') {
            return getMpegTsTimeRange(segment.data)
        }
        const timing = getInitTiming(segment.initData)
        return timing && getFragmentTimeRange(segment.data, timing)
    }

    /**
     * Returns where a segment is appended in 'segments' mode: the media
     * timestamps offset by the manifest's media time offset (DASH), or, without
     * one (HLS), by an offset anchored so the segment starts at its manifest
     * time, kept while appends continue the buffered range.
     *
     * @param segment The segment to place.
     * @param tail The last buffered segment, if the append continues it.
     */
    private placeSegment(
        segment: SegmentReference<ArrayBuffer>,
        tail: BufferedSegment | undefined
    ): SegmentPlacement {
        const range = this.getMediaTimeRange(segment)
        let offset: number
        let retryable = false
        if (segment.mediaTimeOffset != null) {
            offset = segment.mediaTimeOffset
        } else if (range) {
            // Only near the start of the timeline can frames presented slightly
            // early fall before the append window and be dropped.
            retryable = !tail && segment.startTime < MAX_ANCHOR_SHIFT
            const expectedStart =
                tail?.endTime ??
                segment.startTime + (retryable ? (this.anchorShift ?? 0) : 0)
            const current = this.timestampOffset
            offset =
                tail &&
                current != null &&
                Math.abs(current + range.start - expectedStart) <=
                    ANCHOR_TOLERANCE
                    ? current
                    : expectedStart - range.start
        } else {
            offset = segment.timestampOffset
        }
        return {
            offset,
            startTime: range ? offset + range.start : segment.startTime,
            endTime: range ? offset + range.end : segment.endTime,
            retryable,
        }
    }

    /**
     * When buffering starts in 'segments' mode, returns the segment whose media
     * covers `time`. The manifest's segment times may be approximate (e.g.
     * `SegmentList@duration`), so the segment it picks can start after or end
     * before the playhead; steps to the previous or next segment until one
     * covers it.
     */
    private async alignToTime(
        segment: SegmentReference<ArrayBuffer>,
        time: number
    ): Promise<SegmentReference<ArrayBuffer>> {
        let current = segment
        let prior = segment
        let direction = 0
        for (let i = 0; i < MAX_ALIGN_STEPS; i++) {
            const { startTime, endTime } = this.placeSegment(current, undefined)
            const step =
                startTime > time + ALIGN_TOLERANCE && current.startTime > 0
                    ? -1
                    : endTime <= time
                      ? 1
                      : 0
            if (step === 0) break
            if (step === -direction) {
                // The media has a gap at the playhead; use the later segment.
                if (step > 0) current = prior
                break
            }
            direction = step
            const next = await this.segmentController.getSegment(
                step < 0
                    ? current.startTime -
                          SEGMENT_START_AFFORDANCE -
                          ALIGN_TOLERANCE
                    : current.endTime,
                this.segmentAbort.value
            )
            if (
                !next ||
                (step < 0
                    ? next.startTime >= current.startTime
                    : next.startTime <= current.startTime)
            )
                break
            logDebug(
                this,
                `aligned to the ${step < 0 ? 'previous' : 'next'} segment for time: ${time.toFixed(4)}`
            )
            prior = current
            current = next
        }
        return current
    }

    /**
     * With a finite back buffer, records where a fully appended segment can
     * be removed up to (see {@link randomAccessTimes}). They are placed by the
     * earlier of where the segment was placed and where the buffer ends, so a
     * removal ends early rather than late if the browser buffered it other
     * than computed (e.g. 'sequence' mode drifting from the manifest's times).
     * If they can't be read, the last recorded one is dropped too: the segment
     * may continue the group of frames it starts.
     */
    private recordRandomAccessTimes(buffered: BufferedSegment): void {
        if (!Number.isFinite(this.options.backBuffer)) return
        const segment = buffered.segment
        const range = this.getMediaTimeRange(segment)
        const times = range && getRandomAccessTimes(segment)
        const ranges = this.sourceBufferController!.buffered.ranges
        if (!times || ranges.length === 0) {
            this.randomAccessTimes.pop()
            return
        }
        // Media time to presentation time.
        const offset = Math.min(
            buffered.startTime - range.start,
            ranges[ranges.length - 1][1] - range.end
        )
        for (const time of times) {
            const placed = time + offset
            // A segment placed at or before what is recorded (e.g. re-placed
            // after the browser dropped it) supersedes it.
            while ((this.randomAccessTimes.at(-1) ?? -Infinity) >= placed)
                this.randomAccessTimes.pop()
            this.randomAccessTimes.push(placed)
        }
    }

    /**
     * Removes the media more than the back buffer behind the playhead, up to
     * {@link BACK_BUFFER_MARGIN} before the last random access point at or
     * before then.
     */
    private async removeBackBuffer(): Promise<void> {
        const backBuffer = this.options.backBuffer
        if (!Number.isFinite(backBuffer) || !this.mediaSourceOpen) return
        // Where the browser buffered a random access point may be up to the
        // margin from where it's recorded: one recorded early means the
        // removal continues to the next random access point (see
        // BACK_BUFFER_MARGIN), which must not be within the back buffer.
        const cutoff =
            this.playbackController.currentTime -
            Math.max(0, backBuffer) -
            BACK_BUFFER_MARGIN
        const times = this.randomAccessTimes
        // The last random access point at or before the cutoff, but the last
        // recorded: the group of frames it starts may continue in the next
        // segment, with frames presented before it.
        let index = -1
        while (index + 2 < times.length && times[index + 1] <= cutoff) index++
        if (index < 0) return
        const end = times[index] - BACK_BUFFER_MARGIN
        const buffered = this.sourceBufferController!.buffered
        if (buffered.empty) return
        const start = buffered.ranges[0][0]
        if (end - start < MIN_BACK_BUFFER_REMOVAL) return
        logDebug(
            this,
            `removing the back buffer: ${start.toFixed(4)}-${end.toFixed(4)}`
        )
        // The removed media's random access points, but the one it ends
        // before.
        times.splice(0, index)
        await this.sourceBufferController!.remove(0, end)
    }

    private abortCurrentSegment() {
        this.segmentAbort.abort()
    }

    /**
     * Checks if the playhead has progressed past the current head segment and shifts the linked list.
     * Updates the playback quality if changed.
     */
    private refreshHead() {
        const head = this.head
        const tail = this.tail
        const time = this.playbackController.currentTime
        if (head && time >= head.endTime && head !== tail) {
            // The playhead has passed the end of the head segment.
            this.buffered.shift()
        }
        this.playbackQuality = this.head?.segment.quality ?? null
    }

    private getMaxAppendSize(contentType: ContentType): number {
        const maxAppendSize =
            this.options.maxAppendSize[contentType] ?? DEFAULT_MAX_APPEND_SIZE
        const sourceBufferQuota = sourceBufferQuotas.get(contentType)
        return sourceBufferQuota == null
            ? maxAppendSize
            : Math.min(sourceBufferQuota, maxAppendSize)
    }

    private _playbackQuality: MediaQualityMetadata | null = null

    get playbackQuality(): MediaQualityMetadata | null {
        return this._playbackQuality
    }

    /**
     * Returns the quality currently buffering.
     */
    get bufferingQuality(): MediaQualityMetadata | null {
        return this._bufferingQuality
    }

    private set bufferingQuality(value: MediaQualityMetadata | null) {
        const previous = this._bufferingQuality
        if (value?.qualityId === previous?.qualityId) return
        this._bufferingQuality = value
        logDebug(this, 'bufferingQualityChange', value)
        this.dispatch('bufferingQualityChange', {
            previous,
            current: value,
        })
    }

    /**
     * Sets the current playback quality and emits a playbackQualityChange event.
     * No-ops if quality id has not changed.
     */
    private set playbackQuality(value: MediaQualityMetadata | null) {
        const previous = this._playbackQuality
        if (value?.qualityId === previous?.qualityId) return
        this._playbackQuality = value
        logDebug(this, 'playbackQualityChange', value)
        this.dispatch('playbackQualityChange', {
            previous,
            current: value,
        })
    }

    /**
     * The last error emitted.
     * Buffering will halt if this controller is in an error state.
     * Deactivating this controller will reset the error state.
     */
    get error(): Error | null {
        return this._error
    }

    /**
     * Returns true if the media source's ready state is 'open'
     */
    private get mediaSourceOpen(): boolean {
        return this.mediaSourceController.readyState === 'open'
    }

    /**
     * Returns true if the media source's ready state is 'closed'
     */
    private get mediaSourceClosed(): boolean {
        return this.mediaSourceController.readyState === 'closed'
    }

    /**
     * Returns true if the last segment has been appended.
     */
    get bufferingEnded(): boolean {
        return this._bufferingEnded
    }

    private readonly handleError = (error: Error) => {
        if ('name' in error && error.name === 'QuotaExceededError') {
            const contentType = this.bufferingQuality?.contentType
            if (contentType) {
                const newAppendSize =
                    this.getMaxAppendSize(contentType) * QUOTA_REACHED_SCALE
                if (newAppendSize >= MIN_APPEND_SIZE) {
                    sourceBufferQuotas.set(contentType, newAppendSize)
                    logWarn(
                        this,
                        'QuotaExceededError, new source buffer limit:',
                        (newAppendSize / 1024 / 1024).toFixed(1) + ' MiB'
                    )
                    const sourceBufferController = this.sourceBufferController
                    if (sourceBufferController) {
                        this.clear()
                    }
                    return // If the quota size was successfully reduced, do not err and try again.
                }
            }
        }
        if (this.tryCodecFallback(error)) {
            // The failing codec was denylisted and playback will retry with a
            // different quality; do not enter an error state.
            return
        }
        if (!isSilentError(error)) {
            // Set this controller to an error state. If in an error state, buffering will
            // not continue.
            this._error = error
            this.dispatch('error', {
                target: this,
                error,
            })
        }
    }

    /**
     * Attempts to recover from a SourceBuffer decode/append failure caused by a
     * codec the browser reported as supported but cannot actually decode.
     *
     * Denylists the failing quality's codec so subsequent quality selection
     * avoids it, then clears and retries. Returns true when a fallback was
     * initiated (the caller should not enter an error state), false otherwise.
     *
     * Guards against loops: recovery only proceeds when the codec was newly
     * denylisted. A repeat failure for an already-denylisted codec (e.g. a
     * single-codec stream with no alternative) returns false and falls through
     * to the normal error path, so playback errors out rather than looping.
     */
    private tryCodecFallback(error: Error): boolean {
        if (!(error instanceof SourceBufferError)) return false
        const quality = this.bufferingQuality
        const mimeType = quality?.mimeType
        const contentType = quality?.contentType
        if (!mimeType || !contentType) return false
        if (mimeTypeEssence(mimeType) === 'video/mp2t') {
            // A natively appended MPEG-TS failure denylists the container
            // (never the codecs: transmuxed to fMP4, they may decode). Once it
            // is denylisted, MPEG-TS is always transmuxed, so the reload can't
            // fail natively again. A failure after another player denylisted
            // it reloads too.
            denylistContainerFromMimeType(mimeType)
            logWarn(
                this,
                'MPEG-TS append failed; denylisting the container and requesting reload:',
                mimeType
            )
        } else {
            // Returns false if every codec was already denylisted, which
            // bounds recovery to one attempt per codec.
            if (!denylistCodecsFromMimeType(mimeType, contentType)) return false
            logWarn(
                this,
                'SourceBuffer append failed; denylisting codec and requesting reload:',
                mimeType
            )
        }
        // A decode failure poisons the MediaSource, so in-place recovery is not
        // possible. Signal a recoverable codec failure; the player reloads the
        // track, and the denylist steers selection to a codec that decodes.
        this.dispatch('codecUnsupported', { mimeType, contentType })
        return true
    }

    /**
     * Returns the amount of time buffered at the current media position.
     * @private
     */
    getBufferedTime(): number {
        if (!this.active) return 0
        const time = this.playbackController.currentTime
        const range = this.sourceBufferController!.buffered.getRangeAt(
            time,
            BUFFERED_TIME_TOLERANCE
        )
        if (!range) return 0
        return range[1] - time
    }

    /**
     * Returns true if the playhead has become disconnected from the continuous buffer.
     */
    private needsBufferClear(): boolean {
        // Slivers left by a removal are ignored: Firefox leaves a few
        // nanoseconds buffered at a changeType boundary, which no clear
        // removes, so clearing for them would loop.
        const range = Array.from(
            this.sourceBufferController!.buffered.ranges
        ).find(([start, end]) => end - start >= MIN_BUFFERED_RANGE)
        if (!range) return false
        const time = this.playbackController.currentTime
        // The source buffer allows multiple ranges, but buffering produces a
        // single contiguous range in practice.
        if (time > range[1] + 0.5) return true
        if (time >= range[0] - 0.01) return false
        // The playhead is before the buffer. If buffering started for a time at
        // or before the playhead and the buffer still begins where its first
        // segment was placed, the gap is in the media itself (e.g. a first
        // frame presented after its segment's start). Re-appending would place
        // the media the same way, so clearing would loop.
        const from = this.bufferedFrom
        return (
            from == null ||
            time < from.time - 0.01 ||
            range[0] > from.startTime + 0.01
        )
    }

    /**
     * Cancels any currently buffering fragments and clears the source buffer.
     */
    clear(): void {
        if (!this.active) return
        logDebug(this, 'clear')
        this.abortCurrentSegment()
        // Enqueue clearing the buffer and buffered list.
        this.queue
            .enqueue(this.finishAndClearBuffers)
            .catch(this.handleError)
            .finally(() => {
                this.resetBufferedState()
                this.pollBufferImmediate()
            })
    }

    private endBuffering(): void {
        logDebug(this, 'bufferingEnded')
        this._bufferingEnded = true
        this.bufferingQuality = null
        this.dispatch('bufferingEnded', {})
    }

    private resetBufferedState() {
        this.decoderId = null
        this.timestampOffset = null
        this.bufferedFrom = null
        this.placementPending = null
        this.appendOffset = 0
        this.randomAccessTimes = []
        this.buffered.clear()
        this._bufferingEnded = false
        this.bufferingQuality = null
        this.playbackQuality = null
    }

    /**
     * Finish any partial appends and clear the source buffer.
     */
    private finishAndClearBuffers = async () => {
        if (!this.active) return
        logVerbose(this, 'finishAndClearBuffers')
        await this.sourceBufferController!.clear()
        logVerbose(this, 'finishAndClearBuffers complete')
    }

    get disposed(): boolean {
        return this.disposer.disposed
    }

    dispose() {
        this.deactivate()
        super.dispose()
        this.disposer.dispose()
    }
}
