/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { base64ToByteArray } from '@amazon/vinyl-util'

/**
 * The exports of the transmuxer's WebAssembly module (see rust/src/lib.rs).
 *
 * @internal
 */
export interface TransmuxWasmExports {
    readonly memory: WebAssembly.Memory
    alloc(len: number): number
    dealloc(ptr: number, len: number): void
    transmuxer_new(tracks: number): number
    transmuxer_free(handle: number): void
    transmux(handle: number, ptr: number, len: number): number
    init_ptr(handle: number): number
    init_len(handle: number): number
    init_version(handle: number): number
    media_ptr(handle: number): number
    media_len(handle: number): number
    duration(handle: number): number
    codecs_ptr(handle: number): number
    codecs_len(handle: number): number
    error_ptr(handle: number): number
    error_len(handle: number): number
    release_result(handle: number): void
}

/**
 * An instance of the transmuxer's WebAssembly module, shared by the transmuxers.
 *
 * @internal
 */
export interface TransmuxWasmInstance {
    readonly exports: TransmuxWasmExports
}

let modulePromise: Promise<WebAssembly.Module> | null = null
let instancePromise: Promise<TransmuxWasmInstance> | null = null

/**
 * Imports the module's binary on first use, so it stays out of the main bundle
 * (and out of pages that never transmux, e.g. where MPEG-TS is appended
 * natively), and compiles it.
 */
async function compileModule(): Promise<WebAssembly.Module> {
    // The test runtime's (tsx) dynamic import adds a branch no test takes.
    /* c8 ignore next */
    const { transmuxWasmBase64 } = await import('./transmuxWasmBinary')
    return WebAssembly.compile(base64ToByteArray(transmuxWasmBase64))
}

async function instantiate(): Promise<TransmuxWasmInstance> {
    if (typeof WebAssembly !== 'object') {
        throw new Error('The transmuxer requires WebAssembly support')
    }
    // Compiled once: a platform that can't compile it never will.
    modulePromise ??= compileModule()
    const instance = await WebAssembly.instantiate(await modulePromise, {})
    return { exports: instance.exports as unknown as TransmuxWasmExports }
}

/**
 * Returns the shared WebAssembly instance, compiling the module the first time (and
 * instantiating it again after {@link discardTransmuxWasmInstance}).
 *
 * @internal
 */
export function getTransmuxWasmInstance(): Promise<TransmuxWasmInstance> {
    instancePromise ??= instantiate()
    return instancePromise
}

/**
 * Drops the shared instance after it trapped (leaving its state unknown), so the next
 * {@link getTransmuxWasmInstance} creates another. Transmuxers notice the new instance and
 * start their streams over on it, and don't free their state on the discarded one.
 *
 * @internal
 */
export function discardTransmuxWasmInstance(
    instance: TransmuxWasmInstance
): void {
    discardedInstances.add(instance)
    instancePromise = null
}

const discardedInstances = new WeakSet<TransmuxWasmInstance>()

/**
 * Whether `instance` was discarded after trapping; its memory is left alone.
 *
 * @internal
 */
export function isTransmuxWasmInstanceDiscarded(
    instance: TransmuxWasmInstance
): boolean {
    return discardedInstances.has(instance)
}

/**
 * Forgets the compiled module and instance, for tests.
 *
 * @internal
 */
export function resetTransmuxWasm(): void {
    modulePromise = null
    instancePromise = null
}

/**
 * Compiles and instantiates the transmuxer's WebAssembly module ahead of the first
 * `transmux()`, which otherwise does it. Rejects if the platform can't run it.
 */
export async function preloadTransmuxer(): Promise<void> {
    await getTransmuxWasmInstance()
}
