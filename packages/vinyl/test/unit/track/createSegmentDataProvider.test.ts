/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    createSegmentDataProvider,
    type CreateSegmentDataProviderDeps,
    TRUNCATED_RESPONSE_ATTEMPTS,
    TRUNCATED_RESPONSE_MESSAGE,
} from '@amazon/vinyl'
import {
    Abort,
    AbortError,
    ErrorOrigin,
    networkMetricsController,
    ReportableError,
    requesterWithRetryRef,
} from '@amazon/vinyl-util'
import {
    MockNetworkMetricsController,
    MockRequester,
    overrideGlobalInit,
    useMockLogger,
} from '@amazon/vinyl-util/testUtil'
import { useMockTime } from '@amazon/vinyl-util/browserTestUtil'

import createSpy = jasmine.createSpy
import any = jasmine.any
import objectContaining = jasmine.objectContaining
import Spy = jasmine.Spy

describe('createSegmentDataProvider', () => {
    let mockRequester: MockRequester
    let deps: CreateSegmentDataProviderDeps

    const mockRequesterRef = overrideGlobalInit(
        requesterWithRetryRef,
        () => new MockRequester()
    )

    const networkMetricsControllerRef = overrideGlobalInit(
        networkMetricsController,
        () => new MockNetworkMetricsController()
    )

    const clock = useMockTime()

    beforeEach(() => {
        mockRequester = mockRequesterRef.value
        mockRequester.request.and.resolveTo(new Response(new ArrayBuffer(100)))
        deps = {
            requestInterceptor: createSpy('requestInterceptor'),
            segmentRequestInit: undefined,
        }
    })

    it('returns a function', () => {
        const provider = createSegmentDataProvider(deps, {
            url: 'https://example.com/seg0.mp4',
            reportDownlinkMetrics: false,
        })
        expect(provider).toEqual(any(Function))
    })

    it('fetches the segment URL and returns an ArrayBuffer', async () => {
        const provider = createSegmentDataProvider(deps, {
            url: 'https://example.com/seg0.mp4',
            reportDownlinkMetrics: false,
        })
        const result = await provider()
        expect(result).toEqual(any(ArrayBuffer))
        expect(mockRequester.request).toHaveBeenCalledTimes(1)
    })

    describe('when mediaRange is provided', () => {
        it('adds Range header', async () => {
            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                mediaRange: [100, 299],
                reportDownlinkMetrics: false,
            })
            await provider()
            const interceptorCall = deps.requestInterceptor as Spy
            const params = interceptorCall.calls.argsFor(0)[0]
            expect(params.init.headers).toEqual(
                objectContaining({ Range: 'bytes=100-299' })
            )
        })
    })

    describe('when mediaRange is not provided', () => {
        it('does not add Range header', async () => {
            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: false,
            })
            await provider()
            const interceptorCall = deps.requestInterceptor as Spy
            const params = interceptorCall.calls.argsFor(0)[0]
            expect(params.init.headers).toBeUndefined()
        })
    })

    it('calls the request interceptor', async () => {
        const provider = createSegmentDataProvider(deps, {
            url: 'https://example.com/seg0.mp4',
            reportDownlinkMetrics: false,
        })
        await provider()
        expect(deps.requestInterceptor).toHaveBeenCalledTimes(1)
    })

    describe('segmentRequestInit', () => {
        it('applies segmentRequestInit properties to the request', async () => {
            const depsWithInit: CreateSegmentDataProviderDeps = {
                ...deps,
                segmentRequestInit: { headers: { 'X-Custom': 'value' } },
            }
            const provider = createSegmentDataProvider(depsWithInit, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: false,
            })
            await provider()
            const interceptorCall = deps.requestInterceptor as Spy
            const params = interceptorCall.calls.argsFor(0)[0]
            expect(params.init.headers).toEqual(
                objectContaining({ 'X-Custom': 'value' })
            )
        })

        it('merges segmentRequestInit headers with Range header', async () => {
            const depsWithInit: CreateSegmentDataProviderDeps = {
                ...deps,
                segmentRequestInit: { headers: { 'X-Custom': 'value' } },
            }
            const provider = createSegmentDataProvider(depsWithInit, {
                url: 'https://example.com/seg0.mp4',
                mediaRange: [0, 99],
                reportDownlinkMetrics: false,
            })
            await provider()
            const interceptorCall = deps.requestInterceptor as Spy
            const params = interceptorCall.calls.argsFor(0)[0]
            expect(params.init.headers).toEqual({
                'X-Custom': 'value',
                Range: 'bytes=0-99',
            })
        })

        it('does not allow segmentRequestInit to override Range header', async () => {
            const depsWithInit: CreateSegmentDataProviderDeps = {
                ...deps,
                segmentRequestInit: {
                    headers: { Range: 'bytes=999-9999' },
                },
            }
            const provider = createSegmentDataProvider(depsWithInit, {
                url: 'https://example.com/seg0.mp4',
                mediaRange: [0, 99],
                reportDownlinkMetrics: false,
            })
            await provider()
            const interceptorCall = deps.requestInterceptor as Spy
            const params = interceptorCall.calls.argsFor(0)[0]
            expect(params.init.headers).toEqual(
                objectContaining({ Range: 'bytes=0-99' })
            )
        })

        it('normalizes Headers object before merging with Range', async () => {
            const depsWithInit: CreateSegmentDataProviderDeps = {
                ...deps,
                segmentRequestInit: {
                    headers: new Headers({ 'X-Custom': 'value' }),
                },
            }
            const provider = createSegmentDataProvider(depsWithInit, {
                url: 'https://example.com/seg0.mp4',
                mediaRange: [0, 99],
                reportDownlinkMetrics: false,
            })
            await provider()
            const interceptorCall = deps.requestInterceptor as Spy
            const params = interceptorCall.calls.argsFor(0)[0]
            expect(params.init.headers).toEqual(
                objectContaining({
                    'x-custom': 'value',
                    Range: 'bytes=0-99',
                })
            )
        })

        it('normalizes array headers before merging with Range', async () => {
            const depsWithInit: CreateSegmentDataProviderDeps = {
                ...deps,
                segmentRequestInit: {
                    headers: [['X-Custom', 'value']],
                },
            }
            const provider = createSegmentDataProvider(depsWithInit, {
                url: 'https://example.com/seg0.mp4',
                mediaRange: [0, 99],
                reportDownlinkMetrics: false,
            })
            await provider()
            const interceptorCall = deps.requestInterceptor as Spy
            const params = interceptorCall.calls.argsFor(0)[0]
            expect(params.init.headers).toEqual(
                objectContaining({
                    'X-Custom': 'value',
                    Range: 'bytes=0-99',
                })
            )
        })
    })

    it('passes abort to the request', async () => {
        const provider = createSegmentDataProvider(deps, {
            url: 'https://example.com/seg0.mp4',
            reportDownlinkMetrics: false,
        })
        const abort = new Abort()
        await provider(abort)
        expect(mockRequester.request.calls.argsFor(0)[2]).toEqual(
            objectContaining({ abort })
        )
    })

    describe('serviceId', () => {
        it('uses serviceId when provided', async () => {
            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                serviceId: 'my-service',
                reportDownlinkMetrics: false,
            })
            await provider()
            expect(mockRequester.request.calls.argsFor(0)[2]).toEqual(
                objectContaining({ serviceId: 'my-service' })
            )
        })

        it('falls back to hostname when serviceId is not provided', async () => {
            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: false,
            })
            await provider()
            expect(mockRequester.request.calls.argsFor(0)[2]).toEqual(
                objectContaining({ serviceId: 'example.com' })
            )
        })
    })

    describe('when reportDownlinkMetrics is true', () => {
        it('reports transfer entry to network metrics controller', async () => {
            const mockBuffer = new ArrayBuffer(1234)
            const response = new Response(mockBuffer)
            mockRequester.request.and.resolveTo(response)

            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: true,
            })
            const promise = provider()
            await clock.tick(2)
            await promise
            expect(
                networkMetricsControllerRef.value.addDownlinkTransferEntry
            ).toHaveBeenCalledOnceWith(
                objectContaining({
                    bytes: 1234,
                    serviceId: 'example.com',
                })
            )
        })

        it('does not report transfer entry when aborted before the metrics read', async () => {
            const abort = new Abort()
            const response = new Response(new ArrayBuffer(10))
            spyOn(response, 'arrayBuffer').and.callFake(() => {
                // Abort after the fetch resolves, before the metrics read.
                abort.abort()
                return Promise.resolve(new ArrayBuffer(10))
            })
            mockRequester.request.and.resolveTo(response)
            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: true,
            })
            const promise = provider(abort)
            await clock.tick(2)
            await promise
            expect(
                networkMetricsControllerRef.value.addDownlinkTransferEntry
            ).not.toHaveBeenCalled()
        })
    })

    describe('when reportDownlinkMetrics is false', () => {
        it('does not report transfer entry', async () => {
            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: false,
            })
            await provider()
            expect(
                networkMetricsControllerRef.value.addDownlinkTransferEntry
            ).not.toHaveBeenCalled()
        })
    })

    describe('responseStart from resource timing', () => {
        it('uses performance resource timing responseStart when available', async () => {
            const mockBuffer = new ArrayBuffer(500)
            const response = new Response(mockBuffer)
            mockRequester.request.and.resolveTo(response)

            // Mock performance.getEntriesByName
            const mockEntry = { responseStart: 100 }
            spyOn(performance, 'getEntriesByName').and.returnValue([
                mockEntry as any,
            ])

            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: true,
            })
            await provider()
            expect(
                networkMetricsControllerRef.value.addDownlinkTransferEntry
            ).toHaveBeenCalledOnceWith(
                objectContaining({
                    responseStart: performance.timeOrigin + 100,
                })
            )
        })

        it('sets responseStart to null when resource timing responseStart is 0', async () => {
            const mockBuffer = new ArrayBuffer(500)
            const response = new Response(mockBuffer)
            mockRequester.request.and.resolveTo(response)

            const mockEntry = { responseStart: 0 }
            spyOn(performance, 'getEntriesByName').and.returnValue([
                mockEntry as any,
            ])

            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: true,
            })
            await provider()
            expect(
                networkMetricsControllerRef.value.addDownlinkTransferEntry
            ).toHaveBeenCalledOnceWith(
                objectContaining({
                    responseStart: null,
                })
            )
        })

        it('sets responseStart to null when no resource timing entries exist', async () => {
            const mockBuffer = new ArrayBuffer(500)
            const response = new Response(mockBuffer)
            mockRequester.request.and.resolveTo(response)

            spyOn(performance, 'getEntriesByName').and.returnValue([])

            const provider = createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                reportDownlinkMetrics: true,
            })
            await provider()
            expect(
                networkMetricsControllerRef.value.addDownlinkTransferEntry
            ).toHaveBeenCalledOnceWith(
                objectContaining({
                    responseStart: null,
                })
            )
        })
    })

    describe('when a partial response is shorter than the range', () => {
        const logger = useMockLogger()

        function partial(length: number, contentRange?: string): Response {
            return new Response(new ArrayBuffer(length), {
                status: 206,
                headers: contentRange ? { 'Content-Range': contentRange } : {},
            })
        }

        /**
         * Like Chromium's HTTP cache: a short body under a Content-Range for
         * the whole range.
         */
        function truncated(length: number): Response {
            return partial(length, 'bytes 100-299/1000')
        }

        function rangeProvider(
            options: { rangeMayExceedResource?: boolean } = {}
        ) {
            return createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                mediaRange: [100, 299],
                reportDownlinkMetrics: false,
                ...options,
            })
        }

        /** The request init of each request, after the interceptor. */
        function requestInits(): RequestInit[] {
            return (deps.requestInterceptor as Spy).calls
                .allArgs()
                .map(([params]) => params.init)
        }

        it('returns a partial response of the range length', async () => {
            mockRequester.request.and.resolveTo(partial(200))
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(200)
            expect(mockRequester.request).toHaveBeenCalledTimes(1)
        })

        it('requests it again, bypassing the HTTP cache', async () => {
            mockRequester.request.and.returnValues(
                Promise.resolve(truncated(13)),
                Promise.resolve(partial(200))
            )
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(200)
            const inits = requestInits()
            expect(inits.length).toBe(2)
            expect(inits[0].cache).toBeUndefined()
            expect(inits[1].cache).toBe('no-store')
            expect(inits[1].headers).toEqual(
                objectContaining({ Range: 'bytes=100-299' })
            )
            expect(logger.value.warn).toHaveBeenCalledOnceWith(
                any(Object),
                `${TRUNCATED_RESPONSE_MESSAGE}; requesting it again`,
                objectContaining({
                    attempt: 1,
                    receivedBytes: 13,
                    expectedBytes: 200,
                })
            )
        })

        it('bypasses the HTTP cache even when the interceptor sets a cache mode', async () => {
            ;(deps.requestInterceptor as Spy).and.callFake(
                (params: { init: RequestInit }) => {
                    params.init = { ...params.init, cache: 'no-cache' }
                }
            )
            mockRequester.request.and.returnValues(
                Promise.resolve(truncated(13)),
                Promise.resolve(partial(200))
            )
            await rangeProvider()()
            const inits = mockRequester.request.calls
                .allArgs()
                .map(([, init]) => init)
            expect(inits[0]?.cache).toBe('no-cache')
            expect(inits[1]?.cache).toBe('no-store')
        })

        it('requests it again when a short body declares the whole range', async () => {
            // A Content-Range for the range, at the end of the resource, can't
            // vouch for a shorter body.
            mockRequester.request.and.returnValues(
                Promise.resolve(partial(50, 'bytes 100-299/300')),
                Promise.resolve(partial(200))
            )
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(200)
        })

        it('requests it again when its Content-Range starts elsewhere', async () => {
            mockRequester.request.and.returnValues(
                Promise.resolve(partial(50, 'bytes 0-49/50')),
                Promise.resolve(partial(200))
            )
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(200)
        })

        it('requests it again when its Content-Range is malformed', async () => {
            mockRequester.request.and.returnValues(
                Promise.resolve(partial(50, 'bytes */1000')),
                Promise.resolve(partial(200))
            )
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(200)
        })

        describe('when Content-Range is unreadable', () => {
            it('requests it again, then returns it from the server', async () => {
                // e.g. a range clipped at the end of a cross-origin resource
                // whose CDN doesn't expose Content-Range.
                mockRequester.request.and.callFake(() =>
                    Promise.resolve(partial(50))
                )
                const result = await rangeProvider()()
                expect(result.byteLength).toBe(50)
                expect(mockRequester.request).toHaveBeenCalledTimes(2)
                expect(requestInits()[1].cache).toBe('no-store')
            })
        })

        describe('when aborted while it was read', () => {
            let abort: Abort

            beforeEach(() => {
                abort = new Abort()
                mockRequester.request.and.callFake(() => {
                    const response = truncated(13)
                    spyOn(response, 'arrayBuffer').and.callFake(() => {
                        abort.abort()
                        return Promise.resolve(new ArrayBuffer(13))
                    })
                    return Promise.resolve(response)
                })
            })

            it('fails silently without logging or requesting it again', async () => {
                await expectAsync(rangeProvider()(abort)).toBeRejectedWithError(
                    AbortError
                )
                expect(mockRequester.request).toHaveBeenCalledTimes(1)
                expect(logger.value.warn).not.toHaveBeenCalled()
            })
        })

        it('fails after the last attempt', async () => {
            mockRequester.request.and.callFake(() =>
                Promise.resolve(truncated(13))
            )
            await expectAsync(rangeProvider()()).toBeRejectedWith(
                objectContaining({
                    origin: ErrorOrigin.SERVICE_EXTERNAL,
                    message: TRUNCATED_RESPONSE_MESSAGE,
                })
            )
            expect(mockRequester.request).toHaveBeenCalledTimes(
                TRUNCATED_RESPONSE_ATTEMPTS
            )
            expect(logger.value.warn).toHaveBeenCalledTimes(
                TRUNCATED_RESPONSE_ATTEMPTS
            )
            const [, finalMessage, finalDiagnostics] =
                logger.value.warn.calls.mostRecent().args
            expect(finalMessage).toBe(TRUNCATED_RESPONSE_MESSAGE)
            expect(finalDiagnostics).toEqual(
                objectContaining({ attempt: TRUNCATED_RESPONSE_ATTEMPTS })
            )
            await expectAsync(rangeProvider()()).toBeRejectedWith(
                any(ReportableError)
            )
        })

        it('logs where the truncated response came from', async () => {
            // The Resource Timing clock, frozen.
            const now = 1000
            spyOn(performance, 'now').and.returnValue(now)
            const entry = (startTime: number) => ({
                startTime,
                responseStart: startTime,
                responseEnd: startTime,
                transferSize: 0,
                encodedBodySize: 13,
                decodedBodySize: 13,
                deliveryType: 'cache',
                responseStatus: 206,
                nextHopProtocol: 'h2',
            })
            spyOn(performance, 'getEntriesByName').and.returnValue([
                // Before the request: not its entry.
                entry(now - 100),
                entry(now),
            ] as unknown as PerformanceEntryList)
            mockRequester.request.and.returnValues(
                Promise.resolve(
                    new Response(new ArrayBuffer(13), {
                        status: 206,
                        statusText: 'Partial Content',
                        headers: {
                            'Content-Range': 'bytes 100-112/1000',
                            'Content-Length': '13',
                            'X-Cache': 'Hit from cloudfront',
                            Age: '42',
                        },
                    })
                ),
                Promise.resolve(partial(200))
            )
            ;(deps.requestInterceptor as Spy).and.callFake(
                (params: { input: string }) => {
                    params.input += '?Signature=secret&Key-Pair-Id=k'
                }
            )
            await rangeProvider()()
            const [, , diagnostics] = logger.value.warn.calls.mostRecent().args
            expect(diagnostics).toEqual({
                attempt: 1,
                receivedBytes: 13,
                expectedBytes: 200,
                request: {
                    url: 'https://example.com/seg0.mp4',
                    range: 'bytes=100-299',
                    cache: 'default',
                },
                response: {
                    url: '',
                    status: 206,
                    statusText: 'Partial Content',
                    type: 'default',
                    redirected: false,
                    headers: objectContaining({
                        'Content-Range': 'bytes 100-112/1000',
                        'Content-Length': '13',
                        'X-Cache': 'Hit from cloudfront',
                        Age: '42',
                        Via: null,
                    }),
                },
                requestStart: any(Number),
                contentEnd: any(Number),
                resourceTimings: [entry(now)],
            })
            // Named by the URL requested, after the interceptor.
            expect(performance.getEntriesByName).toHaveBeenCalledWith(
                'https://example.com/seg0.mp4?Signature=secret&Key-Pair-Id=k'
            )
            expect(JSON.stringify(diagnostics)).not.toContain('secret')
        })

        it('logs no resource timings without the Resource Timing API', async () => {
            const getEntriesByName = performance.getEntriesByName
            ;(performance as any).getEntriesByName = undefined
            try {
                mockRequester.request.and.returnValues(
                    Promise.resolve(truncated(13)),
                    Promise.resolve(partial(200))
                )
                await rangeProvider()()
            } finally {
                performance.getEntriesByName = getEntriesByName
            }
            const [, , diagnostics] = logger.value.warn.calls.mostRecent().args
            expect(diagnostics.resourceTimings).toEqual([])
        })

        it('returns it when the server clipped the range at the end of the resource', async () => {
            mockRequester.request.and.resolveTo(
                partial(50, 'bytes 100-149/150')
            )
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(50)
            expect(mockRequester.request).toHaveBeenCalledTimes(1)
        })

        it('requests it again when its Content-Range is not at the end of the resource', async () => {
            mockRequester.request.and.returnValues(
                Promise.resolve(partial(50, 'bytes 100-149/1000')),
                Promise.resolve(partial(200))
            )
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(200)
        })

        it('returns it when the range may exceed the resource', async () => {
            mockRequester.request.and.resolveTo(partial(13))
            const result = await rangeProvider({
                rangeMayExceedResource: true,
            })()
            expect(result.byteLength).toBe(13)
            expect(mockRequester.request).toHaveBeenCalledTimes(1)
        })

        it('returns it for an open-ended range', async () => {
            mockRequester.request.and.resolveTo(partial(13))
            const result = await createSegmentDataProvider(deps, {
                url: 'https://example.com/seg0.mp4',
                mediaRange: [100, null],
                reportDownlinkMetrics: false,
            })()
            expect(result.byteLength).toBe(13)
        })

        it('returns a full response from a server that ignores the range', async () => {
            mockRequester.request.and.resolveTo(
                new Response(new ArrayBuffer(1000))
            )
            const result = await rangeProvider()()
            expect(result.byteLength).toBe(1000)
            expect(mockRequester.request).toHaveBeenCalledTimes(1)
        })
    })
})
