/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Factories } from '@amazon/vinyl-di'
import type { TrackFactoryRecord } from '../track/TrackFactory'
import type { VinylDependencyOptions } from './VinylDependencyOptions'

/**
 * A part of the player that `buildVinylPlayer` includes only when asked, so
 * a bundler can drop what isn't: a track type (`dashTracks`, `hlsTracks`)
 * or `transmuxing`.
 *
 * @typeParam FeatureFactories The player-level dependency factories the
 * feature adds.
 * @typeParam TrackFactories The track factories the feature adds, by track
 * type.
 * @typeParam TrackFactoryDeps The player-level dependencies its track
 * factories use.
 */
export interface VinylFeature<
    FeatureFactories extends Factories = Record<never, never>,
    TrackFactories extends TrackFactoryRecord = Record<never, never>,
    TrackFactoryDeps = unknown,
> {
    /**
     * Creates the player-level dependency factories the feature adds. They
     * are merged over the core factories and earlier features' (and under
     * the `build` overrides).
     */
    readonly factories?: (options: VinylDependencyOptions) => FeatureFactories

    /**
     * Creates the track factories the feature adds, keyed by the track type
     * they load, from the player-level dependencies.
     */
    readonly trackFactories?: (deps: TrackFactoryDeps) => TrackFactories
}
