import { createHash } from 'node:crypto'

import { SecretEnv, useServerEnv } from 'vite-hub/env'
import { toResponse } from 'vite-hub/runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createIgdbEmulator } from '../src/emulator.js'
import { createIgdbClient, createMemoryTokenCache, eq, IgdbError } from '../src/index.js'
import { resetIgdbEmulator, setIgdbEmulator } from '../src/testing.js'
import {
    createKvTokenCache,
    igdbEnv,
    igdbErrors,
    useIgdbMode,
    useIgdbMultiquery,
    useIgdbQuery,
    type IgdbCacheTagContext,
    type IgdbMode,
    type ViteHubIgdbOptions,
    type ViteHubKvLike,
} from '../src/vitehub.js'

const { mockServerEnvState, mockDefaultKvState } = vi.hoisted(() => ({
    mockServerEnvState: {
        // undefined -> the real useServerEnv(), which throws ENV_NOT_GENERATED without the vitehub() plugin.
        resolver: undefined as (() => Record<string, unknown>) | undefined,
    },
    mockDefaultKvState: {
        handle: undefined as
            | {
                  get<T = unknown>(key: string): Promise<readonly [unknown, T | null | undefined]>
                  set(
                      key: string,
                      value: unknown,
                      options?: { ttl?: `${number}s` | undefined },
                  ): Promise<readonly [unknown, unknown?]>
                  delete(key: string): Promise<readonly [unknown, unknown?]>
                  store?(name: string): unknown
              }
            | undefined,
    },
}))

vi.mock('vite-hub/env', async (importOriginal) => {
    const actual = await importOriginal<typeof import('vite-hub/env')>()
    return {
        ...actual,
        useServerEnv: () => (mockServerEnvState.resolver ?? actual.useServerEnv)(),
    }
})

const { mockCacheState } = vi.hoisted(() => {
    const state = {
        store: new Map<string, { readonly value: unknown; readonly mtime: number }>(),
        definitions: [] as Record<string, unknown>[],
        calls: [] as { readonly key: string; readonly tags: readonly string[] | undefined }[],
        reset(): void {
            state.store.clear()
            state.definitions.length = 0
            state.calls.length = 0
        },
    }
    return { mockCacheState: state }
})

interface FakeCacheOptions {
    readonly name: string
    readonly maxAge: number
    readonly staleIfError?: number
    readonly getKey: (...args: unknown[]) => string
    readonly tags?: readonly string[] | ((...args: unknown[]) => readonly string[] | Promise<readonly string[]>)
}

// Minimal stand-in for vite-hub/cache (which needs a Nitro runtime): keyed storage, in-flight sharing, staleIfError.
vi.mock('vite-hub/cache', () => ({
    defineCachedFunction(fn: (...args: unknown[]) => Promise<unknown>, opts: FakeCacheOptions) {
        mockCacheState.definitions.push({ ...opts })
        const pending = new Map<string, Promise<unknown>>()
        return async (...args: unknown[]): Promise<unknown> => {
            const key = `${opts.name}:${opts.getKey(...args)}`
            const tags = typeof opts.tags === 'function' ? await opts.tags(...args) : opts.tags
            mockCacheState.calls.push({ key, tags })
            const entry = mockCacheState.store.get(key)
            const age = entry === undefined ? Number.POSITIVE_INFINITY : (Date.now() - entry.mtime) / 1000
            if (entry !== undefined && age < opts.maxAge) return entry.value
            const inflight = pending.get(key)
            if (inflight !== undefined) return inflight
            const run = (async (): Promise<unknown> => {
                try {
                    const value = await fn(...args)
                    mockCacheState.store.set(key, { value, mtime: Date.now() })
                    return value
                } catch (error) {
                    if (
                        entry !== undefined &&
                        opts.staleIfError !== undefined &&
                        age < opts.maxAge + opts.staleIfError
                    ) {
                        return entry.value
                    }
                    throw error
                } finally {
                    pending.delete(key)
                }
            })()
            pending.set(key, run)
            return run
        }
    },
}))

vi.mock('vite-hub/kv', async (importOriginal) => {
    const actual = await importOriginal<typeof import('vite-hub/kv')>()
    return {
        ...actual,
        get kv() {
            return mockDefaultKvState.handle ?? actual.kv
        },
    }
})

const tokenUrl = 'https://id.twitch.tv/oauth2/token'
const secretValue = 'super-secret-value'

function tokenResponse(value = 'token', seconds = 3600): Response {
    return Response.json({ access_token: value, expires_in: seconds, token_type: 'bearer' })
}

interface MockKvState {
    readonly kv: ViteHubKvLike
    readonly data: Map<string, unknown>
    readonly getCalls: string[]
    readonly setCalls: { key: string; value: unknown; ttl?: `${number}s` | undefined }[]
    readonly deleteCalls: string[]
    readonly namedStores: string[]
}

function createMockKv(
    options: {
        getError?: unknown
        setError?: unknown
        deleteError?: unknown
        throwOn?: 'get' | 'set' | 'delete'
    } = {},
): MockKvState {
    const data = new Map<string, unknown>()
    const getCalls: string[] = []
    const setCalls: { key: string; value: unknown; ttl?: `${number}s` | undefined }[] = []
    const deleteCalls: string[] = []
    const namedStores: string[] = []

    const handle: ViteHubKvLike = {
        async get<T = unknown>(key: string): Promise<readonly [unknown, T | null | undefined]> {
            getCalls.push(key)
            if (options.throwOn === 'get') throw new Error('KV get boom')
            if (options.getError !== undefined) return [options.getError, undefined]
            return [undefined, (data.get(key) as T | undefined) ?? null]
        },
        async set(
            key: string,
            value: unknown,
            opts?: { ttl?: `${number}s` | undefined },
        ): Promise<readonly [unknown, unknown?]> {
            setCalls.push({ key, value, ttl: opts?.ttl })
            if (options.throwOn === 'set') throw new Error('KV set boom')
            if (options.setError !== undefined) return [options.setError, undefined]
            data.set(key, value)
            return [undefined, undefined]
        },
        async delete(key: string): Promise<readonly [unknown, unknown?]> {
            deleteCalls.push(key)
            if (options.throwOn === 'delete') throw new Error('KV delete boom')
            if (options.deleteError !== undefined) return [options.deleteError, undefined]
            data.delete(key)
            return [undefined, undefined]
        },
        store(name: string): ViteHubKvLike {
            namedStores.push(name)
            return handle
        },
    }

    return { kv: handle, data, getCalls, setCalls, deleteCalls, namedStores }
}

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    mockServerEnvState.resolver = undefined
    resetIgdbEmulator()
    mockDefaultKvState.handle = undefined
    mockCacheState.reset()
})

describe('igdbEnv()', () => {
    it('declares optional clientId and secret clientSecret, and no emulator flag by default', () => {
        const declarations = igdbEnv()
        expect(declarations.clientId.kind).toBe('env-variable')
        expect(declarations.clientId.required).toBe(false)
        expect(declarations.clientId.secret).toBe(false)
        expect(declarations.clientId.source).toMatchObject({
            kind: 'env',
            names: ['TWITCH_CLIENT_ID', 'IGDB_CLIENT_ID'],
        })

        expect(declarations.clientSecret.kind).toBe('env-variable')
        expect(declarations.clientSecret.required).toBe(false)
        expect(declarations.clientSecret.secret).toBe(true)
        expect(declarations.clientSecret.source).toMatchObject({
            kind: 'env',
            names: ['TWITCH_CLIENT_SECRET', 'IGDB_CLIENT_SECRET'],
        })

        // IGDB_USE_EMULATOR is opt-in, so a stray value cannot switch a deployment to fixture data.
        expect(declarations).not.toHaveProperty('emulator')
    })

    it('declares the boolean IGDB_USE_EMULATOR flag with emulator: true', () => {
        const emulatorDecl = igdbEnv({ emulator: true }).emulator
        expect(emulatorDecl?.kind).toBe('env-variable')
        expect(emulatorDecl?.required).toBe(false)
        expect(emulatorDecl?.secret).toBe(false)
        expect(emulatorDecl?.source).toMatchObject({
            kind: 'env',
            name: 'IGDB_USE_EMULATOR',
        })
    })

    it('supports required credentials, omitting emulator, and custom source names', () => {
        const declarations = igdbEnv({
            optional: false,
            emulator: false,
            sources: {
                clientId: 'CUSTOM_IGDB_ID',
                clientSecret: ['CUSTOM_IGDB_SECRET', 'FALLBACK_SECRET'],
            },
        })
        expect(declarations.clientId.required).toBe(true)
        expect(declarations.clientSecret.required).toBe(true)
        expect(declarations.clientId.source).toMatchObject({ kind: 'env', name: 'CUSTOM_IGDB_ID' })
        expect(declarations.clientSecret.source).toMatchObject({
            kind: 'env',
            names: ['CUSTOM_IGDB_SECRET', 'FALLBACK_SECRET'],
        })
        expect(declarations.emulator).toBeUndefined()
    })

    it('rejects empty or non-string source overrides', () => {
        expect(() => igdbEnv({ sources: { clientId: '' } })).toThrow(TypeError)
        expect(() => igdbEnv({ sources: { clientSecret: [] } })).toThrow(TypeError)
    })
})

describe('createKvTokenCache()', () => {
    it('serves L1 hits without touching KV and promotes L2 KV hits to L1', async () => {
        const mock = createMockKv()
        const cacheA = createKvTokenCache({ kv: mock.kv, prefix: 'app:' })
        const token = { accessToken: 'tok-1', expiresAt: Date.now() + 600_000 }

        await cacheA.set('k1', token)
        expect(mock.setCalls).toHaveLength(1)
        expect(mock.setCalls[0]?.key).toBe('app:k1')
        expect(Number.parseInt(mock.setCalls[0]?.ttl ?? '0', 10)).toBeGreaterThanOrEqual(60)

        // L1 hit from same handle
        expect(await cacheA.get('k1')).toEqual(token)
        expect(mock.getCalls).toHaveLength(0)

        // Fresh isolated L1 reads from L2 KV and promotes to its L1
        const l1Isolated = createMemoryTokenCache()
        const cacheB = createKvTokenCache({ kv: mock.kv, prefix: 'app:', memory: l1Isolated })
        expect(await cacheB.get('k1')).toEqual(token)
        expect(mock.getCalls).toEqual(['app:k1'])
        expect(await cacheB.get('k1')).toEqual(token)
        expect(mock.getCalls).toHaveLength(1)
    })

    it('selects a named store via kv.store(name) when a string store name is provided', async () => {
        const mock = createMockKv()
        mockDefaultKvState.handle = mock.kv

        const cache = createKvTokenCache({ kv: 'cache', memory: false })
        await cache.set('named-key', { accessToken: 'tok-named', expiresAt: Date.now() + 120_000 })
        expect(mock.namedStores).toEqual(['cache'])
        expect(await cache.get('named-key')).toMatchObject({ accessToken: 'tok-named' })
    })

    it('clamps Cloudflare KV TTL to at least 60s and skips writing already-expired tokens', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        const mock = createMockKv()
        const cache = createKvTokenCache({ kv: mock.kv })

        await cache.set('short', { accessToken: 'short-tok', expiresAt: 1_000_000 + 15_000 })
        expect(mock.setCalls[0]?.ttl).toBe('60s')

        await cache.set('expired', { accessToken: 'dead-tok', expiresAt: 1_000_000 })
        expect(mock.setCalls).toHaveLength(1)
    })

    it('ignores expired or malformed KV payloads on get()', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        const mock = createMockKv()
        mock.data.set('expired', { accessToken: 'old', expiresAt: 999_000 })
        mock.data.set('corrupt', { accessToken: 'bad\nheader', expiresAt: 2_000_000 })

        const cache = createKvTokenCache({ kv: mock.kv, memory: false })
        expect(await cache.get('expired')).toBeUndefined()
        expect(await cache.get('corrupt')).toBeUndefined()
    })

    it('evicts both L1 and L2 on 401 retry when used with createIgdbClient()', async () => {
        const mock = createMockKv()
        const tokenCache = createKvTokenCache({ kv: mock.kv, prefix: 'auth:' })
        let authCount = 0
        let queryCount = 0
        const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            if (url === tokenUrl) {
                authCount += 1
                return tokenResponse(authCount === 1 ? 'stale-tok' : 'refreshed-tok')
            }
            queryCount += 1
            if (queryCount === 2) return new Response(null, { status: 401 })
            return Response.json([{ id: queryCount === 1 ? 42 : 99 }])
        })

        const client = createIgdbClient({
            clientId: 'cid',
            clientSecret: secretValue,
            tokenCache,
            fetch: fetchMock,
        })
        expect(await client.query('games').limit(1)).toEqual([{ id: 42 }])
        expect(authCount).toBe(1)

        // Next request triggers 401 -> evicts stale token from L1+L2 -> acquires fresh token
        expect(await client.query('games').limit(1)).toEqual([{ id: 99 }])
        expect(mock.deleteCalls).toHaveLength(1)
        expect(authCount).toBe(2)
        expect(await tokenCache.get(mock.deleteCalls[0]!.slice('auth:'.length))).toMatchObject({
            accessToken: 'refreshed-tok',
        })
    })

    it('fails open on KV errors by default and throws when failOpen is false', async () => {
        const errorTuple = { code: 'KV_OPERATION_FAILED', message: 'kv down' }
        const onError = vi.fn<(error: unknown, operation: 'get' | 'set' | 'delete') => void>()
        const failing = createMockKv({ getError: errorTuple, setError: errorTuple, deleteError: errorTuple })
        const openCache = createKvTokenCache({ kv: failing.kv, memory: false, onError })

        expect(await openCache.get('k')).toBeUndefined()
        await expect(
            openCache.set('k', { accessToken: 'tok', expiresAt: Date.now() + 120_000 }),
        ).resolves.toBeUndefined()
        await expect(openCache.delete('k')).resolves.toBeUndefined()
        expect(onError).toHaveBeenCalledTimes(3)
        expect(onError.mock.calls.map((c) => c[1])).toEqual(['get', 'set', 'delete'])

        const throwing = createMockKv({ throwOn: 'get' })
        const strictCache = createKvTokenCache({ kv: throwing.kv, memory: false, failOpen: false, onError })
        await expect(strictCache.get('k')).rejects.toThrow('KV get boom')
    })

    it('stores tokens under namespaced igdb:token:v1 keys by default and prepends an explicit prefix', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            return url === tokenUrl ? tokenResponse() : Response.json([{ id: 1 }])
        })
        const defaultKv = createMockKv()
        await useIgdb({ clientId: 'cid-default', clientSecret: secretValue, kv: defaultKv.kv, fetch: fetchMock })
            .query('games')
            .limit(1)
        expect(defaultKv.setCalls.map((call) => call.key)).toEqual([
            expect.stringMatching(/^igdb:token:v1:[0-9a-f]{64}$/u),
        ])

        const prefixedKv = createMockKv()
        await useIgdb({
            clientId: 'cid-prefixed',
            clientSecret: secretValue,
            kv: { kv: prefixedKv.kv, prefix: 'app:' },
            fetch: fetchMock,
        })
            .query('games')
            .limit(1)
        expect(prefixedKv.setCalls.map((call) => call.key)).toEqual([
            expect.stringMatching(/^app:igdb:token:v1:[0-9a-f]{64}$/u),
        ])
    })

    it('returns default L1 hits synchronously and promotes L2 KV hits to L1', async () => {
        const mock = createMockKv()
        const token = { accessToken: 'sync-tok', expiresAt: Date.now() + 600_000 }
        mock.data.set('sync-default:k1', token)
        const cache = createKvTokenCache({ kv: mock.kv, prefix: 'sync-default:' })

        const missResult = cache.get('k1')
        expect(missResult).toBeInstanceOf(Promise)
        expect(await missResult).toEqual(token)
        expect(mock.getCalls).toEqual(['sync-default:k1'])

        const hitResult = cache.get('k1')
        expect(hitResult).not.toBeInstanceOf(Promise)
        expect(hitResult).toEqual(token)
        expect(mock.getCalls).toHaveLength(1)
    })

    it('rejects invalid options', () => {
        expect(() => createKvTokenCache({ prefix: 'bad\n' })).toThrow(TypeError)
        expect(() => createKvTokenCache({ minTtlSeconds: 0 })).toThrow(TypeError)
        expect(() => createKvTokenCache({ kv: '   ' })).toThrow(TypeError)
    })
})

describe('useIgdb()', () => {
    it('builds queries synchronously with zero I/O and maintains immutability', () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>()
        const igdb = useIgdb({ clientId: 'cid', accessToken: 'tok', fetch: fetchMock })

        const base = igdb.query('games').fields('id', 'name')
        const filtered = base.where((g) => eq(g.id, 191692)).limit(5)
        const offsetQuery = filtered.offset(10)

        expect(base.build()).toBe('fields id,name;')
        expect(filtered.build()).toBe('fields id,name; where id = 191692; limit 5;')
        expect(offsetQuery.build()).toBe('fields id,name; where id = 191692; limit 5; offset 10;')
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it('unseals SecretEnv from useServerEnv() lazily per execution without leaking secrets', async () => {
        let currentClientId = 'cid-1'
        let currentSecret = new SecretEnv('secret-1')
        mockServerEnvState.resolver = () => ({
            igdb: {
                clientId: currentClientId,
                clientSecret: currentSecret,
            },
        })

        const mock = createMockKv()
        const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            if (url === tokenUrl) {
                const body = init?.body as URLSearchParams
                return tokenResponse(`tok-for-${body.get('client_id')}-${body.get('client_secret')}`)
            }
            const auth = new Headers(init?.headers).get('Authorization')
            return Response.json([{ id: 1, name: auth }])
        })

        // Module-scoped client created before request env changes
        const igdb = useIgdb({ kv: mock.kv, fetch: fetchMock })

        const [err1, rows1] = await igdb.query('games').fields('name').limit(1)
        expect(err1).toBeUndefined()
        expect(rows1?.[0]?.name).toBe('Bearer tok-for-cid-1-secret-1')

        // Second request with rotated credentials picks up fresh useServerEnv() dynamically
        currentClientId = 'cid-2'
        currentSecret = new SecretEnv('secret-2')
        const [err2, rows2] = await igdb.query('games').fields('name').limit(1)
        expect(err2).toBeUndefined()
        expect(rows2?.[0]?.name).toBe('Bearer tok-for-cid-2-secret-2')
    })

    it('falls back to the emulator only with emulator: "fallback" and otherwise returns IGDB_CONFIG_MISSING', async () => {
        // The real useServerEnv() throws ENV_NOT_GENERATED here -> 'fallback' answers from the emulator
        const fallbackClient = useIgdb({ emulator: 'fallback' })
        const [fallbackErr, fallbackGames] = await fallbackClient
            .query('games')
            .fields('id', 'slug', 'name')
            .search('sf6')
            .limit(1)
        expect(fallbackErr).toBeUndefined()
        expect(fallbackGames?.[0]).toMatchObject({ id: 191692, slug: 'street-fighter-6' })

        // The default never guesses the environment, even under a test runner.
        const defaultClient = useIgdb()
        const [prodErr, prodGames] = await defaultClient.query('games').fields('name').limit(1)
        expect(prodGames).toBeUndefined()
        expect(igdbErrors.IGDB_CONFIG_MISSING.is(prodErr)).toBe(true)
        expect(prodErr?.status).toBe(503)

        const response = toResponse(prodErr)
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({
            code: 'IGDB_CONFIG_MISSING',
            why: prodErr?.why,
            fix: prodErr?.fix,
        })
    })

    it('respects explicit emulator overrides and env emulator toggle', async () => {
        const [noEmuErr] = await useIgdb({ emulator: false, env: {} }).query('games').limit(1)
        expect(igdbErrors.IGDB_CONFIG_MISSING.is(noEmuErr)).toBe(true)

        const fetchMock = vi.fn<typeof globalThis.fetch>()
        const [envEmuErr, envEmuGames] = await useIgdb({
            fetch: fetchMock,
            env: {
                clientId: 'cid',
                clientSecret: secretValue,
                emulator: true,
            },
        })
            .query('games')
            .fields('slug')
            .search('sf6')
            .limit(1)
        expect(envEmuErr).toBeUndefined()
        expect(envEmuGames?.[0]?.slug).toBe('street-fighter-6')
        expect(fetchMock).not.toHaveBeenCalled()

        const custom = createIgdbEmulator({
            mode: 'replace',
            data: { games: [{ id: 777, name: 'Custom Game', slug: 'custom-game' }] },
        })
        const [customErr, customRows] = await useIgdb({ emulator: custom }).query('games').fields('name').limit(1)
        expect(customErr).toBeUndefined()
        expect(customRows).toEqual([{ id: 777, name: 'Custom Game' }])

        const [optErr, optRows] = await useIgdb({
            emulator: {
                mode: 'replace',
                data: { games: [{ id: 888, name: 'Option Game' }] },
            },
        })
            .query('games')
            .fields('name')
            .limit(1)
        expect(optErr).toBeUndefined()
        expect(optRows).toEqual([{ id: 888, name: 'Option Game' }])
    })

    it('maps IGDB failures to igdbErrors Results compatible with vite-hub/runtime toResponse() and outer cache wrappers', async () => {
        // 429 rate limit
        const rateLimitClient = useIgdb({
            clientId: 'cid',
            accessToken: 'tok',
            fetch: async () => new Response(secretValue, { status: 429, headers: { 'Retry-After': '2.5' } }),
        })
        const [rateErr] = await rateLimitClient.query('games').limit(1)
        expect(igdbErrors.IGDB_RATE_LIMITED.is(rateErr)).toBe(true)
        if (!igdbErrors.IGDB_RATE_LIMITED.is(rateErr)) {
            throw new Error('Expected IGDB_RATE_LIMITED')
        }
        expect(rateErr.status).toBe(429)
        expect(rateErr.data).toEqual({ status: 429, retryAfter: 2.5 })
        const res = toResponse(rateErr)
        expect(res.status).toBe(429)
        const body = (await res.json()) as Record<string, unknown>
        expect(body.code).toBe('IGDB_RATE_LIMITED')
        expect(JSON.stringify(body)).not.toContain(secretValue)

        // Throwing ResultError works naturally with outer error-driven wrappers like defineCachedFunction({ staleIfError })
        const fetchWithOuterThrow = async (): Promise<unknown[]> => {
            const [err, rows] = await rateLimitClient.query('games').limit(1)
            if (err) throw err
            return rows
        }
        await expect(fetchWithOuterThrow()).rejects.toMatchObject({
            code: 'IGDB_RATE_LIMITED',
            status: 429,
            data: { status: 429, retryAfter: 2.5 },
        })

        // Auth failure (403 on Twitch token endpoint)
        const authErrClient = useIgdb({
            clientId: 'cid',
            clientSecret: secretValue,
            kv: false,
            fetch: async () => new Response(secretValue, { status: 403 }),
        })
        const [authErr] = await authErrClient.query('games').limit(1)
        expect(igdbErrors.IGDB_AUTH_FAILED.is(authErr)).toBe(true)
        expect(authErr?.status).toBe(502)
        expect(authErr?.message).not.toContain(secretValue)
        expect(toResponse(authErr).status).toBe(502)

        // Upstream 500
        const upstreamErrClient = useIgdb({
            clientId: 'cid',
            accessToken: 'tok',
            fetch: async () => new Response('upstream secret leak', { status: 500 }),
        })
        const [upstreamErr] = await upstreamErrClient.query('games').limit(1)
        expect(igdbErrors.IGDB_UPSTREAM_ERROR.is(upstreamErr)).toBe(true)
        expect(upstreamErr?.status).toBe(502)
        expect(toResponse(upstreamErr).status).toBe(502)

        // Network error
        const networkErrClient = useIgdb({
            clientId: 'cid',
            accessToken: 'tok',
            fetch: async () => {
                throw new Error('ECONNREFUSED')
            },
        })
        const [netErr] = await networkErrClient.query('games').limit(1)
        expect(igdbErrors.IGDB_NETWORK_ERROR.is(netErr)).toBe(true)
        expect(netErr?.status).toBe(502)

        // Timeout
        vi.useFakeTimers()
        const timeoutClient = useIgdb({
            clientId: 'cid',
            accessToken: 'tok',
            timeout: 25,
            fetch: (_url, init) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
                }),
        })
        const pendingTimeout = timeoutClient.query('games').limit(1).execute()
        await vi.advanceTimersByTimeAsync(30)
        const [timeoutErr] = await pendingTimeout
        expect(igdbErrors.IGDB_TIMEOUT.is(timeoutErr)).toBe(true)
        expect(timeoutErr?.status).toBe(504)
        expect(toResponse(timeoutErr).status).toBe(504)

        // Pre-aborted signal
        const controller = new AbortController()
        controller.abort()
        const [abortedErr] = await timeoutClient.query('games').limit(1).execute({ signal: controller.signal })
        expect(igdbErrors.IGDB_ABORTED.is(abortedErr)).toBe(true)
        expect(abortedErr?.status).toBe(499)
    })

    it('still throws programming errors synchronously and rejects invalid options', () => {
        expect(() => useIgdb({ timeout: 0 })).toThrow(TypeError)
        expect(() => useIgdb({ accessToken: 'a', clientSecret: 'b' })).toThrow(TypeError)
        expect(() => useIgdb({ accessToken: 'a', tokenCache: createMemoryTokenCache() })).toThrow(TypeError)
        expect(() => useIgdb({ kv: 'cache', tokenCache: createMemoryTokenCache() })).toThrow(TypeError)
        // @ts-expect-error The dev option was removed in favor of emulator: 'fallback'.
        expect(() => useIgdb({ dev: true })).toThrow(/emulator: "fallback"/u)
        // @ts-expect-error emulator: 'auto' was removed; omit emulator for the default.
        expect(() => useIgdb({ emulator: 'auto' })).toThrow(TypeError)

        const igdb = useIgdb({ emulator: true })
        // @ts-expect-error Testing runtime guard for invalid endpoint
        expect(() => igdb.query('not_an_endpoint')).toThrow(TypeError)
        expect(() => igdb.query('games').limit(0)).toThrow(RangeError)
        expect(() => igdb.query('games').offset(-1)).toThrow(RangeError)
        // @ts-expect-error Testing runtime guard for non-searchable endpoint
        expect(() => igdb.query('covers').search('zelda')).toThrow(TypeError)
    })

    it('reports the answering source with mode() and agrees with execution', async () => {
        const liveRows = [{ id: 5 }]
        const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            if (url === tokenUrl) return tokenResponse()
            return Response.json(liveRows)
        })
        const cases: { readonly name: string; readonly options: ViteHubIgdbOptions; readonly mode: IgdbMode }[] = [
            { name: 'access token', options: { clientId: 'cid', accessToken: 'tok' }, mode: 'live' },
            { name: 'client secret', options: { clientId: 'cid', clientSecret: secretValue, kv: false }, mode: 'live' },
            { name: 'default without credentials', options: { env: {} }, mode: 'unconfigured' },
            { name: 'fallback without credentials', options: { emulator: 'fallback', env: {} }, mode: 'emulator' },
            {
                name: 'fallback with credentials',
                options: { emulator: 'fallback', clientId: 'cid', accessToken: 'tok' },
                mode: 'live',
            },
            {
                name: 'default with whitespace-only and multi-line values',
                options: { env: { clientId: '  ', clientSecret: 'secret\nvalue' } },
                mode: 'unconfigured',
            },
            {
                name: 'fallback with whitespace-only and multi-line values',
                options: { emulator: 'fallback', env: { clientId: '  ', clientSecret: 'secret\nvalue' } },
                mode: 'emulator',
            },
            { name: 'client ID without a credential', options: { clientId: 'cid' }, mode: 'unconfigured' },
            {
                name: 'emulator: true',
                options: { clientId: 'cid', accessToken: 'tok', emulator: true },
                mode: 'emulator',
            },
            { name: 'emulator instance', options: { emulator: createIgdbEmulator() }, mode: 'emulator' },
            { name: 'emulator options', options: { emulator: { mode: 'merge' } }, mode: 'emulator' },
            {
                name: 'env emulator flag',
                options: { env: { clientId: 'cid', accessToken: 'tok', emulator: true } },
                mode: 'emulator',
            },
            {
                name: 'env emulator flag off overrides fallback',
                options: { emulator: 'fallback', env: { emulator: false } },
                mode: 'unconfigured',
            },
        ]

        for (const { name, options, mode } of cases) {
            fetchMock.mockClear()
            const igdb = useIgdb({ ...options, fetch: fetchMock })
            expect(igdb.mode(), name).toBe(mode)
            expect(fetchMock, `${name}: mode() must not perform I/O`).not.toHaveBeenCalled()

            const [error, rows] = await igdb.query('games').limit(1)
            const fetched = fetchMock.mock.calls.length > 0
            let observed: IgdbMode | 'unexpected' = 'unexpected'
            if (igdbErrors.IGDB_CONFIG_MISSING.is(error) && !fetched) observed = 'unconfigured'
            else if (error === undefined && fetched && rows?.[0]?.id === liveRows[0]?.id) observed = 'live'
            else if (error === undefined && !fetched && rows?.length === 1) observed = 'emulator'
            expect(observed, name).toBe(mode)
        }
    })

    it('resolves mode() from useServerEnv() on every call', () => {
        let group: Record<string, unknown> = {}
        mockServerEnvState.resolver = () => ({ igdb: group })
        const igdb = useIgdb()

        expect(igdb.mode()).toBe('unconfigured')
        group = { clientId: 'cid', clientSecret: new SecretEnv(secretValue) }
        expect(igdb.mode()).toBe('live')
        group = { clientId: 'cid', clientSecret: new SecretEnv('  ') }
        expect(igdb.mode()).toBe('unconfigured')
    })

    it('applies a declared env emulator flag wherever it is set, below the emulator option', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 11 }]))
        mockServerEnvState.resolver = () => ({ igdb: { clientId: 'cid', accessToken: 'tok', emulator: true } })

        const flagged = useIgdb({ fetch: fetchMock })
        expect(flagged.mode()).toBe('emulator')
        const [flaggedError, flaggedRows] = await flagged.query('games').fields('slug').search('sf6').limit(1)
        expect(flaggedError).toBeUndefined()
        expect(flaggedRows?.[0]?.slug).toBe('street-fighter-6')
        expect(fetchMock).not.toHaveBeenCalled()

        // The emulator option in code takes precedence over the env flag.
        const forcedLive = useIgdb({ fetch: fetchMock, emulator: false })
        expect(forcedLive.mode()).toBe('live')
        expect(await forcedLive.query('games').limit(1)).toEqual([undefined, [{ id: 11 }]])

        mockServerEnvState.resolver = () => ({ igdb: { clientId: 'cid', accessToken: 'tok', emulator: false } })
        expect(useIgdb({ fetch: fetchMock }).mode()).toBe('live')
        expect(useIgdb({ fetch: fetchMock, emulator: true }).mode()).toBe('emulator')

        // Without the declaration, the server env group has no emulator field and credentials decide.
        mockServerEnvState.resolver = () => ({ igdb: { clientId: 'cid', accessToken: 'tok' } })
        expect(useIgdb({ fetch: fetchMock }).mode()).toBe('live')
    })

    it('throws from mode() and execution alike when env supplies both credential modes', async () => {
        const igdb = useIgdb({ env: { clientId: 'cid', accessToken: 'tok', clientSecret: secretValue } })
        expect(() => igdb.mode()).toThrow(TypeError)
        await expect(igdb.query('games').limit(1).execute()).rejects.toThrow(TypeError)
    })

    it('rethrows emulator onQuery non-IgdbError errors instead of swallowing programming bugs', async () => {
        const boom = new TypeError('unexpected bug')
        const igdb = useIgdb({
            emulator: {
                onQuery: () => {
                    throw boom
                },
            },
        })
        await expect(igdb.query('games').limit(1)).rejects.toBe(boom)

        const simulated429 = useIgdb({
            emulator: {
                onQuery: () => {
                    throw new IgdbError('HTTP_ERROR', 'request', { status: 429, retryAfter: 3 })
                },
            },
        })
        const [err] = await simulated429.query('games').limit(1)
        expect(igdbErrors.IGDB_RATE_LIMITED.is(err)).toBe(true)
        expect(err?.data).toEqual({ status: 429, retryAfter: 3 })
    })

    it('reuses OAuth tokens across queries when kv is false', async () => {
        let authCalls = 0
        const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            if (url === tokenUrl) {
                authCalls += 1
                return tokenResponse('reused-tok')
            }
            return Response.json([{ id: 1 }])
        })

        const igdb = useIgdb({ clientId: 'cid', clientSecret: secretValue, kv: false, fetch: fetchMock })
        expect(await igdb.query('games').limit(1)).toEqual([undefined, [{ id: 1 }]])
        expect(await igdb.query('games').limit(1)).toEqual([undefined, [{ id: 1 }]])
        expect(authCalls).toBe(1)
    })

    it('skips useServerEnv() when explicit credentials and emulator: false are supplied', async () => {
        const envSpy = vi.fn<() => Record<string, unknown>>(() => {
            throw new Error('useServerEnv should not be called')
        })
        mockServerEnvState.resolver = envSpy
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 10 }]))

        const igdb = useIgdb({ clientId: 'cid', accessToken: 'tok', emulator: false, fetch: fetchMock })
        expect(igdb.mode()).toBe('live')
        expect(await igdb.query('games').limit(1)).toEqual([undefined, [{ id: 10 }]])
        expect(envSpy).not.toHaveBeenCalled()
    })
})

function captureThrown(fn: () => unknown): unknown {
    try {
        fn()
    } catch (error) {
        return error
    }
    throw new Error('Expected the function to throw.')
}

function requiredMissingError(): Error {
    // Shape of ViteHub's error when another Server Env group lacks a required value.
    return Object.assign(
        new Error('[vitehub] Required Env value stripe.secretKey is missing. Set STRIPE_SECRET_KEY.'),
        {
            code: 'ENV_REQUIRED_MISSING',
        },
    )
}

describe('useIgdb() Server Env errors', () => {
    it('treats the real ENV_NOT_GENERATED diagnostic as an unconfigured Server Env', async () => {
        expect(captureThrown(() => useServerEnv())).toMatchObject({ code: 'ENV_NOT_GENERATED' })

        const igdb = useIgdb()
        expect(igdb.mode()).toBe('unconfigured')
        const [missingError, missingRows] = await igdb.query('games').limit(1)
        expect(missingRows).toBeUndefined()
        expect(igdbErrors.IGDB_CONFIG_MISSING.is(missingError)).toBe(true)
        expect(missingError?.data).toEqual({ envKey: 'igdb' })

        const fallback = useIgdb({ emulator: 'fallback' })
        expect(fallback.mode()).toBe('emulator')
        const [fallbackError, fallbackRows] = await fallback.query('games').fields('slug').search('sf6').limit(1)
        expect(fallbackError).toBeUndefined()
        expect(fallbackRows?.[0]?.slug).toBe('street-fighter-6')
    })

    it('rethrows ENV_REQUIRED_MISSING from execution and mode() instead of reporting IGDB_CONFIG_MISSING', async () => {
        const envError = requiredMissingError()
        mockServerEnvState.resolver = () => {
            throw envError
        }
        const fetchMock = vi.fn<typeof globalThis.fetch>()
        const igdb = useIgdb({ fetch: fetchMock })

        expect(captureThrown(() => igdb.mode())).toBe(envError)
        await expect(igdb.query('games').limit(1).execute()).rejects.toBe(envError)
        await expect(igdb.query('games').limit(1)).rejects.toBe(envError)
        await expect(igdb.query('games').limit(1).cache({ maxAge: 60, name: 'test-env-error' })).rejects.toBe(envError)
        expect(mockCacheState.definitions).toHaveLength(0)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it('does not switch emulator: "fallback" to the emulator on ENV_REQUIRED_MISSING', async () => {
        const envError = requiredMissingError()
        mockServerEnvState.resolver = () => {
            throw envError
        }
        const fallback = useIgdb({ emulator: 'fallback' })

        expect(captureThrown(() => fallback.mode())).toBe(envError)
        await expect(fallback.query('games').fields('slug').search('sf6').limit(1).execute()).rejects.toBe(envError)
    })

    it('rethrows Server Env errors without an ENV_NOT_GENERATED code, even when the message mentions it', async () => {
        const providerError = new Error('vault provider is unavailable')
        const lookalike = new Error('ENV_NOT_GENERATED')
        for (const thrown of [providerError, lookalike]) {
            mockServerEnvState.resolver = () => {
                throw thrown
            }
            expect(captureThrown(() => useIgdb().mode())).toBe(thrown)
            await expect(useIgdb({ emulator: 'fallback' }).query('games').limit(1)).rejects.toBe(thrown)
        }
    })

    it('leaves paths that do not read useServerEnv() unaffected', async () => {
        const envSpy = vi.fn<() => Record<string, unknown>>(() => {
            throw requiredMissingError()
        })
        mockServerEnvState.resolver = envSpy
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 12 }]))

        // Explicit credentials with emulator: false skip Server Env entirely.
        const explicit = useIgdb({ clientId: 'cid', accessToken: 'tok', emulator: false, fetch: fetchMock })
        expect(explicit.mode()).toBe('live')
        expect(await explicit.query('games').limit(1)).toEqual([undefined, [{ id: 12 }]])

        // The env option as a selector function or an object replaces useServerEnv().
        const selected = useIgdb({ env: () => ({ clientId: 'cid', accessToken: 'tok' }), fetch: fetchMock })
        expect(selected.mode()).toBe('live')
        expect(await selected.query('games').limit(1)).toEqual([undefined, [{ id: 12 }]])
        const [objectError] = await useIgdb({ env: {} }).query('games').limit(1)
        expect(igdbErrors.IGDB_CONFIG_MISSING.is(objectError)).toBe(true)
        expect(useIgdb({ env: {}, emulator: 'fallback' }).mode()).toBe('emulator')

        // An emulator installed by @liry24/igdb/testing still wins over the default Server Env lookup.
        setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 3, name: 'Injected' }] } })
        const injected = useIgdb({ fetch: fetchMock })
        expect(injected.mode()).toBe('emulator')
        expect(await injected.query('games').fields('name').limit(1)).toEqual([
            undefined,
            [{ id: 3, name: 'Injected' }],
        ])

        expect(envSpy).not.toHaveBeenCalled()
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })
})

function useIgdb(options?: ViteHubIgdbOptions) {
    // Eager validation via useIgdbMode / useIgdbQuery contract:
    // Note: useIgdbMode() validates options synchronously without touching useServerEnv() unless mode is called.
    if (options !== undefined) {
        // Trigger option validation eagerly in tests that assert useIgdb(badOptions) throws synchronously.
        useIgdbQuery('games', options)
    }
    return {
        query: <E extends Parameters<typeof useIgdbQuery>[0]>(endpoint: E) => useIgdbQuery(endpoint, options),
        multiquery: <Entries extends Record<string, import('../src/index.js').MultiQueryEntry>>(
            cb: (q: import('../src/vitehub.js').ViteHubMultiqueryBuilder) => Entries,
        ) => useIgdbMultiquery(cb, options),
        mode: () => useIgdbMode(options),
    }
}

function liveClient(fetchMock: typeof globalThis.fetch): ReturnType<typeof useIgdb> {
    return useIgdb({ clientId: 'cid', accessToken: 'tok', fetch: fetchMock })
}

describe('ViteHubIgdbQuery.cache()', () => {
    it('caches live results under the endpoint and a SHA-256 of the query body', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 1, name: 'Cached' }]))
        const query = liveClient(fetchMock)
            .query('games')
            .fields('name')
            .limit(1)
            .cache({ maxAge: 60, name: 'test-key' })

        expect(query.build()).toBe(liveClient(fetchMock).query('games').fields('name').limit(1).build())
        const first = await query
        const second = await query
        expect(first).toEqual([undefined, [{ id: 1, name: 'Cached' }]])
        expect(second).toEqual(first)
        expect(fetchMock).toHaveBeenCalledTimes(1)

        const hash = createHash('sha256').update(query.build()).digest('hex')
        expect(mockCacheState.calls.map((call) => call.key)).toEqual([
            `test-key:games:${hash}`,
            `test-key:games:${hash}`,
        ])
        expect(mockCacheState.definitions).toHaveLength(1)
        expect(mockCacheState.definitions[0]).toMatchObject({ name: 'test-key', maxAge: 60 })
        expect(mockCacheState.definitions[0]).not.toHaveProperty('tags')
        expect(mockCacheState.definitions[0]).not.toHaveProperty('staleIfError')
    })

    it('keeps cache options through derived queries and removes them with cache(false)', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 1 }]))
        const derived = liveClient(fetchMock)
            .query('games')
            .cache({ maxAge: 60, name: 'test-derive' })
            .fields('name')
            .where((game) => eq(game.id, 1))
            .limit(1)

        await derived
        await derived
        expect(fetchMock).toHaveBeenCalledTimes(1)

        const uncached = derived.cache(false)
        expect(uncached.build()).toBe(derived.build())
        await uncached
        await uncached
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('bypasses the cache for emulator and unconfigured executions', async () => {
        const [emulatorError, emulatorRows] = await useIgdb({ emulator: true })
            .query('games')
            .fields('slug')
            .search('sf6')
            .limit(1)
            .cache({ maxAge: 60, name: 'test-bypass' })
        expect(emulatorError).toBeUndefined()
        expect(emulatorRows?.[0]?.slug).toBe('street-fighter-6')

        const [missingError] = await useIgdb({ env: {} })
            .query('games')
            .limit(1)
            .cache({ maxAge: 60, name: 'test-bypass' })
        expect(igdbErrors.IGDB_CONFIG_MISSING.is(missingError)).toBe(true)

        expect(mockCacheState.definitions).toHaveLength(0)
        expect(mockCacheState.calls).toHaveLength(0)
    })

    it('serves stored rows on IGDB errors within staleIfError and returns the error otherwise', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(1_000_000)
        let failing = false
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () =>
            failing ? new Response(secretValue, { status: 500 }) : Response.json([{ id: 7 }]),
        )
        const igdb = liveClient(fetchMock)
        const tolerant = igdb.query('games').limit(1).cache({ maxAge: 60, staleIfError: 600, name: 'test-stale' })
        const strict = igdb.query('games').limit(1).cache({ maxAge: 60, name: 'test-strict' })

        expect(await tolerant).toEqual([undefined, [{ id: 7 }]])
        expect(await strict).toEqual([undefined, [{ id: 7 }]])

        failing = true
        vi.setSystemTime(1_000_000 + 120_000)
        expect(await tolerant).toEqual([undefined, [{ id: 7 }]])
        const [strictError, strictRows] = await strict
        expect(igdbErrors.IGDB_UPSTREAM_ERROR.is(strictError)).toBe(true)
        expect(strictRows).toBeUndefined()
        expect(fetchMock).toHaveBeenCalledTimes(4)
        expect(mockCacheState.definitions.find((definition) => definition.name === 'test-stale')).toMatchObject({
            staleIfError: 600,
        })
    })

    it('passes tags through and calls a tag function with the endpoint and query body', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 1 }]))
        const igdb = liveClient(fetchMock)
        const tagFn = vi.fn<(context: IgdbCacheTagContext) => string[]>((context) => [`igdb:${context.endpoint}`])

        const tagged = igdb.query('games').limit(1).cache({ maxAge: 60, name: 'test-tags', tags: tagFn })
        await tagged
        expect(tagFn).toHaveBeenCalledWith({ endpoint: 'games', mode: 'query', query: tagged.build() })
        expect(mockCacheState.calls.at(-1)?.tags).toEqual(['igdb:games'])

        await igdb
            .query('platforms')
            .limit(1)
            .cache({ maxAge: 60, name: 'test-tags-static', tags: ['igdb'] })
        expect(mockCacheState.calls.at(-1)?.tags).toEqual(['igdb'])
    })

    it('shares one in-flight request across callers and keeps it running when a caller aborts', async () => {
        let release: ((response: Response) => void) | undefined
        const fetchSignals: AbortSignal[] = []
        const fetchMock = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
            if (init?.signal) fetchSignals.push(init.signal)
            return new Promise<Response>((resolve) => {
                release = resolve
            })
        })
        const igdb = liveClient(fetchMock)
        const options = { maxAge: 60, name: 'test-abort' }
        const controller = new AbortController()

        const aborting = igdb.query('games').limit(1).cache(options).execute({ signal: controller.signal })
        const waiting = igdb
            .query('games')
            .limit(1)
            .cache({ ...options })
            .execute()
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

        controller.abort()
        const [abortError, abortRows] = await aborting
        expect(igdbErrors.IGDB_ABORTED.is(abortError)).toBe(true)
        expect(abortRows).toBeUndefined()
        expect(fetchSignals[0]?.aborted).toBe(false)

        release?.(Response.json([{ id: 3 }]))
        expect(await waiting).toEqual([undefined, [{ id: 3 }]])
        expect(await igdb.query('games').limit(1).cache(options)).toEqual([undefined, [{ id: 3 }]])
        expect(fetchMock).toHaveBeenCalledTimes(1)
        // Equal options reuse one cached function, so in-flight requests are shared across query instances.
        expect(mockCacheState.definitions).toHaveLength(1)
    })

    it('treats empty tags arrays as untagged and shares the runner', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 2 }]))
        const igdb = liveClient(fetchMock)

        await igdb.query('games').limit(1).cache({ maxAge: 60, name: 'test-empty-tags', tags: [] })
        await igdb.query('platforms').limit(1).cache({ maxAge: 60, name: 'test-empty-tags' })

        expect(mockCacheState.definitions).toHaveLength(1)
        expect(mockCacheState.definitions[0]).not.toHaveProperty('tags')
    })

    it('validates cache options synchronously', () => {
        const query = useIgdb({ emulator: true }).query('games')
        expect(() => query.cache({ maxAge: 0 })).toThrow(TypeError)
        expect(() => query.cache({ maxAge: Number.NaN })).toThrow(TypeError)
        expect(() => query.cache({ maxAge: 60, staleIfError: -1 })).toThrow(TypeError)
        expect(() => query.cache({ maxAge: 60, staleMaxAge: -2 })).toThrow(TypeError)
        expect(() => query.cache({ maxAge: 60, tags: [''] })).toThrow(TypeError)
        expect(() => query.cache({ maxAge: 60, name: ' ' })).toThrow(TypeError)
        // @ts-expect-error maxAge is required.
        expect(() => query.cache({})).toThrow(TypeError)
        // @ts-expect-error swr must be a boolean.
        expect(() => query.cache({ maxAge: 60, swr: 'yes' })).toThrow(TypeError)
        expect(() => query.cache({ maxAge: 60, staleMaxAge: -1, staleIfError: 0, swr: false })).not.toThrow()
    })
})

describe('ViteHub multiquery, validation, and igdbEnv edge cases', () => {
    it('supports q.from(ViteHubIgdbQuery) and never re-invokes the multiquery callback on execute()', async () => {
        let calls = 0
        const igdb = useIgdb({ emulator: true })
        const base = igdb.query('games').fields('id', 'name').limit(2)
        const mq = igdb.multiquery((q) => {
            calls += 1
            return {
                total: q('games').count(),
                items: q.from(base),
            }
        })
        expect(calls).toBe(1)
        const [err1, res1] = await mq.execute()
        const [err2, res2] = await mq.execute()
        expect(calls).toBe(1)
        expect(err1).toBeUndefined()
        expect(err2).toBeUndefined()
        expect(res1?.total).toBe(15)
        expect(res1?.items).toHaveLength(2)
        expect(res2).toEqual(res1)
    })

    it('validates baseURL, retry, and rateLimit eagerly in useIgdb() and enables emulator env when sources.emulator is passed', () => {
        expect(() => useIgdb({ baseURL: 'http://evil.example.com' })).toThrow(TypeError)
        expect(() => useIgdb({ retry: -1 })).toThrow(TypeError)
        // @ts-expect-error plain object rateLimit was replaced by createRateLimiter()
        expect(() => useIgdbMode({ rateLimit: { maxPerSecond: 0 } })).toThrow(TypeError)

        const envMap = igdbEnv({ sources: { emulator: 'CUSTOM_IGDB_EMULATOR' } })
        expect(envMap.emulator).toBeDefined()
    })
})
