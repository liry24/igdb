import { resolve } from 'node:path'

import { defineConfig, type UserConfig } from 'tsdown'

const coreNeverBundle = [
    './index.js',
    './emulator.js',
    resolve('src/index.ts'),
    resolve('src/emulator.ts'),
    resolve('src/index.js'),
    resolve('src/emulator.js'),
]

const baseConfig = {
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    tsconfig: 'tsconfig.build.json',
    dts: { generator: 'oxc', resolver: 'oxc' },
    minify: true,
    sourcemap: false,
} satisfies UserConfig

export default defineConfig([
    {
        ...baseConfig,
        entry: ['src/index.ts', 'src/emulator.ts', 'src/images.ts', 'src/tags.ts'],
        deps: { onlyBundle: [], onlyImport: [] },
        clean: true,
    },
    {
        ...baseConfig,
        entry: ['src/vitehub.ts'],
        deps: {
            onlyBundle: [],
            onlyImport: ['vite-hub'],
            neverBundle: [
                ...coreNeverBundle,
                '../index.js',
                '../emulator.js',
                'vite-hub/cache',
                'vite-hub/env',
                'vite-hub/kv',
                'vite-hub/runtime',
            ],
        },
        clean: false,
    },
    {
        // Separate from the vitehub build so the shared testing registry is inlined, not emitted as a chunk.
        ...baseConfig,
        entry: ['src/testing.ts'],
        deps: {
            onlyBundle: [],
            onlyImport: [],
            neverBundle: coreNeverBundle,
        },
        clean: false,
    },
    {
        ...baseConfig,
        entry: ['src/webhooks.ts'],
        deps: {
            onlyBundle: [],
            onlyImport: [],
            neverBundle: coreNeverBundle,
        },
        clean: false,
    },
])
