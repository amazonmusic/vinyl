/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { extractCodecs } from '../../util/media/codecSupport'
import { mimeTypeEssence } from '../../util/media/containerOverrides'
import { codecToContentType } from '../../track/mse/codec'
import type { ContentType } from '../MediaQualityMetadata'

/**
 * A runtime denylist of media codecs that failed to decode after a SourceBuffer
 * append, despite the browser reporting them as supported.
 *
 * Some browsers report a codec as supported via `MediaSource.isTypeSupported`
 * yet fail to decode it (e.g. HEVC on Chromium without a platform decoder),
 * surfacing as an append/decode error only once media is fed to the
 * SourceBuffer. When that happens, the failing codec is recorded here so that
 * quality selection avoids it and playback can fall back to a codec that does
 * decode.
 *
 * This mirrors the runtime {@link getSourceBufferQuota} learning: it is a
 * process-wide singleton learned from real append failures, with a reset hook
 * for tests and re-detection. Entries are the individual RFC 6381 codec
 * strings (e.g. `hvc1.2.20000000.L123.B0`), stored lowercased.
 */
const denylistedCodecs = new Set<string>()

/**
 * Records the codecs in the given mimeType as denylisted. Returns true if any
 * codec was newly added (i.e. was not already denylisted), false if all codecs
 * were already present. The return value lets callers bound retry loops: a
 * repeat failure for an already-denylisted codec should not trigger another
 * fallback attempt.
 */
export function denylistCodecsFromMimeType(
    mimeType: string,
    contentType?: ContentType
): boolean {
    const codecs = extractCodecs(mimeType)
    // A muxed mimeType declares the other content type's codecs too (e.g. a
    // video quality's muxed audio). The failure is most likely its own content
    // type's codec, which is denylisted first; the others only if it already
    // was, so a codec that decodes elsewhere isn't denylisted page-wide.
    if (contentType) {
        const own = codecs.filter((c) => codecToContentType(c) === contentType)
        if (own.length && own.length < codecs.length) {
            if (denylistCodecs(own)) return true
            return denylistCodecs(
                codecs.filter((c) => codecToContentType(c) !== contentType)
            )
        }
    }
    return denylistCodecs(codecs)
}

function denylistCodecs(codecs: readonly string[]): boolean {
    let added = false
    for (const codec of codecs) {
        const lower = codec.toLowerCase()
        if (!denylistedCodecs.has(lower)) {
            denylistedCodecs.add(lower)
            added = true
        }
    }
    return added
}

/**
 * Returns true when any codec in the given mimeType has been denylisted.
 */
export function isMimeTypeDenylisted(mimeType: string): boolean {
    const codecs = extractCodecs(mimeType)
    return codecs.some((c) => denylistedCodecs.has(c.toLowerCase()))
}

/**
 * Returns the currently denylisted codec strings (lowercased). Primarily for
 * diagnostics and testing.
 */
export function getDenylistedCodecs(): readonly string[] {
    return [...denylistedCodecs]
}

/**
 * Clears the runtime codec denylist. Intended for tests and for re-detecting
 * support (e.g. after an environment change).
 */
export function clearCodecDenylist(): void {
    denylistedCodecs.clear()
    denylistedContainers.clear()
}

/**
 * Containers (MIME types without parameters, lowercased) whose append failed
 * despite the browser reporting them as supported, e.g. `video/mp2t`.
 */
const denylistedContainers = new Set<string>()

/**
 * Records the container of `mimeType` as denylisted. Returns true if it was
 * newly added.
 */
export function denylistContainerFromMimeType(mimeType: string): boolean {
    const essence = mimeTypeEssence(mimeType)
    if (!essence || denylistedContainers.has(essence)) return false
    denylistedContainers.add(essence)
    return true
}

/**
 * Returns true when the container of `mimeType` has been denylisted.
 */
export function isContainerDenylisted(mimeType: string): boolean {
    return denylistedContainers.has(mimeTypeEssence(mimeType))
}
