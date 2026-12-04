import { resolve } from 'node:path'

import { defineConfig } from 'tsdown'

const coreIndexPath = resolve('src/index.ts')
const coreEmulatorPath = resolve('src/emulator.ts')
const coreIndexJsPath = resolve('src/index.js')
const coreEmulatorJsPath = resolve('src/emulator.js')

export default defineConfig([
    {
        entry: ['src/index.ts', 'src/emulator.ts', 'src/images.ts'],
        format: 'esm',
        platform: 'neutral',
        target: 'es2022',
        tsconfig: 'tsconfig.build.json',
        dts: { generator: 'oxc', resolver: 'oxc' },
        deps: { onlyBundle: [], onlyImport: [] },
        minify: true,
        sourcemap: false,
        clean: true,
    },
    {
        entry: ['src/vitehub.ts'],
        format: 'esm',
        platform: 'neutral',
        target: 'es2022',
        tsconfig: 'tsconfig.build.json',
        dts: { generator: 'oxc', resolver: 'oxc' },
        deps: {
            onlyBundle: [],
            onlyImport: ['vite-hub'],
            neverBundle: [
                './index.js',
                './emulator.js',
                '../index.js',
                '../emulator.js',
                coreIndexPath,
                coreEmulatorPath,
                coreIndexJsPath,
                coreEmulatorJsPath,
                'vite-hub/cache',
                'vite-hub/env',
                'vite-hub/kv',
                'vite-hub/runtime',
            ],
        },
        minify: true,
        sourcemap: false,
        clean: false,
    },
    {
        // Separate from the vitehub build so the shared testing registry is inlined, not emitted as a chunk.
        entry: ['src/testing.ts'],
        format: 'esm',
        platform: 'neutral',
        target: 'es2022',
        tsconfig: 'tsconfig.build.json',
        dts: { generator: 'oxc', resolver: 'oxc' },
        deps: {
            onlyBundle: [],
            onlyImport: [],
            neverBundle: [
                './index.js',
                './emulator.js',
                coreIndexPath,
                coreEmulatorPath,
                coreIndexJsPath,
                coreEmulatorJsPath,
            ],
        },
        minify: true,
        sourcemap: false,
        clean: false,
    },
])
