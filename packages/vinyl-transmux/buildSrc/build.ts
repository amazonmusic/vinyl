/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    buildVinylPackage,
    commonVinylBuildOptions,
} from '@amazon/vinyl-build-utils'
import type { Plugin } from 'esbuild'

/**
 * The WebAssembly module (src/wasm/transmuxWasmBinary.ts) is imported
 * dynamically on first use, so it stays out of the main bundle: it is built to
 * its own dist file, which the package's builds import as is (and an
 * application's bundler can split into its own chunk).
 */
const BINARY = 'transmuxWasmBinary'

const externalBinaryPlugin: Plugin = {
    name: 'external-transmux-wasm-binary',
    setup(build) {
        const ext = build.initialOptions.format === 'cjs' ? 'cjs' : 'js'
        build.onResolve({ filter: new RegExp(`/${BINARY}$`) }, () => ({
            path: `./${BINARY}.${ext}`,
            external: true,
        }))
    },
}

buildVinylPackage({
    plugins: [externalBinaryPlugin],
    buildOptions: [
        {
            ...commonVinylBuildOptions,
            entryPoints: [`src/wasm/${BINARY}.ts`],
            outfile: `dist/${BINARY}.js`,
        },
        {
            ...commonVinylBuildOptions,
            entryPoints: [`src/wasm/${BINARY}.ts`],
            format: 'cjs',
            outfile: `dist/${BINARY}.cjs`,
        },
    ],
})
