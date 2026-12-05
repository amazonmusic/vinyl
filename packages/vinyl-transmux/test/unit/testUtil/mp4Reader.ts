/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal ISO BMFF reading for transmuxer tests.
 */

export interface Mp4Box {
    readonly type: string
    /** The box's payload, after its 8-byte header. */
    readonly body: Uint8Array
}

const CONTAINERS = new Set([
    'moov',
    'trak',
    'mdia',
    'minf',
    'stbl',
    'mvex',
    'moof',
    'traf',
])

/** The top-level boxes of `data`. Throws on a box overrunning it. */
export function readBoxes(data: Uint8Array): Mp4Box[] {
    const boxes: Mp4Box[] = []
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    let pos = 0
    while (pos + 8 <= data.length) {
        const size = view.getUint32(pos)
        if (size < 8 || pos + size > data.length)
            throw new Error(`bad box size ${size} at ${pos}`)
        boxes.push({
            type: String.fromCharCode(...data.subarray(pos + 4, pos + 8)),
            body: data.subarray(pos + 8, pos + size),
        })
        pos += size
    }
    if (pos !== data.length) throw new Error('trailing bytes')
    return boxes
}

/** Every box of `type`, descending into containers. */
export function findBoxes(data: Uint8Array, type: string): Mp4Box[] {
    const found: Mp4Box[] = []
    for (const box of readBoxes(data)) {
        if (box.type === type) found.push(box)
        if (CONTAINERS.has(box.type)) found.push(...findBoxes(box.body, type))
    }
    return found
}

export function u32(data: Uint8Array, pos: number): number {
    return new DataView(data.buffer, data.byteOffset).getUint32(pos)
}

/** A fragment's track and base media decode time (from a 64-bit tfdt). */
export interface Mp4Fragment {
    readonly trackId: number
    readonly baseDecodeTime: number
    readonly sampleCount: number
}

export function readFragments(media: ArrayBuffer): Mp4Fragment[] {
    const top = readBoxes(new Uint8Array(media))
    return top
        .filter((box) => box.type === 'moof')
        .map((moof) => {
            const tfhd = findBoxes(moof.body, 'tfhd')[0].body
            const tfdt = findBoxes(moof.body, 'tfdt')[0].body
            const trun = findBoxes(moof.body, 'trun')[0].body
            return {
                trackId: u32(tfhd, 4),
                baseDecodeTime: u32(tfdt, 4) * 2 ** 32 + u32(tfdt, 8),
                sampleCount: u32(trun, 4),
            }
        })
}

export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
    return data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
    ) as ArrayBuffer
}
