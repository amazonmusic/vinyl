/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { StringReader, substitute } from '@amazon/vinyl-util'
import type { HlsDateRange } from '../types/HlsDateRange'
import type { EncryptionKey } from '../types/EncryptionKey'
import { encryptionMethodValidator } from '../types/EncryptionKey'
import type { HlsSegment, HlsMap } from '../types/HlsSegment'
import type { HlsMediaPlaylist } from '../types/HlsMediaPlaylist'
import { parseAttributes } from './parseAttributes'
import { readLine, skipWhitespaceLine, addIfPresent } from './parseUtil'

// The variable-name class excludes `{` (and `}`) so a match attempt can't
// scan across token boundaries. With `[^}]` a crafted value such as
// `{$|{$|{$|…` makes replace() do polynomial work (ReDoS); `[^{}]` keeps it
// linear, and HLS variable names never contain `{`/`}`.
export const HLS_VARIABLE_PATTERN = /\{\$([^{}]+)}/g

const EXTM3U = '#EXTM3U'
const EXTINF = '#EXTINF:'
const EXT_X_TARGETDURATION = '#EXT-X-TARGETDURATION:'
const EXT_X_MEDIA_SEQUENCE = '#EXT-X-MEDIA-SEQUENCE:'
const EXT_X_ENDLIST = '#EXT-X-ENDLIST'
const EXT_X_PLAYLIST_TYPE = '#EXT-X-PLAYLIST-TYPE:'
const EXT_X_VERSION = '#EXT-X-VERSION:'
const EXT_X_KEY = '#EXT-X-KEY:'
const EXT_X_BYTERANGE = '#EXT-X-BYTERANGE:'
const EXT_X_DISCONTINUITY = '#EXT-X-DISCONTINUITY'
const EXT_X_DISCONTINUITY_SEQUENCE = '#EXT-X-DISCONTINUITY-SEQUENCE:'
const EXT_X_PROGRAM_DATE_TIME = '#EXT-X-PROGRAM-DATE-TIME:'
const EXT_X_MAP = '#EXT-X-MAP:'
const EXT_X_DEFINE = '#EXT-X-DEFINE:'
const EXT_X_DATERANGE = '#EXT-X-DATERANGE:'

/**
 * Parses an HLS media playlist from M3U8 text.
 *
 * @param text The raw M3U8 manifest string.
 * @param variables Optional variable definitions from the parent multivariant
 *   playlist's #EXT-X-DEFINE tags. Media-playlist `#EXT-X-DEFINE:IMPORT="name"`
 *   entries resolve against this map. Local `#EXT-X-DEFINE:NAME=,VALUE=`
 *   entries are also supported and take precedence.
 * @param queryParams Optional query parameters from the playlist's own URL,
 *   used to resolve `#EXT-X-DEFINE:QUERYPARAM="name"` entries (RFC 8216
 *   §4.4.5.1). Interstitial ad manifests (e.g. AWS MediaTailor) commonly carry
 *   session tokens this way and reference them as `{$name}` in child URIs.
 * @returns A readonly HlsMediaPlaylist structure.
 * @throws StringParseError if the manifest is malformed.
 */
export function parseMediaPlaylist(
    text: string,
    variables?: Readonly<Record<string, string>>,
    queryParams?: Readonly<Record<string, string>>
): HlsMediaPlaylist {
    const defines: Record<string, string> = { ...(variables ?? {}) }
    const substituteVars = (v: string): string =>
        Object.keys(defines).length === 0
            ? v
            : substitute(v, defines, HLS_VARIABLE_PATTERN)

    const reader = new StringReader(text)

    reader.white()
    if (!reader.stringIf(EXTM3U)) {
        reader.err('Expected #EXTM3U')
    }
    readLine(reader)

    let version = 1
    let targetDuration = 0
    let mediaSequence = 0
    let discontinuitySequence = 0
    let playlistType: 'VOD' | 'EVENT' | 'LIVE' = 'LIVE'
    let ended = false

    let currentKey: EncryptionKey | undefined
    let currentMap: HlsMap | undefined
    let pendingByteRange: PartialByteRange | undefined
    // End (exclusive) of the previous segment's sub-range, where a byte range
    // without an offset begins.
    let previousByteRangeEnd: number | undefined
    let pendingDiscontinuity = false
    let pendingDateTime: string | undefined

    const segments: HlsSegment[] = []
    const dateRanges: HlsDateRange[] = []
    let sequenceCounter = 0

    while (reader.hasNext()) {
        if (skipWhitespaceLine(reader)) continue

        const line = readLine(reader)
        const trimmed = line.trim()
        if (!trimmed) continue

        if (trimmed.startsWith(EXTINF)) {
            const durationStr = trimmed.substring(EXTINF.length).split(',')[0]
            const duration = Number(durationStr)

            // Find the URI, skipping any tags that come between EXTINF and URI
            let uri = ''
            while (reader.hasNext()) {
                if (skipWhitespaceLine(reader)) continue
                const nextLine = readLine(reader).trim()
                if (!nextLine.startsWith('#')) {
                    uri = substituteVars(nextLine)
                    break
                }
                // Process tags that come between EXTINF and URI
                if (nextLine.startsWith(EXT_X_BYTERANGE)) {
                    const rangeStr = nextLine.substring(EXT_X_BYTERANGE.length)
                    pendingByteRange = parsePartialByteRange(rangeStr)
                } else if (nextLine === EXT_X_DISCONTINUITY) {
                    pendingDiscontinuity = true
                } else if (nextLine.startsWith(EXT_X_PROGRAM_DATE_TIME)) {
                    pendingDateTime = nextLine.substring(
                        EXT_X_PROGRAM_DATE_TIME.length
                    )
                } else if (nextLine.startsWith(EXT_X_MAP)) {
                    const attrStr = nextLine.substring(EXT_X_MAP.length)
                    const attrReader = new StringReader(attrStr)
                    const attrs = parseAttributes(attrReader)
                    const mapUri = attrs['URI']
                    if (mapUri) {
                        const byteRangeStr = attrs['BYTERANGE']
                        currentMap = {
                            uri: mapUri,
                            ...(byteRangeStr && {
                                byteRange: parseByteRangeString(byteRangeStr),
                            }),
                        }
                    }
                }
            }

            const byteRange = pendingByteRange && {
                length: pendingByteRange.length,
                offset: pendingByteRange.offset ?? previousByteRangeEnd ?? 0,
            }
            previousByteRangeEnd = byteRange
                ? byteRange.offset + byteRange.length
                : undefined
            if (pendingDiscontinuity) discontinuitySequence++
            segments.push({
                uri,
                duration,
                sequenceNumber: mediaSequence + sequenceCounter,
                ...(currentKey && { key: currentKey }),
                ...(currentMap && { map: currentMap }),
                ...(byteRange && { byteRange }),
                discontinuity: pendingDiscontinuity,
                discontinuitySequence,
                ...(pendingDateTime && { programDateTime: pendingDateTime }),
            })

            sequenceCounter++
            pendingByteRange = undefined
            pendingDiscontinuity = false
            pendingDateTime = undefined
        } else if (trimmed.startsWith(EXT_X_TARGETDURATION)) {
            targetDuration = Number(
                trimmed.substring(EXT_X_TARGETDURATION.length)
            )
        } else if (trimmed.startsWith(EXT_X_DISCONTINUITY_SEQUENCE)) {
            // Before any segment (RFC 8216 4.3.3.3).
            discontinuitySequence = Number(
                trimmed.substring(EXT_X_DISCONTINUITY_SEQUENCE.length)
            )
        } else if (trimmed.startsWith(EXT_X_MEDIA_SEQUENCE)) {
            mediaSequence = Number(
                trimmed.substring(EXT_X_MEDIA_SEQUENCE.length)
            )
        } else if (trimmed === EXT_X_ENDLIST) {
            ended = true
        } else if (trimmed.startsWith(EXT_X_PLAYLIST_TYPE)) {
            const val = trimmed.substring(EXT_X_PLAYLIST_TYPE.length).trim()
            if (val === 'VOD' || val === 'EVENT') {
                playlistType = val
            }
        } else if (trimmed.startsWith(EXT_X_VERSION)) {
            version = Number(trimmed.substring(EXT_X_VERSION.length))
        } else if (trimmed.startsWith(EXT_X_KEY)) {
            const attrStr = trimmed.substring(EXT_X_KEY.length)
            const attrReader = new StringReader(attrStr)
            const attrs = parseAttributes(attrReader)

            const method = attrs['METHOD']
            encryptionMethodValidator.assert(method)

            currentKey = addIfPresent(
                {
                    method,
                },
                attrs,
                {
                    URI: 'uri',
                    IV: 'iv',
                    KEYFORMAT: 'keyFormat',
                    KEYFORMATVERSIONS: 'keyFormatVersions',
                }
            )
        } else if (trimmed.startsWith(EXT_X_MAP)) {
            const attrStr = trimmed.substring(EXT_X_MAP.length)
            const attrReader = new StringReader(attrStr)
            const attrs = parseAttributes(attrReader)

            const mapUri = attrs['URI']
            if (mapUri) {
                const byteRangeStr = attrs['BYTERANGE']
                currentMap = {
                    uri: mapUri,
                    ...(byteRangeStr && {
                        byteRange: parseByteRangeString(byteRangeStr),
                    }),
                }
            }
        } else if (trimmed.startsWith(EXT_X_BYTERANGE)) {
            const rangeStr = trimmed.substring(EXT_X_BYTERANGE.length)
            pendingByteRange = parsePartialByteRange(rangeStr)
        } else if (trimmed === EXT_X_DISCONTINUITY) {
            pendingDiscontinuity = true
        } else if (trimmed.startsWith(EXT_X_PROGRAM_DATE_TIME)) {
            pendingDateTime = trimmed.substring(EXT_X_PROGRAM_DATE_TIME.length)
        } else if (trimmed.startsWith(EXT_X_DEFINE)) {
            const attrStr = trimmed.substring(EXT_X_DEFINE.length)
            const attrReader = new StringReader(attrStr)
            const attrs = parseAttributes(attrReader)
            const importName = attrs['IMPORT']
            const queryParamName = attrs['QUERYPARAM']
            if (importName) {
                // Per RFC 8216 §4.4.2.3: IMPORT copies the value from the
                // parent multivariant's DEFINE map. Ignore silently if unknown.
                const imported = variables?.[importName]
                if (imported !== undefined) defines[importName] = imported
            } else if (queryParamName) {
                // Per RFC 8216 §4.4.5.1: QUERYPARAM copies the value from the
                // named query parameter of the playlist's own URL. Ignore
                // silently if the parameter is absent.
                const queryValue = queryParams?.[queryParamName]
                if (queryValue !== undefined) {
                    defines[queryParamName] = queryValue
                }
            } else if (attrs['NAME'] && attrs['VALUE']) {
                defines[attrs['NAME']] = attrs['VALUE']
            }
        } else if (trimmed.startsWith(EXT_X_DATERANGE)) {
            const dateRange = parseHlsDateRange(
                trimmed.substring(EXT_X_DATERANGE.length),
                substituteVars
            )
            if (dateRange) dateRanges.push(dateRange)
        }
        // Unrecognized tags and comments are silently skipped
    }

    return {
        version,
        targetDuration,
        mediaSequence,
        playlistType,
        ended,
        segments,
        dateRanges,
    }
}

/**
 * Attribute names that map to typed {@link HlsDateRange} fields and are therefore
 * excluded from the free-form {@link HlsDateRange.clientAttributes} bag.
 */
const DATERANGE_RESERVED_ATTRS = new Set([
    'ID',
    'CLASS',
    'START-DATE',
    'END-DATE',
    'DURATION',
    'PLANNED-DURATION',
    'END-ON-NEXT',
])

/**
 * Parses the attribute list of an EXT-X-DATERANGE tag. Returns undefined when
 * the tag is missing the required ID or START-DATE attributes (per RFC 8216
 * §4.3.2.7 a Date Range without both is not usable), so malformed tags are
 * skipped rather than throwing.
 *
 * The `X-` client-defined attributes are collected verbatim into
 * {@link HlsDateRange.clientAttributes}. Interstitial attributes such as
 * `X-ASSET-URI` frequently reference EXT-X-DEFINE variables, so string values
 * are passed through the same substitution applied to segment URIs.
 */
function parseHlsDateRange(
    attrStr: string,
    substituteVars: (v: string) => string
): HlsDateRange | undefined {
    const attrs = parseAttributes(new StringReader(attrStr))

    const id = attrs['ID']
    // START-DATE may be absent (the Record index type hides this), so gate on
    // key presence rather than a nullish fallback.
    const startDate = 'START-DATE' in attrs ? attrs['START-DATE'] : ''
    // END-ON-NEXT ranges anchor to the following range and may legitimately
    // omit START-DATE; RFC requires ID and CLASS in that case.
    const endOnNext = attrs['END-ON-NEXT'] === 'YES'
    if (!id) return undefined
    if (!startDate && !endOnNext) return undefined

    const clientAttributes: Record<string, string> = {}
    for (const [key, value] of Object.entries(attrs)) {
        if (DATERANGE_RESERVED_ATTRS.has(key)) continue
        clientAttributes[key] = substituteVars(value)
    }

    return {
        id,
        startDate,
        ...(attrs['CLASS'] && { classId: attrs['CLASS'] }),
        ...(attrs['END-DATE'] && { endDate: attrs['END-DATE'] }),
        ...(attrs['DURATION'] && { duration: Number(attrs['DURATION']) }),
        ...(attrs['PLANNED-DURATION'] && {
            plannedDuration: Number(attrs['PLANNED-DURATION']),
        }),
        ...(endOnNext && { endOnNext: true }),
        clientAttributes,
    }
}

/** A byte range whose offset may be omitted (`n[@o]`). */
interface PartialByteRange {
    readonly length: number
    readonly offset: number | undefined
}

/**
 * Parses a byte range string (e.g. "1000@500" or "1000") into length and
 * offset, leaving the offset undefined when omitted.
 */
function parsePartialByteRange(str: string): PartialByteRange {
    const parts = str.split('@')
    return {
        length: Number(parts[0]),
        offset: parts.length > 1 ? Number(parts[1]) : undefined,
    }
}

/**
 * Parses an EXT-X-MAP BYTERANGE (e.g. "1000@500" or "1000"), whose omitted
 * offset is 0.
 */
function parseByteRangeString(str: string): {
    readonly length: number
    readonly offset: number
} {
    const { length, offset } = parsePartialByteRange(str)
    return { length, offset: offset ?? 0 }
}
