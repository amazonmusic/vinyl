/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * An explicit application-provided decision to allow or deny a container
 * (MIME type, e.g. `video/mp2t`), bypassing the browser's support detection.
 *
 *  - `'allow'` forces the container to be treated as supported even if the
 *    browser reports it unsupported.
 *  - `'deny'` forces the container to be treated as unsupported even if the
 *    browser reports it supported (e.g. a platform whose native support is
 *    unreliable).
 *
 * For HLS MPEG-TS, the override decides whether segments are appended as
 * `video/mp2t` or transmuxed to fMP4: `{ 'video/mp2t': 'deny' }` always
 * transmuxes, `{ 'video/mp2t': 'allow' }` appends MPEG-TS until an append of
 * it fails (which transmuxes it for the rest of the page's life).
 */
export type ContainerOverride = 'allow' | 'deny'

/**
 * Explicit container allow/deny overrides, keyed by MIME type without
 * parameters (matched case-insensitively), e.g. `{ 'video/mp2t': 'deny' }`.
 */
export type ContainerOverrides = Readonly<Record<string, ContainerOverride>>

/**
 * Returns the MIME type of `mimeType` without parameters, lowercased (e.g.
 * `'video/mp4'` for `'video/mp4; codecs="avc1.4d401f"'`), or `''` for none.
 */
export function mimeTypeEssence(mimeType: string | null | undefined): string {
    if (mimeType == null) return ''
    const semicolon = mimeType.indexOf(';')
    return (semicolon < 0 ? mimeType : mimeType.slice(0, semicolon))
        .trim()
        .toLowerCase()
}

/**
 * Resolves the override decision for a mimeType's container against
 * {@link ContainerOverrides}, or undefined when no override applies (in which
 * case the caller should fall back to normal support detection).
 */
export function resolveContainerOverride(
    mimeType: string,
    overrides: ContainerOverrides | undefined
): ContainerOverride | undefined {
    if (!overrides) return undefined
    const essence = mimeTypeEssence(mimeType)
    for (const [key, decision] of Object.entries(overrides)) {
        if (mimeTypeEssence(key) === essence) return decision
    }
    return undefined
}
