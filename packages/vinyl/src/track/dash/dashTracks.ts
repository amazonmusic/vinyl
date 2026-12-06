/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { VinylFeature } from '../../vinyl/VinylFeature'
import type { VinylDependencyOptions } from '../../vinyl/VinylDependencyOptions'
import { createDashFactories } from './createDashFactories'
import { createDashTrackFactory, type DashTrackFactoryDeps } from './DashTrack'

/**
 * The `dash` track type: DASH streaming, with its ads and sidecar text
 * tracks. A {@link VinylFeature} for `buildVinylPlayer`.
 */
export const dashTracks = {
    factories: (options: VinylDependencyOptions) => ({
        createDashFactories: createDashFactories(options),
    }),
    trackFactories: (deps: DashTrackFactoryDeps) => ({
        dash: createDashTrackFactory(deps),
    }),
} as const satisfies VinylFeature<any, any, any>
