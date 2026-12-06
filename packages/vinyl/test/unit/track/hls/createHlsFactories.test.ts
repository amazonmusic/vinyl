/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    createHlsFactories,
    type HlsFactoryDeps,
    type HlsManifestProvider,
    ManifestControllerImpl,
    MediaSourceControllerImpl,
    QualitySelectorImpl,
} from '@amazon/vinyl'
import { createMockVinylDependencies } from '@amazon/vinyl/vinylTestUtil'
import {
    mockHlsManifestData,
    mockMediaPlaylist,
} from '@amazon/vinyl/vinylTestUtil'
import { createContainer } from '@amazon/vinyl-di'
import { createTransmuxer } from '@amazon/vinyl-transmux'
import {
    MockMediaSource,
    MockMediaSourceGlobal,
} from '@amazon/vinyl-util/browserTestUtil'

import objectContaining = jasmine.objectContaining
import any = jasmine.any
import createSpy = jasmine.createSpy
import Spy = jasmine.Spy

describe('createHlsFactories', () => {
    const originalMediaSource = global.MediaSource
    const originalManagedMediaSource = global.ManagedMediaSource
    let hlsFactoryDeps: HlsFactoryDeps
    let manifestProvider: Spy<HlsManifestProvider>

    beforeEach(() => {
        global.ManagedMediaSource = undefined
        global.MediaSource = MockMediaSource as unknown as typeof MediaSource

        const deps = createMockVinylDependencies()
        deps.capabilities.canPlayTypeMse.and.returnValue(true)
        hlsFactoryDeps = deps

        manifestProvider =
            createSpy<HlsManifestProvider>('manifestProvider').and.resolveTo(
                mockHlsManifestData
            )
    })

    afterEach(() => {
        global.MediaSource = originalMediaSource
        global.ManagedMediaSource = originalManagedMediaSource
        MockMediaSourceGlobal.isTypeSupported.calls.reset()
    })

    it('has no transmuxer without a player-level one', () => {
        const container = createContainer(
            createHlsFactories(null)(hlsFactoryDeps)({
                uri: 'https://example.com/main.m3u8',
                type: 'hls',
            })
        )
        expect(container.dependencies.transmuxerFactory).toBeNull()
        container.dispose()
    })

    it("passes the player's transmuxer to the track", () => {
        const container = createContainer(
            createHlsFactories(null)({
                ...hlsFactoryDeps,
                transmuxerFactory: createTransmuxer,
            })({ uri: 'https://example.com/main.m3u8', type: 'hls' })
        )
        expect(container.dependencies.transmuxerFactory).toBe(createTransmuxer)
        container.dispose()
    })

    it('creates factories with external dependencies', () => {
        const factoryCreator = createHlsFactories(null)

        const factories = factoryCreator(hlsFactoryDeps)({
            uri: 'https://example.com/main.m3u8',
            type: 'hls',
            manifestProvider,
        })
        const container = createContainer(factories)
        const deps = container.dependencies

        expect(deps).toEqual(
            objectContaining<typeof deps>({
                segmentRequestInit: undefined,
                manifestController: any(ManifestControllerImpl),
                mediaSourceFactory: any(Function),
                mediaQualityMetadataResolver: any(Function),
                mediaSourceController: any(MediaSourceControllerImpl),
                createContentStreamFactories: any(Function),
                contentStreamFactory: any(Function),
                qualitySelector: any(QualitySelectorImpl),
            })
        )
        container.dispose()
    })

    it('wires per-track option observables from the player options', () => {
        const factoryCreator = createHlsFactories(null)
        const factories = factoryCreator(hlsFactoryDeps)({
            uri: 'https://example.com/main.m3u8',
            type: 'hls',
            manifestProvider,
        })
        const container = createContainer(factories)
        const deps = container.dependencies
        const options = hlsFactoryDeps.options.value
        expect(deps.audio.value).toBe(options.audio)
        expect(deps.allowedContentTypes.value).toBe(options.allowedContentTypes)
        expect(deps.abr.value).toBe(options.abr)
        container.dispose()
    })

    it('exposes the shared adController without owning it', () => {
        const factoryCreator = createHlsFactories(null)
        // Make the shared controller Disposable: if the track container owned
        // it, container.dispose() would tear it down. Marking it external must
        // prevent that. Otherwise a codec-recovery reloadCurrentTrack would
        // dispose the player-level ad controller.
        const disposeSpy = createSpy('dispose')
        ;(
            hlsFactoryDeps.adController as unknown as { dispose(): void }
        ).dispose = disposeSpy
        const factories = factoryCreator(hlsFactoryDeps)({
            uri: 'https://example.com/main.m3u8',
            type: 'hls',
            manifestProvider,
        })
        const container = createContainer(factories)
        // The track resolves the same shared player-level controller.
        expect(container.dependencies.adController).toBe(
            hlsFactoryDeps.adController
        )
        container.dispose()
        expect(disposeSpy).not.toHaveBeenCalled()
    })

    it('provides streaming options to createContentStreamFactories', () => {
        const factoryCreator = createHlsFactories({
            streaming: {
                buffering: {
                    minBuffer: 3.1,
                },
            },
        })

        const factories = factoryCreator(hlsFactoryDeps)({
            uri: 'https://example.com/main.m3u8',
            type: 'hls',
            manifestProvider,
        })
        const container = createContainer(factories)
        const deps = container.dependencies
        expect(deps.contentStreamFactory('audio')).toEqual(any(Object))
        container.dispose()
    })

    it('uses createUrlHlsManifestProvider when no manifestProvider given', () => {
        const factoryCreator = createHlsFactories(null)

        const factories = factoryCreator(hlsFactoryDeps)({
            uri: 'https://example.com/main.m3u8',
            type: 'hls',
        })
        const container = createContainer(factories)
        const deps = container.dependencies
        expect(deps.manifestController).toEqual(any(ManifestControllerImpl))
        container.dispose()
    })

    it('creates a sidecar text track controller and populates from manifest', async () => {
        const factoryCreator = createHlsFactories(null)
        const subtitleManifest = {
            ...mockHlsManifestData,
            mainPlaylist: {
                ...mockHlsManifestData.mainPlaylist,
                alternativeRenditions: [
                    {
                        type: 'SUBTITLES' as const,
                        groupId: 'subs',
                        name: 'English',
                        language: 'en',
                        uri: 'subs/en.vtt',
                    },
                ],
            },
        }
        const provider =
            createSpy<HlsManifestProvider>('subtitleProvider').and.resolveTo(
                subtitleManifest
            )
        const factories = factoryCreator(hlsFactoryDeps)({
            uri: 'https://example.com/main.m3u8',
            type: 'hls',
            manifestProvider: provider,
        })
        const container = createContainer(factories)
        const deps = container.dependencies
        // Resolve textTrackController first so it subscribes to
        // manifestTransformed before the manifest promise resolves.
        const controller = deps.textTrackController
        await deps.manifestTransformed.value
        await new Promise((r) => setTimeout(r, 0))
        expect(controller).toBeDefined()
        expect(controller.textTracks.length).toBe(1)
        expect(controller.textTracks[0].language).toBe('en')
        container.dispose()
    })

    it('text track controller swallows manifest fetch errors', async () => {
        const factoryCreator = createHlsFactories(null)
        const provider = createSpy<HlsManifestProvider>(
            'failing'
        ).and.rejectWith(new Error('manifest down'))
        const factories = factoryCreator(hlsFactoryDeps)({
            uri: 'https://example.com/main.m3u8',
            type: 'hls',
            manifestProvider: provider,
        })
        const container = createContainer(factories)
        const deps = container.dependencies
        const controller = deps.textTrackController
        // Trigger the transform; the promise will reject but the
        // textTrackController must not throw.
        await deps.manifestTransformed.value.catch(() => undefined)
        await new Promise((r) => setTimeout(r, 0))
        expect(controller.textTracks).toEqual([])
        container.dispose()
    })

    describe('ad interstitial discovery', () => {
        function interstitialManifest(
            overrides: Partial<typeof mockMediaPlaylist> = {}
        ) {
            const media = {
                ...mockMediaPlaylist,
                dateRanges: [
                    {
                        id: 'ad1',
                        classId: 'com.apple.hls.interstitial',
                        startDate: '2024-01-01T00:00:00.000Z',
                        duration: 5,
                        clientAttributes: {
                            'X-ASSET-URI': 'https://ads.example.com/ad.m3u8',
                        },
                    },
                ],
                ...overrides,
            }
            return {
                ...mockHlsManifestData,
                getMediaPlaylist: () => Promise.resolve(media),
            }
        }

        it('attaches discovered ad breaks to the media timeline', async () => {
            const factoryCreator = createHlsFactories(null)
            const provider = createSpy<HlsManifestProvider>(
                'adProvider'
            ).and.resolveTo(interstitialManifest())
            const factories = factoryCreator(hlsFactoryDeps)({
                uri: 'https://example.com/main.m3u8',
                type: 'hls',
                manifestProvider: provider,
            })
            const container = createContainer(factories)
            const deps = container.dependencies
            const timeline = await deps.mediaTimeline.value
            const adBreaks = await timeline.getAdBreaks()
            expect(adBreaks.length).toBe(1)
            expect(adBreaks[0].id).toBe('ad1')
            container.dispose()
        })

        it('merges stitched SCTE-35 breaks with interstitials by start time', async () => {
            const factoryCreator = createHlsFactories(null)
            const segments = mockMediaPlaylist.segments.map((segment, i) =>
                i === 0
                    ? {
                          ...segment,
                          programDateTime: '2023-12-31T23:59:50.000Z',
                      }
                    : segment
            )
            const media = {
                ...interstitialManifest(),
                getMediaPlaylist: () =>
                    Promise.resolve({
                        ...mockMediaPlaylist,
                        segments,
                        dateRanges: [
                            {
                                id: 'ad1',
                                classId: 'com.apple.hls.interstitial',
                                startDate: '2024-01-01T00:00:01.000Z',
                                duration: 1,
                                clientAttributes: {
                                    'X-ASSET-URI':
                                        'https://ads.example.com/ad.m3u8',
                                },
                            },
                            {
                                id: 'splice-1',
                                startDate: '2023-12-31T23:59:52.000Z',
                                duration: 2,
                                clientAttributes: {
                                    'SCTE35-OUT':
                                        '0xFC302500000000000000FFF01405000000017FEFFE005265C0FE0014997000010000000084907032',
                                },
                            },
                        ],
                    }),
            }
            const provider =
                createSpy<HlsManifestProvider>(
                    'stitchedProvider'
                ).and.resolveTo(media)
            const factories = factoryCreator(hlsFactoryDeps)({
                uri: 'https://example.com/main.m3u8',
                type: 'hls',
                manifestProvider: provider,
            })
            const container = createContainer(factories)
            const deps = container.dependencies
            const timeline = await deps.mediaTimeline.value
            const adBreaks = await timeline.getAdBreaks()
            expect(
                adBreaks.map((b) => [b.id, b.startTime, b.insertion])
            ).toEqual([
                ['splice-1', 2, 'stitched'],
                ['ad1', 11, 'interstitial'],
            ])
            container.dispose()
        })

        it('omits ad breaks when the playlist has none', async () => {
            const factoryCreator = createHlsFactories(null)
            const factories = factoryCreator(hlsFactoryDeps)({
                uri: 'https://example.com/main.m3u8',
                type: 'hls',
                manifestProvider,
            })
            const container = createContainer(factories)
            const deps = container.dependencies
            const timeline = await deps.mediaTimeline.value
            expect(await timeline.getAdBreaks()).toEqual([])
            container.dispose()
        })

        it('discovers ads against a live (non-ended) playlist', async () => {
            const factoryCreator = createHlsFactories(null)
            const provider = createSpy<HlsManifestProvider>(
                'liveProvider'
            ).and.resolveTo(interstitialManifest({ ended: false }))
            const factories = factoryCreator(hlsFactoryDeps)({
                uri: 'https://example.com/main.m3u8',
                type: 'hls',
                manifestProvider: provider,
            })
            const container = createContainer(factories)
            const deps = container.dependencies
            const timeline = await deps.mediaTimeline.value
            expect((await timeline.getAdBreaks()).length).toBe(1)
            container.dispose()
        })

        it('returns no ad breaks when there are no variants', async () => {
            const factoryCreator = createHlsFactories(null)
            const provider = createSpy<HlsManifestProvider>(
                'noVariants'
            ).and.resolveTo({
                ...mockHlsManifestData,
                mainPlaylist: {
                    ...mockHlsManifestData.mainPlaylist,
                    variants: [],
                },
            })
            const factories = factoryCreator(hlsFactoryDeps)({
                uri: 'https://example.com/main.m3u8',
                type: 'hls',
                manifestProvider: provider,
            })
            const container = createContainer(factories)
            const deps = container.dependencies
            const timeline = await deps.mediaTimeline.value
            expect(await timeline.getAdBreaks()).toEqual([])
            container.dispose()
        })

        it('surfaces media playlist fetch errors from getAdBreaks', async () => {
            const factoryCreator = createHlsFactories(null)
            const provider = createSpy<HlsManifestProvider>(
                'throwingMedia'
            ).and.resolveTo({
                ...mockHlsManifestData,
                getMediaPlaylist: () => Promise.reject(new Error('media down')),
            })
            const factories = factoryCreator(hlsFactoryDeps)({
                uri: 'https://example.com/main.m3u8',
                type: 'hls',
                manifestProvider: provider,
            })
            const container = createContainer(factories)
            const deps = container.dependencies
            const timeline = await deps.mediaTimeline.value
            // Discovery is now lazy: getAdBreaks() rejects on a failed media
            // playlist fetch, leaving error handling to the caller (e.g.
            // MseTrack swallows it via its errorHandler).
            await expectAsync(timeline.getAdBreaks()).toBeRejectedWithError(
                'media down'
            )
            container.dispose()
        })
    })
})
