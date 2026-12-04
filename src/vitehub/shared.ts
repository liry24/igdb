import type { IgdbTokenCache } from '../index.js'
import type { ViteHubKvLike } from './types.js'

/** @internal */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasStoreMethods(value: unknown): boolean {
    return (
        isRecord(value) &&
        typeof Reflect.get(value, 'get') === 'function' &&
        typeof Reflect.get(value, 'set') === 'function' &&
        typeof Reflect.get(value, 'delete') === 'function'
    )
}

/** @internal */
export function isKvLike(value: unknown): value is ViteHubKvLike {
    return hasStoreMethods(value)
}

/** @internal */
export function isTokenCache(value: unknown): value is IgdbTokenCache {
    return hasStoreMethods(value)
}

/** @internal */
export function isValidHeaderString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value)
}

/** @internal */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): V {
    if (!map.has(key) && map.size >= maxSize) {
        const oldestKey = map.keys().next().value
        if (oldestKey !== undefined) map.delete(oldestKey)
    }
    map.set(key, value)
    return value
}
