/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HlsManifestData, HlsMediaPlaylistData } from './HlsManifestData'
import type { HlsMediaQualityMetadataResolver } from './HlsMediaQualityMetadataResolver'
import type {
    ContentType,
    MediaQualityMetadata,
} from '../../streaming/MediaQualityMetadata'
import type {
    MediaPeriod,
    MediaQualityData,
    MediaTimeline,
} from '../../streaming/MediaTimeline'
import type { SegmentReference } from '../../streaming/SegmentReference'
import type { SegmentDataProvider } from '../../streaming/SegmentDataSlot'
import { buildSegmentTimeline } from './util/hlsSegmentTime'
import { getSegmentAtTime } from '../../streaming/util/segment'
import {
    Abort,
    globalRef,
    type Maybe,
    type ReadonlyAbort,
    resolveUrl,
    withAbort,
} from '@amazon/vinyl-util'
import { codecToContentType, contentTypeToMimeType } from '../mse/codec'
import {
    createSegmentDataProvider,
    type CreateSegmentDataProviderDeps,
} from '../createSegmentDataProvider'
import { hlsByteRangeToMediaRange } from './util/hlsByteRangeToMediaRange'
import {
    getMpegTsInitSegment,
    type Transmuxer,
    type TransmuxTrack,
} from '@amazon/vinyl-transmux'
import {
    type TransmuxerFactory,
    TransmuxerUnavailableError,
} from './TransmuxerFactory'
import type { ObservableValue } from '@amazon/vinyl-observable'
import type { Capabilities } from '../../client/Capabilities'
import type { VinylOptions } from '../../vinyl/VinylOptions'
import { resolveContainerOverride } from '../../util/media/containerOverrides'
import { isContainerDenylisted } from '../../streaming/buffering/codecDenylist'
import type { AdBreakList } from '../../ad/AdBreakInfo'
import { discoverHlsInterstitials } from '../../ad/discoverHlsInterstitials'
import { discoverHlsScte35AdBreaks } from '../../ad/discoverHlsScte35AdBreaks'
import { hlsKeyDrmInfo, type HlsKeyDrmInfoDeps } from './util/hlsKeyDrmInfo'
import { getHlsVariantStreams, isAacCodec } from './util/hlsVariantStreams'

export interface BuildHlsMediaTimelineDeps
    extends CreateSegmentDataProviderDeps, HlsKeyDrmInfoDeps {
    readonly mediaQualityMetadataResolver: HlsMediaQualityMetadataResolver

    /**
     * Decides whether MPEG-TS segments are appended natively.
     */
    readonly capabilities: Pick<Capabilities, 'canPlayTypeMse'>

    /**
     * `containerOverrides` can force MPEG-TS to be appended natively or
     * transmuxed (see {@link VinylOptions.containerOverrides}).
     */
    readonly options: ObservableValue<Pick<VinylOptions, 'containerOverrides'>>

    /**
     * Transmuxes MPEG-TS and ADTS segments the platform doesn't append
     * natively; null if the player was built without transmuxing.
     */
    readonly transmuxerFactory: TransmuxerFactory | null
}

/**
 * The MSE MIME type of MPEG-TS.
 */
export const MPEG_TS_MIME_TYPE = 'video/mp2t'

/**
 * Builds a MediaTimeline from an HLS manifest.
 * HLS has a single implicit period spanning the full duration.
 *
 * Audio is modeled per source. A variant that carries muxed audio and video (no
 * separate AUDIO rendition group) is one video quality whose codecs include the
 * audio: its segments are appended, audio and video together, to the video
 * SourceBuffer. Audio-only variants are then left out, since the muxed
 * variants already carry the audio; so with
 * `allowedContentTypes: ['audio']`, a stream whose audio is only muxed with
 * video has nothing to play. A variant with a demuxed audio group contributes
 * video only — one audio quality is created per AUDIO rendition in the group,
 * each carrying that rendition's language and playlist. Modeling every
 * language as its own audio quality is what lets the timeline's language
 * filter select among them.
 */
export function buildHlsMediaTimeline(
    deps: BuildHlsMediaTimelineDeps,
    data: HlsManifestData
): MediaTimeline {
    const { mainPlaylist, baseUrl } = data
    const renditions = mainPlaylist.alternativeRenditions
    const audioRenditions = renditions.filter((r) => r.type === 'AUDIO')

    // HLS duration requires fetching a media playlist, so compute it lazily.
    const DEFAULT_MIN_BUFFER_TIME = 10

    const qualities: MediaQualityData[] = []

    for (const { variant, codecs, muxed, contentTypes } of getHlsVariantStreams(
        mainPlaylist
    )) {
        const baseMetadata = deps.mediaQualityMetadataResolver(
            variant,
            renditions
        )
        // One quality per content type this variant delivers itself.
        for (const contentType of contentTypes) {
            // Muxed audio is appended with the video: video codecs first, then
            // the (AAC) audio's. Otherwise, the content type's own codec.
            const typed = (type: ContentType) =>
                codecs.filter((c) => codecToContentType(c) === type)
            const qualityCodecs =
                (contentType === 'video'
                    ? [
                          ...typed('video'),
                          ...(muxed ? typed('audio').filter(isAacCodec) : []),
                      ]
                    : typed(contentType).slice(0, 1)
                ).join(',') || null
            qualities.push(
                createHlsQualityData(deps, data, baseUrl, variant.uri, {
                    ...baseMetadata,
                    contentType,
                    mimeType: contentTypeToMimeType(contentType, qualityCodecs),
                    codecs: qualityCodecs,
                })
            )
        }
    }

    // One audio quality per demuxed audio rendition (per language), so the
    // media-timeline language filter can select among them.
    const seenAudio = new Set<string>()
    for (const rendition of audioRenditions) {
        const uri = rendition.uri
        if (uri == null || seenAudio.has(uri)) continue
        seenAudio.add(uri)
        // Prefer the variant whose own playlist IS this rendition: its CODECS
        // then describes this exact audio, the only reliable per-rendition codec
        // for a mixed-codec group (one group referenced by variants of differing
        // codecs). Fall back to any variant referencing the group for the common
        // demuxed case where the variant playlist is video and every group
        // variant shares one audio codec.
        const variant =
            mainPlaylist.variants.find((v) => v.uri === uri) ??
            mainPlaylist.variants.find(
                (v) => v.audioGroup === rendition.groupId
            )
        // A rendition neither self-described by a variant nor referenced by one
        // has no codec to play with.
        if (!variant) continue
        const audioCodec =
            variant.codecs
                ?.split(',')
                .find((c) => codecToContentType(c) === 'audio') ?? null
        const baseMetadata = deps.mediaQualityMetadataResolver(
            variant,
            renditions
        )
        // Disambiguate renditions that share a group and language (e.g. a main
        // and an audio-description track) by their unique NAME, so their
        // qualityIds don't collide.
        const qualitySuffix = rendition.language
            ? `${rendition.language}-${rendition.name}`
            : rendition.name
        qualities.push(
            createHlsQualityData(deps, data, baseUrl, uri, {
                ...baseMetadata,
                qualityId: `audio-${rendition.groupId}-${qualitySuffix}`,
                decoderId: uri,
                contentType: 'audio',
                codecs: audioCodec,
                mimeType: contentTypeToMimeType('audio', audioCodec),
                width: null,
                height: null,
                frameRate: null,
                lang: rendition.language ?? null,
                characteristics: rendition.characteristics ?? [],
            })
        )
    }

    const period: MediaPeriod = {
        startTime: 0,
        endTime: Infinity,
        qualities,
    }

    let cachedDuration: number | null = null

    return {
        periods: [period],
        minBufferTime: DEFAULT_MIN_BUFFER_TIME,
        getAdBreaks: () => discoverAdsFromManifest(data),
        async getDuration() {
            if (cachedDuration != null) return cachedDuration
            if (mainPlaylist.variants.length === 0) {
                throw new Error('Unable to determine HLS duration: no variants')
            }
            const playlist = await data.getMediaPlaylist(
                mainPlaylist.variants[0].uri
            )
            // Live playlists (no EXT-X-ENDLIST) have unbounded duration.
            if (!playlist.ended) return Infinity
            if (playlist.segments.length === 0) {
                throw new Error(
                    'Unable to determine HLS duration: no segments in media playlist'
                )
            }
            let total = 0
            for (const seg of playlist.segments) total += seg.duration
            cachedDuration = total
            return cachedDuration
        },
    }
}

/**
 * Builds the {@link MediaQualityData} for one HLS quality: its metadata plus a
 * getSegment that fetches from `playlistUri` (the variant playlist for video/
 * muxed qualities, or a rendition playlist for demuxed audio) and either serves
 * fMP4 directly (using its EXT-X-MAP init segment), appends MPEG-TS natively
 * (see {@link appendsMpegTs}), or transmuxes MPEG-TS/ADTS to fMP4.
 */
function createHlsQualityData(
    deps: BuildHlsMediaTimelineDeps,
    data: HlsManifestData,
    baseUrl: string,
    playlistUri: string,
    metadata: MediaQualityMetadata
): MediaQualityData {
    // Created on first use (natively appended MPEG-TS and fMP4 never need one)
    // and freed with the quality.
    let transmuxer: Transmuxer | null = null
    // The tracks the quality's SourceBuffer takes; it rejects an init segment
    // declaring another (e.g. audio muxed into a variant whose audio comes
    // from its rendition group). A codec-less variant is modeled as audio.
    const codecTypes = new Set(
        (metadata.codecs?.split(',') ?? []).map((c) => codecToContentType(c))
    )
    const tracks: TransmuxTrack[] =
        metadata.contentType === 'video'
            ? codecTypes.has('audio')
                ? ['video', 'audio']
                : ['video']
            : ['audio']
    const quality = {
        metadata,
        async getSegment(
            time: number,
            affordance = 0
        ): Promise<SegmentReference<SegmentDataProvider> | null> {
            const playlist = await data.getMediaPlaylist(playlistUri)
            const playlistBaseUrl = getPlaylistBaseUrl(
                playlist,
                playlistUri,
                baseUrl
            )
            const segments = buildSegmentTimeline(
                deps,
                playlistBaseUrl,
                playlist.segments
            )
            const segment = getSegmentAtTime(time, segments, affordance)
            if (!segment) return null

            // fMP4: use the segment's #EXT-X-MAP init segment directly.
            const hlsSegment = playlist.segments[segments.indexOf(segment)]
            const hlsMap = hlsSegment.map
            if (hlsMap) {
                // Encryption is declared per media playlist (EXT-X-KEY), so the
                // DRM metadata is only known here, on the segment's quality.
                const drmInfo = hlsKeyDrmInfo(deps, hlsSegment.key)
                let quality = drmInfo ? { ...metadata, ...drmInfo } : metadata
                // A discontinuity may declare a new EXT-X-MAP (e.g. a stitched
                // ad encoded differently from the content); its segments need
                // their own init segment, so they get their own decoder id.
                const firstMap = playlist.segments[0]?.map
                if (
                    hlsMap.uri !== firstMap?.uri ||
                    hlsMap.byteRange?.offset !== firstMap.byteRange?.offset
                ) {
                    quality = {
                        ...quality,
                        decoderId: `${metadata.decoderId}#${hlsMap.uri}@${hlsMap.byteRange?.offset ?? 0}`,
                    }
                }
                return {
                    quality,
                    ...segment,
                    initData: createSegmentDataProvider(deps, {
                        url: resolveUrl(hlsMap.uri, playlistBaseUrl),
                        mediaRange: hlsMap.byteRange
                            ? hlsByteRangeToMediaRange(hlsMap.byteRange)
                            : undefined,
                        reportDownlinkMetrics: false,
                    }),
                }
            }

            // The init and media data both come from the one segment.
            const raw = memoizeProvider(segment.data)
            // Init segments are cached per decoder id, and an MPEG-TS stream's
            // codec configuration (and so its init) may change at a
            // discontinuity (e.g. a stitched ad with another AAC sample rate
            // or H.264 profile): each discontinuity sequence gets its own
            // decoder id, which stays the segment's as a live window slides.
            const discontinuities = hlsSegment.discontinuitySequence
            const decoderId = discontinuities
                ? `${metadata.decoderId}#d${discontinuities}`
                : metadata.decoderId

            // MPEG-TS the platform plays: append it as is, initialized by its
            // PAT and PMT. Video qualities' segments are MPEG-TS; audio-only
            // playlists may be packed audio (ADTS), so audio is transmuxed. A
            // video quality's content type comes from its codecs, so it has
            // them. The platform's demuxer only takes the streams the codecs
            // declare.
            const mpegTsMimeType = `${MPEG_TS_MIME_TYPE}; codecs="${metadata.codecs}"`
            if (
                metadata.contentType === 'video' &&
                appendsMpegTs(deps, mpegTsMimeType)
            ) {
                return {
                    // Its own decoder: containerOverrides may change between
                    // segments, and the SourceBuffer must then be initialized
                    // (and its type changed) for the other container.
                    quality: {
                        ...metadata,
                        decoderId: `${decoderId}#${MPEG_TS_MIME_TYPE}`,
                        mimeType: mpegTsMimeType,
                    },
                    ...segment,
                    data: raw,
                    // The init slot outlives the segment: keep only the init.
                    initData: memoizeProvider(
                        deriveFrom(raw, (bytes) => {
                            const init = getMpegTsInitSegment(bytes)
                            if (!init) {
                                throw new Error(
                                    'MPEG-TS segment has no PAT and PMT'
                                )
                            }
                            return init
                        })
                    ),
                }
            }

            // Otherwise transmux to fMP4.
            const createTransmuxer = deps.transmuxerFactory
            if (!createTransmuxer) throw new TransmuxerUnavailableError()
            const transmuxed = memoizeProvider(
                deriveFrom(raw, (bytes) => {
                    if (!transmuxer) {
                        transmuxer = createTransmuxer({ tracks })
                        transmuxerRegistryRef.value?.register(
                            quality,
                            transmuxer
                        )
                    }
                    return transmuxer.transmux(bytes)
                })
            )
            return {
                quality: {
                    ...metadata,
                    decoderId,
                    mimeType: contentTypeToMimeType(
                        metadata.contentType!,
                        metadata.codecs
                    ),
                },
                ...segment,
                data: async (abort) => (await transmuxed(abort)).mediaSegment,
                // The init slot outlives the segment: keep only the init.
                initData: memoizeProvider(
                    deriveFrom(transmuxed, (result) => result.initSegment)
                ),
            }
        },
    } satisfies MediaQualityData
    return quality
}

/**
 * Frees transmuxers (their WebAssembly state) once their quality is garbage
 * collected; timelines are rebuilt per track load and have no dispose. Null
 * where `FinalizationRegistry` is unavailable.
 */
export function createTransmuxerRegistry(): Pick<
    FinalizationRegistry<Transmuxer>,
    'register'
> | null {
    return typeof FinalizationRegistry === 'function'
        ? new FinalizationRegistry<Transmuxer>((t) => t.dispose())
        : null
}

/**
 * The page's {@link createTransmuxerRegistry}.
 */
export const transmuxerRegistryRef = globalRef(createTransmuxerRegistry)

/**
 * Whether MPEG-TS of `mimeType` is appended natively rather than transmuxed.
 * Once a native append has failed on the page (the container is
 * denylisted until `clearCodecDenylist()`), it is always transmuxed, even with
 * a `containerOverrides` `'allow'`, so the reload after the failure can't fail
 * the same way. Otherwise a `containerOverrides` entry for
 * {@link MPEG_TS_MIME_TYPE} decides, else the platform's MSE support.
 */
export function appendsMpegTs(
    deps: Pick<BuildHlsMediaTimelineDeps, 'capabilities' | 'options'>,
    mimeType: string
): boolean {
    if (isContainerDenylisted(mimeType)) return false
    const override = resolveContainerOverride(
        mimeType,
        deps.options.value.containerOverrides
    )
    if (override) return override === 'allow'
    return deps.capabilities.canPlayTypeMse(mimeType)
}

/**
 * Shares one call of `provider` between callers until it fails. Each caller's
 * abort only stops its own wait; the call is aborted (and a later caller starts
 * another) once every caller waiting on it has aborted.
 */
function memoizeProvider<T>(
    provider: (abort?: Maybe<ReadonlyAbort>) => Promise<T>
): (abort?: Maybe<ReadonlyAbort>) => Promise<T> {
    let shared: {
        readonly promise: Promise<T>
        readonly abort: Abort
        waiting: number
    } | null = null
    return (abort) => {
        if (abort?.aborted()) return Promise.reject(abort.reason!)
        if (!shared) {
            const own = new Abort()
            const entry = { promise: provider(own), abort: own, waiting: 0 }
            shared = entry
            // A later call retries.
            entry.promise.catch(() => {
                if (shared === entry) shared = null
            })
        }
        const entry = shared
        // A caller that can't abort keeps the call alive.
        if (!abort) {
            entry.waiting = Infinity
            return entry.promise
        }
        entry.waiting++
        const unsubscribe = abort.onAborted(() => {
            if (--entry.waiting > 0) return
            if (shared === entry) shared = null
            entry.abort.abort(abort.reason!)
        })
        const waited = withAbort(entry.promise, abort)
        // Settled for this caller: its abort no longer counts.
        void entry.promise.then(unsubscribe, unsubscribe)
        return waited
    }
}

/**
 * A provider of `map` applied to `source`'s value, for
 * {@link memoizeProvider} (which then holds the value). It drops `source` once
 * it has a value, so it can outlive the source's (larger) value.
 */
function deriveFrom<S, T>(
    source: (abort?: Maybe<ReadonlyAbort>) => Promise<S>,
    map: (value: S) => T | Promise<T>
): (abort?: Maybe<ReadonlyAbort>) => Promise<T> {
    let from: typeof source | null = source
    return async (abort) => {
        const value = await map(await from!(abort))
        from = null
        return value
    }
}

async function discoverAdsFromManifest(
    data: HlsManifestData
): Promise<AdBreakList> {
    if (data.mainPlaylist.variants.length === 0) return []
    // Use the first variant for the date range timeline
    // https://gist.github.com/bkataru/1fb67181ddf0edfc60c04f6f02518e74?utm_source=chatgpt.com#file-hls-specification-txt-L3449
    const variant = data.mainPlaylist.variants[0]
    const media = await data.getMediaPlaylist(variant.uri)
    const contentDuration = media.ended
        ? media.segments.reduce((sum, s) => sum + s.duration, 0)
        : null
    const playlistBaseUrl = getPlaylistBaseUrl(media, variant.uri, data.baseUrl)
    const interstitials = await discoverHlsInterstitials(
        media,
        playlistBaseUrl,
        contentDuration
    )
    const stitched = discoverHlsScte35AdBreaks(media, contentDuration)
    if (!stitched.length) return interstitials
    return [...interstitials, ...stitched].sort(
        (a, b) => a.startTime - b.startTime
    )
}

/**
 * The URL a media playlist's relative URIs resolve against: the playlist's own
 * URL after redirects when the provider supplies it, else the variant URI
 * resolved against the main playlist's URL.
 */
function getPlaylistBaseUrl(
    playlist: HlsMediaPlaylistData,
    playlistUri: string,
    mainBaseUrl: string
): string {
    return playlist.baseUrl ?? resolveUrl(playlistUri, mainBaseUrl)
}
