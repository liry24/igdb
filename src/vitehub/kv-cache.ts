import { createMemoryTokenCache, type IgdbToken, type IgdbTokenCache } from '../index.js'
import { isKvLike, isRecord, isTokenCache, isValidHeaderString, setBounded } from './shared.js'
import type { KvTokenCacheOptions, ViteHubKvLike } from './types.js'

const MAX_SHARED_L1_STORES = 64
const DEFAULT_MIN_TTL_SECONDS = 60

const namedL1Caches: Map<string, IgdbTokenCache> = /* @__PURE__ */ new Map()
const customHandleL1Caches: WeakMap<ViteHubKvLike, Map<string, IgdbTokenCache>> = /* @__PURE__ */ new WeakMap()

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof Reflect.get(value, 'then') === 'function'
    )
}

function isValidToken(value: unknown): value is IgdbToken {
    if (!isRecord(value)) return false
    const accessToken: unknown = Reflect.get(value, 'accessToken')
    const expiresAt: unknown = Reflect.get(value, 'expiresAt')
    return (
        isValidHeaderString(accessToken) &&
        typeof expiresAt === 'number' &&
        Number.isFinite(expiresAt) &&
        expiresAt > Date.now()
    )
}

function getOrCreateBoundedCache(map: Map<string, IgdbTokenCache>, key: string): IgdbTokenCache {
    return map.get(key) ?? setBounded(map, key, createMemoryTokenCache(), MAX_SHARED_L1_STORES)
}

function resolveL1Cache(
    memoryOption: boolean | IgdbTokenCache | undefined,
    kvOption: ViteHubKvLike | string | undefined,
    prefix: string,
): IgdbTokenCache | undefined {
    if (memoryOption === false) return undefined
    if (memoryOption !== undefined && memoryOption !== true) {
        if (!isTokenCache(memoryOption)) {
            throw new TypeError('memory must be a boolean or an IgdbTokenCache.')
        }
        return memoryOption
    }
    if (isKvLike(kvOption)) {
        let perHandle = customHandleL1Caches.get(kvOption)
        if (!perHandle) {
            perHandle = new Map()
            customHandleL1Caches.set(kvOption, perHandle)
        }
        return getOrCreateBoundedCache(perHandle, prefix)
    }
    const storeKey = typeof kvOption === 'string' ? `store:${kvOption}` : 'default'
    return getOrCreateBoundedCache(namedL1Caches, `${storeKey}\0${prefix}`)
}

function validatePrefix(prefix: string | undefined): string {
    if (prefix === undefined) return ''
    if (typeof prefix !== 'string' || /[\r\n]/.test(prefix)) {
        throw new TypeError('prefix must be a string without line breaks.')
    }
    return prefix
}

function validateMinTtlSeconds(value: number | undefined): number {
    if (value === undefined) return DEFAULT_MIN_TTL_SECONDS
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new TypeError('minTtlSeconds must be a positive finite number.')
    }
    return value
}

/**
 * Create a two-tier `IgdbTokenCache` backed by an L1 in-memory cache and L2 `vite-hub/kv`.
 * Enforces Cloudflare Workers KV's 60s minimum TTL floor and fails open on KV errors by default.
 */
export function createKvTokenCache(options: KvTokenCacheOptions = {}): IgdbTokenCache {
    const prefix = validatePrefix(options.prefix)
    const minTtlSeconds = validateMinTtlSeconds(options.minTtlSeconds)
    const failOpen = options.failOpen ?? true
    const onError = options.onError

    const kvOption = options.kv
    if (kvOption !== undefined && typeof kvOption !== 'string' && !isKvLike(kvOption)) {
        throw new TypeError('kv must be a store name string or a vite-hub/kv storage instance.')
    }
    if (typeof kvOption === 'string' && !kvOption.trim()) {
        throw new TypeError('kv store name must be a non-empty string.')
    }

    const l1 = resolveL1Cache(options.memory, kvOption, prefix)
    let resolvedStore: ViteHubKvLike | undefined = isKvLike(kvOption) ? kvOption : undefined

    async function getStore(): Promise<ViteHubKvLike> {
        if (resolvedStore) return resolvedStore
        const mod = await import('vite-hub/kv')
        if (resolvedStore) return resolvedStore
        const handle: ViteHubKvLike = typeof kvOption === 'string' ? mod.kv.store(kvOption) : mod.kv
        resolvedStore = handle
        return handle
    }

    function handleKvError(error: unknown, operation: 'get' | 'set' | 'delete'): void {
        onError?.(error, operation)
        if (!failOpen) {
            throw error instanceof Error ? error : new Error(`KV ${operation} failed.`, { cause: error })
        }
    }

    async function getFromKv(fullKey: string): Promise<IgdbToken | undefined> {
        let raw: unknown
        try {
            const store = await getStore()
            const [error, value] = await store.get(fullKey)
            if (error !== undefined && error !== null) {
                handleKvError(error, 'get')
                return undefined
            }
            raw = value
        } catch (error) {
            handleKvError(error, 'get')
            return undefined
        }

        if (!isValidToken(raw)) return undefined
        const token: IgdbToken = { accessToken: raw.accessToken, expiresAt: raw.expiresAt }
        if (l1) await l1.set(fullKey, token)
        return token
    }

    return {
        get(key: string): IgdbToken | undefined | Promise<IgdbToken | undefined> {
            const fullKey = `${prefix}${key}`
            if (l1) {
                const rawL1 = l1.get(fullKey)
                if (isPromiseLike(rawL1)) {
                    return Promise.resolve(rawL1).then((l1Hit) =>
                        isValidToken(l1Hit)
                            ? { accessToken: l1Hit.accessToken, expiresAt: l1Hit.expiresAt }
                            : getFromKv(fullKey),
                    )
                }
                if (isValidToken(rawL1)) {
                    return { accessToken: rawL1.accessToken, expiresAt: rawL1.expiresAt }
                }
            }
            return getFromKv(fullKey)
        },

        async set(key: string, token: IgdbToken): Promise<void> {
            const fullKey = `${prefix}${key}`
            if (l1) await l1.set(fullKey, token)

            const remainingSeconds = Math.floor((token.expiresAt - Date.now()) / 1000)
            if (remainingSeconds <= 0) return

            const ttl = Math.max(minTtlSeconds, remainingSeconds)
            try {
                const store = await getStore()
                const [error] = await store.set(
                    fullKey,
                    { accessToken: token.accessToken, expiresAt: token.expiresAt },
                    { ttl },
                )
                if (error !== undefined && error !== null) {
                    handleKvError(error, 'set')
                }
            } catch (error) {
                handleKvError(error, 'set')
            }
        },

        async delete(key: string): Promise<void> {
            const fullKey = `${prefix}${key}`
            if (l1) await l1.delete(fullKey)

            try {
                const store = await getStore()
                const [error] = await store.delete(fullKey)
                if (error !== undefined && error !== null) {
                    handleKvError(error, 'delete')
                }
            } catch (error) {
                handleKvError(error, 'delete')
            }
        },
    }
}
