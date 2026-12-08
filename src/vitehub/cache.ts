import type { Endpoint } from '../index.js'
import { isRecord, setBounded } from './shared.js'
import type { IgdbCacheOptions, IgdbCacheTagContext } from './types.js'

const MAX_CACHED_RUNNERS = 64
const DEFAULT_CACHE_NAME = 'igdb'

type CacheTags = NonNullable<IgdbCacheOptions['tags']>

/** @internal Validated `.cache()` options plus the key that identifies equivalent options. */
export interface NormalizedCacheOptions {
    readonly id: string
    readonly name: string
    readonly maxAge: number
    readonly staleMaxAge: number | undefined
    readonly swr: boolean | undefined
    readonly staleIfError: number | undefined
    readonly tags: CacheTags | undefined
}

type RunValue = () => Promise<unknown>
type CachedRunner = (key: string, run: RunValue, context: IgdbCacheTagContext) => Promise<unknown>
type DefineCachedFunction = (
    fn: (key: string, run: RunValue, context: IgdbCacheTagContext) => Promise<unknown>,
    options: Record<string, unknown>,
) => CachedRunner

const textEncoder: TextEncoder = /* @__PURE__ */ new TextEncoder()
const cachedRunners: Map<string, CachedRunner> = /* @__PURE__ */ new Map()
const tagFunctionIds: WeakMap<object, number> = /* @__PURE__ */ new WeakMap()
const runCachedCallback = (_key: string, run: RunValue): Promise<unknown> => run()
const identityCacheKey = (key: string): string => key
let nextTagFunctionId = 0
let cacheModule: Promise<DefineCachedFunction> | undefined

function validateSeconds(name: string, value: unknown, allowZero = false): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
        const range = allowZero ? 'a non-negative' : 'a positive'
        throw new TypeError(`cache ${name} must be ${range} finite number of seconds.`)
    }
    return value
}

function validateTags(tags: CacheTags | undefined): CacheTags | undefined {
    if (tags === undefined || typeof tags === 'function') return tags
    if (!Array.isArray(tags) || !tags.every((tag: unknown) => typeof tag === 'string' && tag !== '')) {
        throw new TypeError('cache tags must be an array of non-empty strings or a function returning one.')
    }
    return tags.length === 0 ? undefined : Object.freeze([...tags])
}

function tagsId(tags: CacheTags | undefined): unknown {
    if (typeof tags !== 'function') return tags ?? null
    let id = tagFunctionIds.get(tags)
    if (id === undefined) {
        id = nextTagFunctionId++
        tagFunctionIds.set(tags, id)
    }
    return { fn: id }
}

/** @internal Validate `.cache()` options synchronously. */
export function normalizeCacheOptions(options: IgdbCacheOptions): NormalizedCacheOptions {
    if (!isRecord(options)) {
        throw new TypeError('cache() expects an options object with maxAge, or false.')
    }
    const maxAge = validateSeconds('maxAge', options.maxAge)
    const staleIfError =
        options.staleIfError === undefined ? undefined : validateSeconds('staleIfError', options.staleIfError, true)
    const staleMaxAge =
        options.staleMaxAge === undefined || options.staleMaxAge === -1
            ? options.staleMaxAge
            : validateSeconds('staleMaxAge (or -1)', options.staleMaxAge, true)
    if (options.swr !== undefined && typeof options.swr !== 'boolean') {
        throw new TypeError('cache swr must be a boolean.')
    }
    const name = options.name ?? DEFAULT_CACHE_NAME
    if (typeof name !== 'string' || !name.trim()) {
        throw new TypeError('cache name must be a non-empty string.')
    }
    const tags = validateTags(options.tags)
    const id = JSON.stringify([
        name,
        maxAge,
        staleMaxAge ?? null,
        options.swr ?? null,
        staleIfError ?? null,
        tagsId(tags),
    ])
    return { id, name, maxAge, staleMaxAge, swr: options.swr, staleIfError, tags }
}

function loadDefineCachedFunction(): Promise<DefineCachedFunction> {
    cacheModule ??= import('vite-hub/cache').then(
        (mod: unknown) => {
            const define = isRecord(mod) ? Reflect.get(mod, 'defineCachedFunction') : undefined
            if (typeof define !== 'function') {
                cacheModule = undefined
                throw new TypeError('vite-hub/cache does not export defineCachedFunction().')
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Structural view of vite-hub/cache so published types never reference Nitro.
            return define as DefineCachedFunction
        },
        (cause: unknown) => {
            cacheModule = undefined
            throw new Error(
                'query.cache() requires vite-hub/cache, which runs in a Nitro server (vite-hub with nitro installed).',
                { cause },
            )
        },
    )
    return cacheModule
}

async function getCachedRunner(options: NormalizedCacheOptions): Promise<CachedRunner> {
    const existing = cachedRunners.get(options.id)
    if (existing) return existing

    const defineCachedFunction = await loadDefineCachedFunction()
    const raced = cachedRunners.get(options.id)
    if (raced) return raced

    const { tags } = options
    const runnerOptions: Record<string, unknown> = {
        name: options.name,
        maxAge: options.maxAge,
        getKey: identityCacheKey,
    }
    if (options.staleMaxAge !== undefined) runnerOptions.staleMaxAge = options.staleMaxAge
    if (options.swr !== undefined) runnerOptions.swr = options.swr
    if (options.staleIfError !== undefined) runnerOptions.staleIfError = options.staleIfError
    if (tags !== undefined) {
        runnerOptions.tags =
            typeof tags === 'function'
                ? (_key: string, _run: RunValue, context: IgdbCacheTagContext) => tags(context)
                : tags
    }
    const runner = defineCachedFunction(runCachedCallback, runnerOptions)
    return setBounded(cachedRunners, options.id, runner, MAX_CACHED_RUNNERS)
}

async function sha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(text))
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * @internal Run `run` through a shared `vite-hub/cache` cached function keyed by `endpoint` and the query body.
 * `run` must throw to report failures so `staleIfError` can serve the stored rows.
 */
export async function runCached<T>(
    options: NormalizedCacheOptions,
    endpoint: Endpoint | 'multiquery',
    mode: 'query' | 'count' | 'multiquery',
    query: string,
    run: () => Promise<T>,
    keyPrefix: string = endpoint,
): Promise<T> {
    const existing = cachedRunners.get(options.id)
    const [runner, hash] = existing
        ? [existing, await sha256Hex(query)]
        : await Promise.all([getCachedRunner(options), sha256Hex(query)])
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Cached runner preserves the return type of `run`.
    return (await runner(`${keyPrefix}:${hash}`, run, { endpoint, mode, query })) as T
}
