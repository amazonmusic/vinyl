/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HlsTrackDeps, HlsTrackLoadOptions } from './HlsTrack'
import type { Maybe, RequestInterceptor } from '@amazon/vinyl-util'
import type { AdController } from '../../ad/AdController'
import { createMediaSource } from '../../util/media/mediaSource'
import { createDefaultHlsMediaQualityMetadataResolver } from './HlsMediaQualityMetadataResolver'
import {
    MediaSourceControllerImpl,
    type MediaSourceControllerImplDeps,
} from '../../streaming/buffering/MediaSourceController'
import {
    externalDependencies,
    type Factories,
    validateFactories,
} from '@amazon/vinyl-di'
import type { ContentStreamingOptions } from '../../streaming/ContentStreamingOptions'
import { createHlsContentTypesValue } from './createHlsContentTypesValue'
import { createAllowedContentTypesValue } from '../../streaming/createAllowedContentTypesValue'
import { createHlsContentStreamFactories } from './createHlsContentStreamFactories'
import { createContentStreamFactory } from '../../streaming/ContentStream'
import type { ObservableValue } from '@amazon/vinyl-observable'
import type { PlaybackController } from '../../playback/PlaybackController'
import type { DrmKeySystemResolver } from '../../drm/DrmKeySystemResolver'
import type { DrmController } from '../../drm/DrmController'
import type { Capabilities } from '../../client/Capabilities'
import type { PlaybackSource } from '../../playback/PlaybackSource'
import { QualitySelectorImpl } from '../../streaming/abr/QualitySelectorImpl'
import type { VinylOptions } from '../../vinyl/VinylOptions'
import { createDefaultHlsManifestTransformer } from './createDefaultHlsManifestTransformer'
import {
    buildHlsMediaTimeline,
    type BuildHlsMediaTimelineDeps,
} from './buildHlsMediaTimeline'
import { createDefaultMediaTimelineTransformer } from '../../streaming/createDefaultMediaTimelineTransformer'
import type { HlsManifestData } from './HlsManifestData'
import { SidecarTextTrackController } from '../../text/SidecarTextTrackController'
import type { MediaTextTrackProvider } from '../../text/mediaTextTrackProvider'
import type { TextTrackRenderer } from '../../text/TextTrackRenderer'
import { discoverHlsTextTracks } from '../../text/discoverHlsTextTracks'
import {
    ManifestControllerImpl,
    type ManifestControllerImplDeps,
} from '../../streaming/ManifestControllerImpl'
import { createHlsManifestProvider } from './createHlsManifestProvider'
import {
    type ProbeHlsCodecsDeps,
    withProbedHlsCodecs,
} from './probeHlsVariantCodecs'
import type { TransmuxerFactory } from './TransmuxerFactory'

export interface HlsFactoryDeps {
    readonly options: ObservableValue<
        Pick<
            VinylOptions,
            | 'abr'
            | 'audio'
            | 'allowedContentTypes'
            | 'containerOverrides'
            | 'text'
        >
    >
    readonly playbackController: PlaybackController
    readonly playbackSource: PlaybackSource
    readonly drmKeySystemResolver: DrmKeySystemResolver
    readonly requestInterceptor: RequestInterceptor
    readonly drmController: DrmController
    readonly capabilities: Capabilities
    /**
     * The HTML media element. Required to attach sidecar text tracks via
     * `media.addTextTrack`.
     */
    readonly media: HTMLMediaElement

    /**
     * Creates and reuses the DOM text tracks for sidecar captions.
     */
    readonly textTrackProvider: MediaTextTrackProvider

    /**
     * Optional HTML cue renderer; null for native rendering.
     */
    readonly textTrackRenderer: TextTrackRenderer | null

    /**
     * The player-level ad controller. MseTrack sets discovered ad breaks on it
     * when the media timeline resolves.
     */
    readonly adController: AdController

    /**
     * Transmuxes MPEG-TS and ADTS segments the platform doesn't append
     * natively. Absent or null (a player built without the `transmuxing`
     * feature), HLS plays fMP4 and natively appended MPEG-TS only.
     */
    readonly transmuxerFactory?: TransmuxerFactory | null
}

export type HlsInitOptions = {
    readonly streaming?: Maybe<ContentStreamingOptions>
}

export function createHlsFactories(options: Maybe<HlsInitOptions>) {
    return (deps: HlsFactoryDeps) => {
        return (loadOptions: HlsTrackLoadOptions) => {
            return validateFactories({
                // Spreads all player-level deps (including adController) as
                // external, non-owned dependencies so disposing this track's
                // container never disposes the shared player-level controllers.
                ...externalDependencies(deps),
                transmuxerFactory: (): TransmuxerFactory | null =>
                    deps.transmuxerFactory ?? null,

                baseContentTypesValue: createHlsContentTypesValue,
                contentTypesValue: createAllowedContentTypesValue,

                manifestProvider: (deps: ProbeHlsCodecsDeps) =>
                    withProbedHlsCodecs(
                        deps,
                        createHlsManifestProvider(loadOptions)
                    ),
                manifestController: (
                    deps: ManifestControllerImplDeps<HlsManifestData>
                ) => new ManifestControllerImpl(deps),

                manifestTransformed: createDefaultHlsManifestTransformer,

                mediaQualityMetadataResolver: () =>
                    createDefaultHlsMediaQualityMetadataResolver(),

                mediaSourceFactory: () => createMediaSource,

                mediaSourceController: (deps: MediaSourceControllerImplDeps) =>
                    new MediaSourceControllerImpl(deps, {
                        appendMode: options?.streaming?.buffering?.appendMode,
                    }),

                segmentRequestInit: () => loadOptions.segmentRequestInit,

                createContentStreamFactories: createHlsContentStreamFactories(
                    options?.streaming
                ),
                contentStreamFactory: createContentStreamFactory,

                qualitySelector: (deps: {
                    options: ObservableValue<Pick<VinylOptions, 'abr'>>
                }) =>
                    new QualitySelectorImpl({
                        options: deps.options.pick('abr'),
                    }),

                audio: (deps: {
                    options: ObservableValue<Pick<VinylOptions, 'audio'>>
                }) => deps.options.pick('audio'),
                allowedContentTypes: (deps: {
                    options: ObservableValue<
                        Pick<VinylOptions, 'allowedContentTypes'>
                    >
                }) => deps.options.pick('allowedContentTypes'),
                abr: (deps: {
                    options: ObservableValue<Pick<VinylOptions, 'abr'>>
                }) => deps.options.pick('abr'),

                mediaTimeline: (
                    deps: BuildHlsMediaTimelineDeps & {
                        readonly manifestTransformed: ObservableValue<
                            Promise<HlsManifestData>
                        >
                    }
                ) =>
                    deps.manifestTransformed.map(async (manifestPromise) => {
                        const data = await manifestPromise
                        return buildHlsMediaTimeline(deps, data)
                    }),
                mediaTimelineTransformed: createDefaultMediaTimelineTransformer,
                textTrackController: (deps: {
                    readonly textTrackProvider: MediaTextTrackProvider
                    readonly textTrackRenderer: TextTrackRenderer | null
                    readonly playbackController: PlaybackController
                    readonly manifestTransformed: ObservableValue<
                        Promise<HlsManifestData>
                    >
                    readonly options: ObservableValue<
                        Pick<VinylOptions, 'text'>
                    >
                }) =>
                    new SidecarTextTrackController({
                        textTrackProvider: deps.textTrackProvider,
                        textTrackRenderer: deps.textTrackRenderer,
                        playbackController: deps.playbackController,
                        requestInit: loadOptions.requestInit ?? undefined,
                        options: deps.options.pick('text'),
                        textTracks: deps.manifestTransformed.map(
                            (manifestPromise) =>
                                manifestPromise.then((data) =>
                                    discoverHlsTextTracks(
                                        data.mainPlaylist,
                                        data.baseUrl
                                    )
                                )
                        ),
                    }),
            } as const) satisfies Factories<HlsTrackDeps>
        }
    }
}
