/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { type AnyRecord, logInfo, type Merge } from '@amazon/vinyl-util'
import type {
    Dependencies,
    Factories,
    ValidFactoryOverrides,
} from '@amazon/vinyl-di'
import type { InferObservableValueType } from '@amazon/vinyl-observable'
import {
    type CombinedTrackFactoryOptions,
    createTrackFactory,
    type InferLoadOptionsFromFactory,
    type TrackFactory,
    type TrackFactoryRecord,
} from '../track/TrackFactory'
import {
    createSourceTrackFactories,
    type SourceTrackFactoriesDeps,
} from '../track/source/createSourceTrackFactories'
import {
    type CoreVinylFactories,
    createCoreVinylFactories,
} from './createCoreVinylFactories'
import type { VinylDependencyOptions } from './VinylDependencyOptions'
import type { VinylDeps } from './VinylDeps'
import type { VinylFeature } from './VinylFeature'
import { VinylPlayer } from './VinylPlayer'

/**
 * The track factories every built player has: `src` and `srcObject`.
 */
export type SourceTrackFactories = ReturnType<typeof createSourceTrackFactories>

/**
 * The dependency factories of a built player: the core factories merged with
 * its features', and a `trackFactory` for every track type they include.
 */
export type BuiltVinylFactories<
    FactoriesType extends Factories,
    TrackFactoriesType extends TrackFactoryRecord,
    TrackFactoryDepsType,
> = Merge<
    FactoriesType,
    {
        readonly trackFactory: (
            deps: TrackFactoryDepsType
        ) => TrackFactory<CombinedTrackFactoryOptions<TrackFactoriesType>>
    }
>

/**
 * The type of dependency `K` of the `Base` factories merged with
 * `Overrides`.
 */
export type InferOverrideDependencyType<
    Base extends Factories,
    Overrides,
    K extends PropertyKey,
> =
    Dependencies<
        Overrides extends Factories ? Merge<Base, Overrides> : Base
    > extends infer Deps
        ? K extends keyof Deps
            ? Deps[K]
            : never
        : never

/**
 * Builds a {@link VinylPlayer} of only the features it is given, so that a
 * bundler can drop the rest; see {@link buildVinylPlayer}.
 *
 * Builders are immutable: `with` returns a new builder.
 */
export class VinylPlayerBuilder<
    FactoriesType extends Factories = CoreVinylFactories,
    TrackFactoriesType extends TrackFactoryRecord = SourceTrackFactories,
    TrackFactoryDepsType = SourceTrackFactoriesDeps,
> {
    constructor(
        private readonly options: VinylDependencyOptions,
        private readonly features: readonly VinylFeature<any, any, any>[] = []
    ) {}

    /**
     * Returns a builder that also includes `feature`, e.g. `dashTracks`,
     * `hlsTracks` or `transmuxing`.
     */
    with<
        FeatureFactories extends Factories = Record<never, never>,
        FeatureTrackFactories extends TrackFactoryRecord = Record<never, never>,
        FeatureTrackFactoryDeps = unknown,
    >(
        feature: VinylFeature<
            FeatureFactories,
            FeatureTrackFactories,
            FeatureTrackFactoryDeps
        >
    ): VinylPlayerBuilder<
        Merge<FactoriesType, FeatureFactories>,
        TrackFactoriesType & FeatureTrackFactories,
        TrackFactoryDepsType & FeatureTrackFactoryDeps
    > {
        return new VinylPlayerBuilder(this.options, [...this.features, feature])
    }

    /**
     * Creates the player's dependency factories: the core factories, each
     * feature's (in order, later ones replacing earlier ones), and a
     * `trackFactory` for the `src` and `srcObject` track types and each
     * feature's.
     */
    factories(): BuiltVinylFactories<
        FactoriesType,
        TrackFactoriesType,
        TrackFactoryDepsType
    > {
        const { options, features } = this
        const factories: Record<string, unknown> =
            createCoreVinylFactories(options)
        for (const feature of features) {
            Object.assign(factories, feature.factories?.(options))
        }
        factories.trackFactory = (deps: AnyRecord) =>
            createTrackFactory(
                Object.assign(
                    createSourceTrackFactories(
                        deps as SourceTrackFactoriesDeps
                    ),
                    ...features.map((feature) => feature.trackFactories?.(deps))
                )
            )
        return factories as BuiltVinylFactories<
            FactoriesType,
            TrackFactoriesType,
            TrackFactoryDepsType
        >
    }

    /**
     * Constructs the player.
     *
     * @param factoryOverrides Dependency factory overrides, as for
     * `createVinylPlayer`.
     */
    build<DependencyOverridesType extends Factories | undefined>(
        factoryOverrides?: ValidFactoryOverrides<
            VinylDeps<any, AnyRecord>,
            BuiltVinylFactories<
                FactoriesType,
                TrackFactoriesType,
                TrackFactoryDepsType
            >,
            DependencyOverridesType
        >
    ): VinylPlayer<
        // The track types the player loads, accounting for overrides.
        InferLoadOptionsFromFactory<
            InferOverrideDependencyType<
                BuiltVinylFactories<
                    FactoriesType,
                    TrackFactoriesType,
                    TrackFactoryDepsType
                >,
                NoInfer<DependencyOverridesType>,
                'trackFactory'
            >
        >,
        InferObservableValueType<
            InferOverrideDependencyType<
                BuiltVinylFactories<
                    FactoriesType,
                    TrackFactoriesType,
                    TrackFactoryDepsType
                >,
                NoInfer<DependencyOverridesType>,
                'options'
            >
        >
    > {
        const player = new (VinylPlayer as any)({
            ...this.factories(),
            ...factoryOverrides,
        })
        logInfo(player, 'VinylPlayer initialized')
        return player
    }
}

/**
 * Starts building a {@link VinylPlayer} of only the features it needs. Unlike
 * `createVinylPlayer`, which includes everything, the built player has
 * playback, `src` and `srcObject` tracks, DRM, ads, text tracks and ABR,
 * plus each feature passed to `with`; a bundler drops the features that
 * aren't, e.g. the 90 kB transmuxer.
 *
 * ```ts
 * const player = buildVinylPlayer({ media }).with(hlsTracks).build()
 * player.load({ type: 'hls', uri: 'https://example.com/main.m3u8' })
 * ```
 *
 * @param options Configuration for the default dependencies, as for
 * `createVinylPlayer`.
 */
export function buildVinylPlayer(
    options: VinylDependencyOptions
): VinylPlayerBuilder {
    return new VinylPlayerBuilder(options)
}
