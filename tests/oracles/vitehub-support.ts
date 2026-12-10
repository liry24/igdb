// Shared ViteHub test doubles (no `vi.mock` calls here so static hoisting remains top-level in each test file).
import { vi } from 'vitest'

import { urlOf } from './support.ts'

export const TOKEN_URL = 'https://id.twitch.tv/oauth2/token'

/** A minimal no-op KV handle matching `vite-hub/kv`'s `[error, value]` API. */
export const noopKvHandle: {
    get: (key: string) => Promise<readonly [undefined, null]>
    set: (key: string, value: unknown, options?: unknown) => Promise<readonly [undefined]>
    delete: (key: string) => Promise<readonly [undefined]>
    store: (name: string) => typeof noopKvHandle
} = {
    get: async () => [undefined, null] as const,
    set: async () => [undefined] as const,
    delete: async () => [undefined] as const,
    store: () => noopKvHandle,
}

/** A KV store backed by an in-memory `Map`, returning `[error, value]` tuples as `vite-hub/kv` does. */
export const createKvStore = (data: Map<string, unknown>) => ({
    get: async <T>(key: string) => [undefined, (data.get(key) as T | undefined) ?? null] as const,
    set: async (key: string, value: unknown) => {
        data.set(key, value)
        return [undefined] as const
    },
    delete: async (key: string) => {
        data.delete(key)
        return [undefined] as const
    },
})

/** Build a `vite-hub/kv`-shaped store handle delegating named sub-stores via `store(name)`. */
export function createMultiStoreKv(
    defaultMap: Map<string, unknown>,
    storeForName: (name: string) => Map<string, unknown>,
) {
    return {
        ...createKvStore(defaultMap),
        store: (name: string) => createKvStore(storeForName(name)),
    }
}

export type Rows = readonly { readonly id: unknown }[]

/** Build a mocked IGDB API response (rows, `/count`, or `/multiquery`). */
export function apiAnswer(input: unknown, rows: Rows, count = rows.length): Response {
    const url = urlOf(input)
    if (url.endsWith('/count')) return Response.json({ count })
    if (url.endsWith('/multiquery')) return Response.json([{ name: 'page', result: rows }])
    return Response.json(rows)
}

/** Extract `client_id` and `client_secret` from a Twitch OAuth form body. */
export function tokenRequest(init: RequestInit | undefined): { readonly clientId: string; readonly secret: string } {
    const body = init?.body
    const params = body instanceof URLSearchParams ? body : new URLSearchParams(typeof body === 'string' ? body : '')
    return { clientId: params.get('client_id') ?? '', secret: params.get('client_secret') ?? '' }
}

/** Build an OAuth token JSON response. */
export const tokenAnswer = (token: string, expiresIn = 3600): Response =>
    Response.json({ access_token: token, expires_in: expiresIn, token_type: 'bearer' })

/**
 * Create a `fetch` double that intercepts Twitch token POSTs using `tokenFor` (or `'tok-${secret}'`)
 * and forwards IGDB API calls to `onApi`.
 */
export function createTokenFetch(
    onApi: (input: unknown, init: RequestInit | undefined, tokenFetches: number) => Response | Promise<Response>,
    tokenFor?: (secret: string, clientId: string) => string,
) {
    let tokenFetches = 0
    const fetch: typeof globalThis.fetch = async (input, init) => {
        if (urlOf(input) === TOKEN_URL) {
            tokenFetches += 1
            const { clientId, secret } = tokenRequest(init)
            return tokenAnswer(tokenFor ? tokenFor(secret, clientId) : `tok-${secret}`)
        }
        return onApi(input, init, tokenFetches)
    }
    return {
        fetch,
        get tokenFetches(): number {
            return tokenFetches
        },
    }
}

/** Standard ViteHub aborted and 500 upstream Result summaries used by oracle models. */
export const ABORTED_RESULT = { error: 'IGDB_ABORTED', data: { phase: 'request' } } as const
export const UPSTREAM_500_RESULT = { error: 'IGDB_UPSTREAM_ERROR', data: { status: 500 } } as const

/** Result tuple `[error, data]` returned by ViteHub entrypoints. */
export type Answer = readonly [{ readonly code: string; readonly data: unknown } | undefined, unknown?]

/** Summarize a ViteHub Result tuple as data for trace comparison. */
export function summary([error, data]: Answer): unknown {
    if (error !== undefined) return { error: error.code, data: error.data }
    if (typeof data === 'number') return { count: data }
    if (Array.isArray(data)) return { rows: (data as Rows).map((row) => row.id) }
    return { page: (data as { readonly page: Rows }).page.map((row) => row.id) }
}

/** Advance one real event-loop turn (not faked by Vitest's controlled clock). */
export const nextTurn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

/** Pump real event-loop turns until `done()` returns true or `turns` runs out. */
export async function turnsUntil(done: () => boolean, turns = 200): Promise<void> {
    for (let turn = 0; turn < turns && !done(); turn += 1) await nextTurn()
}

/** Advance controlled fake timers until `done()` returns true or `maxSteps` runs out. */
export async function drainTimers(done: () => boolean, maxSteps = 200): Promise<void> {
    for (let step = 0; step < maxSteps && !done(); step += 1) {
        await vi.advanceTimersToNextTimerAsync()
    }
}
