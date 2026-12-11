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

function isLiveExpiry(expiresAt: unknown): boolean {
    return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > Date.now()
}

function isValidToken(value: unknown): value is IgdbToken {
    return (
        isRecord(value) &&
        isValidHeaderString(Reflect.get(value, 'accessToken')) &&
        isLiveExpiry(Reflect.get(value, 'expiresAt'))
    )
}

function getOrCreateBoundedCache(map: Map<string, IgdbTokenCache>, key: string): IgdbTokenCache {
    return map.get(key) ?? setBounded(map, key, createMemoryTokenCache(), MAX_SHARED_L1_STORES)
}

function resolveSharedL1Cache(
    kvHandle: ViteHubKvLike | undefined,
    kvName: string | undefined,
    prefix: string,
): IgdbTokenCache {
    if (kvHandle !== undefined) {
        let perHandle = customHandleL1Caches.get(kvHandle)
        if (!perHandle) {
            perHandle = new Map()
            customHandleL1Caches.set(kvHandle, perHandle)
        }
        return getOrCreateBoundedCache(perHandle, prefix)
    }
    const storeKey = kvName !== undefined ? `store:${kvName}` : 'default'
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
    if (!Number.isFinite(value) || value <= 0) {
        throw new TypeError('minTtlSeconds must be a positive finite number.')
    }
    return value
}

/**
 * Create a two-tier `IgdbTokenCache` backed by an L1 in-memory cache and L2 `vite-hub/kv`.
 * Enforces Cloudflare Workers KV's 60s minimum TTL floor and fails open on KV errors by default.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createKvTokenCache(options: KvTokenCacheOptions = {}): IgdbTokenCache {
    const prefix = validatePrefix(options.prefix)
    const minTtlSeconds = validateMinTtlSeconds(options.minTtlSeconds)
    const failOpen = options.failOpen ?? true
    const onError = options.onError

    const kvOption = options.kv
    const kvHandle = isKvLike(kvOption) ? kvOption : undefined
    if (kvOption !== undefined && typeof kvOption !== 'string' && kvHandle === undefined) {
        throw new TypeError('kv must be a store name string or a vite-hub/kv storage instance.')
    }
    if (typeof kvOption === 'string' && !kvOption.trim()) {
        throw new TypeError('kv store name must be a non-empty string.')
    }

    const memoryOption = options.memory
    let resolvedL1: IgdbTokenCache | undefined
    if (memoryOption !== undefined && typeof memoryOption !== 'boolean') {
        if (!isTokenCache(memoryOption)) {
            throw new TypeError('memory must be a boolean or an IgdbTokenCache.')
        }
        resolvedL1 = memoryOption
    }
    const kvName = typeof kvOption === 'string' ? kvOption : undefined

    function getL1(): IgdbTokenCache | undefined {
        if (memoryOption === false) return undefined
        resolvedL1 ??= resolveSharedL1Cache(kvHandle, kvName, prefix)
        return resolvedL1
    }

    let resolvedStore: ViteHubKvLike | undefined = kvHandle
    // Operations that start together share one opening; the next operation after a failed opening tries again.
    let opening: Promise<ViteHubKvLike> | undefined

    function getStore(): ViteHubKvLike | Promise<ViteHubKvLike> {
        if (resolvedStore) return resolvedStore
        opening ??= import('vite-hub/kv')
            .then((mod) => {
                resolvedStore = typeof kvOption === 'string' ? mod.kv.store(kvOption) : mod.kv
                return resolvedStore
            })
            .finally(() => {
                opening = undefined
            })
        return opening
    }

    function handleKvError(error: unknown, operation: 'get' | 'set' | 'delete'): void {
        onError?.(error, operation)
        if (!failOpen) {
            throw error instanceof Error ? error : new Error(`KV ${operation} failed.`, { cause: error })
        }
    }

    async function runKvOp<T>(
        operation: 'get' | 'set' | 'delete',
        fn: (store: ViteHubKvLike) => Promise<readonly [unknown, T?]>,
    ): Promise<T | undefined> {
        // A failure is reported once: one the store throws, or one it answers with.
        let answer: readonly [unknown, T?]
        try {
            answer = await fn(await getStore())
        } catch (error) {
            handleKvError(error, operation)
            return undefined
        }
        const [error, value] = answer
        if (error !== undefined && error !== null) {
            handleKvError(error, operation)
            return undefined
        }
        return value
    }

    async function getFromKv(fullKey: string): Promise<IgdbToken | undefined> {
        const raw = await runKvOp('get', (store) => store.get(fullKey))
        if (!isValidToken(raw)) return undefined
        const token: IgdbToken = { accessToken: raw.accessToken, expiresAt: raw.expiresAt }
        const l1 = getL1()
        if (l1) await l1.set(fullKey, token)
        return token
    }

    return {
        get(key: string): IgdbToken | undefined | Promise<IgdbToken | undefined> {
            const fullKey = `${prefix}${key}`
            const l1 = getL1()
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
            const l1 = getL1()
            if (l1) await l1.set(fullKey, token)

            const remainingSeconds = Math.floor((token.expiresAt - Date.now()) / 1000)
            if (remainingSeconds <= 0) return

            const ttl: `${number}s` = `${Math.max(minTtlSeconds, remainingSeconds)}s`
            await runKvOp('set', (store) =>
                store.set(fullKey, { accessToken: token.accessToken, expiresAt: token.expiresAt }, { ttl }),
            )
        },

        async delete(key: string): Promise<void> {
            const fullKey = `${prefix}${key}`
            const l1 = getL1()
            if (l1) await l1.delete(fullKey)
            await runKvOp('delete', (store) => store.delete(fullKey))
        },
    }
}
