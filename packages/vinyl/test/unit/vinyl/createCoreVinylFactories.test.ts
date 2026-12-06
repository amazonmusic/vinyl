/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { createCoreVinylFactories } from '@amazon/vinyl'
import { createContainer } from '@amazon/vinyl-di'
import { ValidationError } from '@amazon/vinyl-util'
import { MockHTMLAudioElement } from '@amazon/vinyl-util/browserTestUtil'

describe('createCoreVinylFactories', () => {
    it('loads src and srcObject tracks only', () => {
        const container = createContainer(
            createCoreVinylFactories({ media: new MockHTMLAudioElement() })
        )
        const { trackFactory } = container.dependencies
        expect(() =>
            trackFactory.validate({ type: 'src', uri: 'https://example.com/a' })
        ).not.toThrow()
        expect(() =>
            trackFactory.validate({
                type: 'dash' as 'src',
                uri: 'https://example.com/a',
            })
        ).toThrowError(ValidationError)
        container.dispose()
    })
})
