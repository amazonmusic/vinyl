/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    createSourceObjectTrackFactory,
    type SourceObjectTrackDeps,
} from './SourceObjectTrack'
import { createSourceTrackFactory, type SourceTrackDeps } from './SourceTrack'

export interface SourceTrackFactoriesDeps
    extends SourceTrackDeps, SourceObjectTrackDeps {}

/**
 * Provides the track factories every player has: `src` and `srcObject`.
 * @param deps
 */
export function createSourceTrackFactories(deps: SourceTrackFactoriesDeps) {
    return {
        src: createSourceTrackFactory(deps),
        srcObject: createSourceObjectTrackFactory(deps),
    } as const
}
