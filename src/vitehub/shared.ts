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
    return typeof value === 'string' && value.trim() !== '' && !/[\r\n]/.test(value)
}

/**
 * @internal Add `key` to `map`, first dropping the entry added earliest when `map` already holds `maxSize`.
 * Precondition: `key` is not in `map`. Every caller has just looked it up and missed, so a full map
 * always has an oldest key, and setting a key that is present would drop a live entry for nothing.
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): V {
    if (map.size >= maxSize) map.delete(map.keys().next().value!)
    map.set(key, value)
    return value
}
