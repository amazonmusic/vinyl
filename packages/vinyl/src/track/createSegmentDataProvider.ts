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
            const result = await requestSegment(
                deps,
                options,
                attempt > 1,
                abort
            )
            const { arrayBuffer, response } = result
            if (
                response.status !== 206 ||
                expectedLength == null ||
                arrayBuffer.byteLength >= expectedLength ||
                endsAtResourceEnd(
                    response.headers.get('Content-Range'),
                    arrayBuffer.byteLength
                )
            ) {
                return arrayBuffer
            }
            const message = `segment response truncated: ${arrayBuffer.byteLength} of ${expectedLength} bytes of ${options.url} (bytes=${stringifyByteRange(options.mediaRange!)})`
            const finalAttempt = attempt >= TRUNCATED_RESPONSE_ATTEMPTS
            logWarn(
                logTarget,
                finalAttempt ? message : `${message}; requesting it again`,
                getTruncationDiagnostics(result, attempt, expectedLength)
            )
            if (finalAttempt) {
                throw new ReportableError(message, ErrorOrigin.SERVICE_EXTERNAL)
            }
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
): Promise<SegmentResponse> {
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
    if (typeof performance.getEntriesByName === 'function') {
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
        response,
        url: options.url,
        // The interceptor may have replaced it.
        init: params.init,
        requestStart,
        contentEnd,
    }
}

interface SegmentResponse {
    readonly arrayBuffer: ArrayBuffer
    readonly response: Response
    /**
     * The requested URL.
     */
    readonly url: string
    /**
     * The request init sent, after the request interceptor.
     */
    readonly init: RequestInitOptions
    /**
     * When the request started and its body was read (epoch ms).
     */
    readonly requestStart: Timestamp
    readonly contentEnd: Timestamp
}

/**
 * The response headers that tell where a truncated response came from: the
 * declared range and length, and the CDN's cache state.
 */
const DIAGNOSTIC_HEADERS = [
    'Content-Range',
    'Content-Length',
    'Content-Type',
    'Cache-Control',
    'Age',
    'Date',
    'ETag',
    'Last-Modified',
    'Via',
    'X-Cache',
    'X-Amz-Cf-Pop',
    'X-Amz-Cf-Id',
] as const

/**
 * Describes a truncated segment response, to tell whether the request, the
 * CDN or the browser's HTTP cache produced it. Its Resource Timing entries
 * (those of its URL within the request) show a browser cache hit:
 * `deliveryType` 'cache' (Chromium), or a `transferSize` of 0 or only the
 * headers' size with a nonzero `encodedBodySize`. Requests of other ranges
 * of the URL at the same time have entries in the window too.
 */
function getTruncationDiagnostics(
    {
        arrayBuffer,
        response,
        url,
        init,
        requestStart,
        contentEnd,
    }: SegmentResponse,
    attempt: number,
    expectedLength: number
): Record<string, unknown> {
    const headers: Record<string, string | null> = {}
    for (const name of DIAGNOSTIC_HEADERS) {
        headers[name] = response.headers.get(name)
    }
    return {
        attempt,
        receivedBytes: arrayBuffer.byteLength,
        expectedBytes: expectedLength,
        request: {
            range: new Headers(init.headers).get('Range'),
            cache: init.cache ?? 'default',
        },
        response: {
            url: response.url,
            status: response.status,
            statusText: response.statusText,
            type: response.type,
            redirected: response.redirected,
            headers,
        },
        requestStart,
        contentEnd,
        resourceTimings: getResourceTimings(
            response.url || url,
            requestStart,
            contentEnd
        ),
    }
}

/**
 * The Resource Timing entries of `url` that started and ended within the
 * request (epoch ms).
 */
function getResourceTimings(
    url: string,
    requestStart: Timestamp,
    contentEnd: Timestamp
): Record<string, unknown>[] {
    if (typeof performance.getEntriesByName !== 'function') return []
    const start = requestStart - performance.timeOrigin
    const end = contentEnd - performance.timeOrigin
    return (performance.getEntriesByName(url) as PerformanceResourceTiming[])
        .filter(
            // A millisecond's slack: Date.now() and the high-resolution
            // timeline round differently.
            (entry) =>
                entry.startTime >= start - 1 && entry.responseEnd <= end + 1
        )
        .map((entry) => ({
            startTime: entry.startTime,
            responseStart: entry.responseStart,
            responseEnd: entry.responseEnd,
            transferSize: entry.transferSize,
            encodedBodySize: entry.encodedBodySize,
            decodedBodySize: entry.decodedBodySize,
            deliveryType: (entry as { deliveryType?: string }).deliveryType,
            responseStatus: (entry as { responseStatus?: number })
                .responseStatus,
            nextHopProtocol: entry.nextHopProtocol,
        }))
}
