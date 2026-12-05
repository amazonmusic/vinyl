/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CapabilitiesImplDeps } from '../client/CapabilitiesImpl'
import { CapabilitiesImpl } from '../client/CapabilitiesImpl'
import type { Merge, PartialDeep } from '@amazon/vinyl-util'
import { noop } from '@amazon/vinyl-util'
import {
    PlaybackControllerImpl,
    type PlaybackControllerImplDeps,
    type PlaybackControllerImplOptions,
    playbackControllerImplOptionsValidator,
} from '../playback/PlaybackControllerImpl'
import type { PlaybackSourceImplDeps } from '../playback/PlaybackSourceImpl'
import { PlaybackSourceImpl } from '../playback/PlaybackSourceImpl'
import {
    createVinylTrackFactories,
    type VinylTrackFactoryDeps,
} from '../track/createVinylTrackFactories'
import {
    TrackControllerImpl,
    type TrackControllerImplDeps,
    type TrackControllerImplOptions,
    trackControllerImplOptionsValidator,
} from '../track/TrackController'
import { createTrackFactory } from '../track/TrackFactory'
import type { VinylDeps } from './VinylDeps'
import {
    type QualitySelectorImplOptions,
    qualitySelectorImplOptionsValidator,
} from '../streaming/abr/QualitySelectorImpl'
import {
    AdControllerImpl,
    type AdControllerImplDeps,
    type AdControllerImplOptions,
    adControllerImplOptionsValidator,
} from '../ad/AdControllerImpl'
import type { AdBreakResolver } from '../ad/AdBreakResolver'
import { createDashFactories } from '../track/dash/createDashFactories'
import { createHlsFactories } from '../track/hls/createHlsFactories'
import {
    createMediaTextTrackProvider,
    type MediaTextTrackProvider,
} from '../text/mediaTextTrackProvider'
import type { TextTrackRenderer } from '../text/TextTrackRenderer'
import { type DrmOptions, drmOptionsValidator } from '../drm/DrmOptions'
import { commonEmeFactory } from '../drm/commonEme/CommonEmeFactory'
import {
    DrmControllerImpl,
    type DrmControllerImplDeps,
} from '../drm/DrmControllerImpl'
import { defaultDrmKeySystemResolver } from '../drm/DrmKeySystemResolver'
import { LoudnessNormalizationControllerImpl } from '../playback/loudness/LoudnessNormalizationControllerImpl'
import {
    AutoResetControllerImpl,
    type AutoResetControllerImplDeps,
    type AutoResetControllerImplOptions,
    autoResetControllerImplOptionsValidator,
} from '../track/AutoResetController'
import type { Dependencies, Factories } from '@amazon/vinyl-di'
import { validateFactories } from '@amazon/vinyl-di'
import {
    type ContentStreamingOptions,
    contentStreamingOptionsValidator,
} from '../streaming/ContentStreamingOptions'
import { any, object, type ObjectSchema } from '@amazon/vinyl-validation'
import {
    defaultVinylOptions,
    type VinylOptions,
    vinylOptionsValidator,
} from './VinylOptions'
import { playerConfigFactory } from './playerConfigFactory'
import type { ObservableValue } from '@amazon/vinyl-observable'
import { defaultAdLoadOptionsResolver } from '../ad/defaultAdLoadOptionsResolver'

/**
 * Configuration used by the default dependency factories for Vinyl.
 *
 * These options are used during player construction, changes after construction will have no
 * effect.
 */
export interface VinylDependencyOptions {
    /**
     * The media element.
     */
    readonly media: HTMLMediaElement

    /**
     * Optional renderer for text-track cues (an HTML overlay). When provided,
     * captions are painted by the renderer and the DOM text track is kept
     * `'hidden'`; without one they render natively. See `TextTrackRenderer`.
     */
    readonly textTrackRenderer?: TextTrackRenderer

    /**
     * Configuration for the track controller.
     */
    readonly trackController?: Partial<TrackControllerImplOptions>

    /**
     * Configuration for the playback controller.
     */
    readonly playbackController?: Partial<PlaybackControllerImplOptions>

    /**
     * Configuration for segmented streaming tracks (hls / dash).
     */
    readonly streaming?: PartialDeep<ContentStreamingOptions>

    /**
     * Configuration for all drm-related components.
     */
    readonly drm?: Partial<DrmOptions>

    /**
     * Configuration for adaptive bitrate switching.
     */
    readonly abr?: PartialDeep<QualitySelectorImplOptions>

    /**
     * Configuration for auto-reset behavior.
     */
    readonly autoReset?: Partial<AutoResetControllerImplOptions>

    /**
     * Configuration for the ad controller.
     */
    readonly adController?: Partial<AdControllerImplOptions>
}

/**
 * Validates the options given to `createVinylPlayer` (`configure()` options
 * are validated by `vinylOptionsValidator`).
 */
export const vinylDependencyOptionsValidator: ObjectSchema<VinylDependencyOptions> =
    object({
        media: any(),
        textTrackRenderer: any().optional(),
        trackController: trackControllerImplOptionsValidator.optional(),
        playbackController: playbackControllerImplOptionsValidator.optional(),
        streaming: contentStreamingOptionsValidator.optional(),
        drm: drmOptionsValidator.partial().optional(),
        abr: qualitySelectorImplOptionsValidator.partialDeep().optional(),
        autoReset: autoResetControllerImplOptionsValidator.optional(),
        adController: adControllerImplOptionsValidator.optional(),
    })

/**
 * Creates the dependency factories for a standard player.
 *
 * @param options
 */
export function createVinylFactories(options: VinylDependencyOptions) {
    vinylDependencyOptionsValidator.assert(options, 'createVinylPlayer')
    return validateFactories({
        options: playerConfigFactory<VinylOptions>(
            defaultVinylOptions,
            vinylOptionsValidator
        ),
        media: (): HTMLMediaElement => options.media,
        // One provider per media element (the player container creates each
        // dependency once), so text tracks are reused rather than accumulated.
        textTrackProvider: (deps: {
            readonly media: HTMLMediaElement
        }): MediaTextTrackProvider =>
            createMediaTextTrackProvider({ media: deps.media }),
        // App-provided cue renderer (or null for native rendering).
        textTrackRenderer: (): TextTrackRenderer | null =>
            options.textTrackRenderer ?? null,
        playbackController: (deps: PlaybackControllerImplDeps) =>
            new PlaybackControllerImpl(deps, options.playbackController),
        playbackSource: (deps: PlaybackSourceImplDeps) =>
            new PlaybackSourceImpl(deps),
        loudnessNormalizationController: (deps: {
            options: ObservableValue<
                Pick<VinylOptions, 'loudnessNormalization'>
            >
        }) =>
            new LoudnessNormalizationControllerImpl({
                options: deps.options.pick('loudnessNormalization'),
            }),
        capabilities: (deps: CapabilitiesImplDeps) =>
            new CapabilitiesImpl(deps),
        requestInterceptor: () => noop,
        trackFactory: (deps: VinylTrackFactoryDeps) =>
            createTrackFactory(createVinylTrackFactories(deps)),
        adTrackLoadOptionsProvider: () => defaultAdLoadOptionsResolver,
        trackController: (deps: TrackControllerImplDeps<any>) =>
            new TrackControllerImpl<any>(deps, options.trackController),
        drmKeySystemResolver: () => defaultDrmKeySystemResolver,
        drmController: (deps: DrmControllerImplDeps) =>
            new DrmControllerImpl(deps, options.drm),
        commonEme: () =>
            commonEmeFactory({
                preferPrefixedMediaKeys: options.drm?.preferPrefixedMediaKeys,
            }),
        autoResetController: (deps: AutoResetControllerImplDeps) =>
            new AutoResetControllerImpl(deps, options.autoReset),
        // Override to resolve ad breaks, e.g. from a VAST ad server.
        adBreakResolver: (): AdBreakResolver | null => null,
        adController: (deps: AdControllerImplDeps) =>
            new AdControllerImpl(deps, options.adController),
        createDashFactories: createDashFactories(options),
        createHlsFactories: createHlsFactories(options),
    } as const) satisfies Factories<VinylDeps>
}

/**
 * The dependency map type of the default player dependency factories.
 */
export type DefaultVinylFactories = ReturnType<typeof createVinylFactories>

/**
 * Provides the dependency type for a dependency with merged overrides.
 */
export type InferVinylOverrideDependencyType<
    Overrides,
    K extends keyof DefaultVinylFactories,
> = Dependencies<
    Overrides extends Factories
        ? Merge<DefaultVinylFactories, Overrides>
        : DefaultVinylFactories
>[K]
