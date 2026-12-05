/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { object, type ObjectSchema } from '@amazon/vinyl-validation'
import {
    type SegmentControllerImplOptions,
    segmentControllerImplOptionsValidator,
} from './SegmentControllerImpl'
import {
    type BufferingControllerImplOptions,
    bufferingControllerImplOptionsValidator,
} from './buffering/BufferingController'

export interface ContentStreamingOptions {
    /**
     * Configuration for the segment controller.
     */
    readonly segmentController?: Partial<SegmentControllerImplOptions>

    /**
     * Configuration for the buffering controller.
     */
    readonly buffering?: Partial<BufferingControllerImplOptions>
}

export const contentStreamingOptionsValidator: ObjectSchema<ContentStreamingOptions> =
    object({
        segmentController: segmentControllerImplOptionsValidator.optional(),
        buffering: bufferingControllerImplOptionsValidator.optional(),
    })
