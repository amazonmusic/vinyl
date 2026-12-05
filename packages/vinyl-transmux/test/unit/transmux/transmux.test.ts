/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    createTransmuxer,
    getMpegTsTimeRange,
    discardTransmuxWasmInstance,
    getTransmuxWasmInstance,
    preloadTransmuxer,
    resetTransmuxWasm,
    type TransmuxWasmInstance,
} from '@amazon/vinyl-transmux'
import { decodeBipbopTsSegment } from '../testUtil/bipbopTsFixture'
import { buildMinimalTsSegment } from '../testUtil/buildTsSegment'
import { buildHighProfileTsSegment } from '../testUtil/highProfileTsFixture'
import {
    buildKnownLengthPesTsSegment,
    buildMultiPesTsSegment,
} from '../testUtil/knownLengthPesFixture'
import {
    buildPocType1TsSegment,
    buildScalingMatrixChroma1TsSegment,
    buildScalingMatrixTsSegment,
} from '../testUtil/spsVariantFixtures'
import {
    findBoxes,
    readBoxes,
    readFragments,
    toArrayBuffer,
    u32,
} from '../testUtil/mp4Reader'
import { buildAdtsFrame, concatArrays } from '../testUtil/tsPacketBuilder'

describe('createTransmuxer', () => {
    function adts(...payloadSizes: number[]): ArrayBuffer {
        return toArrayBuffer(
            concatArrays(...payloadSizes.map((size) => buildAdtsFrame(size)))
        )
    }

    function bipbop(): ArrayBuffer {
        return toArrayBuffer(decodeBipbopTsSegment())
    }

    function boxTypes(data: ArrayBuffer): string[] {
        return readBoxes(new Uint8Array(data)).map((box) => box.type)
    }

    /** An ID3v2.4 tag with the HLS packed audio timestamp. */
    function id3Timestamp(pts: number): Uint8Array {
        const owner = 'com.apple.streaming.transportStreamTimestamp\0'
        const body = new Uint8Array(owner.length + 8)
        for (let i = 0; i < owner.length; i++) body[i] = owner.charCodeAt(i)
        new DataView(body.buffer).setBigUint64(owner.length, BigInt(pts))
        const frame = concatArrays(
            new Uint8Array([
                0x50,
                0x52,
                0x49,
                0x56,
                0,
                0,
                0,
                body.length,
                0,
                0,
            ]),
            body
        )
        return concatArrays(
            new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, frame.length]),
            frame
        )
    }

    describe('ADTS', () => {
        it('produces an init segment and a moof + mdat media segment', async () => {
            const result = await createTransmuxer().transmux(adts(100, 100))
            expect(boxTypes(result.initSegment)).toEqual(['ftyp', 'moov'])
            expect(boxTypes(result.mediaSegment)).toEqual(['moof', 'mdat'])
            expect(result.codecs).toEqual(['mp4a.40.2'])
            expect(
                u32(
                    findBoxes(new Uint8Array(result.initSegment), 'mdhd')[0]
                        .body,
                    12
                )
            ).toBe(44100)
        })

        it('returns the same init segment for later segments', async () => {
            const transmuxer = createTransmuxer()
            const first = await transmuxer.transmux(adts(100))
            const second = await transmuxer.transmux(adts(100))
            expect(second.initSegment).toBe(first.initSegment)
            expect(second.codecs).toBe(first.codecs)
        })

        it('reports duration in seconds', async () => {
            const result = await createTransmuxer().transmux(
                adts(...Array.from({ length: 10 }, () => 100))
            )
            expect(result.duration).toBeCloseTo((10 * 1024) / 44100, 9)
        })

        it('continues timestamps across segments without ID3 timestamps', async () => {
            const transmuxer = createTransmuxer()
            const first = await transmuxer.transmux(adts(100, 100))
            const second = await transmuxer.transmux(adts(100))
            expect(readFragments(first.mediaSegment)[0].baseDecodeTime).toBe(0)
            expect(readFragments(second.mediaSegment)[0].baseDecodeTime).toBe(
                2048
            )
        })

        it('timestamps packed audio from its ID3 PRIV timestamp', async () => {
            const data = concatArrays(
                id3Timestamp(900_000),
                new Uint8Array(adts(100))
            )
            const result = await createTransmuxer().transmux(
                toArrayBuffer(data)
            )
            // 10 s at 44.1 kHz
            expect(readFragments(result.mediaSegment)[0].baseDecodeTime).toBe(
                441_000
            )
        })

        it('skips leading ID3 tags without a timestamp', async () => {
            const id3 = new Uint8Array([
                0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0,
            ])
            const result = await createTransmuxer().transmux(
                toArrayBuffer(concatArrays(id3, new Uint8Array(adts(100))))
            )
            expect(result.duration).toBeGreaterThan(0)
        })

        it('rejects an unsupported format', async () => {
            await expectAsync(
                createTransmuxer().transmux(new ArrayBuffer(4))
            ).toBeRejectedWithError(/Unsupported segment format/)
        })

        it('rejects ADTS without frames', async () => {
            await expectAsync(
                createTransmuxer().transmux(
                    new Uint8Array([0xff, 0xf1, 0, 0, 0, 0, 0]).buffer
                )
            ).toBeRejectedWithError(/No ADTS frames/)
        })
    })

    describe('MPEG-TS', () => {
        it('transmuxes synthetic audio TS', async () => {
            const result = await createTransmuxer().transmux(
                toArrayBuffer(buildMinimalTsSegment())
            )
            expect(boxTypes(result.initSegment)).toEqual(['ftyp', 'moov'])
            expect(boxTypes(result.mediaSegment)).toEqual(['moof', 'mdat'])
            expect(result.duration).toBeGreaterThan(0)
        })

        it('muxes bipbop video and audio into one init and media segment', async () => {
            const result = await createTransmuxer().transmux(bipbop())
            expect(result.codecs.length).toBe(2)
            expect(result.codecs[0]).toMatch(/^avc1\.[0-9a-f]{6}$/)
            expect(result.codecs[1]).toBe('mp4a.40.2')
            const init = new Uint8Array(result.initSegment)
            expect(findBoxes(init, 'trak').length).toBe(2)
            expect(findBoxes(init, 'mvex').length).toBe(1)
            expect(findBoxes(init, 'trex').length).toBe(2)
            expect(boxTypes(result.mediaSegment)).toEqual([
                'moof',
                'mdat',
                'moof',
                'mdat',
            ])
            const fragments = readFragments(result.mediaSegment)
            expect(fragments.map((f) => f.trackId)).toEqual([1, 2])
            expect(result.duration).toBeGreaterThan(0)
        })

        it('keeps only the requested tracks', async () => {
            const video = await createTransmuxer({
                tracks: ['video'],
            }).transmux(bipbop())
            expect(video.codecs.length).toBe(1)
            expect(video.codecs[0]).toMatch(/^avc1\./)
            expect(
                findBoxes(new Uint8Array(video.initSegment), 'trak').length
            ).toBe(1)
            expect(
                readFragments(video.mediaSegment).map((f) => f.trackId)
            ).toEqual([1])

            const audio = await createTransmuxer({
                tracks: ['audio'],
            }).transmux(bipbop())
            expect(audio.codecs).toEqual(['mp4a.40.2'])
            expect(
                findBoxes(new Uint8Array(audio.initSegment), 'trak').length
            ).toBe(1)
            expect(readFragments(audio.mediaSegment).length).toBe(1)
        })

        it("timestamps video from the segment's PTS", async () => {
            const data = bipbop()
            const range = getMpegTsTimeRange(data)!
            const result = await createTransmuxer().transmux(data)
            const [video] = readFragments(result.mediaSegment)
            // Baseline profile: no B-frames, so the first DTS is the first PTS.
            expect(video.baseDecodeTime / 90000).toBeCloseTo(range.start, 6)
        })

        it('parses High profile, scaling matrix and POC type 1 SPSs', async () => {
            for (const build of [
                buildHighProfileTsSegment,
                buildScalingMatrixTsSegment,
                buildScalingMatrixChroma1TsSegment,
                buildPocType1TsSegment,
            ]) {
                const result = await createTransmuxer().transmux(
                    toArrayBuffer(build())
                )
                expect(result.codecs[0]).toMatch(/^avc1\./)
                expect(result.mediaSegment.byteLength).toBeGreaterThan(0)
            }
            const tkhd = findBoxes(
                new Uint8Array(
                    (
                        await createTransmuxer().transmux(
                            toArrayBuffer(buildScalingMatrixTsSegment())
                        )
                    ).initSegment
                ),
                'tkhd'
            )[0].body
            expect([u32(tkhd, 76) >>> 16, u32(tkhd, 80) >>> 16]).toEqual([
                128, 128,
            ])
        })

        it('handles known-length and consecutive unbounded PES packets', async () => {
            for (const build of [
                buildKnownLengthPesTsSegment,
                buildMultiPesTsSegment,
            ]) {
                const result = await createTransmuxer().transmux(
                    toArrayBuffer(build())
                )
                expect(result.mediaSegment.byteLength).toBeGreaterThan(0)
                expect(result.duration).toBeGreaterThan(0)
            }
        })

        it('only references tracks the init segment declares', async () => {
            const transmuxer = createTransmuxer()
            // An audio-only segment fixes the init segment to one audio track.
            const first = await transmuxer.transmux(
                toArrayBuffer(buildMinimalTsSegment())
            )
            expect(
                findBoxes(new Uint8Array(first.initSegment), 'trak').length
            ).toBe(1)
            // A later segment's video has no track; it's dropped. (Its audio
            // config differs, so the init is rebuilt, still with one track.)
            const second = await transmuxer.transmux(bipbop())
            expect(
                findBoxes(new Uint8Array(second.initSegment), 'trak').length
            ).toBe(1)
            expect(second.codecs).toEqual(first.codecs)
            expect(
                readFragments(second.mediaSegment).map((f) => f.trackId)
            ).toEqual([1])
        })
    })

    describe('WebAssembly', () => {
        afterEach(() => resetTransmuxWasm())

        it('preloads the module', async () => {
            await expectAsync(preloadTransmuxer()).toBeResolved()
        })

        it('compiles the module once, instantiating it again after a discard', async () => {
            // Compiled afresh, whatever earlier specs compiled.
            resetTransmuxWasm()
            const compile = spyOn(WebAssembly, 'compile').and.callThrough()
            const first = await getTransmuxWasmInstance()
            discardTransmuxWasmInstance(first)
            const second = await getTransmuxWasmInstance()
            expect(second).not.toBe(first)
            expect(compile).toHaveBeenCalledTimes(1)
        })

        it('rejects without WebAssembly support', async () => {
            resetTransmuxWasm()
            const wasm = globalThis.WebAssembly
            Object.defineProperty(globalThis, 'WebAssembly', {
                value: undefined,
                configurable: true,
                writable: true,
            })
            try {
                await expectAsync(
                    createTransmuxer().transmux(adts(100))
                ).toBeRejectedWithError(/requires WebAssembly/)
            } finally {
                Object.defineProperty(globalThis, 'WebAssembly', {
                    value: wasm,
                    configurable: true,
                    writable: true,
                })
            }
        })

        it('starts the stream over on a new instance after a trap', async () => {
            const transmuxer = createTransmuxer()
            const first = await transmuxer.transmux(adts(100))
            const instance = (await getTransmuxWasmInstance()) as {
                exports: TransmuxWasmInstance['exports']
            }
            instance.exports = {
                ...instance.exports,
                transmux: () => {
                    throw new WebAssembly.RuntimeError('unreachable')
                },
            }
            await expectAsync(
                transmuxer.transmux(adts(100))
            ).toBeRejectedWithError(WebAssembly.RuntimeError)
            expect(await getTransmuxWasmInstance()).not.toBe(instance)

            const next = await transmuxer.transmux(adts(100))
            expect(next.initSegment).not.toBe(first.initSegment)
            expect(new Uint8Array(next.initSegment)).toEqual(
                new Uint8Array(first.initSegment)
            )
            expect(readFragments(next.mediaSegment)[0].baseDecodeTime).toBe(0)
        })

        it("doesn't free its state on an instance that trapped", async () => {
            const other = createTransmuxer()
            await other.transmux(adts(100))
            const transmuxer = createTransmuxer()
            await transmuxer.transmux(adts(100))
            const instance = (await getTransmuxWasmInstance()) as {
                exports: TransmuxWasmInstance['exports']
            }
            const free = jasmine.createSpy('transmuxer_free')
            instance.exports = {
                ...instance.exports,
                transmux: () => {
                    throw new WebAssembly.RuntimeError('unreachable')
                },
                transmuxer_free: free,
            }
            await expectAsync(
                transmuxer.transmux(adts(100))
            ).toBeRejectedWithError(WebAssembly.RuntimeError)
            other.dispose()
            expect(free).not.toHaveBeenCalled()
        })

        it('frees a disposed transmuxer, which starts over if used again', async () => {
            const transmuxer = createTransmuxer()
            transmuxer.dispose()
            await transmuxer.transmux(adts(100))
            transmuxer.dispose()
            const result = await transmuxer.transmux(adts(100))
            expect(readFragments(result.mediaSegment)[0].baseDecodeTime).toBe(0)
        })

        it('rejects a transmux() pending when disposed, without leaking a handle', async () => {
            const transmuxer = createTransmuxer()
            await transmuxer.transmux(adts(100))
            const instance = (await getTransmuxWasmInstance()) as {
                exports: TransmuxWasmInstance['exports']
            }
            const exports = instance.exports
            const created = jasmine
                .createSpy('transmuxer_new')
                .and.callFake(exports.transmuxer_new)
            instance.exports = { ...exports, transmuxer_new: created }
            const pending = transmuxer.transmux(adts(100))
            transmuxer.dispose()
            await expectAsync(pending).toBeRejectedWithError(/disposed/)
            expect(created).not.toHaveBeenCalled()
            instance.exports = exports
            // Usable again afterwards, starting over.
            const result = await transmuxer.transmux(adts(100))
            expect(readFragments(result.mediaSegment)[0].baseDecodeTime).toBe(0)
            transmuxer.dispose()
        })
    })
})
