/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    getMpegTsInitSegment,
    getMpegTsRandomAccessTimes,
    getMpegTsTimeRange,
    STREAM_TYPE_AAC,
    STREAM_TYPE_H264,
    STREAM_TYPE_H265,
    STREAM_TYPE_ID3,
    TS_PACKET_SIZE,
    TS_SYNC_BYTE,
} from '@amazon/vinyl-transmux'
import { decodeBipbopTsSegment } from '../testUtil/bipbopTsFixture'
import { toArrayBuffer } from '../testUtil/mp4Reader'
import {
    buildPatPacket,
    buildPesPacket,
    buildPmtPacket,
    concatArrays,
    concatPackets,
} from '../testUtil/tsPacketBuilder'

const PMT_PID = 0x100
const VIDEO_PID = 0x101
const AUDIO_PID = 0x102
const ID3_PID = 0x103
const WRAP = 2 ** 33

function program(): Uint8Array[] {
    return [
        buildPatPacket(PMT_PID),
        buildPmtPacket(PMT_PID, [
            { pid: VIDEO_PID, streamType: STREAM_TYPE_H264 },
            { pid: AUDIO_PID, streamType: STREAM_TYPE_AAC },
            { pid: ID3_PID, streamType: STREAM_TYPE_ID3 },
        ]),
    ]
}

function pes(pid: number, pts?: number): Uint8Array {
    return buildPesPacket({
        pid,
        streamId: pid === VIDEO_PID ? 0xe0 : pid === AUDIO_PID ? 0xc0 : 0xbd,
        payload: new Uint8Array([0, 0, 0, 1, 0x09, 0xf0]),
        pts,
    })
}

function segment(...packets: Uint8Array[]): ArrayBuffer {
    return toArrayBuffer(concatPackets(packets))
}

/** A packet with an adaptation field and no payload (adaptation_field_control 2). */
function adaptationOnly(pid: number): Uint8Array {
    const pkt = new Uint8Array(TS_PACKET_SIZE)
    pkt[0] = TS_SYNC_BYTE
    pkt[1] = 0x40 | (pid >> 8)
    pkt[2] = pid & 0xff
    pkt[3] = 0x20
    pkt[4] = 183
    return pkt
}

/** A PES packet whose adaptation field leaves `payloadSize` bytes for the payload. */
function shortPayload(pid: number, payloadSize: number): Uint8Array {
    const pkt = buildPesPacket({
        pid,
        streamId: 0xe0,
        payload: new Uint8Array(),
        pts: 0,
    })
    const header = pkt.slice(4, 4 + payloadSize)
    pkt[3] = 0x30
    pkt[4] = 183 - payloadSize
    pkt.fill(0xff, 5, TS_PACKET_SIZE - payloadSize)
    pkt.set(header, TS_PACKET_SIZE - payloadSize)
    return pkt
}

/** A continuation packet (no payload unit start). */
function continuation(pid: number): Uint8Array {
    const pkt = pes(pid, 0)
    pkt[1] &= ~0x40
    return pkt
}

describe('mpegts', () => {
    describe('getMpegTsInitSegment', () => {
        it('returns the first PAT and PMT packets', () => {
            const [pat, pmt] = program()
            const init = getMpegTsInitSegment(
                segment(pat, pes(VIDEO_PID, 0), pmt, pes(VIDEO_PID, 3000))
            )!
            expect(new Uint8Array(init)).toEqual(concatArrays(pat, pmt))
        })

        it('reads bipbop', () => {
            const init = new Uint8Array(
                getMpegTsInitSegment(toArrayBuffer(decodeBipbopTsSegment()))!
            )
            expect(init.length).toBe(TS_PACKET_SIZE * 2)
            expect(init[0]).toBe(TS_SYNC_BYTE)
            expect(init[TS_PACKET_SIZE]).toBe(TS_SYNC_BYTE)
        })

        it('finds the stream after leading and interleaved garbage', () => {
            const [pat, pmt] = program()
            const data = concatArrays(
                new Uint8Array([1, 2, 3]),
                pat,
                pmt,
                new Uint8Array([9]),
                pes(VIDEO_PID, 9000)
            )
            expect(
                new Uint8Array(getMpegTsInitSegment(toArrayBuffer(data))!)
            ).toEqual(concatArrays(pat, pmt))
            expect(getMpegTsTimeRange(toArrayBuffer(data))).toEqual({
                start: 0.1,
                end: 0.1,
            })
        })

        it("skips a PAT's network PID entry and invalid tables", () => {
            const [pat, pmt] = program()
            // program 0 (network PID) then program 1.
            const withNetwork = buildPatPacket(PMT_PID)
            withNetwork.set([0xb0, 0x0d, 0, 1, 0xc1, 0, 0, 0, 0, 0xe0, 0x10], 6)
            withNetwork.set([0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff], 17)
            const notPat = pat.slice()
            notPat[5] = 0x42
            const onlyNetwork = pat.slice()
            onlyNetwork[13] = 0
            onlyNetwork[14] = 0
            const notPmt = pmt.slice()
            notPmt[5] = 0x42
            const init = getMpegTsInitSegment(
                segment(
                    adaptationOnly(0),
                    notPat,
                    onlyNetwork,
                    withNetwork,
                    notPmt,
                    pmt
                )
            )!
            expect(new Uint8Array(init)).toEqual(concatArrays(withNetwork, pmt))
        })

        it('is null without a program', () => {
            const [pat] = program()
            expect(getMpegTsInitSegment(new ArrayBuffer(0))).toBeNull()
            expect(getMpegTsInitSegment(new ArrayBuffer(400))).toBeNull()
            expect(getMpegTsInitSegment(segment(pes(VIDEO_PID, 0)))).toBeNull()
            expect(getMpegTsInitSegment(segment(pat))).toBeNull()
        })
    })

    describe('getMpegTsRandomAccessTimes', () => {
        const AUD = [0, 0, 0, 1, 0x09, 0xf0]
        const SPS = [0, 0, 0, 1, 0x67, 0x4d, 0x40, 0x1e]
        const IDR = [0, 0, 1, 0x65, 0x88]
        const P_SLICE = [0, 0, 1, 0x41, 0x9a]

        function videoPes(pts: number, ...nals: number[][]): Uint8Array {
            return buildPesPacket({
                pid: VIDEO_PID,
                streamId: 0xe0,
                payload: new Uint8Array(nals.flat()),
                pts,
            })
        }

        /** A packet continuing a PES, its payload `bytes` then padding. */
        function continuation(pid: number, bytes: number[]): Uint8Array {
            const pkt = new Uint8Array(TS_PACKET_SIZE).fill(0xff)
            pkt[0] = TS_SYNC_BYTE
            pkt[1] = pid >> 8
            pkt[2] = pid & 0xff
            pkt[3] = 0x10
            pkt.set(bytes, 4)
            return pkt
        }

        it('returns the PTS of the access units starting with an IDR slice', () => {
            expect(
                getMpegTsRandomAccessTimes(
                    segment(
                        ...program(),
                        videoPes(9000, AUD, SPS, IDR),
                        pes(AUDIO_PID, 9000),
                        videoPes(12000, AUD, P_SLICE),
                        videoPes(15000, AUD, IDR)
                    )
                )
            ).toEqual([9000 / 90000, 15000 / 90000])
        })

        it('finds a slice that starts in a later packet of its PES', () => {
            // Parameter sets and SEI fill the first packet.
            const sei = [0, 0, 1, 0x06, ...new Array<number>(200).fill(0x80)]
            expect(
                getMpegTsRandomAccessTimes(
                    segment(
                        ...program(),
                        videoPes(9000, AUD, sei),
                        continuation(VIDEO_PID, [0x80, 0x80, ...IDR])
                    )
                )
            ).toEqual([0.1])
        })

        it('includes frames presented before their IDR, in decode order after it', () => {
            // Decode order IDR(0.2) B(0.1333) P(0.3) IDR(0.4) B(0.3667): each
            // B-frame belongs to the IDR decoded before it.
            expect(
                getMpegTsRandomAccessTimes(
                    segment(
                        ...program(),
                        videoPes(18000, IDR),
                        videoPes(12000, P_SLICE),
                        videoPes(27000, P_SLICE),
                        videoPes(36000, IDR),
                        videoPes(33000, P_SLICE)
                    )
                )
            ).toEqual([12000 / 90000, 33000 / 90000])
        })

        it('returns null for video not starting with an IDR', () => {
            expect(
                getMpegTsRandomAccessTimes(
                    segment(
                        ...program(),
                        videoPes(9000, AUD, P_SLICE),
                        videoPes(12000, AUD, IDR)
                    )
                )
            ).toBeNull()
        })

        it('returns none without video access units', () => {
            expect(getMpegTsRandomAccessTimes(segment(...program()))).toEqual(
                []
            )
        })

        it('reads H.265 IRAP slices', () => {
            const hevcProgram = [
                buildPatPacket(PMT_PID),
                buildPmtPacket(PMT_PID, [
                    { pid: VIDEO_PID, streamType: STREAM_TYPE_H265 },
                ]),
            ]
            // NAL types 32 (VPS), 19 (IDR_W_RADL) and 1 (TRAIL_R), with
            // two-byte headers.
            expect(
                getMpegTsRandomAccessTimes(
                    segment(
                        ...hevcProgram,
                        videoPes(
                            9000,
                            [0, 0, 1, 32 << 1, 1],
                            [0, 0, 1, 19 << 1, 1]
                        ),
                        videoPes(12000, [0, 0, 1, 1 << 1, 1])
                    )
                )
            ).toEqual([0.1])
        })

        it('returns the start of an audio-only segment', () => {
            const audioProgram = [
                buildPatPacket(PMT_PID),
                buildPmtPacket(PMT_PID, [
                    { pid: AUDIO_PID, streamType: STREAM_TYPE_AAC },
                ]),
            ]
            expect(
                getMpegTsRandomAccessTimes(
                    segment(
                        ...audioProgram,
                        pes(AUDIO_PID, 1000),
                        pes(AUDIO_PID, 2920)
                    )
                )
            ).toEqual([1000 / 90000])
        })

        it('returns null for other video codecs, or without a program', () => {
            const mpeg2 = [
                buildPatPacket(PMT_PID),
                buildPmtPacket(PMT_PID, [{ pid: VIDEO_PID, streamType: 0x02 }]),
            ]
            expect(
                getMpegTsRandomAccessTimes(
                    segment(...mpeg2, videoPes(9000, IDR))
                )
            ).toBeNull()
            expect(
                getMpegTsRandomAccessTimes(segment(videoPes(9000, IDR)))
            ).toBeNull()
        })

        it('skips a video PES without a PTS', () => {
            expect(
                getMpegTsRandomAccessTimes(
                    segment(
                        ...program(),
                        buildPesPacket({
                            pid: VIDEO_PID,
                            streamId: 0xe0,
                            payload: new Uint8Array(IDR),
                        }),
                        videoPes(9000, IDR)
                    )
                )
            ).toEqual([0.1])
        })

        it('unwraps timestamps with the audio, as getMpegTsTimeRange does', () => {
            const data = segment(
                ...program(),
                pes(AUDIO_PID, WRAP - 900),
                videoPes(900, IDR)
            )
            expect(getMpegTsRandomAccessTimes(data)).toEqual([
                (WRAP + 900) / 90000,
            ])
            expect(getMpegTsTimeRange(data)!.start).toBe((WRAP + 900) / 90000)
        })

        it('gives up on a PES whose first slice is not near its start', () => {
            const filler = [0, 0, 1, 0x06, ...new Array<number>(170).fill(0x80)]
            const packets = [videoPes(9000, filler)]
            for (let i = 0; i < 25; i++)
                packets.push(
                    continuation(VIDEO_PID, new Array<number>(184).fill(0x80))
                )
            packets.push(continuation(VIDEO_PID, IDR), videoPes(18000, IDR))
            // The first access unit isn't known to be a random access point.
            expect(
                getMpegTsRandomAccessTimes(segment(...program(), ...packets))
            ).toBeNull()
        })
    })

    describe('getMpegTsTimeRange', () => {
        it('spans the video PTS plus a frame', () => {
            // Presentation order differs from decode order.
            const range = getMpegTsTimeRange(
                segment(
                    ...program(),
                    pes(AUDIO_PID, 0),
                    pes(VIDEO_PID, 9000),
                    pes(VIDEO_PID, 3000),
                    pes(VIDEO_PID, 6000),
                    pes(ID3_PID, 0)
                )
            )
            expect(range).toEqual({ start: 3000 / 90000, end: 12000 / 90000 })
        })

        it('uses audio without video', () => {
            const range = getMpegTsTimeRange(
                segment(
                    ...program(),
                    pes(AUDIO_PID, 1000),
                    pes(AUDIO_PID, 2920),
                    pes(AUDIO_PID, 4840)
                )
            )
            expect(range).toEqual({ start: 1000 / 90000, end: 6760 / 90000 })
        })

        it('ends at the last PTS with a single timestamp', () => {
            const range = getMpegTsTimeRange(
                segment(
                    ...program(),
                    pes(VIDEO_PID, 9000),
                    pes(VIDEO_PID, 9000)
                )
            )
            expect(range).toEqual({ start: 0.1, end: 0.1 })
        })

        it('unwraps timestamps that wrap within the segment', () => {
            expect(
                getMpegTsTimeRange(
                    segment(
                        ...program(),
                        pes(VIDEO_PID, WRAP - 3000),
                        pes(VIDEO_PID, 0),
                        pes(VIDEO_PID, 3000)
                    )
                )
            ).toEqual({
                start: (WRAP - 3000) / 90000,
                end: (WRAP + 6000) / 90000,
            })
            expect(
                getMpegTsTimeRange(
                    segment(
                        ...program(),
                        pes(VIDEO_PID, 1000),
                        pes(VIDEO_PID, WRAP - 2000)
                    )
                )
            ).toEqual({ start: -2000 / 90000, end: 4000 / 90000 })
        })

        it('ignores packets without a PES timestamp', () => {
            const noStartCode = pes(VIDEO_PID, 3000)
            noStartCode[4] = 0xff
            const range = getMpegTsTimeRange(
                segment(
                    ...program(),
                    pes(0x200, 0),
                    pes(VIDEO_PID),
                    noStartCode,
                    shortPayload(VIDEO_PID, 10),
                    adaptationOnly(VIDEO_PID),
                    shortPayload(VIDEO_PID, 0),
                    continuation(VIDEO_PID),
                    pes(VIDEO_PID, 9000)
                )
            )
            expect(range).toEqual({ start: 0.1, end: 0.1 })
        })

        it('reads bipbop', () => {
            const range = getMpegTsTimeRange(
                toArrayBuffer(decodeBipbopTsSegment())
            )!
            expect(range.start).toBeGreaterThan(0)
            expect(range.end).toBeGreaterThanOrEqual(range.start)
        })

        it('is null without a program or timestamps', () => {
            expect(getMpegTsTimeRange(new ArrayBuffer(0))).toBeNull()
            expect(getMpegTsTimeRange(segment(...program()))).toBeNull()
            expect(
                getMpegTsTimeRange(segment(...program(), pes(VIDEO_PID)))
            ).toBeNull()
        })
    })
})
