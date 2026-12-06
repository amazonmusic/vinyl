/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Merge } from '@amazon/vinyl-util'
import {
    type Dependencies,
    type Factories,
    validateFactories,
} from '@amazon/vinyl-di'
import {
    createVinylTrackFactories,
    type VinylTrackFactoryDeps,
} from '../track/createVinylTrackFactories'
import { createTrackFactory } from '../track/TrackFactory'
import { dashTracks } from '../track/dash/dashTracks'
import { hlsTracks } from '../track/hls/hlsTracks'
import { transmuxing } from '../track/hls/transmuxing'
import { createCoreVinylFactories } from './createCoreVinylFactories'
import type { VinylDependencyOptions } from './VinylDependencyOptions'
import type { VinylDeps } from './VinylDeps'

/**
 * Creates the dependency factories for a standard player: the core factories
 * with every feature (`dashTracks`, `hlsTracks` and `transmuxing`). For a
 * player of fewer features, see `buildVinylPlayer`.
 *
 * @param options
 */
export function createVinylFactories(options: VinylDependencyOptions) {
    return validateFactories({
        ...createCoreVinylFactories(options),
        ...dashTracks.factories(options),
        ...hlsTracks.factories(options),
        ...transmuxing.factories(),
        trackFactory: (deps: VinylTrackFactoryDeps) =>
            createTrackFactory(createVinylTrackFactories(deps)),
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
