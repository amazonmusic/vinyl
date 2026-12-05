/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { mimeTypeEssence, resolveContainerOverride } from '@amazon/vinyl'

describe('containerOverrides', () => {
    describe('mimeTypeEssence', () => {
        it('drops parameters and lowercases', () => {
            expect(mimeTypeEssence('Video/MP2T; codecs="avc1.4d401f"')).toBe(
                'video/mp2t'
            )
            expect(mimeTypeEssence(' audio/mp4 ')).toBe('audio/mp4')
        })

        it('is empty for no MIME type', () => {
            expect(mimeTypeEssence(null)).toBe('')
            expect(mimeTypeEssence(undefined)).toBe('')
        })
    })

    describe('resolveContainerOverride', () => {
        const mimeType = 'video/mp2t; codecs="avc1.4d401f,mp4a.40.2"'

        it('returns undefined without a matching override', () => {
            expect(
                resolveContainerOverride(mimeType, undefined)
            ).toBeUndefined()
            expect(resolveContainerOverride(mimeType, {})).toBeUndefined()
            expect(
                resolveContainerOverride(mimeType, { 'video/mp4': 'deny' })
            ).toBeUndefined()
        })

        it("returns the container's override, case-insensitively", () => {
            expect(
                resolveContainerOverride(mimeType, { 'VIDEO/MP2T': 'deny' })
            ).toBe('deny')
            expect(
                resolveContainerOverride(mimeType, { 'video/mp2t': 'allow' })
            ).toBe('allow')
        })
    })
})
