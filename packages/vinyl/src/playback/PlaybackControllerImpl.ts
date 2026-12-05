/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { number, object, type ObjectSchema } from '@amazon/vinyl-validation'
import {
    Abort,
    AbortError,
    createAbortSlot,
    type ReadonlyAbort,
    Browser,
    clamp,
    closeTo,
    createDisposer,
    createTimeRangesReader,
    DomEventHost,
    ErrorLevel,
    ErrorOrigin,
    EventHostImpl,
    hasBrowser,
    logDebug,
    logInfo,
    logWarn,
    nextEventAsPromise,
    noop,
    onAny,
    ownKeys,
    type ReadonlyEventHost,
    type ReadonlyRanges,
    TimeoutSlot,
    toLowerCase,
    withAbort,
    withTimeout,
} from '@amazon/vinyl-util'
import { LIVE_DURATION, type PlaybackController } from './PlaybackController'
import {
    type PlaybackControllerEventMap,
    PlaybackReadyState,
    playedReasons,
    waitedReasons,
} from './ReadonlyPlaybackController'
import { createStallDetector } from './createStallDetector'
import { createStallMonitor } from './createStallMonitor'
import { InvalidSeekError } from './error/InvalidSeekError'
import { playbackStateLoggingHandler } from './logging/playbackStateLoggingHandler'
import { createChangeEventTrigger } from '../event/ChangeEvent'
import { nextHasMetadata } from './nextHasMetadata'
import type { LoudnessNormalizationController } from './loudness/LoudnessNormalizationController'
import { ReportableMediaError } from './error/ReportableMediaError'

export interface PlaybackControllerImplOptions {
    /**
     * An affordance when comparing the last currentTime and the new currentTime after a seek.
     * Most browsers have around 30-40 time updates per second, but some constrained devices only
     * have a few. This value needs to be large enough where the last timeupdate in a looping track
     * is at currentTime >= duration - LOOP_TIME_AFFORDANCE.
     * Default: 2
     */
    readonly loopTimeAffordance: number

    /**
     * The minimum number of seconds before the end of the next seekable range allowed for a seek
     * operation. Some browsers will never complete a seek operation if the seek is too close to
     * this end range.
     * Default: getMinSeekableBufferDefault(), which is 2 on Chromium and 5 elsewhere.
     */
    readonly minSeekableBuffer: number

    /**
     * The number of seconds before the promise returned by play() is rejected, counted from the
     * call: the wait for metadata and the media element's response share it.
     * Default: 30
     */
    readonly playTimeout: number

    /**
     * The number of seconds before the promise returned by seek() is rejected.
     * Default: 30
     */
    readonly seekTimeout: number

    /**
     * The number of seconds the play head must be frozen while playing before a stall is reported
     * via the `stallEntered`/`stallEnded` events.
     * Default: 1
     */
    readonly stallThreshold: number
}

export const playbackControllerImplOptionsValidator: ObjectSchema<
    Partial<PlaybackControllerImplOptions>
> = object({
    loopTimeAffordance: number().gte(0).optional(),
    // Negative (the default) picks the platform's default.
    minSeekableBuffer: number().finite().optional(),
    playTimeout: number().gt(0).optional(),
    seekTimeout: number().gt(0).optional(),
    stallThreshold: number().gt(0).optional(),
})

export const defaultPlaybackControllerImplOptions = {
    loopTimeAffordance: 2,
    minSeekableBuffer: -1, // Default comes from getMinSeekableBufferDefault()
    playTimeout: 30,
    seekTimeout: 30,
    stallThreshold: 1,
} as const satisfies PlaybackControllerImplOptions

/**
 * Safari and Edge Legacy cannot reliably seek close to the end of a seekable range.
 * Firefox can but if the playhead reaches the end of track before the media stream is closed, an 'ended' event
 * will never fire.
 */
export function getMinSeekableBufferDefault() {
    return !hasBrowser(Browser.CHROMIUM) ? 5 : 2
}

/**
 * Re-issue a seek up to this many times when it lands outside tolerance of the target (some WebKit
 * versions report `seeked` at the pre-seek position) or when it never completes (see
 * {@link SEEK_ATTEMPT_TIMEOUT}).
 */
const SEEK_RETRY_LIMIT = 2

/**
 * Seconds to wait for `seeked` before treating a seek attempt as stuck. WebKit can leave a seek on
 * a freshly-attached, never-decoded source pending forever (observed on iOS Safari); on a stuck
 * attempt the decoder is warmed with play() and the seek re-issued. Comfortably above a normal
 * seek's completion time so a slow-but-valid seek isn't cut short.
 */
const SEEK_ATTEMPT_TIMEOUT = 4

export interface PlaybackControllerImplDeps {
    readonly media: HTMLMediaElement
    readonly loudnessNormalizationController: LoudnessNormalizationController
}

export class PlaybackControllerImpl
    extends EventHostImpl<PlaybackControllerEventMap>
    implements PlaybackController
{
    private readonly loudnessNormalizationController: LoudnessNormalizationController
    get [Symbol.toStringTag](): string {
        return 'PlaybackControllerImpl'
    }

    private _error: Error | null = null
    private readonly media: HTMLMediaElement
    // The video element's map: a superset of the media element's, adding the
    // picture-in-picture events (which an audio element never fires).
    private readonly domEvents: DomEventHost<HTMLVideoElementEventMap>
    private readonly disposer = createDisposer()
    private _playing = false
    private _seeking = false
    private _waiting = false

    private readonly seekAbortSlot = createAbortSlot()

    // Stops the stall detector started after the last seek, if any.
    private stopStallDetection: (() => void) | null = null

    // default user volume (0.0 to 1.0 scale)
    private userVolume: number = 1.0
    private _pendingPlay: Promise<void> | null = null
    private playAbort: Abort | null = null

    readonly options: PlaybackControllerImplOptions

    constructor(
        deps: PlaybackControllerImplDeps,
        options?: Partial<PlaybackControllerImplOptions>
    ) {
        super()
        this.options = {
            ...defaultPlaybackControllerImplOptions,
            minSeekableBuffer: getMinSeekableBufferDefault(),
            ...options,
        }
        this.loudnessNormalizationController =
            deps.loudnessNormalizationController
        logInfo(this, 'constructed', this.options)
        this.media = deps.media

        const { add } = this.disposer
        add(() => {
            this.seekAbortSlot.abort()
            this.stopStallDetection?.()
        })

        this.domEvents = add(
            new DomEventHost<HTMLVideoElementEventMap>(deps.media)
        )

        // Log media events.
        add(playbackStateLoggingHandler(this))

        // Reports media errors
        this.domEvents.on('error', (_) => {
            const error = new ReportableMediaError(this.media.error)
            if (error.level === ErrorLevel.SILENT) {
                // Not a fatal error, log and ignore
                logInfo(this, error.message)
                return
            }
            this._error = error
            this.dispatch('error', {
                target: this,
                error,
            })
        })

        this.initializeEvents()

        // Detect and report play-head stalls (frozen while playing) via
        // stallEntered/stallEnded, independent of the recovery stall detector.
        add(
            createStallMonitor(
                this,
                {
                    onStallEntered: () => this.dispatch('stallEntered', {}),
                    onStallEnded: (info) => this.dispatch('stallEnded', info),
                },
                { stallThreshold: this.options.stallThreshold }
            )
        )

        // Listen for loudness normalization changes
        add(
            this.loudnessNormalizationController.on('change', () => {
                this.refreshVolume()
            })
        )
    }

    /**
     * Updates volume with loudness gain, on the mediaElement.
     * @private
     */
    private refreshVolume(): void {
        const effectiveVolume =
            this.userVolume * this.loudnessNormalizationController.gain
        this.media.volume = Math.min(1.0, effectiveVolume) // valid range (0-1)
        logDebug(this, 'refreshVolume', {
            userVolume: this.userVolume,
            lnGain: this.loudnessNormalizationController.gain,
            effectiveVolume: this.media.volume,
        })
    }

    /**
     * Listens to select events on the media element, redispatching as playback state events.
     * @private
     */
    private initializeEvents() {
        this.initializePlainEvents()
        this.initializeChangeEvents()
        this.initializeOperationEvents()
        this.initializeMutedEvent()
        this.initializeLoopedEvent()
        this.initializeReadyStateChangeEvent()
        this.initializeSeekWaitingEvent()
        this.initializeSeekPlayingEvent()
    }

    /**
     * Re-dispatches the plain DOM events without extra information.
     *
     * @private
     */
    private initializePlainEvents() {
        // Re-dispatch html media element events exposed on the playback controller as empty events.
        for (const key of [
            'abort',
            'canPlay',
            'canPlayThrough',
            'emptied',
            'ended',
            'enterPictureInPicture',
            'leavePictureInPicture',
            'loadStart',
            'loadedData',
            'loadedMetadata',
            'pause',
            'play',
            'playing',
            'resize',
            'seeking',
            'waiting',
            'waitingForKey',
        ] as const) {
            this.domEvents.on(toLowerCase(key), () => {
                // Either may already have been dispatched; see initializeSeekWaitingEvent and
                // initializeSeekPlayingEvent.
                if (key === 'waiting' && this._waiting) return
                if (key === 'playing' && this._playing) return
                this.dispatch(key, {})
            })
        }

        // Keep specific event information for progress events.

        this.domEvents.on('progress', (e) => {
            this.dispatch('progress', { loaded: e.loaded, total: e.total })
        })
    }

    /**
     * Delegates the DOM events with additional information about what the previous and current
     * values are.
     * @private
     */
    private initializeChangeEvents() {
        const changeEventGetters = {
            durationChange: () => this.duration,
            timeUpdate: () => this.currentTime,
            volumeChange: () => this.volume,
            rateChange: () => this.playbackRate,
        } as const
        for (const key of ownKeys(changeEventGetters)) {
            this.domEvents.on(
                toLowerCase(key),
                createChangeEventTrigger(changeEventGetters[key], (event) => {
                    this.dispatch(key, event)
                })
            )
        }
    }

    /**
     * Operation events provide an easy way to listen for the terminus of a state.
     * For example after a 'waiting' event, there are several different events that indicate that
     * the waiting has finished, and this API provides those events conflated into a single
     * 'waited' event.
     * @private
     */
    private initializeOperationEvents() {
        // seeking state + seeked event
        // media element has a seeked event, add operation details and set state.
        this.operationEvent(
            this.domEvents,
            'seeking',
            // A seeked event may not be emitted in certain cases such as changing tracks before the seek can finish.
            ['seeked', 'emptied'],
            () => (this._seeking = true),
            (info) => {
                this._seeking = false
                this.dispatch('seeked', info)
            }
        )

        // waiting state + waited event
        this.operationEvent(
            this,
            'waiting',
            waitedReasons,
            () => (this._waiting = true),
            (info) => {
                this._waiting = false
                this.dispatch('waited', info)
            }
        )

        // Only advance the observed position forward; a backward timeUpdate
        // (e.g. one arriving just before a backward seek) must not shrink a
        // play's measured progress.
        let lastKnownTime = this.currentTime
        this.on('timeUpdate', () => {
            if (this.currentTime > lastKnownTime)
                lastKnownTime = this.currentTime
        })

        // playing state + played event
        let startedTime = 0
        this.operationEvent(
            this,
            'playing',
            playedReasons,
            () => {
                this._playing = true
                startedTime = this.currentTime
                lastKnownTime = startedTime
            },
            (info) => {
                this._playing = false
                this.dispatch('played', {
                    ...info,
                    playbackTime: lastKnownTime - startedTime,
                })
            }
        )
    }

    /**
     * When going into a state from a beginEvent, dispatches endEvent when any of the endEvents
     * is dispatched.
     *
     * This allows consumers of the playback state to listen for the exit of a state without
     * needing to know every event that ends that state.
     *
     * @param host The event host emitting the primary events.
     * @param beginEvent The event that enters a state.
     * @param endEvents A list of events that exits the entered state.
     * @param onBegin Invoked when the operation has begun.
     * @param onEnd Invoked when the operation has completed.
     */
    private operationEvent<EventMap, const EndEvent extends keyof EventMap>(
        host: ReadonlyEventHost<EventMap>,
        beginEvent: keyof EventMap,
        endEvents: readonly EndEvent[],
        onBegin: () => void,
        onEnd: (info: {
            started: number
            ended: number
            duration: number
            reason: EndEvent
        }) => void
    ) {
        let startedAt = 0
        let started = false
        host.on(beginEvent, () => {
            onBegin()
            started = true
            startedAt = Date.now()
        })
        onAny(host, endEvents, (_, event) => {
            if (started) {
                started = false
                const now = Date.now()
                onEnd({
                    started: startedAt,
                    ended: now,
                    duration: (now - startedAt) / 1000,
                    reason: event,
                })
            }
        })
    }

    /**
     * Dispatches a 'mutedChange' event when 'muted' state has changed.
     *
     * The DOM element only provides a 'volumeChange' event, which is filtered to watch when
     * muted has changed.
     *
     * @private
     */
    private initializeMutedEvent() {
        const { add } = this.disposer
        let previousMuted = this.muted

        // Dispatches a mutedChange event if the muted property changed since the last check.
        const maybeDispatchMutedChange = () => {
            if (this.muted === previousMuted) return
            previousMuted = this.muted
            this.dispatch('mutedChange', {
                previous: !this.muted,
                current: this.muted,
            })
        }
        const mutedTimeoutSlot = add(new TimeoutSlot())
        this.on('volumeChange', () => {
            maybeDispatchMutedChange()
            // The volumechange event may be emitted before the muted property change.
            // This has been observed on legacy edge and as a rare occurrence for Chrome.
            mutedTimeoutSlot.set(maybeDispatchMutedChange, 0.2)
        })
    }

    /**
     * Dispatches a looped event if loop is true and playback wraps back to the start.
     * Safari emits timeupdate events at duration and then 0 before the seeking event
     * Other browsers emit the seeking before the timeupdate near zero.
     * Firefox timeupdate after the loop is near zero, not exactly.
     *
     * @private
     */
    private initializeLoopedEvent() {
        let lastTime = 0
        this.on('timeUpdate', () => {
            if (
                this.loop &&
                !this.paused &&
                this.currentTime <= this.options.loopTimeAffordance &&
                lastTime >= this.duration - this.options.loopTimeAffordance
            ) {
                if (hasBrowser(Browser.FIREFOX)) {
                    // Firefox does not emit a 'playing' event after a loop, fabricate one.
                    logDebug(this, 'fabricating Firefox playing event on loop')
                    this.dispatch('playing', {})
                }
                this.dispatch('looped', {})
            }
            lastTime = this.currentTime
        })
    }

    get buffered(): ReadonlyRanges {
        return createTimeRangesReader(this.media.buffered)
    }

    get currentTime(): number {
        return this.media.currentTime
    }

    get currentTimePercent(): number {
        return this.duration > 0 ? this.currentTime / this.duration : 0
    }

    get defaultPlaybackRate(): number {
        return this.media.defaultPlaybackRate
    }

    set defaultPlaybackRate(value: number) {
        logDebug(this, `defaultPlaybackRate set to ${value}`)
        this.media.defaultPlaybackRate = value
    }

    get duration(): number {
        if (this.media.duration >= LIVE_DURATION)
            return Number.POSITIVE_INFINITY
        return this.media.duration
    }

    get ended(): boolean {
        return this.media.ended
    }

    get error(): Error | null {
        return this._error
    }

    get loop(): boolean {
        return this.media.loop
    }

    set loop(value: boolean) {
        logDebug(this, `loop set to ${value}`)
        this.media.loop = value
    }

    get muted(): boolean {
        return this.media.muted
    }

    set muted(value: boolean) {
        logDebug(this, `muted set to ${value}`)
        this.media.muted = value
    }

    get networkState(): number {
        return this.media.networkState
    }

    get paused(): boolean {
        return this.media.paused
    }

    get playbackRate(): number {
        return this.media.playbackRate
    }

    set playbackRate(value: number) {
        logDebug(this, `playbackRate set to ${value}`)
        this.media.playbackRate = value
    }

    get playing(): boolean {
        return this._playing
    }

    get preservesPitch(): boolean {
        return this.media.preservesPitch
    }

    set preservesPitch(value: boolean) {
        logDebug(this, `preservesPitch set to ${value}`)
        this.media.preservesPitch = value
    }

    get readyState(): PlaybackReadyState {
        return this.media.readyState
    }

    get seekable(): ReadonlyRanges {
        return createTimeRangesReader(this.media.seekable)
    }

    get seeking(): boolean {
        return this._seeking
    }

    get volume(): number {
        return this.userVolume
    }

    set volume(value: number) {
        logDebug(this, `volume set to ${value}`)
        this.userVolume = value
        this.refreshVolume()
    }

    get waiting(): boolean {
        return this._waiting
    }

    pause(): void {
        logDebug(this, 'pause')
        this.playAbort?.abort(
            new AbortError(
                'The play() request was interrupted by a call to pause().'
            )
        )
        this.pendingPlay = null
        this.media.pause()
    }

    private get pendingPlay(): Promise<void> | null {
        return this._pendingPlay
    }

    private set pendingPlay(value: Promise<void> | null) {
        this._pendingPlay = value
        this.dispatch('playIsPendingChange', {
            previous: value == null,
            current: value != null,
        })
    }

    /**
     * Starts (or restarts) the stall detector: recovers a play head that stays frozen when it
     * should be advancing — some WebKit versions never resume after a seek or a play, e.g. after a
     * buffer-flushing seek. Superseded by the next seek/play and stopped on dispose.
     * @private
     */
    private startStallDetection() {
        this.stopStallDetection?.()
        this.stopStallDetection = createStallDetector(this.media, {
            fabricatePlaying: () => this.dispatch('playing', {}),
            // Safari/iOS can leave a seek on a freshly-attached source pending
            // with a stale empty `buffered`; re-issue the seek to un-stick it.
            nudgeUnbuffered: hasBrowser(Browser.WEBKIT),
        })
    }

    play(): Promise<void> {
        logDebug(this, 'play')
        // Recover a play that never starts progressing (stuck WebKit) — start
        // even when a prior play() is still pending, e.g. a resume that stalled
        // after a buffer-flushing seek, whose play() promise this call returns.
        this.startStallDetection()
        if (!this.pendingPlay) {
            const playAbort = new Abort()
            this.playAbort = playAbort
            this.pendingPlay = withAbort(
                withTimeout(
                    (async () => {
                        await nextHasMetadata(this, { abort: playAbort })
                        playAbort.throwIfAborted()
                        await this.media.play()
                    })(),
                    this.options.playTimeout,
                    {
                        message: 'play() timed out after {time}s',
                        origin: ErrorOrigin.INTERNAL,
                        level: ErrorLevel.SILENT,
                    }
                ),
                playAbort
            )
                .catch((reason) => {
                    // A timed-out play must not reach the element once metadata arrives.
                    playAbort.abort()
                    this.dispatch('playRejected', { reason })
                    throw reason
                })
                .finally(() => {
                    this.pendingPlay = null
                    this.playAbort = null
                })
        }
        return this.pendingPlay
    }

    get canPlay(): boolean {
        return this.readyState >= PlaybackReadyState.HAVE_FUTURE_DATA
    }

    get canPlayThrough(): boolean {
        return this.readyState >= PlaybackReadyState.HAVE_ENOUGH_DATA
    }

    get hasMetadata(): boolean {
        return this.readyState >= PlaybackReadyState.HAVE_METADATA
    }

    get playIsPending(): boolean {
        return this.pendingPlay != null
    }

    async seekTo(time: number, tolerance = 0.5): Promise<void> {
        logDebug(this, `seekTo: ${time}`)
        // A new seek supersedes any stall watch from the previous one.
        this.stopStallDetection?.()
        this.stopStallDetection = null
        this.seekAbortSlot.abort()
        const seekAbort = this.seekAbortSlot.value
        const nextEvent = <K extends keyof PlaybackControllerEventMap>(
            type: K,
            options?: { timeout?: number }
        ): Promise<PlaybackControllerEventMap[K]> => {
            return nextEventAsPromise(this, type, {
                timeout: options?.timeout ?? this.options.seekTimeout,
                timeoutMessage: `seek timed out on ${type} event after {time}s`,
                timeoutOrigin: ErrorOrigin.INTERNAL,
                timeoutLevel: ErrorLevel.WARN,
                abort: seekAbort,
            })
        }

        try {
            await this.doSeek(time, tolerance, seekAbort, nextEvent)
        } catch (error) {
            // A newer seek aborted this one's waits: it owns the media element
            // now, so resolve quietly (matching the mid-flight `aborted()`
            // bail-outs). Dispose and any real error still propagate.
            if (seekAbort.aborted() && !this.disposed) return
            throw error
        }
    }

    /**
     * The body of a single {@link seekTo} attempt. Extracted so {@link seekTo}
     * can wrap it with per-seek abort/supersession handling. `seekAbort` is
     * aborted when a newer seek supersedes this one (or on dispose).
     * @private
     */
    private async doSeek(
        time: number,
        tolerance: number,
        seekAbort: ReadonlyAbort,
        nextEvent: <K extends keyof PlaybackControllerEventMap>(
            type: K,
            options?: { timeout?: number }
        ) => Promise<PlaybackControllerEventMap[K]>
    ): Promise<void> {
        // Cannot seek until there are seekable ranges. If a newer seek supersedes
        // this one while we wait, `seekAbort` rejects this await — the newer seek
        // then owns the target, and this stale one resolves quietly in `seekTo`.
        if (!this.hasMetadata) {
            await nextEvent('loadedMetadata')
        }

        const seekable = this.seekable
        const range = seekable.getRangeAt(
            clamp(time, 0, this.duration),
            tolerance
        )
        if (range == null) {
            logWarn(
                this,
                `seekTo: seek outside of seekable ranges, seek ignored`,
                seekable.ranges
            )
            throw new InvalidSeekError(time, seekable, tolerance)
        }
        // The end-of-range buffer exists only so playback can resume near the
        // end; when paused there's nothing to keep playing, so allow seeking
        // right up to the range end.
        const seekableBuffer = this.paused ? 0 : this.options.minSeekableBuffer
        const clampedTime = Math.max(
            Math.min(time, range[1] - seekableBuffer),
            range[0]
        )

        // No-op check

        logDebug(
            this,
            `seekTo operation, requested: ${time}, actual: ${clampedTime}`
        )

        if (closeTo(clampedTime, this.currentTime, tolerance)) {
            // Within tolerance of the currentTime, no seek needed.
            logDebug(
                this,
                `seekTo: requested: ${time}, actual: ${clampedTime} no-op`
            )
        } else {
            // A dispose rejects the seek; a timeout means the attempt is stuck.
            const nullIfStuck = (error: unknown) => {
                if (this.disposed) throw error
                return null
            }
            // One seek attempt; returns the seeked event, or null if it didn't
            // complete in SEEK_ATTEMPT_TIMEOUT. A re-seek to the current position
            // emits no fresh `seeking` on WebKit, so bound that wait; the initial
            // attempt keeps the full seekTimeout (a media that never starts
            // seeking is a real timeout).
            const seekOnce = async (reSeeking: boolean) => {
                const seeking = reSeeking
                    ? nextEvent('seeking', {
                          timeout: SEEK_ATTEMPT_TIMEOUT,
                      }).catch(nullIfStuck)
                    : nextEvent('seeking')
                this.media.currentTime = clampedTime
                if ((await seeking) === null) return null
                return nextEvent('seeked', {
                    timeout: SEEK_ATTEMPT_TIMEOUT,
                }).catch(nullIfStuck)
            }
            let seekedEvent = await seekOnce(false)
            // Re-issue the seek when it never completed (kick the decoder with
            // play() first — decoding a frame unsticks WebKit) or when it landed
            // outside tolerance of the target. Bounded, and not fighting a newer
            // seek. The play() kick is fire-and-forget: a wedged seek can leave
            // its promise unsettled forever, which would stall the retry loop.
            for (
                let attempt = 0;
                !seekAbort.aborted() &&
                attempt < SEEK_RETRY_LIMIT &&
                (seekedEvent === null ||
                    (seekedEvent.reason === 'seeked' &&
                        !closeTo(clampedTime, this.currentTime, tolerance)));
                attempt++
            ) {
                if (seekedEvent === null) void this.media.play().catch(noop)
                logDebug(this, `seekTo: re-seeking to ${clampedTime}`)
                seekedEvent = await seekOnce(true)
            }
            if (seekedEvent?.reason === 'emptied') {
                // Seek finished due to track unloading. Abort any pending seek.
                throw new AbortError()
            }
            // Some WebKit versions don't resume after seeking. Watch for that:
            // nudge/kick playback back to life, and fabricate a playing event
            // if it resumes without emitting one. Skip when superseded — a newer
            // seek owns the element and arms its own watch.
            if (!this.paused && !seekAbort.aborted()) this.startStallDetection()
        }
    }

    /**
     * Dispatches `waiting` when a seek while playing targets an unbuffered position and the media element did not.
     * Safari 27 keeps its readyState while seeking, so it never fires `waiting` for the seek.
     * @private
     */
    private initializeSeekWaitingEvent() {
        const timeoutSlot = this.disposer.add(new TimeoutSlot())
        this.domEvents.on('seeking', () => {
            timeoutSlot.set(() => {
                const media = this.media
                if (this._waiting || !media.seeking || media.paused) return
                const range = this.buffered.getRangeAt(media.currentTime)
                if (range && range[1] > media.currentTime) return
                this.dispatch('waiting', {})
            }, 0)
        })
    }

    /**
     * Dispatches `playing` when a seek while playing completes and the media element did not. A seek ends `playing`,
     * but WebKit only fires `playing` again if its readyState dropped, which it doesn't for a buffered position.
     * @private
     */
    private initializeSeekPlayingEvent() {
        this.domEvents.on('seeked', () => {
            if (this._playing || this.media.paused || !this.canPlay) return
            this.dispatch('playing', {})
        })
    }

    /**
     * Dispatches a readyStateChange event when {@link readyState} changes.
     * @private
     */
    private initializeReadyStateChangeEvent() {
        let previous = this.readyState
        onAny(
            this,
            [
                'canPlay',
                'canPlayThrough',
                'emptied',
                'loadedData',
                'loadedMetadata',
                'waiting',
            ],
            () => {
                const current = this.readyState
                if (previous !== current) {
                    this.dispatch('readyStateChange', {
                        previous,
                        current,
                    })
                    previous = this.readyState
                }
            }
        )
    }

    reset() {
        if (this._error == null) {
            logDebug(this, 'reset no-op')
            return
        }
        logDebug(this, 'reset')
        this._error = null
        this.dispatch('reset', {})
    }

    /**
     * True if this controller has been disposed.
     */
    get disposed(): boolean {
        return this.disposer.disposed
    }

    dispose() {
        this.disposer.dispose()
    }
}

/**
 * Returns true if the play rejection reason is a not allowed error. This indicates that play
 * should be retried within a user interaction stack.
 * @param reason
 */
export function isNotAllowedError(
    reason: any
): reason is { name: 'NotAllowedError' } {
    return reason?.name === 'NotAllowedError'
}
