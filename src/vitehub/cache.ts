import type { Endpoint } from '../index.js'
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

type RunRows = () => Promise<unknown[]>
type CachedRunner = (key: string, run: RunRows, context: IgdbCacheTagContext) => Promise<unknown[]>
type DefineCachedFunction = (
    fn: (key: string, run: RunRows, context: IgdbCacheTagContext) => Promise<unknown[]>,
    options: Record<string, unknown>,
) => CachedRunner

const cachedRunners: Map<string, CachedRunner> = /* @__PURE__ */ new Map()
const tagFunctionIds: WeakMap<object, number> = /* @__PURE__ */ new WeakMap()
let nextTagFunctionId = 0
let cacheModule: Promise<DefineCachedFunction> | undefined

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateSeconds(name: string, value: unknown, { allowZero }: { readonly allowZero: boolean }): number {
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
    return Object.freeze([...tags])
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
    const maxAge = validateSeconds('maxAge', options.maxAge, { allowZero: false })
    const staleIfError =
        options.staleIfError === undefined
            ? undefined
            : validateSeconds('staleIfError', options.staleIfError, { allowZero: true })
    let staleMaxAge: number | undefined
    if (options.staleMaxAge !== undefined) {
        staleMaxAge =
            options.staleMaxAge === -1
                ? -1
                : validateSeconds('staleMaxAge (or -1)', options.staleMaxAge, { allowZero: true })
    }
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
    const runner = defineCachedFunction((_key, run) => run(), {
        name: options.name,
        maxAge: options.maxAge,
        getKey: (key: string): string => key,
        ...(options.staleMaxAge === undefined ? {} : { staleMaxAge: options.staleMaxAge }),
        ...(options.swr === undefined ? {} : { swr: options.swr }),
        ...(options.staleIfError === undefined ? {} : { staleIfError: options.staleIfError }),
        ...(tags === undefined
            ? {}
            : {
                  tags:
                      typeof tags === 'function'
                          ? (_key: string, _run: RunRows, context: IgdbCacheTagContext) => tags(context)
                          : tags,
              }),
    })

    if (cachedRunners.size >= MAX_CACHED_RUNNERS) {
        const oldest = cachedRunners.keys().next().value
        if (oldest !== undefined) cachedRunners.delete(oldest)
    }
    cachedRunners.set(options.id, runner)
    return runner
}

async function sha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * @internal Run `run` through a shared `vite-hub/cache` cached function keyed by `endpoint` and the query body.
 * `run` must throw to report failures so `staleIfError` can serve the stored rows.
 */
export async function runCached(
    options: NormalizedCacheOptions,
    endpoint: Endpoint,
    query: string,
    run: RunRows,
): Promise<unknown[]> {
    const [runner, hash] = await Promise.all([getCachedRunner(options), sha256Hex(query)])
    return runner(`${endpoint}:${hash}`, run, { endpoint, query })
}
