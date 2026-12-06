/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { noop } from '@amazon/vinyl-util'
import { type Factories, validateFactories } from '@amazon/vinyl-di'
import type { ObservableValue } from '@amazon/vinyl-observable'
import {
    CapabilitiesImpl,
    type CapabilitiesImplDeps,
} from '../client/CapabilitiesImpl'
import {
    PlaybackControllerImpl,
    type PlaybackControllerImplDeps,
} from '../playback/PlaybackControllerImpl'
import {
    PlaybackSourceImpl,
    type PlaybackSourceImplDeps,
} from '../playback/PlaybackSourceImpl'
import {
    TrackControllerImpl,
    type TrackControllerImplDeps,
} from '../track/TrackController'
import {
    AdControllerImpl,
    type AdControllerImplDeps,
} from '../ad/AdControllerImpl'
import type { AdBreakResolver } from '../ad/AdBreakResolver'
import {
    createMediaTextTrackProvider,
    type MediaTextTrackProvider,
} from '../text/mediaTextTrackProvider'
import type { TextTrackRenderer } from '../text/TextTrackRenderer'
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
} from '../track/AutoResetController'
import {
    defaultVinylOptions,
    type VinylOptions,
    vinylOptionsValidator,
} from './VinylOptions'
import { playerConfigFactory } from './playerConfigFactory'
import { defaultAdLoadOptionsResolver } from '../ad/defaultAdLoadOptionsResolver'
import {
    type VinylDependencyOptions,
    vinylDependencyOptionsValidator,
} from './VinylDependencyOptions'
import type { VinylDeps } from './VinylDeps'
import { createTrackFactory } from '../track/TrackFactory'
import {
    createSourceTrackFactories,
    type SourceTrackFactoriesDeps,
} from '../track/source/createSourceTrackFactories'

/**
 * Creates the player-level dependency factories every player has, whatever
 * its features: playback, the track queue, DRM, ads and auto-reset. On their
 * own they make a player of `src` and `srcObject` tracks; `buildVinylPlayer`
 * adds the dependencies of its features (and their track types to the
 * `trackFactory`), and `createVinylFactories` adds all of them.
 *
 * @param options The player's dependency options, validated here.
 */
export function createCoreVinylFactories(options: VinylDependencyOptions) {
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
        // The track types every player has; buildVinylPlayer replaces it with
        // these and its features' track types.
        trackFactory: (deps: SourceTrackFactoriesDeps) =>
            createTrackFactory(createSourceTrackFactories(deps)),
    } as const) satisfies Factories<VinylDeps<any>>
}

/**
 * The dependency map type of {@link createCoreVinylFactories}.
 */
export type CoreVinylFactories = ReturnType<typeof createCoreVinylFactories>
