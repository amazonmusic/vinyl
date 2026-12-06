/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { createTransmuxer } from '@amazon/vinyl-transmux'
import type { VinylFeature } from '../../vinyl/VinylFeature'
import type { TransmuxerFactory } from './TransmuxerFactory'

/**
 * Transmuxes HLS MPEG-TS and packed audio (ADTS) to fMP4, in WebAssembly, for
 * the platforms that don't append them natively, and reads the codecs of HLS
 * variants that don't declare them. A {@link VinylFeature} for
 * `buildVinylPlayer`, used with {@link hlsTracks}.
 */
export const transmuxing = {
    factories: () => ({
        transmuxerFactory: (): TransmuxerFactory => createTransmuxer,
    }),
} as const satisfies VinylFeature<any>
