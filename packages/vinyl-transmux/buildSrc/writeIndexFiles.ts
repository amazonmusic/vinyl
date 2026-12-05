/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeIndexFile } from '@amazon/vinyl-build-utils'

// The WebAssembly module is imported dynamically (see buildSrc/build.ts).
writeIndexFile('./src', './src', { ignore: ['**/transmuxWasmBinary.ts'] })
