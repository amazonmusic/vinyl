/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transmuxer that converts MPEG-TS / raw ADTS AAC segments into fMP4 fragments
 * consumable by an MSE SourceBuffer, in WebAssembly (compiled from ../../rust).
 *
 * @module
 */

import {
    discardTransmuxWasmInstance,
    getTransmuxWasmInstance,
    isTransmuxWasmInstanceDiscarded,
    type TransmuxWasmExports,
    type TransmuxWasmInstance,
} from '../wasm/transmuxWasm'

export interface TransmuxResult {
    /**
     * The initialization segment (ftyp + moov). The same ArrayBuffer for every
     * segment of a stream, unless the transmuxer had to start over.
     */
    readonly initSegment: ArrayBuffer
    /**
     * The media segment: a moof + mdat per track, video first, timestamped from
     * the segment's PTS/DTS (90 kHz for video, the sample rate for audio).
     */
    readonly mediaSegment: ArrayBuffer
    /** Duration of this segment in seconds. */
    readonly duration: number
    /**
     * The RFC 6381 codec strings of the tracks the init segment declares,
     * video first (e.g. `['avc1.4d401f', 'mp4a.40.2']`).
     */
    readonly codecs: readonly string[]
}

/**
 * A track type of the transmuxer's output.
 */
export type TransmuxTrack = 'audio' | 'video'

export interface TransmuxerOptions {
    /**
     * The track types to output; the stream's other tracks are dropped (e.g.
     * for a SourceBuffer that rejects an init segment declaring a track it
     * wasn't created for). Defaults to both.
     */
    readonly tracks?: readonly TransmuxTrack[]
}

/**
 * Converts the segments of one MPEG-TS or ADTS stream into fMP4.
 */
export interface Transmuxer {
    /**
     * Transmuxes a segment. Call it for each segment of the stream, in order
     * (a seek may skip segments). Rejects with the transmuxer's message for
     * a segment it can't transmux, or if the platform lacks WebAssembly.
     */
    transmux(data: ArrayBuffer): Promise<TransmuxResult>

    /**
     * Frees the transmuxer's WebAssembly memory (its stream state, a few
     * kilobytes). Optional; a later `transmux()` starts the stream over, and
     * one still waiting for the WebAssembly module rejects.
     */
    dispose(): void
}

/**
 * Creates a transmuxer for one stream. MPEG-TS with H.264 video and/or AAC
 * audio becomes one init segment declaring every track kept by
 * {@link TransmuxerOptions.tracks} (video first) and one
 * media segment per input segment; raw ADTS (HLS packed audio) becomes audio
 * only, timestamped from its ID3 `com.apple.streaming.transportStreamTimestamp`
 * when present, else continuing from the previous segment.
 *
 * The first segment with codec configuration fixes the stream's tracks: a
 * track type that only appears in a later segment is dropped, since the init
 * segment declaring the tracks has already been handed to the caller.
 *
 * The WebAssembly module is compiled on the first `transmux()` (or
 * `preloadTransmuxer()`) and shared by every transmuxer.
 */
export function createTransmuxer(options?: TransmuxerOptions): Transmuxer {
    const tracks = options?.tracks ?? ['video', 'audio']
    return new WasmTransmuxer(
        (tracks.includes('video') ? TRACK_VIDEO : 0) |
            (tracks.includes('audio') ? TRACK_AUDIO : 0)
    )
}

/** `transmuxer_new` track flags (see rust/src/transmux.rs). */
const TRACK_VIDEO = 1
const TRACK_AUDIO = 2

function readAscii(
    exports: TransmuxWasmExports,
    ptr: number,
    len: number
): string {
    const bytes = new Uint8Array(exports.memory.buffer, ptr, len)
    let s = ''
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
    return s
}

interface InitSegment {
    readonly version: number
    readonly segment: ArrayBuffer
    readonly codecs: readonly string[]
}

class WasmTransmuxer implements Transmuxer {
    private instance: TransmuxWasmInstance | null = null
    private handle = 0
    private init: InitSegment | null = null

    private readonly tracks: number

    constructor(tracks: number) {
        this.tracks = tracks
    }

    /** Incremented by each {@link dispose}. */
    private disposals = 0

    async transmux(data: ArrayBuffer): Promise<TransmuxResult> {
        const disposals = this.disposals
        const instance = await getTransmuxWasmInstance()
        // Disposed while waiting: a handle created now would never be freed.
        if (disposals !== this.disposals) {
            throw new Error('The transmuxer was disposed')
        }
        if (instance !== this.instance) {
            // First use, or the previous instance trapped: start the stream over.
            this.instance = instance
            this.handle = instance.exports.transmuxer_new(this.tracks)
            this.init = null
        }
        try {
            return this.transmuxWith(instance.exports, data)
        } catch (error) {
            if (error instanceof WebAssembly.RuntimeError) {
                discardTransmuxWasmInstance(instance)
                this.instance = null
            }
            throw error
        }
    }

    dispose(): void {
        this.disposals++
        const instance = this.instance
        this.instance = null
        // A discarded instance trapped: its allocator can't be trusted, and
        // nothing uses its memory again.
        if (instance && !isTransmuxWasmInstanceDiscarded(instance)) {
            instance.exports.transmuxer_free(this.handle)
        }
    }

    private transmuxWith(
        exports: TransmuxWasmExports,
        data: ArrayBuffer
    ): TransmuxResult {
        const handle = this.handle
        const len = data.byteLength
        const ptr = exports.alloc(len)
        new Uint8Array(exports.memory.buffer, ptr, len).set(
            new Uint8Array(data)
        )
        const status = exports.transmux(handle, ptr, len)
        exports.dealloc(ptr, len)
        if (status !== 0) {
            throw new Error(
                readAscii(
                    exports,
                    exports.error_ptr(handle),
                    exports.error_len(handle)
                )
            )
        }
        const version = exports.init_version(handle)
        let init = this.init
        if (init?.version !== version) {
            const initPtr = exports.init_ptr(handle)
            init = {
                version,
                segment: exports.memory.buffer.slice(
                    initPtr,
                    initPtr + exports.init_len(handle)
                ),
                codecs: readAscii(
                    exports,
                    exports.codecs_ptr(handle),
                    exports.codecs_len(handle)
                ).split(','),
            }
            this.init = init
        }
        const mediaPtr = exports.media_ptr(handle)
        const mediaSegment = exports.memory.buffer.slice(
            mediaPtr,
            mediaPtr + exports.media_len(handle)
        )
        const duration = exports.duration(handle)
        exports.release_result(handle)
        return {
            initSegment: init.segment,
            mediaSegment,
            duration,
            codecs: init.codecs,
        }
    }
}
