/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { VinylFeature } from '../../vinyl/VinylFeature'
import type { VinylDependencyOptions } from '../../vinyl/VinylDependencyOptions'
import { createHlsFactories } from './createHlsFactories'
import { createHlsTrackFactory, type HlsTrackFactoryDeps } from './HlsTrack'

/**
 * The `hls` track type: HLS streaming, with its ads and sidecar text tracks.
 * A {@link VinylFeature} for `buildVinylPlayer`.
 *
 * It plays fMP4 segments, and MPEG-TS where the platform appends it natively
 * (e.g. Safari, Chromium); add {@link transmuxing} for MPEG-TS elsewhere
 * (Firefox) and for packed audio (ADTS).
 */
export const hlsTracks = {
    factories: (options: VinylDependencyOptions) => ({
        createHlsFactories: createHlsFactories(options),
    }),
    trackFactories: (deps: HlsTrackFactoryDeps) => ({
        hls: createHlsTrackFactory(deps),
    }),
} as const satisfies VinylFeature<any, any, any>
