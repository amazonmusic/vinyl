/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { TransmuxerUnavailableError } from '@amazon/vinyl'
import { MediaUnsupportedError } from '@amazon/vinyl-util'

describe('TransmuxerUnavailableError', () => {
    it('is a MediaUnsupportedError with the transmux code', () => {
        const error = new TransmuxerUnavailableError()
        expect(error).toBeInstanceOf(MediaUnsupportedError)
        expect(error.code).toBe('transmux')
        expect(error[Symbol.toStringTag]).toBe('TransmuxerUnavailableError')
    })
})
