import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import * as vm from 'node:vm'
import { gunzipSync, gzipSync } from 'node:zlib'

const directory = new URL('../.package-check/', import.meta.url)
const args = process.argv.slice(2)
const externalArchive = process.env.IGDB_TARBALL

if (args.length > 1 || (args.length === 1 && !['--prepare', '--keep', '--consumer'].includes(args[0]!))) {
    throw new Error(
        'Usage: node [--experimental-vm-modules] scripts/verify-package.ts [--prepare | --keep | --consumer]',
    )
}

if (externalArchive !== undefined && args.length > 0) {
    throw new Error('IGDB_TARBALL cannot be combined with --prepare, --keep, or --consumer')
}

function readTarText(block: Buffer, start: number, end: number): string {
    return block.subarray(start, end).toString('utf8').replace(/\0.*$/s, '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function unpack(archive: Buffer): Map<string, Buffer> {
    const tar = gunzipSync(archive)
    const entries = new Map<string, Buffer>()
    for (let offset = 0; offset + 512 <= tar.length;) {
        const header = tar.subarray(offset, offset + 512)
        if (header.every((byte) => byte === 0)) break
        const prefix = readTarText(header, 345, 500)
        const name = `${prefix ? `${prefix}/` : ''}${readTarText(header, 0, 100)}`
        const size = Number.parseInt(readTarText(header, 124, 136).trim(), 8)
        const kind = readTarText(header, 156, 157)
        assert(Number.isSafeInteger(size) && size >= 0, `Invalid tar entry size: ${name}`)
        assert(offset + 512 + size <= tar.length, `Truncated tar entry: ${name}`)
        assert(name.startsWith('package/') && !name.split('/').includes('..'), `Invalid path: ${name}`)
        if (kind !== '5') {
            assert(kind === '' || kind === '0', `Unexpected tar entry type: ${name}`)
            assert(!entries.has(name), `Duplicate tar entry: ${name}`)
            entries.set(name, tar.subarray(offset + 512, offset + 512 + size))
        }
        offset += 512 + Math.ceil(size / 512) * 512
    }

    return entries
}

async function evaluateStandaloneModule(
    code: string,
    label: string,
    context: vm.Context,
): Promise<vm.SourceTextModule> {
    const mod = new vm.SourceTextModule(code, {
        context,
        importModuleDynamically: (): never => {
            throw new Error('Runtime dynamic imports are not allowed')
        },
    })
    assert.deepEqual(mod.dependencySpecifiers, [], `The ${label} bundle must have no imports`)
    await mod.link((): never => {
        throw new Error('Runtime module dependencies are not allowed')
    })
    await mod.evaluate()
    return mod
}

async function createSyntheticModule(
    exportNames: readonly string[],
    evaluate: (context: vm.Context) => Record<string, unknown>,
    context: vm.Context,
): Promise<vm.SyntheticModule> {
    const mod = new vm.SyntheticModule(
        [...exportNames],
        function initSyntheticModule() {
            const exports = evaluate(context)
            for (const name of exportNames) {
                this.setExport(name, exports[name])
            }
        },
        { context },
    )
    await mod.link((): never => {
        throw new Error('Synthetic module dependencies are not allowed')
    })
    await mod.evaluate()
    return mod
}

async function verify(): Promise<void> {
    let archivePath: string | URL
    if (externalArchive === undefined) {
        const archives = (await readdir(directory)).filter((name) => name.endsWith('.tgz'))
        assert.equal(archives.length, 1, 'Expected one tarball from npm pack')
        archivePath = new URL(archives[0]!, directory)
    } else {
        archivePath = externalArchive
    }
    const archive = await readFile(archivePath)
    const sha256 = createHash('sha256').update(archive).digest('hex')
    if (args[0] === '--consumer') {
        const expectedHash = (await readFile(new URL('sha256.txt', directory), 'utf8')).trim()
        assert.equal(sha256, expectedHash, 'The consumer archive differs from the verified build')
    }
    const entries = unpack(archive)
    const expectedStaticFiles = [
        'package/LICENSE',
        'package/README.md',
        'package/THIRD_PARTY_NOTICES.md',
        'package/dist/dumps.d.ts',
        'package/dist/dumps.js',
        'package/dist/emulator.d.ts',
        'package/dist/emulator.js',
        'package/dist/images.d.ts',
        'package/dist/images.js',
        'package/dist/index.d.ts',
        'package/dist/index.js',
        'package/dist/tags.d.ts',
        'package/dist/tags.js',
        'package/dist/testing.d.ts',
        'package/dist/testing.js',
        'package/dist/vitehub.d.ts',
        'package/dist/vitehub.js',
        'package/dist/webhooks.d.ts',
        'package/dist/webhooks.js',
        'package/package.json',
    ]
    const actualFiles = [...entries.keys()]
    for (const file of expectedStaticFiles) {
        assert(entries.has(file), `Missing expected published file: ${file}`)
    }
    const extraFiles = actualFiles.filter((file) => !expectedStaticFiles.includes(file))
    for (const file of extraFiles) {
        assert(
            /^package\/dist\/[a-zA-Z0-9_-]+\.d\.ts$/u.test(file),
            `Unexpected published file (only shared declaration chunks are allowed): ${file}`,
        )
    }

    const manifest: unknown = JSON.parse(entries.get('package/package.json')!.toString('utf8'))
    assert(isRecord(manifest), 'The package manifest must be an object')
    assert.equal(manifest.name, '@liry24/igdb')
    assert(typeof manifest.version === 'string', 'The package version must be a string')
    assert(/^(0|[1-9]\d*)\./.test(manifest.version), 'The package version must be a valid semver string')
    const githubRef = process.env.GITHUB_REF
    if (externalArchive !== undefined && githubRef?.startsWith('refs/tags/v')) {
        assert.equal(
            manifest.version,
            githubRef.slice('refs/tags/v'.length),
            'The package version must match the release tag',
        )
    }
    assert.equal(manifest.type, 'module')
    assert.equal(manifest.sideEffects, false)
    assert(isRecord(manifest.publishConfig), 'The package manifest must declare publishConfig')
    assert.equal(manifest.publishConfig.access, 'public')
    assert.deepEqual(manifest.exports, {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
        './dumps': { types: './dist/dumps.d.ts', default: './dist/dumps.js' },
        './emulator': { types: './dist/emulator.d.ts', default: './dist/emulator.js' },
        './images': { types: './dist/images.d.ts', default: './dist/images.js' },
        './tags': { types: './dist/tags.d.ts', default: './dist/tags.js' },
        './testing': { types: './dist/testing.d.ts', default: './dist/testing.js' },
        './vitehub': { types: './dist/vitehub.d.ts', default: './dist/vitehub.js' },
        './webhooks': { types: './dist/webhooks.d.ts', default: './dist/webhooks.js' },
    })
    for (const field of ['dependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies']) {
        const dependencies: unknown = manifest[field]
        assert(
            dependencies === undefined ||
                (dependencies !== null && typeof dependencies === 'object' && Object.keys(dependencies).length === 0),
            `${field} must be empty`,
        )
    }
    const peerDependencies: unknown = manifest.peerDependencies
    assert(isRecord(peerDependencies), 'peerDependencies must declare optional ViteHub peers')
    const peerKeys = Object.keys(peerDependencies)
    assert.equal(peerKeys.length, 2)
    assert.deepEqual(new Set(peerKeys), new Set(['@vite-hub/kv', 'vite-hub']))
    const peerMeta: unknown = manifest.peerDependenciesMeta
    assert(isRecord(peerMeta), 'peerDependenciesMeta must mark ViteHub peers optional')
    for (const peerName of Object.keys(peerDependencies)) {
        const entry: unknown = peerMeta[peerName]
        assert(isRecord(entry) && entry.optional === true, `peerDependency "${peerName}" must be optional`)
    }

    const runtime = entries.get('package/dist/index.js')!
    const declarations = entries.get('package/dist/index.d.ts')!
    const emulatorRuntime = entries.get('package/dist/emulator.js')!
    const emulatorDeclarations = entries.get('package/dist/emulator.d.ts')!
    const vitehubRuntime = entries.get('package/dist/vitehub.js')!
    const vitehubDeclarations = entries.get('package/dist/vitehub.d.ts')!
    const imagesRuntime = entries.get('package/dist/images.js')!
    const imagesDeclarations = entries.get('package/dist/images.d.ts')!
    const tagsRuntime = entries.get('package/dist/tags.js')!
    const tagsDeclarations = entries.get('package/dist/tags.d.ts')!
    const dumpsRuntime = entries.get('package/dist/dumps.js')!
    const dumpsDeclarations = entries.get('package/dist/dumps.d.ts')!
    const webhooksRuntime = entries.get('package/dist/webhooks.js')!
    const webhooksDeclarations = entries.get('package/dist/webhooks.d.ts')!
    const testingRuntime = entries.get('package/dist/testing.js')!
    const testingDeclarations = entries.get('package/dist/testing.d.ts')!
    assert(runtime.length > 0 && declarations.length > 0, 'Main build output must not be empty')
    assert(emulatorRuntime.length > 0 && emulatorDeclarations.length > 0, 'Emulator build output must not be empty')
    assert(vitehubRuntime.length > 0 && vitehubDeclarations.length > 0, 'ViteHub build output must not be empty')
    assert(imagesRuntime.length > 0 && imagesDeclarations.length > 0, 'Images build output must not be empty')
    assert(tagsRuntime.length > 0 && tagsDeclarations.length > 0, 'Tags build output must not be empty')
    assert(dumpsRuntime.length > 0 && dumpsDeclarations.length > 0, 'Dumps build output must not be empty')
    assert(webhooksRuntime.length > 0 && webhooksDeclarations.length > 0, 'Webhooks build output must not be empty')
    assert(testingRuntime.length > 0 && testingDeclarations.length > 0, 'Testing build output must not be empty')

    const runtimeText = runtime.toString('utf8')
    const emulatorText = emulatorRuntime.toString('utf8')
    const vitehubText = vitehubRuntime.toString('utf8')
    const imagesText = imagesRuntime.toString('utf8')
    const tagsText = tagsRuntime.toString('utf8')
    const dumpsText = dumpsRuntime.toString('utf8')
    const webhooksText = webhooksRuntime.toString('utf8')
    const testingText = testingRuntime.toString('utf8')
    for (const fixtureToken of ['street-fighter-6', 'hollow-knight-silksong', 'monster-hunter-wilds', 'valorant']) {
        assert(!runtimeText.includes(fixtureToken), `Main bundle must not include emulator fixture "${fixtureToken}"`)
    }
    assert(!runtimeText.includes('vite-hub/'), 'Main bundle must not reference vite-hub')
    assert(
        !/NODE_ENV|VITEST/u.test(vitehubText),
        'ViteHub bundle must not guess the runtime environment; emulator use is chosen explicitly',
    )
    // vite-hub/cache needs Nitro, so it may only be loaded on demand by query.cache().
    assert(
        !/from\s*['"`]vite-hub\/cache['"`]/u.test(vitehubText) &&
            /import\(\s*['"`]vite-hub\/cache['"`]\s*\)/u.test(vitehubText),
        'ViteHub bundle must load vite-hub/cache only through a dynamic import',
    )
    assert(
        (emulatorText.match(/\/\*\s*[#@]__PURE__\s*\*\//gu)?.length ?? 0) >= 2,
        'Emulator bundle must retain /* @__PURE__ */ annotations for unused default fixture tree-shaking',
    )
    const noSideEffectsPattern = /\/\*\s*[#@]__NO_SIDE_EFFECTS__\s*\*\//gu
    for (const [label, text, minCount] of [
        ['index.js', runtimeText, 26],
        ['images.js', imagesText, 1],
        ['tags.js', tagsText, 2],
        ['webhooks.js', webhooksText, 2],
        ['dumps.js', dumpsText, 1],
        ['emulator.js', emulatorText, 1],
        ['vitehub.js', vitehubText, 3],
    ] as const) {
        const count = text.match(noSideEffectsPattern)?.length ?? 0
        assert(
            count >= minCount,
            `${label} must retain at least ${minCount} /* @__NO_SIDE_EFFECTS__ */ annotations (found ${count})`,
        )
    }
    assert.equal(
        testingText.match(noSideEffectsPattern)?.length ?? 0,
        0,
        'testing.js must not annotate global registry mutators with /* @__NO_SIDE_EFFECTS__ */',
    )
    for (const [entryName, contents] of entries) {
        if (entryName.endsWith('.d.ts')) {
            assert(
                !contents.toString('utf8').includes('__NO_SIDE_EFFECTS__'),
                `${entryName} must not leak __NO_SIDE_EFFECTS__ annotations`,
            )
        }
    }

    // Consumers verify the archive hash; checkout line endings can differ across operating systems.
    if (args[0] !== '--consumer') {
        await Promise.all(
            ['LICENSE', 'THIRD_PARTY_NOTICES.md'].map(async (path) => {
                assert.deepEqual(entries.get(`package/${path}`), await readFile(new URL(`../${path}`, import.meta.url)))
            }),
        )
    }

    // No process, Buffer, require, or Node modules are available in this realm.
    // This checks standard Web APIs, not Cloudflare's full runtime integration.
    const context = vm.createContext({
        AbortController,
        AbortSignal,
        Headers,
        Request,
        Response,
        URL,
        URLSearchParams,
        TextDecoder,
        TextEncoder,
        crypto: globalThis.crypto,
        navigator: { userAgent: 'Cloudflare-Workers' },
        setTimeout,
        clearTimeout,
        fetch: (): never => {
            throw new Error('Unexpected global fetch; package checks must not use the network')
        },
    })
    const module = await evaluateStandaloneModule(runtimeText, 'main runtime', context)
    const emulatorModule = await evaluateStandaloneModule(emulatorText, 'emulator', context)
    // The images subpath is browser-safe: no imports and only standard globals.
    const imagesModule = await evaluateStandaloneModule(imagesText, 'images', context)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The isolated images build is exercised against the source module's public contract.
    const imagesApi = imagesModule.namespace as typeof import('../src/images.js')
    assert.equal(
        imagesApi.igdbImageUrl('co1wyy', 'cover_big_2x'),
        'https://images.igdb.com/igdb/image/upload/t_cover_big_2x/co1wyy.jpg',
    )
    assert.equal(
        imagesApi.igdbImageUrl('//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg', 'thumb', { format: 'webp' }),
        'https://images.igdb.com/igdb/image/upload/t_thumb/co1wyy.webp',
    )
    assert.equal(imagesApi.igdbImageUrl('../co1wyy', 'thumb'), undefined)

    // The tags and webhooks subpaths are standalone zero-import bundles.
    const tagsModule = await evaluateStandaloneModule(tagsText, 'tags', context)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The isolated tags build is exercised against the source module's public contract.
    const tagsApi = tagsModule.namespace as typeof import('../src/tags.js')
    assert.equal(tagsApi.encodeTagNumber('genre', 5), 268_435_461)
    assert.equal(
        JSON.stringify(tagsApi.decodeTagNumber(268_435_461)),
        JSON.stringify({ type: 'genre', typeId: 1, id: 5 }),
    )

    const webhooksModule = await evaluateStandaloneModule(webhooksText, 'webhooks', context)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The isolated webhooks build is exercised against the source module's public contract.
    const webhooksApi = webhooksModule.namespace as typeof import('../src/webhooks.js')
    assert.equal(webhooksApi.verifyWebhookSecret('top-secret', 'top-secret'), true)
    assert.equal(webhooksApi.verifyWebhookSecret('wrong', 'top-secret'), false)
    const webhookRes = await webhooksApi.verifyWebhookRequest(
        new Request('https://example.com/hook', {
            method: 'POST',
            headers: {
                'x-secret': 'top-secret',
                'user-agent': 'IGDB-Webhook-Bot',
                'x-endpoint': 'games',
                'x-operation': 'delete',
            },
            body: JSON.stringify({ id: '42' }),
        }),
        { secret: 'top-secret' },
    )
    assert.equal(
        JSON.stringify(webhookRes),
        JSON.stringify({ ok: true, event: { endpoint: 'games', operation: 'delete', payload: { id: 42 } } }),
    )

    let currentServerEnv: Record<string, unknown> = {
        igdb: {
            clientId: 'vitehub-check',
            clientSecret: { unseal: () => 'vitehub-secret' },
        },
    }
    const kvStoreData = new Map<string, unknown>()
    const kvSetCalls: { key: string; ttl: string | undefined }[] = []
    let kvGetCalls = 0
    const mockKv = {
        async get(key: string): Promise<readonly [undefined, unknown]> {
            kvGetCalls += 1
            return [undefined, kvStoreData.get(key) ?? null]
        },
        async set(key: string, value: unknown, opts?: { ttl?: string }): Promise<readonly [undefined, void]> {
            kvSetCalls.push({ key, ttl: opts?.ttl })
            kvStoreData.set(key, value)
            return [undefined, undefined]
        },
        async delete(key: string): Promise<readonly [undefined, void]> {
            kvStoreData.delete(key)
            return [undefined, undefined]
        },
        store(): unknown {
            return mockKv
        },
    }

    const viteHubEnvSynthetic = await createSyntheticModule(
        ['env', 'useServerEnv'],
        () => ({
            env: Object.assign(
                (opts: Record<string, unknown> = {}) => ({
                    kind: 'env-variable',
                    required: !opts.optional,
                    secret: Boolean(opts.secret),
                    schema: null,
                    ...opts,
                }),
                {
                    boolean: (opts: Record<string, unknown> = {}) => ({
                        kind: 'env-variable',
                        required: !opts.optional,
                        secret: false,
                        schema: null,
                        ...opts,
                    }),
                    source: (names: string | string[]) => ({
                        kind: 'env',
                        label: 'env',
                        name: Array.isArray(names) ? names[0]! : names,
                        serializable: true,
                    }),
                },
            ),
            useServerEnv: () => currentServerEnv,
        }),
        context,
    )
    const viteHubKvSynthetic = await createSyntheticModule(['kv'], () => ({ kv: mockKv }), context)
    const cacheStore = new Map<string, unknown>()
    const cacheKeys: string[] = []
    const viteHubCacheSynthetic = await createSyntheticModule(
        ['defineCachedFunction'],
        () => ({
            defineCachedFunction(
                fn: (...args: unknown[]) => Promise<unknown>,
                opts: { name: string; getKey: (...args: unknown[]) => string },
            ) {
                return async (...callArgs: unknown[]): Promise<unknown> => {
                    const key = `${opts.name}:${opts.getKey(...callArgs)}`
                    cacheKeys.push(key)
                    if (cacheStore.has(key)) return cacheStore.get(key)
                    const value = await fn(...callArgs)
                    cacheStore.set(key, value)
                    return value
                }
            },
        }),
        context,
    )
    const viteHubRuntimeSynthetic = await createSyntheticModule(
        ['defineErrors'],
        () => ({
            defineErrors(options: {
                docs: string
                codes: Record<
                    string,
                    {
                        status?: number
                        why: string | ((params: Record<string, unknown>) => string)
                        fix?: string
                        data?: (params: Record<string, unknown>) => unknown
                    }
                >
            }) {
                const codes = new Set(Object.keys(options.codes))
                const catalog: Record<string, unknown> = {}
                Object.defineProperty(catalog, 'is', {
                    value: (err: unknown) => isRecord(err) && typeof err.code === 'string' && codes.has(err.code),
                })
                for (const code of codes) {
                    const def = options.codes[code]!
                    const handle = (params: Record<string, unknown> = {}): Error => {
                        const whyText = typeof def.why === 'function' ? def.why(params) : def.why
                        const err = new Error(whyText)
                        Object.assign(err, {
                            name: code,
                            code,
                            why: whyText,
                            fix: def.fix,
                            docs: `${options.docs}/${code.toLowerCase()}`,
                            status: def.status,
                            data: def.data ? def.data(params) : undefined,
                            cause: params.cause,
                            toJSON: () => ({ code, name: code, why: whyText, fix: def.fix }),
                        })
                        return err
                    }
                    Object.assign(handle, {
                        is: (err: unknown) => isRecord(err) && err.code === code,
                    })
                    catalog[code] = handle
                }
                return catalog
            },
        }),
        context,
    )

    const vitehubModule = new vm.SourceTextModule(vitehubText, {
        context,
        importModuleDynamically(specifier): vm.Module {
            if (specifier === './emulator.js') return emulatorModule
            if (specifier === 'vite-hub/kv') return viteHubKvSynthetic
            if (specifier === 'vite-hub/cache') return viteHubCacheSynthetic
            throw new Error(`Unexpected vitehub dynamic import: ${specifier}`)
        },
    })
    assert.equal(vitehubModule.dependencySpecifiers.length, 3)
    assert.deepEqual(
        new Set(vitehubModule.dependencySpecifiers),
        new Set(['./index.js', 'vite-hub/env', 'vite-hub/runtime']),
        'ViteHub static dependencies must stay minimal and exclude vite-hub/kv and ./emulator.js',
    )
    await vitehubModule.link((specifier) => {
        if (specifier === './index.js') return module
        if (specifier === 'vite-hub/env') return viteHubEnvSynthetic
        if (specifier === 'vite-hub/runtime') return viteHubRuntimeSynthetic
        throw new Error(`Unexpected vitehub dependency: ${specifier}`)
    })
    await vitehubModule.evaluate()

    const testingModule = new vm.SourceTextModule(testingText, {
        context,
        importModuleDynamically: (): never => {
            throw new Error('Runtime dynamic imports are not allowed')
        },
    })
    assert.deepEqual(testingModule.dependencySpecifiers, ['./emulator.js'], 'Testing may only import ./emulator.js')
    await testingModule.link((specifier) => {
        if (specifier === './emulator.js') return emulatorModule
        throw new Error(`Unexpected testing dependency: ${specifier}`)
    })
    await testingModule.evaluate()

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The isolated build is exercised below against the source module's public contract.
    const api = module.namespace as typeof import('../src/index.js')
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The isolated emulator build is exercised below against the source module's public contract.
    const emulatorApi = emulatorModule.namespace as typeof import('../src/emulator.js')
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The isolated ViteHub build is exercised below against the source module's public contract.
    const vitehubApi = vitehubModule.namespace as typeof import('../src/vitehub.js')
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The isolated testing build is exercised below against the source module's public contract.
    const testingApi = testingModule.namespace as typeof import('../src/testing.js')

    const requestUrls: string[] = []
    const fetchMock: typeof fetch = async (input, init) => {
        assert.equal(init?.redirect, 'manual', 'Transport must use redirect: manual for workerd compatibility')
        const request = new Request(input, init)
        requestUrls.push(request.url)
        assert.equal(request.method, 'POST')
        assert.equal(request.headers.get('Client-ID'), 'package-check')
        assert.equal(request.headers.get('Authorization'), 'Bearer package-token')
        const body = await request.text()
        assert.match(body, /cover\.image_id/)
        assert.match(body, /rating\s*>=\s*80/)
        return Response.json([{ id: 1, name: 'Package check', cover: { id: 2, image_id: 'cover-check' } }])
    }
    const client = api.createIgdbClient({
        clientId: 'package-check',
        accessToken: 'package-token',
        fetch: fetchMock,
    })
    assert.equal(requestUrls.length, 0, 'Client construction must not perform I/O')
    const query = client
        .query('games')
        .fields('name', 'cover.image_id')
        .where((game) => api.and(api.gte(game.rating, 80), api.arrayOverlaps(game.platforms, [6])))
        .orderBy((game) => api.desc(game.rating))
        .limit(1)
    assert.equal(requestUrls.length, 0, 'Query construction must not perform I/O')
    const rows = await query
    assert.equal(requestUrls.length, 1)
    assert.equal(rows[0]?.id, 1)
    assert.equal(rows[0]?.name, 'Package check')
    const executed = await query.execute({ signal: new AbortController().signal, timeout: 5_000 })
    assert.equal(requestUrls.length, 2)
    assert.equal(executed[0]?.id, 1)
    const expectedUrl = 'https://api.igdb.com/v4/games'
    assert.deepEqual(requestUrls, [expectedUrl, expectedUrl], 'Requests must target the IGDB API v4 endpoint')

    // Smoke-test the automatic Workers token cache across the packed bundle.
    let authCalls = 0
    const oauthFetch: typeof fetch = async (input, init) => {
        assert.equal(init?.redirect, 'manual')
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url === 'https://id.twitch.tv/oauth2/token') {
            authCalls += 1
            return Response.json({ access_token: 'cached-token', expires_in: 3600 })
        }
        return Response.json([{ id: 7 }])
    }
    const cachedClient1 = api.createIgdbClient({
        clientId: 'package-check',
        clientSecret: 'package-secret',
        fetch: oauthFetch,
    })
    const cachedClient2 = api.createIgdbClient({
        clientId: 'package-check',
        clientSecret: 'package-secret',
        fetch: oauthFetch,
    })
    assert.deepEqual(await cachedClient1.query('games').limit(1), [{ id: 7 }])
    assert.deepEqual(await cachedClient2.query('games').limit(1), [{ id: 7 }])
    assert.equal(authCalls, 1, 'Workers should reuse the token across client instances by default')

    // Smoke-test the packed emulator across dist/index.js and dist/emulator.js without fetch or credentials.
    const emulated = api.createIgdbClient({ emulator: emulatorApi.createIgdbEmulator(), timeout: 5_000 })
    const sf6 = await emulated.query('games').fields('id', 'slug', 'name', 'cover.image_id').search('sf6').limit(1)
    assert.equal(sf6.length, 1)
    assert.equal(sf6[0]?.id, 191692)
    assert.equal(sf6[0]?.slug, 'street-fighter-6')
    assert.equal(typeof sf6[0]?.cover?.image_id, 'string')
    const excluded = await emulated.query('games').fields('*').exclude('platforms').limit(1)
    assert.equal('platforms' in (excluded[0] ?? {}), false)
    assert.equal(await emulated.query('games').count(), 15)
    const mqResult = await emulated.multiquery((q) => ({
        total: q('games').count(),
        top: q('games').fields('id', 'name').limit(2),
    }))
    assert.equal(mqResult.total, 15)
    assert.equal(mqResult.top.length, 2)
    let pagedCount = 0
    for await (const page of emulated.query('games').fields('id').paginate({ pageSize: 10, maxPages: 2 })) {
        pagedCount += page.length
    }
    assert.equal(pagedCount, 15)

    // Smoke-test @liry24/igdb/vitehub across dist/vitehub.js, dist/index.js, and dist/emulator.js.
    const declaredEnv = vitehubApi.igdbEnv()
    assert.equal(declaredEnv.clientId.required, false)
    assert.equal(declaredEnv.clientSecret.secret, true)

    let vitehubAuthCalls = 0
    let vitehubQueryCalls = 0
    const vitehubFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url === 'https://id.twitch.tv/oauth2/token') {
            vitehubAuthCalls += 1
            return Response.json({ access_token: 'kv-token', expires_in: 3600 })
        }
        vitehubQueryCalls += 1
        return Response.json([{ id: 9, name: 'ViteHub Game' }])
    }
    const hubOpts = { fetch: vitehubFetch }
    assert.equal(vitehubApi.useIgdbMode(hubOpts), 'live')
    const [hubErr1, hubRows1] = await vitehubApi.useIgdbQuery('games', hubOpts).fields('name').limit(1)
    assert.equal(hubErr1, undefined)
    assert.equal(hubRows1?.[0]?.name, 'ViteHub Game')
    assert.equal(vitehubAuthCalls, 1)
    assert.equal(kvSetCalls.length, 1)
    assert.match(kvSetCalls[0]?.ttl ?? '', /^\d+s$/u, 'KV token cache must pass Duration string TTL')
    assert(Number.parseInt(kvSetCalls[0]?.ttl ?? '0', 10) >= 60, 'KV token cache must enforce at least 60s TTL')
    assert.match(kvSetCalls[0]?.key ?? '', /^igdb:token:v1:[0-9a-f]{64}$/u, 'KV token keys must be namespaced')
    const kvGetsBeforeL1 = kvGetCalls
    const [hubErr2, hubRows2] = await vitehubApi.useIgdbQuery('games', hubOpts).fields('name').limit(1)
    assert.equal(hubErr2, undefined)
    assert.equal(hubRows2?.[0]?.id, 9)
    assert.equal(kvGetCalls, kvGetsBeforeL1, 'L1 cache should serve repeated requests without KV round-trips')

    const [hubErr3] = await vitehubApi
        .useIgdbQuery('games', { fetch: vitehubFetch, kv: { memory: false } })
        .fields('name')
        .limit(1)
    assert.equal(hubErr3, undefined)
    assert.equal(vitehubAuthCalls, 1, 'L2 KV cache should satisfy fresh isolates without re-authenticating')
    assert.equal(kvGetCalls, kvGetsBeforeL1 + 1)

    const queryCallsBeforeCache = vitehubQueryCalls
    const cachedHubQuery = vitehubApi.useIgdbQuery('games', hubOpts).fields('name').limit(1).cache({ maxAge: 60 })
    const [cacheErr1, cacheRows1] = await cachedHubQuery
    const [cacheErr2, cacheRows2] = await cachedHubQuery
    assert.equal(cacheErr1, undefined)
    assert.equal(cacheErr2, undefined)
    assert.deepEqual(cacheRows2, cacheRows1)
    assert.equal(vitehubQueryCalls, queryCallsBeforeCache + 1, 'query.cache() must serve repeated live queries')
    assert.equal(cacheKeys.length, 2)
    assert.match(cacheKeys[0]!, /^igdb:games:[0-9a-f]{64}$/u)

    // An emulator installed through dist/testing.js reaches useIgdb() in dist/vitehub.js ahead of live credentials.
    const queryCallsBeforeTesting = vitehubQueryCalls
    testingApi.setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 4242, name: 'Injected' }] } })
    assert.equal(vitehubApi.useIgdbMode(hubOpts), 'emulator')
    const [injectedErr, injectedRows] = await vitehubApi.useIgdbQuery('games', hubOpts).fields('name').limit(1)
    assert.equal(injectedErr, undefined)
    assert.equal(injectedRows?.length, 1)
    assert.equal(injectedRows[0]?.id, 4242)
    assert.equal(injectedRows[0]?.name, 'Injected')
    assert.equal(vitehubQueryCalls, queryCallsBeforeTesting, 'An installed testing emulator must not fetch')
    testingApi.resetIgdbEmulator()
    assert.equal(vitehubApi.useIgdbMode(hubOpts), 'live')

    assert.equal(declaredEnv.emulator, undefined, 'igdbEnv() must not declare IGDB_USE_EMULATOR by default')
    assert.equal(vitehubApi.igdbEnv({ emulator: true }).emulator?.kind, 'env-variable')

    currentServerEnv = {}
    assert.equal(vitehubApi.useIgdbMode({ emulator: 'fallback' }), 'emulator')
    assert.equal(vitehubApi.useIgdbMode(), 'unconfigured')
    const [fallbackErr, fallbackRows] = await vitehubApi
        .useIgdbQuery('games', { emulator: 'fallback' })
        .fields('slug')
        .search('sf6')
        .limit(1)
    assert.equal(fallbackErr, undefined)
    assert.equal(fallbackRows?.[0]?.slug, 'street-fighter-6')
    const [fallbackCacheErr] = await vitehubApi
        .useIgdbQuery('games', { emulator: 'fallback' })
        .limit(1)
        .cache({ maxAge: 60 })
    assert.equal(fallbackCacheErr, undefined)
    assert.equal(cacheKeys.length, 2, 'Emulator executions must bypass query.cache()')

    const [prodErr, prodRows] = await vitehubApi.useIgdbQuery('games').fields('slug').search('sf6').limit(1)
    assert.equal(prodRows, undefined)
    assert(vitehubApi.igdbErrors.IGDB_CONFIG_MISSING.is(prodErr))
    assert.equal(prodErr.status, 503)

    let unpackedBytes = 0
    let totalDeclarationBytes = 0
    for (const [name, contents] of entries) {
        unpackedBytes += contents.length
        if (name.endsWith('.d.ts')) totalDeclarationBytes += contents.length
    }

    const report = JSON.stringify(
        {
            name: manifest.name,
            version: manifest.version,
            files: actualFiles,
            sha256,
            runtimeDependencies: 0,
            runtimeBytes: runtime.length,
            runtimeGzipBytes: gzipSync(runtime).length,
            declarationBytes: declarations.length,
            emulatorBytes: emulatorRuntime.length,
            emulatorGzipBytes: gzipSync(emulatorRuntime).length,
            emulatorDeclarationBytes: emulatorDeclarations.length,
            vitehubBytes: vitehubRuntime.length,
            vitehubGzipBytes: gzipSync(vitehubRuntime).length,
            vitehubDeclarationBytes: vitehubDeclarations.length,
            imagesBytes: imagesRuntime.length,
            imagesGzipBytes: gzipSync(imagesRuntime).length,
            tagsBytes: tagsRuntime.length,
            dumpsBytes: dumpsRuntime.length,
            dumpsDeclarationBytes: dumpsDeclarations.length,
            webhooksBytes: webhooksRuntime.length,
            webhooksDeclarationBytes: webhooksDeclarations.length,
            testingBytes: testingRuntime.length,
            totalDeclarationBytes,
            unpackedBytes,
            tarballBytes: archive.length,
            runtimeSmoke:
                'passed with Web APIs, token cache, isolated emulator, image URLs, testing emulator, and ViteHub integration',
        },
        null,
        2,
    )
    if (args[0] === '--keep') {
        await writeFile(new URL('sha256.txt', directory), `${sha256}\n`)
        await writeFile(new URL('report.json', directory), `${report}\n`)
    }
    console.log(report)
}

if (args[0] === '--prepare') {
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory, { recursive: true })
} else {
    try {
        await verify()
    } finally {
        if (externalArchive === undefined && args[0] !== '--keep') {
            await rm(directory, { recursive: true, force: true })
        }
    }
}
