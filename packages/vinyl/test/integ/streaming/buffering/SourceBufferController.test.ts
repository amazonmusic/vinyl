/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    createMediaSource,
    isTypeSupported,
    SourceBufferControllerImpl,
} from '@amazon/vinyl'
import {
    MockMediaSourceController,
    mediaRef,
} from '@amazon/vinyl/vinylTestUtil'

const SEGMENTS =
    'https://assets.dev.vinyl.music.amazon.dev/dash/vinyl_ad_breaks_av/segments/libx264_640x360_30fps_600k/'
const MIME_TYPE = 'video/mp4; codecs="avc1.64001e"'

async function fetchBuffer(url: string): Promise<ArrayBuffer> {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${response.status} ${url}`)
    return response.arrayBuffer()
}

describe('SourceBufferControllerImpl with a real SourceBuffer', () => {
    let mediaSource: MediaSource
    let controller: SourceBufferControllerImpl | null = null

    beforeEach(async () => {
        if (!isTypeSupported(MIME_TYPE)) pending(`${MIME_TYPE} unsupported`)
        mediaSource = createMediaSource()
        const media = mediaRef.value
        const sourceOpen = new Promise((resolve) =>
            mediaSource.addEventListener('sourceopen', resolve, { once: true })
        )
        media.src = URL.createObjectURL(mediaSource)
        await sourceOpen

        // A real SourceBuffer on an open MediaSource, without the timeline
        // MediaSourceControllerImpl needs.
        const mediaSourceController = new MockMediaSourceController()
        mediaSourceController.readyToAppend = true
        Object.defineProperty(mediaSourceController, 'readyState', {
            get: () => mediaSource.readyState,
        })
        mediaSourceController.createSourceBuffer.and.callFake(
            (_contentType: string, mimeType: string) => ({
                value: mediaSource.addSourceBuffer(mimeType),
                dispose() {},
            })
        )
        controller = new SourceBufferControllerImpl(
            { mediaSourceController },
            'video'
        )
    })

    afterEach(() => {
        // null when the spec was pending.
        controller?.dispose()
        controller = null
        URL.revokeObjectURL(mediaRef.value.src)
    })

    // BufferingController appends large segments in chunks, so a clear (after
    // a QuotaExceededError, a seek or a quality switch) can abandon a segment
    // partway, leaving the parser in PARSING_MEDIA_SEGMENT. Chromium then threw
    // an InvalidStateError setting timestampOffset.
    it('starts a new segment after a partly appended one is cleared', async () => {
        const [init, segment] = await Promise.all([
            fetchBuffer(`${SEGMENTS}init.mp4`),
            fetchBuffer(`${SEGMENTS}part_1.m4s`),
        ])
        const sourceBufferController = controller!
        await sourceBufferController.appendInit(init, MIME_TYPE)
        await sourceBufferController.setTimestampOffset(0)
        await sourceBufferController.append(
            segment.slice(0, segment.byteLength / 2)
        )
        await sourceBufferController.clear()

        await sourceBufferController.appendInit(init, MIME_TYPE)
        await sourceBufferController.setTimestampOffset(0)
        await sourceBufferController.append(segment)

        const { ranges } = sourceBufferController.buffered
        expect(ranges.length).withContext(String(ranges)).toBe(1)
        expect(ranges[0][0]).toBeLessThan(0.1)
        expect(ranges[0][1]).toBeGreaterThan(1)
    })
})
