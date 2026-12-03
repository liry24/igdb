import { createMemoryTokenCache, type IgdbToken, type IgdbTokenCache } from '../index.js'
import type { KvTokenCacheOptions, ViteHubKvLike } from './types.js'

const MAX_SHARED_L1_STORES = 64
const DEFAULT_MIN_TTL_SECONDS = 60

const namedL1Caches: Map<string, IgdbTokenCache> = /* @__PURE__ */ new Map()
const customHandleL1Caches: WeakMap<ViteHubKvLike, Map<string, IgdbTokenCache>> = /* @__PURE__ */ new WeakMap()

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTokenCache(value: unknown): value is IgdbTokenCache {
    return (
        isRecord(value) &&
        typeof Reflect.get(value, 'get') === 'function' &&
        typeof Reflect.get(value, 'set') === 'function' &&
        typeof Reflect.get(value, 'delete') === 'function'
    )
}

function isKvLike(value: unknown): value is ViteHubKvLike {
    return (
        isRecord(value) &&
        typeof Reflect.get(value, 'get') === 'function' &&
        typeof Reflect.get(value, 'set') === 'function' &&
        typeof Reflect.get(value, 'delete') === 'function'
    )
}

function isValidToken(value: unknown): value is IgdbToken {
    if (!isRecord(value)) return false
    const accessToken: unknown = Reflect.get(value, 'accessToken')
    const expiresAt: unknown = Reflect.get(value, 'expiresAt')
    return (
        typeof accessToken === 'string' &&
        accessToken.trim().length > 0 &&
        !/[\r\n]/.test(accessToken) &&
        typeof expiresAt === 'number' &&
        Number.isFinite(expiresAt) &&
        expiresAt > Date.now()
    )
}

function getOrCreateBoundedCache(map: Map<string, IgdbTokenCache>, key: string): IgdbTokenCache {
    const existing = map.get(key)
    if (existing) return existing
    if (map.size >= MAX_SHARED_L1_STORES) {
        const oldestKey = map.keys().next().value
        if (oldestKey !== undefined) map.delete(oldestKey)
    }
    const created = createMemoryTokenCache()
    map.set(key, created)
    return created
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

    return {
        async get(key: string): Promise<IgdbToken | undefined> {
            const fullKey = `${prefix}${key}`
            const l1Hit = l1 ? await l1.get(fullKey) : undefined
            if (isValidToken(l1Hit)) {
                return { accessToken: l1Hit.accessToken, expiresAt: l1Hit.expiresAt }
            }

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
