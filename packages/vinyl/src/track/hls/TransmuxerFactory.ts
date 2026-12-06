/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { createTransmuxer } from '@amazon/vinyl-transmux'
import { MediaUnsupportedError } from '@amazon/vinyl-util'

/**
 * Creates the transmuxer that converts MPEG-TS and ADTS HLS segments to fMP4,
 * e.g. `createTransmuxer` from `@amazon/vinyl-transmux`.
 *
 * Players get one from the `transmuxing` feature (included by
 * `createVinylPlayer`); without it, HLS plays fMP4 and the MPEG-TS the
 * platform appends natively, and other segments fail with
 * {@link TransmuxerUnavailableError}.
 */
export type TransmuxerFactory = typeof createTransmuxer

/**
 * Thrown for an HLS segment that has to be transmuxed by a player built
 * without the `transmuxing` feature.
 */
export class TransmuxerUnavailableError extends MediaUnsupportedError {
    constructor() {
        super(
            'The segment must be transmuxed, but the player was built without the transmuxing feature.',
            'transmux'
        )
        Object.setPrototypeOf(this, TransmuxerUnavailableError.prototype)
    }

    get [Symbol.toStringTag](): string {
        return 'TransmuxerUnavailableError'
    }
}
