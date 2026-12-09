/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServerOptions } from '@amazon/vinyl-build-utils'

/**
 * A resource for integ specs of range requests and the HTTP cache, cached like
 * the asset CDN's (a strong ETag, `Cache-Control: public, max-age=31536000`).
 *
 * - `GET /test-range/<size>/<name>`: `size` bytes, honouring a single
 *   `Range` and `If-Range`. Byte `i` of version `v` is `(i + 7v) % 251`.
 * - `POST /test-range/<size>/<name>/update`: the next version, with a new
 *   ETag, as when a file is replaced on the server.
 */
export const configureRangeTestRoute: NonNullable<
    ServerOptions['configure']
> = (app) => {
    const versions = new Map<string, number>()
    const bodies = new Map<string, Buffer>()

    function body(size: number, version: number): Buffer {
        const key = `${size}/${version}`
        let buffer = bodies.get(key)
        if (!buffer) {
            const pattern = Buffer.alloc(251)
            for (let i = 0; i < 251; i++) pattern[i] = (i + version * 7) % 251
            buffer = Buffer.alloc(size, pattern)
            // Keep the memory bounded: specs use one or two versions at a time.
            if (bodies.size > 4) bodies.clear()
            bodies.set(key, buffer)
        }
        return buffer
    }

    app.post('/test-range/:size/:name/update', (req, res) => {
        const key = `${req.params.size}/${req.params.name}`
        versions.set(key, (versions.get(key) ?? 0) + 1)
        res.status(204).end()
    })

    app.get('/test-range/:size/:name', (req, res) => {
        const size = Number(req.params.size)
        if (!Number.isSafeInteger(size) || size <= 0 || size > 64 * 1024 * 1024)
            return res.status(400).end()
        const version = versions.get(`${size}/${req.params.name}`) ?? 0
        const etag = `"v${version}"`
        res.setHeader('Accept-Ranges', 'bytes')
        res.setHeader('Cache-Control', 'public, max-age=31536000')
        res.setHeader('ETag', etag)
        res.setHeader('Content-Type', 'application/octet-stream')

        let start = 0
        let end = size - 1
        const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
        const ifRange = req.headers['if-range']
        // A stale If-Range validator gets the whole new resource.
        const partial = match != null && (ifRange == null || ifRange === etag)
        if (partial) {
            start = Number(match[1])
            end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
            if (start > end) {
                res.setHeader('Content-Range', `bytes */${size}`)
                return res.status(416).end()
            }
            res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
        }
        res.setHeader('Content-Length', String(end - start + 1))
        res.status(partial ? 206 : 200)
        res.end(body(size, version).subarray(start, end + 1))
    })
}
