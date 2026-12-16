import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'vite'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = resolve(packageRoot, 'dist')

const ENTRY_SPEC = 'virtual:entry.js'
const ENTRY_ID = '\0virtual:entry.js'
const SHARED_ID = '\0virtual:shared.js'

async function bundleWithSharedModule(sharedCode: string): Promise<string> {
    const result = await build({
        configFile: false,
        logLevel: 'silent',
        build: {
            write: false,
            minify: true,
            target: 'es2022',
            lib: {
                entry: ENTRY_SPEC,
                formats: ['es'],
            },
            rolldownOptions: {
                external: ['vite-hub', /^vite-hub\//u],
                treeshake: {
                    moduleSideEffects: (id: string) => !id.startsWith('vite-hub'),
                },
            },
        },
        plugins: [
            {
                name: 'virtual-treeshake-check',
                resolveId(id: string): string | null {
                    if (
                        id === ENTRY_SPEC ||
                        id === ENTRY_ID ||
                        id.endsWith(`/${ENTRY_SPEC}`) ||
                        id.endsWith(`\\${ENTRY_SPEC}`)
                    ) {
                        return ENTRY_ID
                    }
                    if (id === SHARED_ID) return SHARED_ID
                    if (id === '@liry24/igdb') return resolve(distDir, 'index.js')
                    if (id.startsWith('@liry24/igdb/')) {
                        return resolve(distDir, `${id.slice('@liry24/igdb/'.length)}.js`)
                    }
                    return null
                },
                load(id: string): string | null {
                    if (id === ENTRY_ID) {
                        return `import { sentinel } from '${SHARED_ID}';\nconsole.log(sentinel);\n`
                    }
                    if (id === SHARED_ID) return sharedCode
                    return null
                },
            },
        ],
    })
    const outputs = Array.isArray(result) ? result : [result]
    const first = outputs[0]
    assert(first && 'output' in first, 'Expected Rollup/Rolldown build output from Vite')
    const chunk = first.output[0]
    assert(chunk && chunk.type === 'chunk', 'Expected a chunk output from Vite')
    return chunk.code.trim()
}

if (!existsSync(resolve(distDir, 'index.js'))) {
    throw new Error('dist/index.js not found. Run "upm run build" first.')
}

// 1. All 36 pure/factory exports annotated with /* @__NO_SIDE_EFFECTS__ */ must be completely eliminated when unused.
const pureSharedModule = `
import {
    and,
    arrayContains,
    arrayEquals,
    arrayNotContains,
    arrayNotOverlaps,
    arrayOverlaps,
    asc,
    contains,
    createIgdbClient,
    createMemoryTokenCache,
    createRateLimiter,
    desc,
    endsWith,
    eq,
    gt,
    gte,
    ieq,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    ne,
    notInArray,
    or,
    startsWith,
} from '@liry24/igdb'
import { createIgdbDumps } from '@liry24/igdb/dumps'
import { createIgdbEmulator } from '@liry24/igdb/emulator'
import { igdbImageUrl } from '@liry24/igdb/images'
import { decodeTagNumber, encodeTagNumber } from '@liry24/igdb/tags'
import { createKvTokenCache, igdbEnv, useIgdbQuery } from '@liry24/igdb/vitehub'
import { createIgdbWebhooks, verifyWebhookSecret } from '@liry24/igdb/webhooks'

export const sentinel = 'ok'

const f = {}
export const p1 = eq(f, 1)
export const p2 = ne(f, 1)
export const p3 = gt(f, 1)
export const p4 = gte(f, 1)
export const p5 = lt(f, 1)
export const p6 = lte(f, 1)
export const p7 = and(p1, p2)
export const p8 = or(p1, p2)
export const p9 = ieq(f, 'a')
export const p10 = startsWith(f, 'a')
export const p11 = endsWith(f, 'a')
export const p12 = contains(f, 'a')
export const p13 = inArray(f, [1])
export const p14 = notInArray(f, [1])
export const p15 = isNull(f)
export const p16 = isNotNull(f)
export const p17 = arrayContains(f, [1])
export const p18 = arrayOverlaps(f, [1])
export const p19 = arrayEquals(f, [1])
export const p20 = arrayNotContains(f, [1])
export const p21 = arrayNotOverlaps(f, [1])
export const o1 = asc(f)
export const o2 = desc(f)
export const cache = createMemoryTokenCache()
export const limiter = createRateLimiter()
export const client = createIgdbClient({ clientId: 'a', accessToken: 'b' })
export const img = igdbImageUrl('co1wyy', 'cover_big')
export const encoded = encodeTagNumber('theme', 1)
export const decoded = decodeTagNumber(encoded)
export const secretOk = verifyWebhookSecret('a', 'b')
export const webhooks = createIgdbWebhooks(client)
export const dumps = createIgdbDumps(client)
export const emulator = createIgdbEmulator()
export const query = useIgdbQuery('games')
export const envDef = igdbEnv()
export const kvCache = createKvTokenCache()
`

const SENTINEL_ONLY = /^console\.log\((?:"ok"|'ok'|`ok`)\);$/u
const stripLineComments = (code: string): string => code.replace(/^\/\/.*$/gmu, '').trim()

const pureOutput = stripLineComments(await bundleWithSharedModule(pureSharedModule))
assert.match(
    pureOutput,
    SENTINEL_ONLY,
    `Expected all 36 @__NO_SIDE_EFFECTS__ calls to be tree-shaken, got:\n${pureOutput}`,
)

// 2. All 6 side-effectful exports must NOT be eliminated even when their return values are unused.
const sideEffectCases: readonly (readonly [string, string])[] = [
    [
        'getIgdbAccessToken',
        `import { getIgdbAccessToken } from '@liry24/igdb'\nexport const sentinel = 'ok'\nexport const unused = getIgdbAccessToken({ clientId: 'a', clientSecret: 'b' })\n`,
    ],
    [
        'verifyWebhookRequest',
        `import { verifyWebhookRequest } from '@liry24/igdb/webhooks'\nexport const sentinel = 'ok'\nexport const unused = verifyWebhookRequest(new Request('https://example.com'), { secret: 's' })\n`,
    ],
    [
        'useIgdbMultiquery',
        `import { useIgdbMultiquery } from '@liry24/igdb/vitehub'\nexport const sentinel = 'ok'\nexport const unused = useIgdbMultiquery((q) => ({ games: q('games') }))\n`,
    ],
    [
        'useIgdbMode',
        `import { useIgdbMode } from '@liry24/igdb/vitehub'\nexport const sentinel = 'ok'\nexport const unused = useIgdbMode()\n`,
    ],
    [
        'setIgdbEmulator',
        `import { setIgdbEmulator } from '@liry24/igdb/testing'\nexport const sentinel = 'ok'\nexport const unused = setIgdbEmulator({})\n`,
    ],
    [
        'resetIgdbEmulator',
        `import { resetIgdbEmulator } from '@liry24/igdb/testing'\nexport const sentinel = 'ok'\nexport const unused = resetIgdbEmulator()\n`,
    ],
]

for (const [name, code] of sideEffectCases) {
    // oxlint-disable-next-line no-await-in-loop -- Small fixed suite run sequentially for clear error reporting.
    const output = stripLineComments(await bundleWithSharedModule(code))
    assert.doesNotMatch(
        output,
        SENTINEL_ONLY,
        `Side-effectful export "${name}" must not be tree-shaken away when called`,
    )
}

process.stdout.write(
    'Tree-shaking verification passed (36 pure exports eliminated, 6 side-effectful exports retained).\n',
)
