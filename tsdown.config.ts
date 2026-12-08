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
        entry: ['src/index.ts', 'src/images.ts', 'src/tags.ts'],
        deps: { onlyBundle: [], onlyImport: [] },
        clean: true,
    },
    {
        // Separate from core so dist/emulator.d.ts, dist/webhooks.d.ts, and dist/dumps.d.ts reference ./index.js instead of emitting duplicate schema chunks.
        ...baseConfig,
        entry: ['src/emulator.ts', 'src/webhooks.ts', 'src/dumps.ts'],
        deps: {
            onlyBundle: [],
            onlyImport: [],
            neverBundle: coreNeverBundle,
        },
        clean: false,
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
])
