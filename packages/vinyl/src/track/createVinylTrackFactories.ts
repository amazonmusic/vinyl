/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SourceObjectTrackLoadOptions } from './source/SourceObjectTrack'
import type { SourceTrackLoadOptions } from './source/SourceTrack'
import {
    createSourceTrackFactories,
    type SourceTrackFactoriesDeps,
} from './source/createSourceTrackFactories'
import type { TrackTypeId } from './Track'
import type { TrackFactory } from './TrackFactory'
import type { ReadonlyRecord } from '@amazon/vinyl-util'
import {
    createDashTrackFactory,
    type DashTrackFactoryDeps,
    type DashTrackLoadOptions,
} from './dash/DashTrack'
import {
    createHlsTrackFactory,
    type HlsTrackFactoryDeps,
    type HlsTrackLoadOptions,
} from './hls/HlsTrack'

export interface VinylTrackFactoryDeps
    extends
        SourceTrackFactoriesDeps,
        DashTrackFactoryDeps,
        HlsTrackFactoryDeps {}

export type VinylTrackLoadOptions =
    | SourceObjectTrackLoadOptions
    | SourceTrackLoadOptions
    | DashTrackLoadOptions
    | HlsTrackLoadOptions

/**
 * Provides a map of track type id to their respective loaders.
 * @param deps
 */
export function createVinylTrackFactories(deps: VinylTrackFactoryDeps) {
    return {
        ...createSourceTrackFactories(deps),
        dash: createDashTrackFactory(deps),
        hls: createHlsTrackFactory(deps),
    } as const satisfies ReadonlyRecord<
        TrackTypeId,
        TrackFactory<VinylTrackLoadOptions>
    >
}
