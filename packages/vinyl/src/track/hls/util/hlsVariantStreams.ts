/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HlsMainPlaylist, VariantStream } from '@amazon/vinyl-hls-parser'
import type { ContentType } from '../../../streaming/MediaQualityMetadata'
import { codecToContentType } from '../../mse/codec'

/**
 * How a variant's own playlist is streamed.
 */
export interface HlsVariantStreams {
    readonly variant: VariantStream

    /**
     * The variant's CODECS, trimmed.
     */
    readonly codecs: readonly string[]

    /**
     * True when the variant's segments carry AAC audio along with its video
     * and no variant has an AUDIO rendition group with a URI: the variant is
     * one video stream whose codecs include the audio. Other muxed audio
     * codecs (e.g. AC-3, MP3) are dropped, since the transmuxer (which every
     * platform may fall back to) only carries AAC.
     */
    readonly muxed: boolean

    /**
     * The content types streamed from the variant's playlist. Video always is;
     * audio only for an audio-only variant without a rendition group, and only
     * when no variant is muxed (the muxed variants carry the audio).
     */
    readonly contentTypes: readonly ContentType[]
}

/**
 * Returns how each of the playlist's variants is streamed.
 */
export function getHlsVariantStreams(
    mainPlaylist: HlsMainPlaylist
): HlsVariantStreams[] {
    const audioRenditions = mainPlaylist.alternativeRenditions.filter(
        (r) => r.type === 'AUDIO' && r.uri != null
    )
    const variants = mainPlaylist.variants.map((variant) => {
        const codecs = variant.codecs?.split(',').map((c) => c.trim()) ?? []
        const types = new Set(
            codecs
                .map((c) => codecToContentType(c))
                .filter((t): t is ContentType => t != null)
        )
        // If no codecs, default to audio (e.g. TS streams).
        if (types.size === 0) types.add('audio')
        const hasDemuxedAudio =
            variant.audioGroup != null &&
            audioRenditions.some((r) => r.groupId === variant.audioGroup)
        return { variant, codecs, types, hasDemuxedAudio }
    })
    // Audio renditions play in their own SourceBuffer, beside every variant's
    // video; so when any variant takes its audio from them, none appends its
    // own (any audio muxed into its segments is dropped).
    const anyDemuxedAudio = variants.some((v) => v.hasDemuxedAudio)
    const withMuxed = variants.map((v) => ({
        ...v,
        muxed:
            v.types.has('video') &&
            v.codecs.some(isAacCodec) &&
            !anyDemuxedAudio,
    }))
    const hasMuxedVariants = withMuxed.some((v) => v.muxed)
    return withMuxed.map(
        ({ variant, codecs, types, hasDemuxedAudio, muxed }) => ({
            variant,
            codecs,
            muxed,
            contentTypes: [...types].filter(
                (type) =>
                    type !== 'audio' ||
                    !(types.has('video') || hasDemuxedAudio || hasMuxedVariants)
            ),
        })
    )
}

/**
 * Whether `codec` is AAC (`mp4a.40.*` other than MP3's `mp4a.40.34`), the
 * audio the transmuxer carries.
 */
export function isAacCodec(codec: string): boolean {
    const lower = codec.toLowerCase()
    return lower.startsWith('mp4a.40.') && lower !== 'mp4a.40.34'
}
