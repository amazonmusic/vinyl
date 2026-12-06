/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartialDeep } from '@amazon/vinyl-util'
import { any, object, type ObjectSchema } from '@amazon/vinyl-validation'
import {
    type AdControllerImplOptions,
    adControllerImplOptionsValidator,
} from '../ad/AdControllerImpl'
import { type DrmOptions, drmOptionsValidator } from '../drm/DrmOptions'
import {
    type PlaybackControllerImplOptions,
    playbackControllerImplOptionsValidator,
} from '../playback/PlaybackControllerImpl'
import {
    type QualitySelectorImplOptions,
    qualitySelectorImplOptionsValidator,
} from '../streaming/abr/QualitySelectorImpl'
import {
    type ContentStreamingOptions,
    contentStreamingOptionsValidator,
} from '../streaming/ContentStreamingOptions'
import type { TextTrackRenderer } from '../text/TextTrackRenderer'
import {
    type AutoResetControllerImplOptions,
    autoResetControllerImplOptionsValidator,
} from '../track/AutoResetController'
import {
    type TrackControllerImplOptions,
    trackControllerImplOptionsValidator,
} from '../track/TrackController'

/**
 * Configuration used by the default dependency factories for Vinyl.
 *
 * These options are used during player construction, changes after construction will have no
 * effect.
 */
export interface VinylDependencyOptions {
    /**
     * The media element.
     */
    readonly media: HTMLMediaElement

    /**
     * Optional renderer for text-track cues (an HTML overlay). When provided,
     * captions are painted by the renderer and the DOM text track is kept
     * `'hidden'`; without one they render natively. See `TextTrackRenderer`.
     */
    readonly textTrackRenderer?: TextTrackRenderer

    /**
     * Configuration for the track controller.
     */
    readonly trackController?: Partial<TrackControllerImplOptions>

    /**
     * Configuration for the playback controller.
     */
    readonly playbackController?: Partial<PlaybackControllerImplOptions>

    /**
     * Configuration for segmented streaming tracks (hls / dash).
     */
    readonly streaming?: PartialDeep<ContentStreamingOptions>

    /**
     * Configuration for all drm-related components.
     */
    readonly drm?: Partial<DrmOptions>

    /**
     * Configuration for adaptive bitrate switching.
     */
    readonly abr?: PartialDeep<QualitySelectorImplOptions>

    /**
     * Configuration for auto-reset behavior.
     */
    readonly autoReset?: Partial<AutoResetControllerImplOptions>

    /**
     * Configuration for the ad controller.
     */
    readonly adController?: Partial<AdControllerImplOptions>
}

/**
 * Validates the options given to `createVinylPlayer` and `buildVinylPlayer` (`configure()` options
 * are validated by `vinylOptionsValidator`).
 */
export const vinylDependencyOptionsValidator: ObjectSchema<VinylDependencyOptions> =
    object({
        media: any(),
        textTrackRenderer: any().optional(),
        trackController: trackControllerImplOptionsValidator.optional(),
        playbackController: playbackControllerImplOptionsValidator.optional(),
        streaming: contentStreamingOptionsValidator.optional(),
        drm: drmOptionsValidator.partial().optional(),
        abr: qualitySelectorImplOptionsValidator.partialDeep().optional(),
        autoReset: autoResetControllerImplOptionsValidator.optional(),
        adController: adControllerImplOptionsValidator.optional(),
    })
