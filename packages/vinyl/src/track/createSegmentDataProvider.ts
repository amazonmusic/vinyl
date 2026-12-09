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
    AbortError,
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
 * The message of a truncated segment response's warnings and error. Constant,
 * so reports group; the details are in the warning's diagnostics.
 */
export const TRUNCATED_RESPONSE_MESSAGE = 'segment response truncated'

/**
 * Creates a provider of a segment's bytes: the `mediaRange` of `url`, or all
 * of it.
 *
 * A partial (206) response must have the requested range's length. Chromium's
 * HTTP cache can return a shorter body, under headers (Content-Range and
 * Content-Length) for the whole range: it answers a range request from the
 * part of the resource it has cached and fetches the rest, and if that fetch
 * doesn't return the 206 it expects (e.g. a 200, because the resource's ETag
 * changed or the server ignored the range), it ends the response after the
 * cached part. A partial cache entry is left by any read that stops early,
 * such as an aborted segment request. Appended, the partial media segment
 * left the SourceBuffer mid-parse.
 *
 * So a shorter body is requested again bypassing the HTTP cache, up to
 * {@link TRUNCATED_RESPONSE_ATTEMPTS} times, then fails. It's accepted when a
 * readable Content-Range shows the range clipped at the end of the resource,
 * or, when Content-Range is unreadable (cross-origin and not exposed), from a
 * request that bypassed the cache. A full (200) response from a server that
 * ignores the Range header is returned as is.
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
            const bypassedCache = attempt > 1
            const result = await requestSegment(
                deps,
                options,
                bypassedCache,
                abort
            )
            if (
                expectedLength == null ||
                !isTruncated(
                    result.response,
                    result.arrayBuffer.byteLength,
                    expectedLength,
                    options.mediaRange![0],
                    bypassedCache
                )
            ) {
                return result.arrayBuffer
            }
            // The body was read after an abort (it no longer reaches the
            // read); the caller has moved on, so don't log or fail loudly.
            if (abort?.aborted()) throw new AbortError()
            const finalAttempt = attempt >= TRUNCATED_RESPONSE_ATTEMPTS
            logWarn(
                logTarget,
                finalAttempt
                    ? TRUNCATED_RESPONSE_MESSAGE
                    : `${TRUNCATED_RESPONSE_MESSAGE}; requesting it again`,
                getTruncationDiagnostics(result, attempt, expectedLength)
            )
            if (finalAttempt) {
                // These attempts bypassed the cache: the server sent it.
                throw new ReportableError(
                    TRUNCATED_RESPONSE_MESSAGE,
                    ErrorOrigin.SERVICE_EXTERNAL
                )
            }
        }
    }
}

/**
 * True if a partial response's body of `length` bytes is shorter than the
 * `expectedLength` of the range requested from `rangeStart`.
 */
function isTruncated(
    response: Response,
    length: number,
    expectedLength: number,
    rangeStart: number,
    bypassedCache: boolean
): boolean {
    if (response.status !== 206 || length >= expectedLength) return false
    // Readable cross-origin only when exposed.
    const contentRange = response.headers.get('Content-Range')
    // Without it, a range clipped at the end of the resource can't be told
    // apart; trust a response from the server rather than the cache.
    if (contentRange == null) return !bypassedCache
    return !isClippedAtResourceEnd(contentRange, rangeStart, length)
}

/**
 * True if `contentRange` declares the range from `rangeStart`, `length` bytes
 * long and ending at the end of the resource: the server clipped the
 * requested range to the resource. (A truncating cache declares the whole
 * range instead.)
 */
function isClippedAtResourceEnd(
    contentRange: string,
    rangeStart: number,
    length: number
): boolean {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange)
    if (!match) return false
    const [, start, end, size] = match.map(Number)
    return (
        start === rangeStart && end === size - 1 && end - start + 1 === length
    )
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
    const params: MutableRequestParams = {
        input: options.url,
        init,
    }
    deps.requestInterceptor(params)
    // After the interceptor, which may set its own cache mode: 'no-cache'
    // still answers from the cache.
    if (bypassCache) params.init = { ...params.init, cache: 'no-store' }

    const serviceId = options.serviceId ?? getHostname(options.url)
    const requestStart = Date.now()
    // On the Resource Timing timeline, which Date.now() can drift from.
    const timingStart = performance.now()
    const response = await requestWithRetry(params.input, params.init, {
        serviceId,
        abort,
    })
    const responseEnd = Date.now()

    const arrayBuffer = await readResponseBody(response, 'arrayBuffer')
    const contentEnd = Date.now()
    const timingEnd = performance.now()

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
        // The interceptor may have replaced these.
        url: params.input,
        init: params.init,
        requestStart,
        contentEnd,
        timingStart,
        timingEnd,
    }
}

interface SegmentResponse {
    readonly arrayBuffer: ArrayBuffer
    readonly response: Response
    /**
     * The requested URL, after the request interceptor.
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
    /**
     * The same, on the Resource Timing (performance.now()) timeline.
     */
    readonly timingStart: number
    readonly timingEnd: number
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
        timingStart,
        timingEnd,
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
            url: withoutQuery(url),
            range: new Headers(init.headers).get('Range'),
            cache: init.cache ?? 'default',
        },
        response: {
            url: withoutQuery(response.url),
            status: response.status,
            statusText: response.statusText,
            type: response.type,
            redirected: response.redirected,
            headers,
        },
        requestStart,
        contentEnd,
        // An entry is named by the URL requested, even when redirected.
        resourceTimings: getResourceTimings(url, timingStart, timingEnd),
    }
}

/**
 * A URL without its query and fragment, which can carry a signature or token
 * (e.g. CloudFront's Signature and Policy) that logs must not.
 */
function withoutQuery(url: string): string {
    return url.replace(/[?#].*$/s, '')
}

/**
 * The Resource Timing entries of `url` that started and ended within the
 * request (performance.now() ms). None once the Resource Timing buffer is
 * full, unless the application raises or clears it.
 */
function getResourceTimings(
    url: string,
    timingStart: number,
    timingEnd: number
): Record<string, unknown>[] {
    if (typeof performance.getEntriesByName !== 'function') return []
    return (performance.getEntriesByName(url) as PerformanceResourceTiming[])
        .filter(
            (entry) =>
                entry.startTime >= timingStart && entry.responseEnd <= timingEnd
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
