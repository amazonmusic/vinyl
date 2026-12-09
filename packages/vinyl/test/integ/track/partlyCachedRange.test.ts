/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { createSegmentDataProvider } from '@amazon/vinyl'
import { createShortUid } from '@amazon/vinyl-util'

/** Large enough to abort its read before the browser has all of it. */
const SIZE = 32 * 1024 * 1024
const READ_BEFORE_ABORT = 4 * 1024 * 1024

/**
 * Reads the start of `url`'s whole range, then aborts, so the HTTP cache may
 * keep part of the resource.
 */
async function readPartly(url: string): Promise<void> {
    const controller = new AbortController()
    const response = await fetch(url, {
        headers: { Range: `bytes=0-${SIZE - 1}` },
        signal: controller.signal,
    })
    const reader = response.body!.getReader()
    let read = 0
    while (read < READ_BEFORE_ABORT) {
        const { done, value } = await reader.read()
        if (done) break
        read += value.byteLength
    }
    controller.abort()
    await reader.closed.catch(() => undefined)
}

/**
 * Chromium's HTTP cache answers a range request from the part of the resource
 * it has cached and fetches the rest. When that fetch gets a 200 (here, because
 * the resource changed and If-Range no longer matches), it ends the response
 * after the cached bytes, under headers for the whole range.
 */
describe('createSegmentDataProvider with a partly cached range', () => {
    it('returns the whole range after the resource changes', async () => {
        const url = new URL(
            `/test-range/${SIZE}/${createShortUid()}`,
            location.href
        ).href
        // 1. A read of the range stops early, leaving part of it cached.
        await readPartly(url)
        // 2. The resource changes on the server (a new ETag).
        const update = await fetch(`${url}/update`, { method: 'POST' })
        expect(update.ok).withContext('update').toBeTrue()
        // 3. The range is requested again.
        const data = await createSegmentDataProvider(
            { requestInterceptor: () => {}, segmentRequestInit: undefined },
            { url, mediaRange: [0, SIZE - 1], reportDownlinkMetrics: false }
        )()

        expect(data.byteLength).toBe(SIZE)
        // All of the new version: byte i of version 1 is (i + 7) % 251.
        const bytes = new Uint8Array(data)
        for (const i of [0, READ_BEFORE_ABORT, SIZE / 2, SIZE - 1]) {
            expect(bytes[i])
                .withContext(`byte ${i}`)
                .toBe((i + 7) % 251)
        }
    })
})
