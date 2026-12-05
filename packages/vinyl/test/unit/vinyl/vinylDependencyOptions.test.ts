/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    createVinylFactories,
    type VinylDependencyOptions,
    vinylDependencyOptionsValidator,
} from '@amazon/vinyl'
import { MockHTMLAudioElement } from '@amazon/vinyl-util/browserTestUtil'
import { ValidationError } from '@amazon/vinyl-util'

describe('vinylDependencyOptionsValidator', () => {
    const media = new MockHTMLAudioElement()

    function isValid(options: Omit<VinylDependencyOptions, 'media'>): boolean {
        return vinylDependencyOptionsValidator.isValid({ media, ...options })
    }

    it('accepts the media alone', () => {
        expect(isValid({})).toBeTrue()
    })

    it('accepts every option set to a valid value', () => {
        expect(
            isValid({
                trackController: { trackPrefetchCount: 0, preloadCapacity: 3 },
                playbackController: {
                    loopTimeAffordance: 2,
                    minSeekableBuffer: -1,
                    playTimeout: 30,
                    seekTimeout: Number.POSITIVE_INFINITY,
                    stallThreshold: 0.5,
                },
                streaming: {
                    segmentController: {
                        prefetchActive: 180,
                        prefetchInactive: 0,
                        retainTail: 30,
                    },
                    buffering: {
                        minBuffer: 4,
                        maxAppendSize: { audio: 1024, video: 2048 },
                        appendMode: 'sequence',
                        bufferBehind: 0,
                    },
                },
                drm: {},
                abr: { maxHeight: null, lowBufferThreshold: 4 },
                autoReset: { enabled: false, maxRetries: 3, retryInterval: 5 },
                adController: { adLoadTimeout: 15, preloadAheadTime: 0 },
            })
        ).toBeTrue()
    })

    it('accepts an infinite buffer behind', () => {
        expect(
            isValid({
                streaming: {
                    buffering: { bufferBehind: Number.POSITIVE_INFINITY },
                },
            })
        ).toBeTrue()
    })

    for (const bufferBehind of [-1, Number.NaN]) {
        it(`rejects a buffer behind of ${bufferBehind}`, () => {
            expect(
                isValid({ streaming: { buffering: { bufferBehind } } })
            ).toBeFalse()
        })
    }

    it('rejects invalid values', () => {
        const invalid: Omit<VinylDependencyOptions, 'media'>[] = [
            { trackController: { trackPrefetchCount: 1.5 } },
            { trackController: { preloadCapacity: -1 } },
            { playbackController: { playTimeout: 0 } },
            { playbackController: { minSeekableBuffer: Number.NaN } },
            { playbackController: { stallThreshold: -1 } },
            { streaming: { segmentController: { prefetchActive: -1 } } },
            { streaming: { buffering: { minBuffer: Number.NaN } } },
            { streaming: { buffering: { maxAppendSize: { video: 0 } } } },
            {
                streaming: {
                    buffering: { appendMode: 'other' as 'segments' },
                },
            },
            { autoReset: { maxRetries: -1 } },
            { autoReset: { enabled: 'yes' as unknown as boolean } },
            { adController: { adLoadTimeout: 0 } },
            { abr: { lowBufferThreshold: 'low' as unknown as number } },
        ]
        for (const options of invalid) {
            expect(isValid(options))
                .withContext(JSON.stringify(options))
                .toBeFalse()
        }
    })

    it('is asserted by createVinylFactories', () => {
        expect(() =>
            createVinylFactories({
                media,
                streaming: { buffering: { bufferBehind: -1 } },
            })
        ).toThrowError(ValidationError, /bufferBehind/)
    })
})
