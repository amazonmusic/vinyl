/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    appendsMpegTs,
    buildHlsMediaTimeline,
    clearCodecDenylist,
    denylistContainerFromMimeType,
    createTransmuxerRegistry,
    transmuxerRegistryRef,
    createDefaultMediaTimelineTransformer,
    createEmptyMediaQualityMetadata,
    defaultDrmKeySystemResolver,
    DrmKeySystem,
    type HlsManifestData,
    TransmuxerUnavailableError,
} from '@amazon/vinyl'
import { Abort, noop } from '@amazon/vinyl-util'
import { overrideGlobalInit } from '@amazon/vinyl-util/testUtil'
import { createTransmuxer, getMpegTsInitSegment } from '@amazon/vinyl-transmux'
import { data } from '@amazon/vinyl-observable'
import {
    MockCapabilities,
    MockDrmController,
} from '@amazon/vinyl/vinylTestUtil'
import type {
    EncryptionKey,
    HlsMainPlaylist,
    HlsMediaPlaylist,
    VariantStream,
} from '@amazon/vinyl-hls-parser'
import Spy = jasmine.Spy
import any = jasmine.any
import createSpy = jasmine.createSpy
import objectContaining = jasmine.objectContaining

describe('buildHlsMediaTimeline', () => {
    function createVariant(uri: string, bandwidth: number): VariantStream {
        return {
            bandwidth,
            uri,
            codecs: 'mp4a.40.2',
        }
    }

    function createMediaPlaylist(
        durations: number[],
        ended = true
    ): HlsMediaPlaylist {
        return {
            targetDuration: durations.length ? Math.max(...durations) : 0,
            ended,
            segments: durations.map((d, i) => ({
                duration: d,
                uri: `seg${i}.m4s`,
                map: { uri: 'init.mp4' },
            })),
        } as unknown as HlsMediaPlaylist
    }

    function createManifestData(
        variants: VariantStream[],
        playlist: HlsMediaPlaylist
    ): HlsManifestData {
        return {
            mainPlaylist: {
                variants,
                alternativeRenditions: [],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: () => Promise.resolve(playlist),
        }
    }

    const deps = {
        mediaQualityMetadataResolver: () => ({
            ...createEmptyMediaQualityMetadata(),
            contentType: 'audio' as const,
        }),
        requestInterceptor: noop,
        segmentRequestInit: undefined,
        drmKeySystemResolver: defaultDrmKeySystemResolver,
        // MPEG-TS is transmuxed unless a test says the platform plays it.
        capabilities: { canPlayTypeMse: () => false },
        options: data({ containerOverrides: {} }),
        transmuxerFactory: createTransmuxer,
    }

    it('builds a single-period timeline from HLS manifest', () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = createMediaPlaylist([4, 4, 4])
        const data = createManifestData([variant], playlist)

        const timeline = buildHlsMediaTimeline(deps, data)

        expect(timeline.periods.length).toBe(1)
        expect(timeline.periods[0].startTime).toBe(0)
        expect(timeline.periods[0].endTime).toBe(Infinity)
        expect(timeline.minBufferTime).toBe(10)
    })

    it('computes duration lazily from media playlist', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = createMediaPlaylist([4, 4, 4])
        const data = createManifestData([variant], playlist)

        const timeline = buildHlsMediaTimeline(deps, data)
        expect(await timeline.getDuration()).toBe(12)
    })

    it('returns Infinity for live playlists (no EXT-X-ENDLIST)', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = createMediaPlaylist([4, 4], false)
        const data = createManifestData([variant], playlist)

        const timeline = buildHlsMediaTimeline(deps, data)
        expect(await timeline.getDuration()).toBe(Infinity)
    })

    it('creates one quality per variant', () => {
        const v1 = createVariant('v1.m3u8', 128000)
        const v2 = createVariant('v2.m3u8', 256000)
        const playlist = createMediaPlaylist([4, 4])
        const data = createManifestData([v1, v2], playlist)

        const timeline = buildHlsMediaTimeline(deps, data)

        expect(timeline.periods[0].qualities.length).toBe(2)
    })

    it('quality getSegment returns a segment reference', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = createMediaPlaylist([10, 10])
        const data = createManifestData([variant], playlist)

        const timeline = buildHlsMediaTimeline(deps, data)
        const quality = timeline.periods[0].qualities[0]
        const segment = await quality.getSegment(5)

        expect(segment).not.toBeNull()
        expect(segment!.startTime).toBe(0)
        expect(segment!.endTime).toBe(10)
    })

    it('quality getSegment returns null for out-of-range time', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = createMediaPlaylist([10])
        const data = createManifestData([variant], playlist)

        const timeline = buildHlsMediaTimeline(deps, data)
        const quality = timeline.periods[0].qualities[0]
        const segment = await quality.getSegment(100)

        expect(segment).toBeNull()
    })

    it('handles empty variants', () => {
        const data = createManifestData([], createMediaPlaylist([]))
        const timeline = buildHlsMediaTimeline(deps, data)
        expect(timeline.periods[0].qualities.length).toBe(0)
        expect(timeline.periods[0].endTime).toBe(Infinity)
    })

    it('creates one audio quality per rendition for an audio-only multi-language stream', async () => {
        // Shaka's audio-only shape: each language is both an audio-only variant
        // (referencing the group) and a rendition pointing at the same playlist.
        // Demuxed audio is modeled per rendition, one quality per language.
        const playlist = createMediaPlaylist([5, 5])
        const requestedUris: string[] = []
        const manifestData: HlsManifestData = {
            mainPlaylist: {
                variants: [
                    {
                        bandwidth: 128000,
                        uri: 'audio_en.m3u8',
                        codecs: 'mp4a.40.2',
                        audioGroup: 'audio',
                    },
                    {
                        bandwidth: 129000,
                        uri: 'audio_fr.m3u8',
                        codecs: 'mp4a.40.2',
                        audioGroup: 'audio',
                    },
                ],
                alternativeRenditions: [
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        uri: 'audio_en.m3u8',
                        language: 'en',
                        name: 'en',
                    },
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        uri: 'audio_fr.m3u8',
                        language: 'fr',
                        name: 'fr',
                    },
                ],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: (uri: string) => {
                requestedUris.push(uri)
                return Promise.resolve(playlist)
            },
        }
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const audio = timeline.periods[0].qualities.filter(
            (q) => q.metadata.contentType === 'audio'
        )
        expect(
            audio
                .map((q) => q.metadata.lang)
                .sort((a, b) => String(a).localeCompare(String(b)))
        ).toEqual(['en', 'fr'])
        // Fetching an audio quality uses its own rendition playlist.
        await audio.find((q) => q.metadata.lang === 'fr')!.getSegment(2)
        expect(requestedUris).toContain('audio_fr.m3u8')
    })

    it('skips audio renditions with no URI, a duplicate URI, or an unreferenced group', () => {
        const playlist = createMediaPlaylist([5, 5])
        const manifestData: HlsManifestData = {
            mainPlaylist: {
                variants: [
                    {
                        bandwidth: 5_000_000,
                        uri: 'video.m3u8',
                        codecs: 'avc1.640015,mp4a.40.2',
                        audioGroup: 'audio',
                    },
                ],
                alternativeRenditions: [
                    // No URI: nothing to fetch, skipped.
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        language: 'en',
                        name: 'en',
                    },
                    // First real rendition for this URI is kept.
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        uri: 'audio.m3u8',
                        language: 'en',
                        name: 'en',
                    },
                    // Duplicate URI: deduped away.
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        uri: 'audio.m3u8',
                        language: 'en-dup',
                        name: 'en-dup',
                    },
                    // Group referenced by no variant: no codec to play with.
                    {
                        type: 'AUDIO',
                        groupId: 'orphan',
                        uri: 'orphan.m3u8',
                        language: 'de',
                        name: 'de',
                    },
                ],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: () => Promise.resolve(playlist),
        }
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const audio = timeline.periods[0].qualities.filter(
            (q) => q.metadata.contentType === 'audio'
        )
        expect(audio.map((q) => q.metadata.lang)).toEqual(['en'])
    })

    it('gives same-language audio renditions distinct ids and carries characteristics', () => {
        const playlist = createMediaPlaylist([5, 5])
        const manifestData: HlsManifestData = {
            mainPlaylist: {
                variants: [
                    {
                        bandwidth: 5_000_000,
                        uri: 'video.m3u8',
                        codecs: 'avc1.640015,mp4a.40.2',
                        audioGroup: 'audio',
                    },
                ],
                alternativeRenditions: [
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        uri: 'main.m3u8',
                        language: 'en-US',
                        name: 'English',
                    },
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        uri: 'dvs.m3u8',
                        language: 'en-US',
                        name: 'English (DVS)',
                        characteristics: [
                            'public.accessibility.describes-video',
                        ],
                    },
                ],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: () => Promise.resolve(playlist),
        }
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const audio = timeline.periods[0].qualities.filter(
            (q) => q.metadata.contentType === 'audio'
        )
        expect(audio.length).toBe(2)
        // Same group + language would otherwise collide; names disambiguate.
        expect(new Set(audio.map((q) => q.metadata.qualityId)).size).toBe(2)
        const dvs = audio.find((q) =>
            q.metadata.characteristics.includes(
                'public.accessibility.describes-video'
            )
        )
        const main = audio.find((q) => q.metadata.characteristics.length === 0)
        expect(dvs).toBeDefined()
        expect(main).toBeDefined()
    })

    it('handles an audio rendition with no language and a variant with no audio codec', () => {
        const playlist = createMediaPlaylist([5, 5])
        const manifestData: HlsManifestData = {
            mainPlaylist: {
                variants: [
                    {
                        bandwidth: 5_000_000,
                        uri: 'video.m3u8',
                        // Video-only codecs: the demuxed audio has no codec.
                        codecs: 'avc1.640015',
                        audioGroup: 'audio',
                    },
                ],
                alternativeRenditions: [
                    {
                        type: 'AUDIO',
                        groupId: 'audio',
                        uri: 'audio.m3u8',
                        // No language: the quality id falls back to the name and
                        // lang is null.
                        name: 'commentary',
                    },
                ],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: () => Promise.resolve(playlist),
        }
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const audio = timeline.periods[0].qualities.find(
            (q) => q.metadata.contentType === 'audio'
        )!
        expect(audio.metadata.lang).toBeNull()
        expect(audio.metadata.codecs).toBeNull()
        expect(audio.metadata.qualityId).toBe('audio-audio-commentary')
    })

    it('uses rendition URI for audio when variant carries both video and audio', async () => {
        const variant = {
            bandwidth: 5_000_000,
            uri: 'video.m3u8',
            codecs: 'avc1.640015,mp4a.40.2',
            audioGroup: 'audio-group',
        } as VariantStream
        const playlist = createMediaPlaylist([5, 5])
        const requestedUris: string[] = []
        const manifestData: HlsManifestData = {
            mainPlaylist: {
                variants: [variant],
                alternativeRenditions: [
                    {
                        type: 'AUDIO',
                        groupId: 'audio-group',
                        uri: 'audio.m3u8',
                        language: 'en',
                    },
                ],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: (uri: string) => {
                requestedUris.push(uri)
                return Promise.resolve(playlist)
            },
        }
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const audioQuality = timeline.periods[0].qualities.find(
            (q) => q.metadata.contentType === 'audio'
        )!
        const videoQuality = timeline.periods[0].qualities.find(
            (q) => q.metadata.contentType === 'video'
        )!

        await videoQuality.getSegment(2)
        expect(requestedUris).toEqual(['video.m3u8'])

        requestedUris.length = 0
        await audioQuality.getSegment(2)
        expect(requestedUris).toEqual(['audio.m3u8'])
    })

    // Shaka's mixed-codec shape: a single audio group whose renditions are
    // different codecs (aac/opus/flac), each paired with an audio-only variant
    // whose CODECS describes that one rendition. The flac variant is first, so
    // resolving the codec from "the first variant of the group" would mislabel
    // every rendition as flac.
    function createMixedCodecAudioManifest(
        playlist: HlsMediaPlaylist
    ): HlsManifestData {
        return {
            mainPlaylist: {
                variants: [
                    {
                        bandwidth: 141296,
                        uri: 'flac.m3u8',
                        codecs: 'flac',
                        audioGroup: 'default-audio-group',
                    },
                    {
                        bandwidth: 96017,
                        uri: 'opus.m3u8',
                        codecs: 'opus',
                        audioGroup: 'default-audio-group',
                    },
                    {
                        bandwidth: 51205,
                        uri: 'aac.m3u8',
                        codecs: 'mp4a.40.2',
                        audioGroup: 'default-audio-group',
                    },
                ],
                alternativeRenditions: [
                    {
                        type: 'AUDIO',
                        groupId: 'default-audio-group',
                        uri: 'flac.m3u8',
                        name: 'stream_flac',
                    },
                    {
                        type: 'AUDIO',
                        groupId: 'default-audio-group',
                        uri: 'opus.m3u8',
                        name: 'stream_opus',
                    },
                    {
                        type: 'AUDIO',
                        groupId: 'default-audio-group',
                        uri: 'aac.m3u8',
                        name: 'stream_aac',
                    },
                ],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: () => Promise.resolve(playlist),
        }
    }

    it('assigns each rendition its own codec in a mixed-codec audio group', () => {
        const manifestData = createMixedCodecAudioManifest(
            createMediaPlaylist([5, 5])
        )
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const byUri = (uri: string) =>
            timeline.periods[0].qualities.find(
                (q) => q.metadata.decoderId === uri
            )!.metadata

        expect(byUri('aac.m3u8').codecs).toBe('mp4a.40.2')
        expect(byUri('aac.m3u8').mimeType).toBe('audio/mp4; codecs="mp4a.40.2"')
        expect(byUri('opus.m3u8').codecs).toBe('opus')
        expect(byUri('opus.m3u8').mimeType).toBe('audio/mp4; codecs="opus"')
        expect(byUri('flac.m3u8').codecs).toBe('flac')
        expect(byUri('flac.m3u8').mimeType).toBe('audio/mp4; codecs="flac"')
    })

    it('keeps the AAC rendition playable when the browser rejects opus and flac', async () => {
        const capabilities = new MockCapabilities()
        // Safari-like: only AAC is playable via MSE.
        capabilities.canPlayTypeMse.and.callFake((type: string) =>
            type.includes('mp4a')
        )
        capabilities.sampleRate = 192_000
        const drmController = new MockDrmController()
        drmController.isSupported.and.resolveTo({
            supported: true,
            persistentState: false,
        })

        const manifestData = createMixedCodecAudioManifest(
            createMediaPlaylist([5, 5])
        )
        const timeline = buildHlsMediaTimeline(deps, manifestData)

        const result = await createDefaultMediaTimelineTransformer({
            capabilities,
            drmController,
            mediaTimeline: data(Promise.resolve(timeline)),
            options: data({
                audio: { selection: { language: null, descriptive: false } },
                codecOverrides: {},
            }),
        }).value

        const audio = result.periods[0].qualities.filter(
            (q) => q.metadata.contentType === 'audio'
        )
        // Only the AAC rendition survives; the period is not emptied, so no
        // MediaUnsupportedError is thrown.
        expect(audio.map((q) => q.metadata.codecs)).toEqual(['mp4a.40.2'])
    })

    describe('when fMP4 segments are encrypted', () => {
        function createEncryptedPlaylist(key: EncryptionKey): HlsMediaPlaylist {
            const playlist = createMediaPlaylist([4, 4])
            return {
                ...playlist,
                segments: playlist.segments.map((segment) => ({
                    ...segment,
                    key,
                })),
            }
        }

        it('adds the EXT-X-KEY DRM metadata to the segment quality', async () => {
            const variant = createVariant('v1.m3u8', 128000)
            const timeline = buildHlsMediaTimeline(
                deps,
                createManifestData(
                    [variant],
                    createEncryptedPlaylist({
                        method: 'SAMPLE-AES',
                        uri: 'skd://key-1',
                        keyFormat: 'com.apple.streamingkeydelivery',
                    })
                )
            )
            const quality = timeline.periods[0].qualities[0]

            const segment = await quality.getSegment(5)
            expect(segment!.quality).toEqual({
                ...quality.metadata,
                contentProtections: [
                    { keySystem: DrmKeySystem.FAIR_PLAY, contentId: 'key-1' },
                    {
                        keySystem: DrmKeySystem.FAIR_PLAY_2_0,
                        contentId: 'key-1',
                    },
                ],
                encryptionScheme: 'cbcs',
                initDataType: 'sinf',
            })
            // The timeline metadata itself stays clear.
            expect(quality.metadata.contentProtections).toEqual([])
        })

        it('keeps the quality metadata for keys that are not EME-decryptable', async () => {
            const variant = createVariant('v1.m3u8', 128000)
            const timeline = buildHlsMediaTimeline(
                deps,
                createManifestData(
                    [variant],
                    createEncryptedPlaylist({
                        method: 'AES-128',
                        uri: 'https://example.com/key',
                    })
                )
            )
            const quality = timeline.periods[0].qualities[0]

            const segment = await quality.getSegment(0)
            expect(segment!.quality).toBe(quality.metadata)
        })
    })

    it('fails a segment that must be transmuxed without a transmuxer', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = {
            targetDuration: 10,
            segments: [{ duration: 10, uri: 'seg0.ts' }],
        } as unknown as HlsMediaPlaylist
        const timeline = buildHlsMediaTimeline(
            { ...deps, transmuxerFactory: null },
            createManifestData([variant], playlist)
        )
        await expectAsync(
            timeline.periods[0].qualities[0].getSegment(5)
        ).toBeRejectedWithError(TransmuxerUnavailableError)
    })

    it('uses transmux path when no EXT-X-MAP is present', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = {
            targetDuration: 10,
            segments: [{ duration: 10, uri: 'seg0.ts' }],
        } as unknown as HlsMediaPlaylist
        const manifestData = createManifestData([variant], playlist)

        // Build a minimal ADTS frame for the transmuxer
        function adtsFrame(payloadSize: number): Uint8Array<ArrayBuffer> {
            const frameLength = 7 + payloadSize
            const frame = new Uint8Array(frameLength)
            frame[0] = 0xff
            frame[1] = 0xf1
            frame[2] = (1 << 6) | (4 << 2) | 0
            frame[3] = (2 << 6) | ((frameLength >> 11) & 0x03)
            frame[4] = (frameLength >> 3) & 0xff
            frame[5] = ((frameLength & 0x07) << 5) | 0x1f
            frame[6] = 0xfc
            for (let i = 7; i < frameLength; i++) frame[i] = 0xab
            return frame
        }
        const adtsData = adtsFrame(100)
        const fetchSpy = spyOn(globalThis, 'fetch').and.callFake(() =>
            Promise.resolve(new Response(adtsData.buffer.slice(0)))
        )

        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const quality = timeline.periods[0].qualities[0]
        const segment = await quality.getSegment(5)
        expect(segment).not.toBeNull()
        // Call data and initData to cover the transmux function bodies
        const data = await segment!.data()
        expect(data).toEqual(any(ArrayBuffer))
        const initData = await segment!.initData()
        expect(initData).toEqual(any(ArrayBuffer))
        // The init and media data come from one transmux of one request.
        expect(fetchSpy).toHaveBeenCalledTimes(1)
        fetchSpy.and.callThrough()
    })

    /** A TS packet on `pid` whose payload starts a section. */
    function tsPacket(pid: number, section: number[]): Uint8Array {
        const packet = new Uint8Array(188).fill(0xff)
        packet.set([
            0x47,
            0x40 | (pid >> 8),
            pid & 0xff,
            0x10,
            0x00,
            ...section,
        ])
        return packet
    }

    /**
     * A muxed MPEG-TS segment's start: a PAT, a PMT declaring H.264 (PID 0x100)
     * and AAC (PID 0x101), and a video PES packet.
     */
    function createMuxedTsSegment(): ArrayBuffer {
        // prettier-ignore
        const pat = tsPacket(0, [
            0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
            0x00, 0x01, 0xf0, 0x00, // program 1 → PMT PID 0x1000
            0x00, 0x00, 0x00, 0x00, // CRC (unchecked)
        ])
        // prettier-ignore
        const pmt = tsPacket(0x1000, [
            0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00,
            0xe1, 0x00, 0xf0, 0x00, // PCR PID 0x100, no program info
            0x1b, 0xe1, 0x00, 0xf0, 0x00, // H.264 on 0x100
            0x0f, 0xe1, 0x01, 0xf0, 0x00, // AAC on 0x101
            0x00, 0x00, 0x00, 0x00, // CRC (unchecked)
        ])
        const pes = tsPacket(0x100, [])
        pes.set([0x47, 0x41, 0x00, 0x10])
        // prettier-ignore
        pes.set([
            0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05,
            0x21, 0x00, 0x05, 0xbf, 0x21, // PTS 90000 (1s)
        ], 4)
        const segment = new Uint8Array(188 * 3)
        segment.set(pat, 0)
        segment.set(pmt, 188)
        segment.set(pes, 376)
        return segment.buffer
    }

    function createTsManifestData(variants: VariantStream[]): HlsManifestData {
        return createManifestData(variants, {
            targetDuration: 10,
            segments: [{ duration: 10, uri: 'seg0.ts' }],
        } as unknown as HlsMediaPlaylist)
    }

    const muxedVariant: VariantStream = {
        bandwidth: 2_000_000,
        uri: 'v1.m3u8',
        codecs: 'mp4a.40.2,avc1.4d401f',
    }

    it('models a muxed variant as one video quality carrying both codecs', () => {
        const timeline = buildHlsMediaTimeline(
            deps,
            createTsManifestData([muxedVariant])
        )
        const qualities = timeline.periods[0].qualities.map((q) => q.metadata)
        expect(qualities.length).toBe(1)
        expect(qualities[0].contentType).toBe('video')
        // Video first, then the audio muxed with it.
        expect(qualities[0].codecs).toBe('avc1.4d401f,mp4a.40.2')
        expect(qualities[0].mimeType).toBe(
            'video/mp4; codecs="avc1.4d401f,mp4a.40.2"'
        )
    })

    it('drops muxed audio the transmuxer cannot carry (not AAC)', () => {
        const qualities = buildHlsMediaTimeline(
            deps,
            createTsManifestData([
                { ...muxedVariant, codecs: 'avc1.4d401f,ac-3' },
            ])
        ).periods[0].qualities.map((q) => q.metadata)
        expect(
            qualities.map((q) => [q.contentType, q.codecs, q.mimeType])
        ).toEqual([['video', 'avc1.4d401f', 'video/mp4; codecs="avc1.4d401f"']])
    })

    it('treats MP3 (mp4a.40.34) muxed with video as not AAC', () => {
        const qualities = buildHlsMediaTimeline(
            deps,
            createTsManifestData([
                { ...muxedVariant, codecs: 'avc1.4d401f,mp4a.40.34' },
            ])
        ).periods[0].qualities.map((q) => q.metadata)
        expect(qualities.map((q) => [q.contentType, q.codecs])).toEqual([
            ['video', 'avc1.4d401f'],
        ])
    })

    it('leaves out audio-only variants beside muxed variants', () => {
        const timeline = buildHlsMediaTimeline(
            deps,
            createTsManifestData([
                muxedVariant,
                { bandwidth: 64_000, uri: 'a.m3u8', codecs: 'mp4a.40.2' },
            ])
        )
        expect(
            timeline.periods[0].qualities.map((q) => q.metadata.contentType)
        ).toEqual(['video'])
    })

    it('keeps video-only for a variant with a demuxed audio group', () => {
        const timeline = buildHlsMediaTimeline(deps, {
            ...createTsManifestData([{ ...muxedVariant, audioGroup: 'aud' }]),
            mainPlaylist: {
                variants: [{ ...muxedVariant, audioGroup: 'aud' }],
                alternativeRenditions: [
                    { type: 'AUDIO', groupId: 'aud', uri: 'a.m3u8', name: 'a' },
                ],
            } as unknown as HlsMainPlaylist,
        })
        const qualities = timeline.periods[0].qualities.map((q) => q.metadata)
        expect(qualities.map((q) => [q.contentType, q.codecs])).toEqual([
            ['video', 'avc1.4d401f'],
            ['audio', 'mp4a.40.2'],
        ])
    })

    it("leaves a muxed variant's audio to the renditions when another variant has a demuxed audio group", () => {
        const demuxed = { ...muxedVariant, uri: 'v2.m3u8', audioGroup: 'aud' }
        const timeline = buildHlsMediaTimeline(deps, {
            ...createTsManifestData([muxedVariant, demuxed]),
            mainPlaylist: {
                variants: [muxedVariant, demuxed],
                alternativeRenditions: [
                    { type: 'AUDIO', groupId: 'aud', uri: 'a.m3u8', name: 'a' },
                ],
            } as unknown as HlsMainPlaylist,
        })
        const qualities = timeline.periods[0].qualities.map((q) => q.metadata)
        // Otherwise the muxed variant's audio plays beside the rendition's.
        expect(qualities.map((q) => [q.contentType, q.codecs])).toEqual([
            ['video', 'avc1.4d401f'],
            ['video', 'avc1.4d401f'],
            ['audio', 'mp4a.40.2'],
        ])
    })

    describe('MPEG-TS segments', () => {
        let fetchSpy: Spy

        beforeEach(() => {
            const segment = createMuxedTsSegment()
            fetchSpy = spyOn(globalThis, 'fetch').and.callFake(() =>
                Promise.resolve(new Response(segment.slice(0)))
            )
        })

        async function getMuxedSegment(
            capabilities: { canPlayTypeMse: (type: string) => boolean },
            containerOverrides: Record<string, 'allow' | 'deny'> = {}
        ) {
            const timeline = buildHlsMediaTimeline(
                {
                    ...deps,
                    capabilities,
                    options: data({ containerOverrides }),
                },
                createTsManifestData([muxedVariant])
            )
            return (await timeline.periods[0].qualities[0].getSegment(5))!
        }

        it('appends them natively when the platform plays MPEG-TS', async () => {
            const canPlayTypeMse =
                createSpy('canPlayTypeMse').and.returnValue(true)
            const segment = await getMuxedSegment({ canPlayTypeMse })

            const mimeType = 'video/mp2t; codecs="avc1.4d401f,mp4a.40.2"'
            expect(canPlayTypeMse).toHaveBeenCalledWith(mimeType)
            expect(segment.quality.mimeType).toBe(mimeType)
            const raw = createMuxedTsSegment()
            expect(new Uint8Array(await segment.data())).toEqual(
                new Uint8Array(raw)
            )
            // Initialized by the segment's PAT and PMT.
            expect(new Uint8Array(await segment.initData())).toEqual(
                new Uint8Array(getMpegTsInitSegment(raw)!)
            )
            // The init and media data share one request.
            expect(fetchSpy).toHaveBeenCalledTimes(1)
        })

        it('appends MPEG-TS natively without a transmuxer', async () => {
            const timeline = buildHlsMediaTimeline(
                {
                    ...deps,
                    capabilities: { canPlayTypeMse: () => true },
                    transmuxerFactory: null,
                },
                createTsManifestData([muxedVariant])
            )
            const segment =
                (await timeline.periods[0].qualities[0].getSegment(5))!
            expect(segment.quality.mimeType).toContain('video/mp2t')
        })

        it('gives natively appended MPEG-TS its own decoder, so a container change reinitializes', async () => {
            const options = data<{
                containerOverrides: Record<string, 'allow' | 'deny'>
            }>({ containerOverrides: {} })
            const timeline = buildHlsMediaTimeline(
                {
                    ...deps,
                    capabilities: { canPlayTypeMse: () => true },
                    options,
                },
                createTsManifestData([muxedVariant])
            )
            const quality = timeline.periods[0].qualities[0]
            const native = (await quality.getSegment(5))!
            options.value = { containerOverrides: { 'video/mp2t': 'deny' } }
            const transmuxed = (await quality.getSegment(5))!
            expect(native.quality.decoderId).toBe(
                `${quality.metadata.decoderId}#video/mp2t`
            )
            expect(transmuxed.quality.decoderId).toBe(
                quality.metadata.decoderId
            )
        })

        it('gives each discontinuity sequence its own decoder, so a changed codec configuration reinitializes', async () => {
            const segments = [
                {
                    duration: 4,
                    uri: 's0.ts',
                    discontinuity: false,
                    discontinuitySequence: 2,
                },
                {
                    duration: 4,
                    uri: 's1.ts',
                    discontinuity: true,
                    discontinuitySequence: 3,
                },
                {
                    duration: 4,
                    uri: 's2.ts',
                    discontinuity: false,
                    discontinuitySequence: 3,
                },
            ]
            for (const canPlay of [false, true]) {
                const timeline = buildHlsMediaTimeline(
                    {
                        ...deps,
                        capabilities: { canPlayTypeMse: () => canPlay },
                    },
                    createManifestData([muxedVariant], {
                        targetDuration: 4,
                        segments,
                    } as unknown as HlsMediaPlaylist)
                )
                const quality = timeline.periods[0].qualities[0]
                const ids = await Promise.all(
                    [1, 5, 9].map(
                        async (t) =>
                            (await quality.getSegment(t))!.quality.decoderId
                    )
                )
                const native = canPlay ? '#video/mp2t' : ''
                const base = quality.metadata.decoderId
                expect(ids)
                    .withContext(canPlay ? 'native' : 'transmuxed')
                    .toEqual([
                        `${base}#d2${native}`,
                        `${base}#d3${native}`,
                        `${base}#d3${native}`,
                    ])
            }
        })

        it("doesn't fail the init data when the media data's load is aborted", async () => {
            const segment = await getMuxedSegment({
                canPlayTypeMse: () => true,
            })
            const dataAbort = new Abort()
            const initAbort = new Abort()
            const media = segment.data(dataAbort)
            const init = segment.initData(initAbort)
            dataAbort.abort()
            await expectAsync(media).toBeRejected()
            expect(new Uint8Array(await init)).toEqual(
                new Uint8Array(getMpegTsInitSegment(createMuxedTsSegment())!)
            )
            expect(fetchSpy).toHaveBeenCalledTimes(1)
        })

        it("doesn't load for a caller that has already aborted", async () => {
            const segment = await getMuxedSegment({
                canPlayTypeMse: () => true,
            })
            const abort = new Abort()
            abort.abort()
            await expectAsync(segment.data(abort)).toBeRejected()
            expect(fetchSpy).not.toHaveBeenCalled()
        })

        it('aborts the load once every caller has aborted', async () => {
            const segment = await getMuxedSegment({
                canPlayTypeMse: () => true,
            })
            const dataAbort = new Abort()
            const initAbort = new Abort()
            const media = segment.data(dataAbort)
            const init = segment.initData(initAbort)
            dataAbort.abort()
            initAbort.abort()
            await expectAsync(media).toBeRejected()
            await expectAsync(init).toBeRejected()
            // A later caller loads again.
            expect(await segment.data()).toEqual(any(ArrayBuffer))
            expect(fetchSpy).toHaveBeenCalledTimes(2)
        })

        it('rejects the init data of a segment without a PAT and PMT', async () => {
            fetchSpy.and.callFake(() =>
                Promise.resolve(new Response(new Uint8Array(188).fill(0xff)))
            )
            const segment = await getMuxedSegment({
                canPlayTypeMse: () => true,
            })
            await expectAsync(segment.initData()).toBeRejectedWithError(
                /no PAT and PMT/
            )
        })

        describe('when transmuxed', () => {
            let register: Spy
            beforeEach(() => {
                register = createSpy('register')
            })
            overrideGlobalInit(transmuxerRegistryRef, () => ({
                register: (...args: unknown[]) => register(...args),
            }))

            it('frees the transmuxer with its quality', async () => {
                const segment = await getMuxedSegment({
                    canPlayTypeMse: () => false,
                })
                await segment.data().catch(noop)
                await segment.initData().catch(noop)
                // One transmuxer, registered once.
                expect(register).toHaveBeenCalledTimes(1)
                const transmuxer = register.calls.argsFor(0)[1]
                expect(transmuxer.dispose).toEqual(any(Function))
            })
        })

        it('transmuxes them when containerOverrides denies video/mp2t', async () => {
            const segment = await getMuxedSegment(
                { canPlayTypeMse: () => true },
                { 'video/mp2t': 'deny' }
            )
            expect(segment.quality.mimeType).toBe(
                'video/mp4; codecs="avc1.4d401f,mp4a.40.2"'
            )
        })

        it('appends them natively when containerOverrides allows video/mp2t', async () => {
            const segment = await getMuxedSegment(
                { canPlayTypeMse: () => false },
                { 'video/mp2t': 'allow' }
            )
            expect(segment.quality.mimeType).toBe(
                'video/mp2t; codecs="avc1.4d401f,mp4a.40.2"'
            )
        })

        it('transmuxes audio-only playlists, which may be packed audio', async () => {
            const timeline = buildHlsMediaTimeline(
                { ...deps, capabilities: { canPlayTypeMse: () => true } },
                createTsManifestData([
                    { bandwidth: 64_000, uri: 'a.m3u8', codecs: 'mp4a.40.2' },
                ])
            )
            const segment = await timeline.periods[0].qualities[0].getSegment(5)
            expect(segment!.quality.mimeType).toBe(
                'audio/mp4; codecs="mp4a.40.2"'
            )
        })
    })

    describe('createTransmuxerRegistry', () => {
        it('disposes a finalized transmuxer', () => {
            const original = globalThis.FinalizationRegistry
            let finalize: ((held: unknown) => void) | undefined
            globalThis.FinalizationRegistry = class {
                constructor(callback: (held: unknown) => void) {
                    finalize = callback
                }
                register() {}
            } as unknown as typeof FinalizationRegistry
            try {
                expect(createTransmuxerRegistry()).not.toBeNull()
                const dispose = createSpy('dispose')
                finalize!({ dispose })
                expect(dispose).toHaveBeenCalledOnceWith()
            } finally {
                globalThis.FinalizationRegistry = original
            }
        })

        it('is null without FinalizationRegistry', () => {
            const original = globalThis.FinalizationRegistry
            ;(
                globalThis as { FinalizationRegistry?: unknown }
            ).FinalizationRegistry = undefined
            try {
                expect(createTransmuxerRegistry()).toBeNull()
            } finally {
                globalThis.FinalizationRegistry = original
            }
        })
    })

    describe('appendsMpegTs', () => {
        const mimeType = 'video/mp2t; codecs="avc1.4d401f"'

        it("follows the platform's support without an override", () => {
            const options = data({ containerOverrides: {} })
            expect(
                appendsMpegTs(
                    { capabilities: { canPlayTypeMse: () => true }, options },
                    mimeType
                )
            ).toBeTrue()
            expect(
                appendsMpegTs(
                    { capabilities: { canPlayTypeMse: () => false }, options },
                    mimeType
                )
            ).toBeFalse()
        })

        it('transmuxes once an append of MPEG-TS failed', () => {
            denylistContainerFromMimeType(mimeType)
            try {
                const capabilities = { canPlayTypeMse: () => true }
                expect(
                    appendsMpegTs(
                        {
                            capabilities,
                            options: data({ containerOverrides: {} }),
                        },
                        mimeType
                    )
                ).toBeFalse()
                // Even when allowed, so the reload after the failure can't
                // fail natively again.
                expect(
                    appendsMpegTs(
                        {
                            capabilities,
                            options: data({
                                containerOverrides: { 'video/mp2t': 'allow' },
                            }),
                        },
                        mimeType
                    )
                ).toBeFalse()
            } finally {
                clearCodecDenylist()
            }
        })

        it('matches the override case-insensitively', () => {
            expect(
                appendsMpegTs(
                    {
                        capabilities: { canPlayTypeMse: () => true },
                        options: data({
                            containerOverrides: { 'Video/MP2T': 'deny' },
                        }),
                    },
                    mimeType
                )
            ).toBeFalse()
        })
    })

    it('handles variant without codecs in narrowing', async () => {
        const variant = {
            bandwidth: 128000,
            uri: 'v1.m3u8',
            // no codecs property
        } as VariantStream
        const playlist = createMediaPlaylist([10])
        const manifestData = createManifestData([variant], playlist)

        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const quality = timeline.periods[0].qualities[0]
        const segment = await quality.getSegment(5)
        expect(segment).not.toBeNull()
        // codecs should fall back to metadata.codecs
        expect(segment!.quality.codecs).toBeNull()
    })

    it('getDuration rejects when getMediaPlaylist fails', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const manifestData: HlsManifestData = {
            mainPlaylist: {
                variants: [variant],
                alternativeRenditions: [],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: () => Promise.reject(new Error('disposed')),
        }
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        await expectAsync(timeline.getDuration()).toBeRejected()
    })

    it('getDuration caches the result', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = createMediaPlaylist([5, 5])
        let calls = 0
        const manifestData: HlsManifestData = {
            mainPlaylist: {
                variants: [variant],
                alternativeRenditions: [],
            } as unknown as HlsMainPlaylist,
            baseUrl: 'https://example.com/',
            getMediaPlaylist: () => {
                calls++
                return Promise.resolve(playlist)
            },
        }
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        expect(await timeline.getDuration()).toBe(10)
        expect(await timeline.getDuration()).toBe(10)
        expect(calls).toBe(1)
    })

    it('getDuration throws for empty segments in a complete playlist', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = createMediaPlaylist([])
        const manifestData = createManifestData([variant], playlist)
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        await expectAsync(timeline.getDuration()).toBeRejectedWithError(
            /no segments/i
        )
    })

    it("uses a discontinuity's own EXT-X-MAP with its own decoder id", async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = {
            targetDuration: 10,
            segments: [
                { duration: 10, uri: 'c0.m4s', map: { uri: 'init.mp4' } },
                {
                    duration: 10,
                    uri: 'ad0.m4s',
                    discontinuity: true,
                    map: { uri: 'ad/init.mp4' },
                },
                {
                    duration: 10,
                    uri: 'c1.m4s',
                    map: {
                        uri: 'init.mp4',
                        byteRange: { offset: 100, length: 50 },
                    },
                },
                { duration: 10, uri: 'c2.m4s', map: { uri: 'init.mp4' } },
            ],
        } as unknown as HlsMediaPlaylist
        const timeline = buildHlsMediaTimeline(
            deps,
            createManifestData([variant], playlist)
        )
        const quality = timeline.periods[0].qualities[0]
        const decoderIds = await Promise.all(
            [5, 15, 25, 35].map(
                async (time) =>
                    (await quality.getSegment(time))!.quality.decoderId
            )
        )
        const base = quality.metadata.decoderId
        expect(decoderIds).toEqual([
            base,
            `${base}#ad/init.mp4@0`,
            `${base}#init.mp4@100`,
            base,
        ])
    })

    it('passes byteRange from map to createSegmentDataProvider as mediaRange', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = {
            targetDuration: 10,
            segments: [
                {
                    duration: 10,
                    uri: 'seg0.m4s',
                    map: {
                        uri: 'init.mp4',
                        byteRange: { offset: 0, length: 500 },
                    },
                },
            ],
        } as unknown as HlsMediaPlaylist
        const manifestData = createManifestData([variant], playlist)

        const fetchSpy = spyOn(globalThis, 'fetch').and.callFake(
            (input: RequestInfo | URL) => {
                const url =
                    typeof input === 'string'
                        ? input
                        : input instanceof URL
                          ? input.href
                          : input.url
                if (url.includes('init.mp4')) {
                    return Promise.resolve(new Response(new ArrayBuffer(500)))
                }
                return Promise.resolve(new Response(new ArrayBuffer(100)))
            }
        )

        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const quality = timeline.periods[0].qualities[0]
        const segment = await quality.getSegment(5)
        expect(segment).not.toBeNull()
        await segment!.initData()
        // Verify the Range header was set for the init segment
        const initCall = fetchSpy.calls
            .allArgs()
            .find(
                (args) =>
                    typeof args[0] === 'string' && args[0].includes('init.mp4')
            )
        expect(initCall).toBeDefined()
        expect(initCall![1]?.headers).toEqual(
            objectContaining({ Range: 'bytes=0-499' })
        )
        fetchSpy.and.callThrough()
    })

    it('resolves segment and map URIs against the media playlist baseUrl', async () => {
        const variant = createVariant('v1.m3u8', 128000)
        const playlist = {
            ...createMediaPlaylist([10]),
            // The media playlist was redirected away from the main playlist's
            // directory.
            baseUrl: 'https://redirect.example.net/hls/v1.m3u8',
        }
        const manifestData = createManifestData([variant], playlist)

        const fetchSpy = spyOn(globalThis, 'fetch').and.callFake(() =>
            Promise.resolve(new Response(new ArrayBuffer(100)))
        )

        const timeline = buildHlsMediaTimeline(deps, manifestData)
        const quality = timeline.periods[0].qualities[0]
        const segment = await quality.getSegment(5)
        await segment!.initData()
        await segment!.data()
        const urls = fetchSpy.calls.allArgs().map(([input]) => String(input))
        expect(urls).toEqual([
            'https://redirect.example.net/hls/init.mp4',
            'https://redirect.example.net/hls/seg0.m4s',
        ])
        fetchSpy.and.callThrough()
    })

    it('getDuration throws when no variants', async () => {
        const manifestData = createManifestData([], createMediaPlaylist([]))
        const timeline = buildHlsMediaTimeline(deps, manifestData)
        await expectAsync(timeline.getDuration()).toBeRejectedWithError(
            /no variants/i
        )
    })
})
