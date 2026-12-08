/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
    Maybe,
    Mutable,
    MutableRequestParams,
    ReadonlyAbort,
    RequestInitOptions,
    RequestInterceptor,
    Timestamp,
} from '@amazon/vinyl-util'
import {
    ErrorOrigin,
    getHostname,
    last,
    logWarn,
    networkMetricsController,
    normalizeHeadersInit,
    readResponseBody,
    ReportableError,
    requestWithRetry,
} from '@amazon/vinyl-util'
import { type ByteRange, stringifyByteRange } from '@amazon/vinyl-mpd-parser'
import type { SegmentDataProvider } from '../streaming/SegmentDataSlot'

export interface CreateSegmentDataProviderDeps {
    readonly requestInterceptor: RequestInterceptor
    readonly segmentRequestInit: Maybe<RequestInitOptions>
}

export interface CreateSegmentDataProviderOptions {
    readonly url: string
    readonly mediaRange?: Maybe<ByteRange>
    readonly serviceId?: Maybe<string>
    /**
     * If true, reports downlink transfer speeds to network metrics.
     */
    readonly reportDownlinkMetrics: boolean

    /**
     * True if `mediaRange` may extend past the end of the resource (e.g. a
     * probe of a segment's first bytes), so a partial response may be
     * shorter than it. Otherwise a shorter one is treated as truncated.
     */
    readonly rangeMayExceedResource?: Maybe<boolean>
}

const logTarget = { logPrefix: 'SegmentData' }

/**
 * The attempts at a range request whose response body is shorter than the
 * range: the first, then retries that bypass the HTTP cache.
 */
export const TRUNCATED_RESPONSE_ATTEMPTS = 3

/**
 * Creates a provider of a segment's bytes: the `mediaRange` of `url`, or all
 * of it.
 *
 * A partial (206) response must have the requested range's length. A shorter
 * body (e.g. a browser cache serving part of a range: appended, the partial
 * media segment leaves the SourceBuffer mid-parse, failing the next append)
 * is requested again bypassing the HTTP cache, up to
 * {@link TRUNCATED_RESPONSE_ATTEMPTS} times, then fails. A full (200) response
 * from a server that ignores the Range header is returned as is.
 */
export function createSegmentDataProvider(
    deps: CreateSegmentDataProviderDeps,
    options: CreateSegmentDataProviderOptions
): SegmentDataProvider {
    const expectedLength = options.rangeMayExceedResource
        ? null
        : getByteRangeLength(options.mediaRange)
    return async (abort?: Maybe<ReadonlyAbort>) => {
        for (let attempt = 1; ; attempt++) {
            const { arrayBuffer, status, contentRange } = await requestSegment(
                deps,
                options,
                attempt > 1,
                abort
            )
            if (
                status !== 206 ||
                expectedLength == null ||
                arrayBuffer.byteLength >= expectedLength ||
                endsAtResourceEnd(contentRange, arrayBuffer.byteLength)
            ) {
                return arrayBuffer
            }
            const message = `segment response truncated: ${arrayBuffer.byteLength} of ${expectedLength} bytes of ${options.url} (bytes=${stringifyByteRange(options.mediaRange!)})`
            if (attempt >= TRUNCATED_RESPONSE_ATTEMPTS) {
                throw new ReportableError(message, ErrorOrigin.SERVICE_EXTERNAL)
            }
            logWarn(logTarget, `${message}; requesting it again`)
        }
    }
}

/**
 * True if a `Content-Range` header (readable cross-origin only when exposed)
 * declares a range of `length` bytes ending at the end of the resource: the
 * server clipped the requested range to the resource.
 */
function endsAtResourceEnd(
    contentRange: string | null,
    length: number
): boolean {
    const match =
        contentRange && /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange)
    if (!match) return false
    const [, start, end, size] = match.map(Number)
    return end === size - 1 && end - start + 1 === length
}

/**
 * The length of a byte range, or null if it is open-ended (or absent).
 */
function getByteRangeLength(range: Maybe<ByteRange>): number | null {
    const end = range?.[1]
    return range && end != null ? end - range[0] + 1 : null
}

async function requestSegment(
    deps: CreateSegmentDataProviderDeps,
    options: CreateSegmentDataProviderOptions,
    bypassCache: boolean,
    abort: Maybe<ReadonlyAbort>
): Promise<{
    readonly arrayBuffer: ArrayBuffer
    readonly status: number
    readonly contentRange: string | null
}> {
    const init: Mutable<RequestInitOptions> = {
        ...deps.segmentRequestInit,
    }
    if (options.mediaRange) {
        init.headers = {
            ...normalizeHeadersInit(init.headers),
            Range: `bytes=${stringifyByteRange(options.mediaRange)}`,
        }
    }
    if (bypassCache) init.cache = 'no-store'

    const params: MutableRequestParams = {
        input: options.url,
        init,
    }
    deps.requestInterceptor(params)

    const serviceId = options.serviceId ?? getHostname(options.url)
    const requestStart = Date.now()
    const response = await requestWithRetry(params.input, params.init, {
        serviceId,
        abort,
    })
    const responseEnd = Date.now()

    const arrayBuffer = await readResponseBody(response, 'arrayBuffer')
    const contentEnd = Date.now()

    let responseStart: Timestamp | null = null
    if ('getEntriesByName' in performance) {
        const lastRequest: any = last(
            performance.getEntriesByName(params.input)
        )
        if (lastRequest) {
            // Resource timing information was available, use it to get a more accurate response start time. A
            // value of 0 means timing information was denied, likely due to a cross-origin request without
            // Timing-Allow-Origin response headers.
            if (lastRequest.responseStart) {
                responseStart =
                    performance.timeOrigin + lastRequest.responseStart
            }
        }
    }

    // Skip the metrics read when aborted: a prefetch that resolves after
    // teardown must not touch the global networkMetricsController ref (it
    // would re-initialize it and break integ spec isolation).
    if (options.reportDownlinkMetrics && !abort?.aborted()) {
        networkMetricsController.value.addDownlinkTransferEntry({
            bytes: arrayBuffer.byteLength,
            serviceId,
            requestStart,
            responseStart,
            responseEnd,
            contentEnd,
        })
    }
    return {
        arrayBuffer,
        status: response.status,
        contentRange: response.headers.get('Content-Range'),
    }
}
