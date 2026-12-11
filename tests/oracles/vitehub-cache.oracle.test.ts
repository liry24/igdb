/*
This oracle owns the caches of `@liry24/igdb/vitehub`: the two-tier token cache that `createKvTokenCache()` builds over
`vite-hub/kv`, and the runners that `query.cache()` defines with `vite-hub/cache`. It owns `src/vitehub/kv-cache.ts`,
`src/vitehub/cache.ts` and `src/vitehub/shared.ts`.

```ts
const tokens = createKvTokenCache({ kv: 'tokens', prefix: 'app:', minTtlSeconds: 60, failOpen: true, onError })
await tokens.set(key, { accessToken, expiresAt }) // L1, then kv.set('app:' + key, token, { ttl: `${max(60, seconds left)}s` })
await tokens.get(key) // a live L1 token, else a valid KV payload (copied into L1), else undefined
useIgdbQuery('games').cache({ maxAge: 60, staleIfError: 600, tags: ['games'] }) // one vite-hub/cache runner
```

The laws, for every sequence of cache calls over a KV store that may fail: a read answers from the in-memory tier while
it holds a usable token, and otherwise reads the store at the prefixed key, keeps a valid payload in memory and returns
a copy of it, and returns nothing for an invalid one; a usable token has a non-blank access token without line breaks
and a finite expiry still in the future (src/vitehub/types.ts JSDoc of KvTokenCacheOptions); a write
goes to memory, then to the store with a Duration string TTL `${max(minTtlSeconds (default 60), whole seconds left)}s`,
and not at all when less than a second is left (README "clamps Cloudflare KV TTL"; src/vitehub/kv-cache.ts); a delete removes the key from both tiers; a failed store operation is
reported to `onError` once with the store's error and the operation, and then ignored, or, with `failOpen: false`,
rethrown (an `Error` as it is, anything else wrapped with it as the cause) (JSDoc of failOpen and onError). Caches with the default memory tier over the same
store and prefix share it, up to 64 such tiers, the oldest given up first (Decision by Liry24 (GitHub liry24), 2026-12-08:
the bound of 64 is a law). Invalid options throw a TypeError (its
message is outside the laws, maintainer decision B6). `.cache()` options are validated synchronously, equivalent options share one `vite-hub/cache` runner
(at most 64, the oldest given up first), the runner gets only the options given, and each call runs under the key
`<key prefix, by default the endpoint>:<SHA-256 of the query body>` with `{ endpoint, mode, query }` for tag functions.

How the oracle knows. A history is two caches over one in-memory KV double and a list of steps; the clock is faked
and every history imports the module fresh, so the shared tiers start empty. The model keeps the two tiers as maps
and replays each step by the rules above. The runner laws drive `normalizeCacheOptions` and `runCached` over a
recording stand-in for `vite-hub/cache`.

Limits. A `failOpen` or `onError` that is not a boolean or function is not validated: what happens is undecided. */
import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import type { IgdbToken } from '../../src/transport.ts'
import {
    errorClass,
    replaceAt,
    SEEDS,
    sha256Hex as sha256,
    traceCheck,
    weighted,
    withOracleClock,
    type Entry,
    type Observe,
} from './support.ts'
import { noopKvHandle } from './vitehub-support.ts'

type Kv = {
    get(key: string): Promise<readonly [unknown, unknown?]>
    set(key: string, value: unknown, options?: { ttl?: `${number}s` }): Promise<readonly [unknown, unknown?]>
    delete(key: string): Promise<readonly [unknown, unknown?]>
    store(name: string): Kv
}
type CacheModule = {
    defineCachedFunction: (fn: (...args: unknown[]) => Promise<unknown>, options: Record<string, unknown>) => unknown
}
const doubles = vi.hoisted(() => ({ kv: undefined as unknown }))
vi.mock('vite-hub/kv', () => ({
    get kv() {
        return doubles.kv
    },
}))
// vite-hub/cache as one history needs it: a module that loads with a recording stand-in, one that fails to load, or
// one whose defineCachedFunction is no function (a mock cannot lack an export the code reads). Registered anew for each history, since a mocked module outlives vi.resetModules().
// A module that fails to load once loads on the next import.
function mockCacheModule(module: CacheModule | 'fails to load' | 'no export', failOnce = false): void {
    let failures = failOnce ? 1 : 0
    vi.doMock('vite-hub/cache', () => {
        if (module === 'fails to load') throw new Error('vite-hub/cache is unavailable')
        if (failures > 0) {
            failures -= 1
            throw new Error('vite-hub/cache is unavailable')
        }
        return { defineCachedFunction: module === 'no export' ? 'not a function' : module.defineCachedFunction }
    })
}

type KvCacheModule = typeof import('../../src/vitehub/kv-cache.ts')
type RunnerModule = typeof import('../../src/vitehub/cache.ts')
// A fresh copy of a module for every history: the shared memory tiers and runners start empty.
async function fresh<T>(load: () => Promise<T>): Promise<T> {
    vi.resetModules()
    return load()
}

const EPOCH = Date.UTC(2026, 0, 1)
const STORE_NAME = 'tokens'

// ---------------------------------------------------------------------------------------------------------------
// The two-tier token cache.

type StoreKind = 'handle' | 'named store' | 'other store' | 'default store'
type Memory = 'shared' | 'none' | 'custom'
type CacheConfig = {
    readonly store: StoreKind
    readonly prefix: '' | 'p:' | null
    readonly memory: Memory
    readonly minTtlSeconds: 0.5 | 30 | 120 | null
    readonly failOpen: boolean | null
    readonly onError: boolean
}
// 'open fails': opening a store by name throws, while the store itself works.
type Fault = 'none' | 'tuple Error' | 'tuple string' | 'throws Error' | 'throws string' | 'open fails'
type Key = 'a' | 'b'
type TokenShape = 'token' | 'other token' | 'blank' | 'line break'
type Payload = 'valid' | 'expired' | 'infinite expiry' | 'blank token' | 'string expiry' | 'null' | 'not a record'
type Step =
    | {
          readonly op: 'get' | 'get twice at once' | 'delete'
          readonly cache: 0 | 1
          readonly key: Key
          readonly fault: Fault
      }
    | {
          readonly op: 'set'
          readonly cache: 0 | 1
          readonly key: Key
          readonly token: TokenShape
          readonly expiresIn: number
          readonly fault: Fault
      }
    | { readonly op: 'advance'; readonly ms: number }
    | { readonly op: 'seed'; readonly key: Key; readonly payload: Payload }
type KvHistory = { readonly caches: readonly [CacheConfig, CacheConfig]; readonly steps: readonly Step[] }

const cacheConfig = fc.record({
    store: fc.constantFrom<StoreKind>('handle', 'named store', 'other store', 'default store'),
    prefix: fc.constantFrom('' as const, 'p:' as const, null),
    memory: fc.constantFrom<Memory>('shared', 'none', 'custom'),
    minTtlSeconds: fc.constantFrom(0.5 as const, 30 as const, 120 as const, null),
    failOpen: fc.constantFrom(true, false, null),
    onError: fc.boolean(),
})
const key = fc.constantFrom<Key>('a', 'b')
const cacheIndex = fc.constantFrom(0 as const, 1 as const)
const faultChoice = weighted(
    [3, fc.constant<Fault>('none')],
    [2, fc.constantFrom<Fault>('tuple Error', 'tuple string', 'throws Error', 'throws string')],
    [1, fc.constant<Fault>('open fails')],
)
// Seconds left around the edges: none, less than one, under and over the 60-second floor.
const EXPIRIES = [-1_000, 0, 999, 1_000, 30_500, 59_999, 61_000, 3_600_000]
const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
        op: fc.constantFrom('get' as const, 'get' as const, 'get twice at once' as const, 'delete' as const),
        cache: cacheIndex,
        key,
        fault: faultChoice,
    }),
    fc.record({
        op: fc.constant('set' as const),
        cache: cacheIndex,
        key,
        token: fc.constantFrom<TokenShape>('token', 'other token', 'blank', 'line break'),
        expiresIn: fc.constantFrom(...EXPIRIES),
        fault: faultChoice,
    }),
    fc.record({ op: fc.constant('advance' as const), ms: fc.constantFrom(500, 1_000, 30_000, 61_000) }),
    fc.record({
        op: fc.constant('seed' as const),
        key,
        payload: fc.constantFrom<Payload>(
            'valid',
            'expired',
            'infinite expiry',
            'blank token',
            'string expiry',
            'null',
            'not a record',
        ),
    }),
)
const kvHistory: fc.Arbitrary<KvHistory> = fc.record({
    caches: fc.tuple(cacheConfig, cacheConfig),
    steps: fc.array(step, { minLength: 1, maxLength: 12 }),
})

type Token = { readonly accessToken: string; readonly expiresAt: number }
const ACCESS_TOKENS: Record<TokenShape, string> = {
    token: 'tok-1',
    'other token': 'tok-2',
    blank: '  ',
    'line break': 'a\nb',
}
const KV_ERROR = new Error('kv boom')
const KV_TEXT = 'kv failure'
const injectedOf = (kind: Fault): unknown => (kind === 'open fails' || kind.endsWith('Error') ? KV_ERROR : KV_TEXT)
const PAYLOADS: Record<Payload, (now: number) => unknown> = {
    valid: (now) => ({ accessToken: 'seeded', expiresAt: now + 10_000 }),
    expired: (now) => ({ accessToken: 'seeded', expiresAt: now }),
    'infinite expiry': () => ({ accessToken: 'seeded', expiresAt: Number.POSITIVE_INFINITY }),
    'blank token': (now) => ({ accessToken: '', expiresAt: now + 10_000 }),
    'string expiry': (now) => ({ accessToken: 'seeded', expiresAt: String(now + 10_000) }),
    null: () => null,
    'not a record': (now) => ['seeded', now + 10_000],
}
const payloadOf = (kind: Payload, now: number): unknown => PAYLOADS[kind](now)
const describeError = (error: unknown): unknown =>
    error === KV_ERROR
        ? 'the store error'
        : error === KV_TEXT
          ? 'the store text'
          : error instanceof Error
            ? { [errorClass(error)]: error.message, cause: describeError(error.cause) }
            : typeof error

// The rules of the two tiers, replayed on maps.
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
function usable(value: unknown, now: number): value is Token {
    if (!isRecord(value)) return false
    const { accessToken, expiresAt } = value
    return (
        typeof accessToken === 'string' &&
        accessToken.trim() !== '' &&
        !/[\r\n]/u.test(accessToken) &&
        typeof expiresAt === 'number' &&
        Number.isFinite(expiresAt) &&
        expiresAt > now
    )
}
const OTHER_STORE = 'archive'
const STORE_LABELS: Record<StoreKind, string> = {
    handle: 'handle',
    'named store': `store:${STORE_NAME}`,
    'other store': `store:${OTHER_STORE}`,
    'default store': 'default',
}
const storeLabel = (config: CacheConfig): string => STORE_LABELS[config.store]
const opensByName = (config: CacheConfig): boolean => config.store === 'named store' || config.store === 'other store'

function kvModel(history: KvHistory): readonly Entry[] {
    const entries: Entry[] = []
    // Every store keeps its own payloads.
    const stores = new Map<string, Map<string, unknown>>(Object.values(STORE_LABELS).map((label) => [label, new Map()]))
    // Shared tiers by store and prefix: a token there is gone once it expires. A custom tier keeps what it is given.
    const shared = new Map<string, Map<string, Token>>()
    const custom = [new Map<string, unknown>(), new Map<string, unknown>()] as const
    const opened = new Set<number>()
    let now = EPOCH
    const tier = (index: 0 | 1) => {
        const config = history.caches[index]
        if (config.memory === 'none') return undefined
        if (config.memory === 'custom') {
            const map = custom[index]
            return { get: (full: string) => map.get(full), set: (full: string, token: Token) => map.set(full, token) }
        }
        const group = `${storeLabel(config)}\0${config.prefix ?? ''}`
        const map = shared.get(group) ?? new Map<string, Token>()
        shared.set(group, map)
        return {
            get: (full: string) => {
                const token = map.get(full)
                if (token !== undefined && token.expiresAt <= now) map.delete(full)
                return token !== undefined && token.expiresAt > now ? token : undefined
            },
            set: (full: string, token: Token) => {
                map.delete(full)
                map.set(full, { accessToken: token.accessToken, expiresAt: token.expiresAt })
            },
        }
    }
    const remove = (index: 0 | 1, full: string) => {
        const config = history.caches[index]
        if (config.memory === 'custom') custom[index].delete(full)
        if (config.memory === 'shared') shared.get(`${storeLabel(config)}\0${config.prefix ?? ''}`)?.delete(full)
    }
    for (const [index, current] of history.steps.entries()) {
        if (current.op === 'advance') {
            now += current.ms
            continue
        }
        if (current.op === 'seed') {
            for (const store of stores.values()) {
                store.set(current.key, payloadOf(current.payload, now))
                store.set(`p:${current.key}`, payloadOf(current.payload, now))
            }
            continue
        }
        const config = history.caches[current.cache]
        const label = storeLabel(config)
        const store = stores.get(label)!
        const full = `${config.prefix ?? ''}${current.key}`
        const calls: unknown[] = []
        const reports: unknown[] = []
        // Opening a store by name fails while it is not open; the fault of an open store is the store's own.
        const openFails = current.fault === 'open fails' && opensByName(config) && !opened.has(current.cache)
        const fault = current.fault === 'open fails' ? 'none' : current.fault
        let attempted = false
        // A failed store operation, or a store that failed to open: reported once, then ignored or rethrown.
        const failed = (operation: string): unknown => {
            const error = injectedOf(current.fault)
            if (config.onError) reports.push([describeError(error), operation])
            if (config.failOpen !== false) return undefined
            return {
                threw: describeError(
                    error instanceof Error ? error : new Error(`KV ${operation} failed.`, { cause: error }),
                ),
            }
        }
        const layer = tier(current.cache)
        // A read of the store: a usable payload is kept in memory and a copy returned.
        const readStore = (): unknown => {
            attempted = true
            if (openFails) return failed('get') ?? { returned: undefined }
            calls.push(['get', label, full])
            const raw = store.get(full) ?? null
            if (fault !== 'none') return failed('get') ?? { returned: undefined }
            if (!usable(raw, now)) return { returned: undefined }
            const token = { accessToken: raw.accessToken, expiresAt: raw.expiresAt }
            layer?.set(full, token)
            return { returned: token }
        }
        let outcome: unknown = { returned: undefined }
        let answered: unknown
        if (current.op === 'get' || current.op === 'get twice at once') {
            // Reads at once both look at memory before either reads the store.
            const hit = layer?.get(full)
            const reads = current.op === 'get' ? 1 : 2
            const outcomes = Array.from({ length: reads }, () =>
                usable(hit, now)
                    ? { returned: { accessToken: hit.accessToken, expiresAt: hit.expiresAt } }
                    : readStore(),
            )
            outcome = current.op === 'get' ? outcomes[0] : outcomes
            // A memory tier that answers at once gives its usable token without a promise.
            const when = config.memory === 'shared' && usable(hit, now) ? 'at once' : 'later'
            answered = current.op === 'get' ? when : [when, when]
        } else if (current.op === 'set') {
            const token = { accessToken: ACCESS_TOKENS[current.token], expiresAt: now + current.expiresIn }
            layer?.set(full, token)
            const seconds = Math.floor((token.expiresAt - now) / 1000)
            if (seconds > 0) {
                attempted = true
                if (openFails) outcome = failed('set') ?? outcome
                else {
                    calls.push(['set', label, full, token, `${Math.max(config.minTtlSeconds ?? 60, seconds)}s`])
                    if (fault !== 'none') outcome = failed('set') ?? outcome
                    else store.set(full, token)
                }
            }
        } else {
            remove(current.cache, full)
            attempted = true
            if (openFails) outcome = failed('delete') ?? outcome
            else {
                calls.push(['delete', label, full])
                if (fault !== 'none') outcome = failed('delete') ?? outcome
                else store.delete(full)
            }
        }
        // A cache over a store name opens that store on its first store operation, once for operations at once,
        // and again on the next operation after an opening that failed.
        const opens = attempted && opensByName(config) && !opened.has(current.cache) ? 1 : 0
        if (attempted && !openFails) opened.add(current.cache)
        entries.push(
            [`step ${index}`, outcome],
            ...(answered === undefined ? [] : [[`answered ${index}`, answered] as Entry]),
            [`store calls ${index}`, calls],
            [`reports ${index}`, reports],
            [`store opens ${index}`, opens],
        )
    }
    return entries
}
// The real caches over KV doubles that fail as each step says: the default store, two named stores and a handle,
// each with its own payloads.
function kvDouble(faults: { current: Fault }, now: () => number) {
    const calls: unknown[] = []
    const opens = { count: 0 }
    // What the store answers instead of doing its work, or undefined to do it.
    const FAILURES: Record<Fault, () => readonly [unknown, unknown?] | Promise<never> | undefined> = {
        none: () => undefined,
        'open fails': () => undefined,
        'tuple Error': () => [KV_ERROR, undefined],
        'tuple string': () => [KV_TEXT, undefined],
        'throws Error': () => {
            throw KV_ERROR
        },
        'throws string': () => Promise.reject(KV_TEXT),
    }
    const answer = async (): Promise<readonly [unknown, unknown?] | undefined> => {
        await Promise.resolve()
        return await FAILURES[faults.current]()
    }
    // Alternate undefined and null as the empty error slot so both forms of [error, value] success are covered.
    const noError = (): undefined | null => (calls.length % 2 === 0 ? undefined : null)
    const handleFor = (label: string, data: Map<string, unknown>): Kv => ({
        async get(full) {
            calls.push(['get', label, full])
            return (await answer()) ?? [noError(), data.get(full) ?? null]
        },
        async set(full, value, options) {
            calls.push(['set', label, full, value, options?.ttl])
            const failure = await answer()
            if (failure) return failure
            data.set(full, value)
            return [noError()]
        },
        async delete(full) {
            calls.push(['delete', label, full])
            const failure = await answer()
            if (failure) return failure
            data.delete(full)
            return [noError()]
        },
        store: (name) => {
            opens.count += 1
            if (faults.current === 'open fails') throw KV_ERROR
            return handles[`store:${name}`]!
        },
    })
    const data = Object.fromEntries(Object.values(STORE_LABELS).map((label) => [label, new Map<string, unknown>()]))
    const handles: Record<string, Kv> = Object.fromEntries(
        Object.values(STORE_LABELS).map((label) => [label, handleFor(label, data[label]!)]),
    )
    return {
        defaultStore: handles.default!,
        handle: handles.handle!,
        calls,
        opens,
        seed: (full: string, payload: Payload) => {
            for (const map of Object.values(data)) map.set(full, payloadOf(payload, now()))
        },
    }
} // A custom memory tier: an asynchronous map, so the cache also meets a tier that answers with promises.
function customTier() {
    const map = new Map<string, IgdbToken>()
    let gets = 0
    return {
        get: (full: string): Promise<IgdbToken | undefined> => {
            gets += 1
            const pending = Promise.resolve(map.get(full))
            if (gets % 2 === 1) return pending
            // Alternate standard Promise objects and callable function-thenables.
            const fn = () => pending
            Reflect.set(fn, 'then', pending.then.bind(pending))
            return fn as unknown as Promise<IgdbToken | undefined>
        },
        set: async (full: string, token: IgdbToken) => void map.set(full, token),
        delete: async (full: string) => void map.delete(full),
    }
}

// Whether a read answered with the token itself or with a promise of it.
const answeredWhen = (answer: unknown): string => (answer instanceof Promise ? 'later' : 'at once')
async function runKv(history: KvHistory, observe: Observe): Promise<void> {
    await withOracleClock({ epoch: EPOCH }, async () => {
        try {
            const faults = { current: 'none' as Fault }
            const store = kvDouble(faults, () => Date.now())
            doubles.kv = store.defaultStore
            const { createKvTokenCache } = await fresh<KvCacheModule>(() => import('../../src/vitehub/kv-cache.ts'))
            const reports: unknown[] = []
            const caches = history.caches.map((config) =>
                createKvTokenCache({
                    ...(config.store === 'handle'
                        ? { kv: store.handle as never }
                        : config.store === 'named store'
                          ? { kv: STORE_NAME }
                          : config.store === 'other store'
                            ? { kv: OTHER_STORE }
                            : {}),
                    ...(config.prefix === null ? {} : { prefix: config.prefix }),
                    ...(config.memory === 'none'
                        ? { memory: false }
                        : config.memory === 'custom'
                          ? { memory: customTier() }
                          : {}),
                    ...(config.minTtlSeconds === null ? {} : { minTtlSeconds: config.minTtlSeconds }),
                    ...(config.failOpen === null ? {} : { failOpen: config.failOpen }),
                    ...(config.onError
                        ? {
                              onError: (error: unknown, operation: string) =>
                                  reports.push([describeError(error), operation]),
                          }
                        : {}),
                }),
            )
            for (const [index, current] of history.steps.entries()) {
                if (current.op === 'advance') {
                    vi.setSystemTime(Date.now() + current.ms)
                    continue
                }
                if (current.op === 'seed') {
                    store.seed(current.key, current.payload)
                    store.seed(`p:${current.key}`, current.payload)
                    continue
                }
                faults.current = current.fault
                const cache = caches[current.cache]!
                const opensBefore = store.opens.count
                let outcome: unknown
                let answered: unknown

                // A read that throws at once is recorded as such, and its error as its outcome.
                const startRead = (): { readonly read: Promise<unknown>; readonly when: string } => {
                    try {
                        const answer: unknown = cache.get(current.key)
                        return { read: Promise.resolve(answer), when: answeredWhen(answer) }
                    } catch (error) {
                        return { read: Promise.reject(error), when: 'threw at once' }
                    }
                }
                if (current.op === 'get twice at once') {
                    const reads = [startRead(), startRead()]
                    answered = reads.map((each) => each.when)
                    const both = await Promise.allSettled(reads.map((each) => each.read))
                    outcome = both.map((each) =>
                        each.status === 'fulfilled' ? { returned: each.value } : { threw: describeError(each.reason) },
                    )
                } else if (current.op === 'get') {
                    const { read, when } = startRead()
                    answered = when
                    try {
                        outcome = { returned: await read }
                    } catch (error) {
                        outcome = { threw: describeError(error) }
                    }
                } else {
                    try {
                        const value =
                            current.op === 'set'
                                ? await cache.set(current.key, {
                                      accessToken: ACCESS_TOKENS[current.token],
                                      expiresAt: Date.now() + current.expiresIn,
                                  })
                                : await cache.delete(current.key)
                        outcome = { returned: value }
                    } catch (error) {
                        outcome = { threw: describeError(error) }
                    }
                }
                observe(`step ${index}`, outcome)
                if (answered !== undefined) observe(`answered ${index}`, answered)
                observe(`store calls ${index}`, store.calls.splice(0))
                observe(`reports ${index}`, reports.splice(0))
                observe(`store opens ${index}`, store.opens.count - opensBefore)
            }
        } finally {
            doubles.kv = undefined
        }
    })
}

const KV_STATES = [
    'memory hit',
    'store hit kept in memory',
    'invalid payload',
    'expired in memory',
    'ttl raised to the floor',
    'less than a second left',
    'failure ignored',
    'failure rethrown',
    'shared memory tier',
    'custom memory tier',
    'store hit without memory',
    'deleted from memory',
    'stores kept apart',
    'first reads at once',
    'store opened again',
] as const
const HANDLE_CACHE: CacheConfig = {
    store: 'handle',
    prefix: 'p:',
    memory: 'shared',
    minTtlSeconds: null,
    failOpen: null,
    onError: true,
}
const withSteps = (caches: readonly [CacheConfig, CacheConfig], steps: readonly Step[]): KvHistory => ({
    caches,
    steps,
})
const KV_CONSTRUCTIONS: Record<(typeof KV_STATES)[number], KvHistory> = {
    'memory hit': withSteps(
        [HANDLE_CACHE, HANDLE_CACHE],
        [
            { op: 'set', cache: 0, key: 'a', token: 'token', expiresIn: 3_600_000, fault: 'none' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
    'store hit kept in memory': withSteps(
        [HANDLE_CACHE, HANDLE_CACHE],
        [
            { op: 'seed', key: 'a', payload: 'valid' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
    'invalid payload': withSteps(
        [HANDLE_CACHE, HANDLE_CACHE],
        [
            { op: 'seed', key: 'a', payload: 'string expiry' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
            { op: 'seed', key: 'b', payload: 'infinite expiry' },
            { op: 'get', cache: 0, key: 'b', fault: 'none' },
        ],
    ),
    'expired in memory': withSteps(
        [HANDLE_CACHE, HANDLE_CACHE],
        [
            { op: 'set', cache: 0, key: 'a', token: 'token', expiresIn: 30_500, fault: 'none' },
            { op: 'advance', ms: 30_000 },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
            { op: 'advance', ms: 1_000 },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
    'ttl raised to the floor': withSteps(
        [{ ...HANDLE_CACHE, minTtlSeconds: 120 }, HANDLE_CACHE],
        [{ op: 'set', cache: 0, key: 'b', token: 'other token', expiresIn: 61_000, fault: 'none' }],
    ),
    'less than a second left': withSteps(
        [HANDLE_CACHE, HANDLE_CACHE],
        [
            { op: 'set', cache: 0, key: 'a', token: 'token', expiresIn: 999, fault: 'none' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
    'failure ignored': withSteps(
        [HANDLE_CACHE, HANDLE_CACHE],
        [{ op: 'get', cache: 0, key: 'a', fault: 'tuple string' }],
    ),
    'failure rethrown': withSteps(
        [{ ...HANDLE_CACHE, failOpen: false, memory: 'none' }, HANDLE_CACHE],
        [
            { op: 'get', cache: 0, key: 'a', fault: 'tuple Error' },
            { op: 'set', cache: 0, key: 'a', token: 'token', expiresIn: 61_000, fault: 'tuple string' },
            { op: 'delete', cache: 0, key: 'a', fault: 'throws string' },
        ],
    ),
    'shared memory tier': withSteps(
        [HANDLE_CACHE, { ...HANDLE_CACHE, onError: false }],
        [
            { op: 'set', cache: 0, key: 'b', token: 'token', expiresIn: 3_600_000, fault: 'tuple Error' },
            { op: 'get', cache: 1, key: 'b', fault: 'throws Error' },
        ],
    ),
    'custom memory tier': withSteps(
        [{ ...HANDLE_CACHE, memory: 'custom' }, HANDLE_CACHE],
        [
            { op: 'set', cache: 0, key: 'a', token: 'blank', expiresIn: 3_600_000, fault: 'none' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
            { op: 'set', cache: 0, key: 'a', token: 'token', expiresIn: 3_600_000, fault: 'none' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
    'store hit without memory': withSteps(
        [{ ...HANDLE_CACHE, memory: 'none' }, HANDLE_CACHE],
        [
            { op: 'seed', key: 'a', payload: 'valid' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
    'deleted from memory': withSteps(
        [{ ...HANDLE_CACHE, store: 'default store' }, HANDLE_CACHE],
        [
            { op: 'set', cache: 0, key: 'a', token: 'token', expiresIn: 3_600_000, fault: 'none' },
            { op: 'delete', cache: 0, key: 'a', fault: 'none' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
    'stores kept apart': withSteps(
        [HANDLE_CACHE, { ...HANDLE_CACHE, store: 'default store' }],
        [
            { op: 'set', cache: 0, key: 'a', token: 'token', expiresIn: 3_600_000, fault: 'none' },
            { op: 'get', cache: 1, key: 'a', fault: 'none' },
        ],
    ),
    'first reads at once': withSteps(
        [
            { ...HANDLE_CACHE, store: 'named store' },
            { ...HANDLE_CACHE, store: 'other store' },
        ],
        [
            { op: 'seed', key: 'b', payload: 'valid' },
            { op: 'get twice at once', cache: 0, key: 'b', fault: 'none' },
            { op: 'set', cache: 1, key: 'b', token: 'other token', expiresIn: 61_000, fault: 'none' },
            { op: 'get', cache: 0, key: 'b', fault: 'none' },
        ],
    ),
    'store opened again': withSteps(
        [{ ...HANDLE_CACHE, store: 'named store' }, HANDLE_CACHE],
        [
            { op: 'seed', key: 'a', payload: 'valid' },
            { op: 'get twice at once', cache: 0, key: 'a', fault: 'open fails' },
            { op: 'get', cache: 0, key: 'a', fault: 'none' },
        ],
    ),
}
// The states a history reaches, read from the model's own trace.
function kvReached(history: KvHistory): string[] {
    const trace = new Map(kvModel(history))
    const states = new Set<string>()
    const openFailed = new Set<number>()
    for (const [index, current] of history.steps.entries()) {
        if (current.op === 'advance' || current.op === 'seed') continue
        const opened = trace.get(`store opens ${index}`) === 1
        if (opened && openFailed.has(current.cache)) states.add('store opened again')
        if (opened && current.fault === 'open fails') openFailed.add(current.cache)
        const config = history.caches[current.cache]
        const calls = trace.get(`store calls ${index}`) as unknown[][]
        const outcome = trace.get(`step ${index}`) as { returned?: unknown }
        if (current.op === 'get' && calls.length === 0 && outcome.returned !== undefined) states.add('memory hit')
        if (current.op === 'get' && calls.length > 0 && outcome.returned !== undefined)
            states.add(config.memory === 'none' ? 'store hit without memory' : 'store hit kept in memory')
        if (current.op === 'get twice at once' && trace.get(`store opens ${index}`) === 1)
            states.add('first reads at once')
        if (
            current.op === 'get' &&
            config.memory !== 'none' &&
            history.steps
                .slice(0, index)
                .some(
                    (earlier) =>
                        earlier.op === 'delete' && earlier.cache === current.cache && earlier.key === current.key,
                )
        )
            states.add('deleted from memory')
        if (current.op === 'get' && calls.length > 0 && current.fault === 'none' && outcome.returned === undefined)
            states.add('invalid payload')
        if (current.op === 'set' && current.fault === 'none' && calls.length > 0) {
            const ttl = Number(String(calls[0]![4]).slice(0, -1))
            if (ttl > Math.floor(current.expiresIn / 1000)) states.add('ttl raised to the floor')
        }
        if (current.op === 'set' && calls.length === 0) states.add('less than a second left')
        if (current.fault !== 'none' && current.fault !== 'open fails' && calls.length > 0)
            states.add(config.failOpen === false ? 'failure rethrown' : 'failure ignored')
        if (config.memory === 'custom') states.add('custom memory tier')
    }
    const [first, second] = history.caches
    if (first.memory === 'shared' && second.memory === 'shared' && (first.prefix ?? '') === (second.prefix ?? ''))
        states.add(storeLabel(first) === storeLabel(second) ? 'shared memory tier' : 'stores kept apart')
    const advanced = history.steps.some((current) => current.op === 'advance')
    if (advanced && history.steps.some((current) => current.op === 'set' && current.expiresIn > 0))
        states.add('expired in memory')
    return [...states]
}

oracleProperty<KvHistory, readonly Entry[]>({
    id: 'vitehub/kv-token-cache',
    owns: ['src/vitehub/kv-cache.ts', 'src/vitehub/shared.ts'],
    law: {
        statement:
            "For every two caches over one KV store and every sequence of get/set/delete calls (two reads may run at once), clock advances and payloads other servers wrote, over a KV handle, a store name or the default store, each store holding its own payloads: get(key) returns a copy of the token in the memory tier while it is usable, and otherwise reads the store at prefix + key and returns a copy of a usable payload (kept in memory) or undefined; set(key, token) keeps the token in memory, then writes { accessToken, expiresAt } to the store with ttl `${max(minTtlSeconds (default 60), whole seconds left)}s`, skipping the store when less than a second is left; delete(key) removes it from both tiers; a usable token has a non-blank access token without line breaks and a finite expiry after now; a failed store operation (an error tuple or a throw) is passed to onError once as (error, operation), then ignored, or with failOpen: false rethrown (an Error as it is, anything else as new Error('KV <operation> failed.', { cause })); caches with the default memory tier over the same store and prefix share it, and caches over different stores do not; a cache over a store name opens that store on its first store operation, once even when its first operations run at once; a store that fails to open fails that operation as a failed store operation does, and the next operation opens it again; get answers from a memory tier that answers at once with the token itself, not a promise.",
        authority:
            'JSDoc of KvTokenCacheOptions in src/vitehub/types.ts (memory, minTtlSeconds, failOpen, onError); README "createKvTokenCache"; L1 promotion, TTL clamping, malformed payload filtering, and failOpen error handling.',
        limits: 'That onError runs once per failed operation is read from its JSDoc ("invoked when a KV operation returns an error tuple or throws"); a failOpen or onError of the wrong type is not generated. Opening a named store once, opening it again after a failed opening, and answering at once from a memory tier that does are the current design.',
    },
    // A memory hit answers without reaching for a store or a promise, and a store is opened once.
    work: { ratio: 1 },
    histories: {
        arbitrary: kvHistory,
        runs: 100,
        fixedSeeds: SEEDS,
        states: KV_STATES,
        constructed: KV_STATES.map((name) => ({ name, enters: [name], build: () => KV_CONSTRUCTIONS[name] })),
    },
    reached: kvReached,
    model: kvModel,
    driver: runKv,
    check: traceCheck('vitehub/kv-token-cache'),
    calibrations: [
        {
            name: 'store read on a memory hit',
            law: 'vitehub/kv-token-cache',
            history: { constructed: 'memory hit' },
            corrupt: (trace) => replaceAt(trace, 'store calls 1', () => [['get', 'handle', 'p:a']]),
        },
        {
            name: 'a memory hit answered with a promise',
            law: 'vitehub/kv-token-cache',
            history: { constructed: 'memory hit' },
            corrupt: (trace) => replaceAt(trace, 'answered 1', () => 'later'),
        },
        {
            name: 'a failing store opened for each read at once',
            law: 'vitehub/kv-token-cache',
            history: { constructed: 'store opened again' },
            corrupt: (trace) => replaceAt(trace, 'store opens 1', () => 2),
        },
        {
            name: 'ttl left at the seconds remaining',
            law: 'vitehub/kv-token-cache',
            history: { constructed: 'ttl raised to the floor' },
            corrupt: (trace) =>
                replaceAt(trace, 'store calls 0', () => [
                    ['set', 'handle', 'p:b', { accessToken: 'tok-2', expiresAt: EPOCH + 61_000 }, '61s'],
                ]),
        },
        {
            name: 'ttl passed as a bare number',
            law: 'vitehub/kv-token-cache',
            history: { constructed: 'ttl raised to the floor' },
            corrupt: (trace) =>
                replaceAt(trace, 'store calls 0', () => [
                    ['set', 'handle', 'p:b', { accessToken: 'tok-2', expiresAt: EPOCH + 61_000 }, 120],
                ]),
        },
        {
            name: 'failure reported twice',
            law: 'vitehub/kv-token-cache',
            history: { constructed: 'failure rethrown' },
            corrupt: (trace) =>
                replaceAt(trace, 'reports 0', () => [
                    ['the store error', 'get'],
                    ['the store error', 'get'],
                ]),
        },
        {
            name: 'store opened for each read',
            law: 'vitehub/kv-token-cache',
            history: { constructed: 'first reads at once' },
            corrupt: (trace) => replaceAt(trace, 'store opens 1', () => 2),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Options of createKvTokenCache().

type KvOptionsHistory = {
    readonly prefix: unknown
    readonly minTtlSeconds: unknown
    readonly kv: unknown
    readonly memory: unknown
}
const ABSENT = Symbol('absent')
const KV_OPTION_VALUES = {
    prefix: [ABSENT, '', 'p:', 'a\nb', 'a\rb', 5],
    minTtlSeconds: [ABSENT, 60, 0.5, 0, -1, Number.POSITIVE_INFINITY, Number.NaN, '60'],
    kv: [ABSENT, 'tokens', '', '  ', 5, 'handle', 'no delete'],
    memory: [ABSENT, true, false, 'custom', 'yes', 'no delete'],
} as const
const kvOptionsHistory: fc.Arbitrary<KvOptionsHistory> = fc.record({
    prefix: fc.constantFrom(...KV_OPTION_VALUES.prefix),
    minTtlSeconds: fc.constantFrom(...KV_OPTION_VALUES.minTtlSeconds),
    kv: fc.constantFrom(...KV_OPTION_VALUES.kv),
    memory: fc.constantFrom(...KV_OPTION_VALUES.memory),
})
// Stand-ins named in the history: a store, a tier, and objects missing delete().
const STAND_INS: Record<string, () => unknown> = {
    handle: () => ({
        get: async () => [undefined, null],
        set: async () => [undefined],
        delete: async () => [undefined],
    }),
    custom: () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
    'no delete': () => ({ get: () => undefined, set: () => undefined }),
}
const optionValue = (value: unknown): unknown =>
    typeof value === 'string' && value in STAND_INS ? STAND_INS[value]!() : value
// The rules createKvTokenCache() states for its options, by the option each one is about.
function brokenKvRules(history: KvOptionsHistory): string[] {
    const broken: string[] = []
    const { prefix, minTtlSeconds, kv, memory } = history
    if (prefix !== ABSENT && (typeof prefix !== 'string' || /[\r\n]/u.test(prefix))) broken.push('prefix')
    if (
        minTtlSeconds !== ABSENT &&
        (typeof minTtlSeconds !== 'number' || !Number.isFinite(minTtlSeconds) || minTtlSeconds <= 0)
    )
        broken.push('minTtlSeconds')
    if (kv === 5 || kv === 'no delete') broken.push('kv must')
    if (kv === '' || kv === '  ') broken.push('kv store name')
    if (memory !== ABSENT && memory !== true && memory !== false && memory !== 'custom') broken.push('memory')
    return broken
}
oracleProperty<KvOptionsHistory, readonly Entry[]>({
    id: 'vitehub/kv-cache-options',
    owns: ['src/vitehub/kv-cache.ts', 'src/vitehub/shared.ts'],
    law: {
        statement:
            'For every combination of options, createKvTokenCache() throws a TypeError exactly when one of its rules is broken: prefix is a string without line breaks; minTtlSeconds is a positive finite number; kv is a non-blank store name or an object with get, set and delete functions; memory is a boolean or an IgdbTokenCache (get, set and delete functions).',
        authority:
            'JSDoc of KvTokenCacheOptions in src/vitehub/types.ts; TypeError option checks of createKvTokenCache().',
        limits: 'The message of the TypeError, and which rule it names when several are broken, are outside the law (maintainer decision B6).',
    },
    histories: {
        arbitrary: kvOptionsHistory,
        runs: 200,
        fixedSeeds: SEEDS,
        states: ['valid', 'one rule broken', 'several rules broken'],
        constructed: [
            {
                name: 'valid',
                enters: ['valid'],
                build: () => ({ prefix: 'p:', minTtlSeconds: 0.5, kv: 'handle', memory: 'custom' }),
            },
            {
                name: 'one rule broken',
                enters: ['one rule broken'],
                build: () => ({ prefix: ABSENT, minTtlSeconds: ABSENT, kv: 'no delete', memory: false }),
            },
            {
                name: 'several rules broken',
                enters: ['several rules broken'],
                build: () => ({ prefix: 'a\rb', minTtlSeconds: 0, kv: '  ', memory: 'no delete' }),
            },
        ],
    },
    reached: (history) => {
        const count = new Set(brokenKvRules(history)).size
        return [count === 0 ? 'valid' : count === 1 ? 'one rule broken' : 'several rules broken']
    },
    model: (history) => {
        const broken = brokenKvRules(history)
        return [['created', broken.length === 0 ? 'cache' : { threw: 'TypeError' }]]
    },
    driver: async (history, observe) => {
        doubles.kv = STAND_INS.handle!()
        try {
            const { createKvTokenCache } = await fresh<KvCacheModule>(() => import('../../src/vitehub/kv-cache.ts'))
            const options = Object.fromEntries(
                Object.entries(history)
                    .filter(([, value]) => value !== ABSENT)
                    .map(([name, value]) => [name, optionValue(value)]),
            )
            try {
                createKvTokenCache(options)
                observe('created', 'cache')
            } catch (error) {
                observe('created', { threw: errorClass(error) })
            }
        } finally {
            doubles.kv = undefined
        }
    },
    check: traceCheck('vitehub/kv-cache-options'),
    calibrations: [
        {
            name: 'valid options rejected',
            law: 'vitehub/kv-cache-options',
            history: { constructed: 'valid' },
            corrupt: (trace) => replaceAt(trace, 'created', () => ({ threw: 'TypeError' })),
        },
        {
            name: 'a store without delete accepted',
            law: 'vitehub/kv-cache-options',
            history: { constructed: 'one rule broken' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'cache'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The shared memory tiers: one per store and prefix, at most 64.

type SharingStep = { readonly prefix: number; readonly used: boolean }
type SharingHistory = { readonly steps: readonly SharingStep[]; readonly probe: number }
const sharingHistory: fc.Arbitrary<SharingHistory> = fc.record({
    steps: fc.array(fc.record({ prefix: fc.integer({ min: 0, max: 80 }), used: fc.boolean() }), {
        minLength: 1,
        maxLength: 90,
    }),
    probe: fc.integer({ min: 0, max: 80 }),
})
// The tiers in first-use order, the oldest given up once 64 others exist; unused caches do not claim a tier.
function sharingModel(history: SharingHistory): readonly Entry[] {
    const tiers: number[] = []
    const holding = new Set<number>()
    const touch = (prefix: number) => {
        if (tiers.includes(prefix)) return
        if (tiers.length >= 64) holding.delete(tiers.shift()!)
        tiers.push(prefix)
    }
    for (const item of history.steps) {
        if (!item.used) continue
        touch(item.prefix)
        holding.add(item.prefix)
    }
    touch(history.probe)
    return [['probe sees a token', holding.has(history.probe)]]
}
oracleProperty<SharingHistory, readonly Entry[]>({
    id: 'vitehub/shared-memory-tiers',
    owns: ['src/vitehub/kv-cache.ts', 'src/vitehub/shared.ts'],
    law: {
        statement:
            'For every sequence of createKvTokenCache({ kv: handle, prefix }) calls that either store a token or remain unused, unused caches do not allocate or evict a shared memory tier, and a later cache over the same handle and prefix reads a stored token from the shared memory tier unless 64 tiers for other prefixes of that handle were first used after the one for its prefix, which is then given up.',
        authority:
            'JSDoc of KvTokenCacheOptions.memory ("true (default): shared bounded L1 cache per KV store and prefix"); Decision by Liry24 (GitHub liry24), 2026-12-08 (maintainer decision E3): the bound of 64 is a law; lazy shared L1 allocation for side-effect-free construction.',
        limits: 'Giving up the oldest tier on eviction is the current design.',
    },
    histories: {
        arbitrary: sharingHistory,
        runs: 60,
        fixedSeeds: SEEDS,
        states: ['shared', 'given up', 'never made', 'unused skipped'],
        constructed: [
            {
                name: 'given up',
                enters: ['given up'],
                build: () => ({
                    steps: Array.from({ length: 65 }, (_, index) => ({ prefix: index, used: true })),
                    probe: 0,
                }),
            },
            {
                name: 'shared',
                enters: ['shared'],
                build: () => ({
                    steps: [
                        ...Array.from({ length: 64 }, (_, index) => ({ prefix: index, used: true })),
                        { prefix: 1, used: true },
                    ],
                    probe: 0,
                }),
            },
            {
                name: 'never made',
                enters: ['never made'],
                build: () => ({ steps: [{ prefix: 1, used: true }], probe: 2 }),
            },
            {
                name: 'unused skipped',
                enters: ['unused skipped'],
                build: () => ({
                    steps: [
                        { prefix: 0, used: true },
                        ...Array.from({ length: 65 }, (_, index) => ({ prefix: index + 1, used: false })),
                    ],
                    probe: 0,
                }),
            },
        ],
    },
    reached: (history) => {
        const storedProbe = history.steps.some((item) => item.used && item.prefix === history.probe)
        const hasUnused = history.steps.some((item) => !item.used)
        const seesToken = sharingModel(history)[0]![1] as boolean
        return [
            !storedProbe ? 'never made' : seesToken ? 'shared' : 'given up',
            ...(storedProbe && hasUnused && seesToken ? ['unused skipped'] : []),
        ]
    },
    model: sharingModel,
    driver: async (history, observe) => {
        const { createKvTokenCache } = await fresh<KvCacheModule>(() => import('../../src/vitehub/kv-cache.ts'))
        for (const item of history.steps) {
            const cache = createKvTokenCache({ kv: noopKvHandle, prefix: `${item.prefix}:` })
            if (!item.used) continue
            await cache.set('k', {
                accessToken: 'shared',
                expiresAt: Date.now() + 3_600_000,
            })
        }
        const token = await createKvTokenCache({ kv: noopKvHandle, prefix: `${history.probe}:` }).get('k')
        observe('probe sees a token', token !== undefined)
    },
    check: traceCheck('vitehub/shared-memory-tiers'),
    calibrations: [
        {
            name: 'unbounded tiers',
            law: 'vitehub/shared-memory-tiers',
            history: { constructed: 'given up' },
            corrupt: (trace) => replaceAt(trace, 'probe sees a token', () => true),
        },
        {
            name: 'eager unused allocation evicts',
            law: 'vitehub/shared-memory-tiers',
            history: { constructed: 'unused skipped' },
            corrupt: (trace) => replaceAt(trace, 'probe sees a token', () => false),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// query.cache() options and runners.

type TagsChoice =
    | 'none'
    | 'empty'
    | 'list'
    | 'same list'
    | 'function'
    | 'other function'
    | 'blank tag'
    | 'non-string tag'
    | 'not a list'
type CacheOptionsChoice = {
    readonly record: boolean
    readonly maxAge: unknown
    readonly staleMaxAge: unknown
    readonly swr: unknown
    readonly staleIfError: unknown
    readonly name: unknown
    readonly tags: TagsChoice
}
const TAG_FUNCTION = (context: { endpoint: string; mode: string; query: string }) => [
    `tag:${context.endpoint}:${context.mode}`,
]
const OTHER_TAG_FUNCTION = () => ['other']
const TAGS: Record<TagsChoice, unknown> = {
    none: ABSENT,
    empty: [],
    list: ['games'],
    'same list': ['games'],
    function: TAG_FUNCTION,
    'other function': OTHER_TAG_FUNCTION,
    'blank tag': ['games', ''],
    'non-string tag': ['games', 5],
    'not a list': 'games',
}
const cacheOptionsChoice: fc.Arbitrary<CacheOptionsChoice> = fc.record({
    record: weighted([9, fc.constant(true)], [1, fc.constant(false)]),
    maxAge: fc.constantFrom(60, 60, 0.5, 0, -1, Number.POSITIVE_INFINITY, '60'),
    staleMaxAge: fc.constantFrom(ABSENT, ABSENT, 0, 30, -1, -2, Number.NaN),
    swr: fc.constantFrom(ABSENT, ABSENT, true, false, 'yes'),
    staleIfError: fc.constantFrom(ABSENT, ABSENT, 0, 600, -1, Number.POSITIVE_INFINITY),
    name: fc.constantFrom(ABSENT, ABSENT, 'igdb', 'games', '', '  ', 7),
    tags: fc.constantFrom<TagsChoice>(
        'none',
        'none',
        'empty',
        'list',
        'same list',
        'function',
        'other function',
        'blank tag',
        'non-string tag',
        'not a list',
    ),
})
const cacheOptionsOf = (choice: CacheOptionsChoice): unknown => {
    if (!choice.record) return 'maxAge: 60'
    const { record: _record, tags, ...rest } = choice
    const entries = [...Object.entries(rest), ['tags', TAGS[tags]]].filter(([, value]) => value !== ABSENT)
    return Object.fromEntries(entries.map(([name, value]) => [name, Array.isArray(value) ? [...value] : value]))
}
const nonNegative = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0
// The rules .cache() states for its options, each with the words its TypeError uses.
function brokenCacheRules(choice: CacheOptionsChoice): string[] {
    if (!choice.record) return ['cache() expects']
    const broken: string[] = []
    if (!nonNegative(choice.maxAge) || choice.maxAge === 0) broken.push('cache maxAge')
    if (choice.staleIfError !== ABSENT && !nonNegative(choice.staleIfError)) broken.push('cache staleIfError')
    if (choice.staleMaxAge !== ABSENT && choice.staleMaxAge !== -1 && !nonNegative(choice.staleMaxAge))
        broken.push('cache staleMaxAge')
    if (choice.swr !== ABSENT && typeof choice.swr !== 'boolean') broken.push('cache swr')
    if (choice.name !== ABSENT && (typeof choice.name !== 'string' || choice.name.trim() === ''))
        broken.push('cache name')
    if (choice.tags === 'blank tag' || choice.tags === 'non-string tag' || choice.tags === 'not a list')
        broken.push('cache tags')
    return broken
}
// What a runner is defined with: the options given, tags only when there are some.
function runnerOptions(choice: CacheOptionsChoice): Record<string, unknown> {
    const tags = TAGS[choice.tags]
    return {
        name: choice.name === ABSENT ? 'igdb' : choice.name,
        maxAge: choice.maxAge,
        getKey: 'identity',
        ...(choice.staleMaxAge === ABSENT ? {} : { staleMaxAge: choice.staleMaxAge }),
        ...(choice.swr === ABSENT ? {} : { swr: choice.swr }),
        ...(choice.staleIfError === ABSENT ? {} : { staleIfError: choice.staleIfError }),
        ...(tags === ABSENT || (Array.isArray(tags) && tags.length === 0)
            ? {}
            : { tags: typeof tags === 'function' ? 'a function of the context' : tags }),
    }
}
// Options are the same runner when they agree on every option given; an empty tag list is no tags.
const runnerIdentity = (choice: CacheOptionsChoice): string =>
    JSON.stringify(runnerOptions(choice), (_name, value: unknown) =>
        value === 'a function of the context' ? `function ${choice.tags}` : value,
    )

// A run names its endpoint and mode, and may give the key its own prefix (count and multiquery runs, a base URL).
type RunnerCall = {
    readonly options: number
    readonly endpoint: 'games' | 'covers' | 'multiquery'
    readonly mode: 'query' | 'count' | 'multiquery'
    readonly query: string
    readonly prefix: string | null
}
type RunnerHistory = {
    readonly options: readonly CacheOptionsChoice[]
    readonly calls: readonly RunnerCall[]
    // 'fails once': the first load fails and the next one succeeds.
    readonly module: 'loads' | 'fails to load' | 'fails once' | 'no export'
    // The calls start one after another, or all at once.
    readonly together: boolean
}
const runnerHistory: fc.Arbitrary<RunnerHistory> = fc
    .record({
        options: fc.array(cacheOptionsChoice, { minLength: 1, maxLength: 6 }),
        calls: fc.array(
            fc.record({
                options: fc.integer({ min: 0, max: 5 }),
                endpoint: fc.constantFrom('games' as const, 'covers' as const, 'multiquery' as const),
                mode: fc.constantFrom('query' as const, 'count' as const, 'multiquery' as const),
                query: fc.constantFrom('fields id;', 'fields name; limit 2;', ''),
                prefix: fc.constantFrom(null, null, 'covers/count', 'https://proxy.example/v4::games'),
            }),
            { maxLength: 6 },
        ),
        module: weighted(
            [8, fc.constant('loads' as const)],
            [2, fc.constantFrom('fails to load' as const, 'fails once' as const, 'no export' as const)],
        ),
        together: fc.boolean(),
    })
    // A load tried again is promised to runs that start after the failure: those of a failing load start one by one.
    .filter((history) => history.module !== 'fails once' || !history.together)

function runnerModel(history: RunnerHistory): readonly Entry[] {
    const entries: Entry[] = []
    // The runners alive, by identity, with the number of their definition.
    const runners = new Map<string, number>()
    const definitions: unknown[] = []
    let failuresLeft = history.module === 'fails once' ? 1 : 0
    for (const [index, choice] of history.options.entries()) {
        const broken = brokenCacheRules(choice)
        entries.push([`options ${index}`, broken.length === 0 ? 'valid' : { threw: 'TypeError' }])
    }
    for (const [index, call] of history.calls.entries()) {
        const choice = history.options[call.options % history.options.length]!
        if (brokenCacheRules(choice).length > 0) continue
        const identity = runnerIdentity(choice)
        // A run with no runner yet loads vite-hub/cache; a load that failed is tried again by the next run.
        if (failuresLeft > 0 && !runners.has(identity)) {
            failuresLeft -= 1
            entries.push([`call ${index}`, { threw: 'Error', cause: true }])
            continue
        }
        if (history.module === 'fails to load' || history.module === 'no export') {
            entries.push([
                `call ${index}`,
                history.module === 'fails to load'
                    ? { threw: 'Error', cause: true }
                    : { threw: 'TypeError', cause: false },
            ])
            continue
        }
        if (!runners.has(identity)) {
            if (runners.size >= 64) runners.delete(runners.keys().next().value!)
            runners.set(identity, definitions.length)
            definitions.push(runnerOptions(choice))
        }
        entries.push([
            `call ${index}`,
            {
                runner: runners.get(identity),
                key: `${call.prefix ?? call.endpoint}:${sha256(call.query)}`,
                context: { endpoint: call.endpoint, mode: call.mode, query: call.query },
                tags:
                    choice.tags === 'function'
                        ? [`tag:${call.endpoint}:${call.mode}`]
                        : choice.tags === 'other function'
                          ? ['other']
                          : null,
                rows: [{ id: index }],
            },
        ])
    }
    entries.push(['definitions', definitions])
    return entries
}

async function runRunners(history: RunnerHistory, observe: (checkpoint: string, value: unknown) => void) {
    const definitions: Record<string, unknown>[] = []
    // A recording stand-in for vite-hub/cache: it reports how it was defined and called, and runs the work.
    const defineCachedFunction = (fn: (...args: unknown[]) => Promise<unknown>, options: Record<string, unknown>) => {
        const shown = { ...options }
        if (shown.getKey !== undefined)
            shown.getKey = (options.getKey as (key: string) => string)('k') === 'k' ? 'identity' : 'other'
        if (typeof shown.tags === 'function') shown.tags = 'a function of the context'
        const runner = definitions.push(shown) - 1
        return async (cacheKey: string, run: () => Promise<unknown>, context: unknown) => {
            const tags =
                typeof options.tags === 'function'
                    ? await (options.tags as (...args: unknown[]) => unknown)(cacheKey, run, context)
                    : null
            return { runner, key: cacheKey, context, tags, rows: await fn(cacheKey, run, context) }
        }
    }
    mockCacheModule(
        history.module === 'loads' || history.module === 'fails once' ? { defineCachedFunction } : history.module,
        history.module === 'fails once',
    )
    const { normalizeCacheOptions, runCached } = await fresh<RunnerModule>(() => import('../../src/vitehub/cache.ts'))
    const normalized: unknown[] = []
    for (const [index, choice] of history.options.entries()) {
        try {
            normalized.push(normalizeCacheOptions(cacheOptionsOf(choice) as never))
            observe(`options ${index}`, 'valid')
        } catch (error) {
            normalized.push(undefined)
            observe(`options ${index}`, { threw: errorClass(error) })
        }
    }
    const start = (call: RunnerCall, index: number) => {
        const options = normalized[call.options % history.options.length]
        return options === undefined
            ? undefined
            : runCached(
                  options as never,
                  call.endpoint,
                  call.mode,
                  call.query,
                  async () => [{ id: index }],
                  ...(call.prefix === null ? [] : [call.prefix]),
              )
    }
    // All at once: every call starts before any is awaited. A failure is read when its turn comes.
    const started = history.together ? history.calls.map(start) : []
    for (const pending of started) void pending?.catch(() => undefined)
    for (const [index, call] of history.calls.entries()) {
        const pending = history.together ? started[index] : start(call, index)
        if (pending === undefined) continue
        try {
            observe(`call ${index}`, await pending)
        } catch (error) {
            observe(`call ${index}`, { threw: errorClass(error), cause: (error as Error).cause !== undefined })
        }
    }
    observe('definitions', definitions)
}

// Two option sets that agree on everything but one option, which only one of them gives.
function oneOptionApart(first: CacheOptionsChoice, second: CacheOptionsChoice): boolean {
    const [a, b] = [runnerOptions(first), runnerOptions(second)]
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    const apart = [...keys].filter((name) => name in a !== name in b)
    const shared = [...keys].filter((name) => name in a && name in b)
    return apart.length === 1 && shared.every((name) => JSON.stringify(a[name]) === JSON.stringify(b[name]))
}
const RUNNER_STATES = [
    'equivalent options',
    'empty tags',
    'tag function',
    'only given options',
    'invalid options',
    'module fails to load',
    'module without the export',
    'same tag function',
    'one option apart',
    'first runs at once',
    'load tried again',
    'own key prefix',
] as const
const VALID: CacheOptionsChoice = {
    record: true,
    maxAge: 60,
    staleMaxAge: ABSENT,
    swr: ABSENT,
    staleIfError: ABSENT,
    name: ABSENT,
    tags: 'none',
}
const RUNNER_CONSTRUCTIONS: Record<(typeof RUNNER_STATES)[number], RunnerHistory> = {
    'same tag function': {
        options: [
            { ...VALID, tags: 'function' },
            { ...VALID, tags: 'function', name: 'igdb' },
        ],
        calls: [
            { options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null },
            { options: 1, endpoint: 'covers', mode: 'query', query: 'fields id;', prefix: null },
        ],
        module: 'loads',
        together: false,
    },
    'one option apart': {
        options: [
            VALID,
            { ...VALID, staleMaxAge: 30 },
            { ...VALID, swr: true },
            { ...VALID, staleIfError: 600 },
            { ...VALID, tags: 'list' },
        ],
        calls: [0, 1, 2, 3, 4].map((options) => ({
            options,
            endpoint: 'games' as const,
            mode: 'query' as const,
            query: 'fields id;',
            prefix: null,
        })),
        module: 'loads',
        together: false,
    },
    'first runs at once': {
        options: [VALID, { ...VALID, name: 'games' }],
        calls: [
            { options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null },
            { options: 1, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null },
            { options: 0, endpoint: 'covers', mode: 'query', query: '', prefix: null },
        ],
        module: 'loads',
        together: true,
    },
    'equivalent options': {
        options: [
            { ...VALID, tags: 'list' },
            { ...VALID, tags: 'same list', name: 'igdb' },
        ],
        calls: [
            { options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null },
            { options: 1, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null },
        ],
        module: 'loads',
        together: false,
    },
    'empty tags': {
        options: [VALID, { ...VALID, tags: 'empty' }],
        calls: [
            { options: 0, endpoint: 'covers', mode: 'query', query: '', prefix: null },
            { options: 1, endpoint: 'covers', mode: 'query', query: '', prefix: null },
        ],
        module: 'loads',
        together: false,
    },
    'tag function': {
        options: [
            { ...VALID, tags: 'function' },
            { ...VALID, tags: 'other function' },
        ],
        calls: [
            { options: 0, endpoint: 'games', mode: 'count', query: 'fields name; limit 2;', prefix: 'covers/count' },
            { options: 1, endpoint: 'games', mode: 'query', query: 'fields name; limit 2;', prefix: null },
            {
                options: 0,
                endpoint: 'multiquery',
                mode: 'multiquery',
                query: '',
                prefix: 'https://proxy.example/v4::games',
            },
        ],
        module: 'loads',
        together: false,
    },
    'only given options': {
        options: [{ ...VALID, staleMaxAge: -1, swr: false, staleIfError: 0, name: 'games' }],
        calls: [{ options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null }],
        module: 'loads',
        together: false,
    },
    'invalid options': {
        options: [
            { ...VALID, maxAge: 0, tags: 'blank tag' },
            { ...VALID, record: false },
            { ...VALID, swr: 'yes' },
            { ...VALID, tags: 'non-string tag' },
        ],
        calls: [],
        module: 'loads',
        together: false,
    },
    'module fails to load': {
        options: [VALID],
        calls: [{ options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null }],
        module: 'fails to load',
        together: false,
    },
    'module without the export': {
        options: [VALID],
        calls: [{ options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null }],
        module: 'no export',
        together: false,
    },
    'own key prefix': {
        options: [VALID],
        calls: [
            { options: 0, endpoint: 'covers', mode: 'count', query: 'fields id;', prefix: 'covers/count' },
            { options: 0, endpoint: 'multiquery', mode: 'multiquery', query: '', prefix: null },
            { options: 0, endpoint: 'games', mode: 'query', query: '', prefix: 'https://proxy.example/v4::games' },
        ],
        module: 'loads',
        together: false,
    },
    'load tried again': {
        options: [VALID, { ...VALID, name: 'games' }],
        calls: [
            { options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null },
            { options: 0, endpoint: 'games', mode: 'query', query: 'fields id;', prefix: null },
            { options: 1, endpoint: 'covers', mode: 'query', query: '', prefix: null },
            { options: 0, endpoint: 'covers', mode: 'query', query: '', prefix: null },
        ],
        module: 'fails once',
        together: false,
    },
}
oracleProperty<RunnerHistory, readonly Entry[]>({
    id: 'vitehub/cache-runners',
    owns: ['src/vitehub/cache.ts', 'src/vitehub/shared.ts'],
    law: {
        statement:
            "For every list of .cache() options and every sequence of cached runs: options throw a TypeError when they break a rule (an options object; maxAge a positive finite number; staleIfError a non-negative finite number; staleMaxAge one, or -1; swr a boolean; name a non-blank string; tags an array of non-empty strings or a function); a run, whether runs start one after another or all at once, defines one vite-hub/cache runner per set of equivalent options (agreeing on every option given, an empty tag list being no tags and a tag function by identity), and runs that start together before it exists share the one they define, keeps at most 64 runners and gives up the oldest, and defines it with { name (default 'igdb'), maxAge, getKey: the key itself } plus staleMaxAge, swr, staleIfError and tags only when given, a tag function called with the run's { endpoint, mode, query }; each run calls the runner with the key '<its key prefix, by default its endpoint>:<SHA-256 hex of the query>' and that context, and returns its rows; when vite-hub/cache cannot load the run rejects with an Error whose cause is the import error, and the next run loads it again; when it lacks defineCachedFunction the run rejects with a TypeError.",
        authority:
            'JSDoc of ViteHubIgdbQuery.cache() and IgdbCacheOptions in src/vitehub/types.ts; README "query.cache()"; IgdbCacheTagContext in src/vitehub/types.ts (endpoint, mode, query).',
        limits: 'Error messages, and which rule a message names when several are broken, are outside the law (maintainer decision B6). Decision by Liry24 (GitHub liry24), 2026-12-08 (maintainer decision E3): the bound of 64 runners is a law. Loading again after a failed load is the current design; only runs that start after the failure are promised it.',
    },
    // A runner that exists is found without loading the module again.
    work: { ratio: 1 },
    histories: {
        arbitrary: runnerHistory,
        runs: 100,
        fixedSeeds: SEEDS,
        states: RUNNER_STATES,
        constructed: RUNNER_STATES.map((name) => ({ name, enters: [name], build: () => RUNNER_CONSTRUCTIONS[name] })),
    },
    reached: (history) => {
        const valid = history.options.filter((choice) => brokenCacheRules(choice).length === 0)
        const used = history.calls
            .map((call) => history.options[call.options % history.options.length]!)
            .filter((choice) => brokenCacheRules(choice).length === 0)
        const identities = used.map(runnerIdentity)
        return [
            ...(new Set(identities).size < identities.length && history.module === 'loads'
                ? ['equivalent options']
                : []),
            ...(used.some((choice) => choice.tags === 'empty') && history.module === 'loads' ? ['empty tags'] : []),
            ...(used.some((choice) => choice.tags === 'function' || choice.tags === 'other function') &&
            history.module === 'loads'
                ? ['tag function']
                : []),
            ...(used.some((choice) => choice.staleMaxAge !== ABSENT || choice.swr !== ABSENT) &&
            history.module === 'loads'
                ? ['only given options']
                : []),
            ...(valid.length < history.options.length ? ['invalid options'] : []),
            ...(used.length > 0 && history.module === 'fails to load' ? ['module fails to load'] : []),
            ...(used.length > 0 && history.module === 'no export' ? ['module without the export'] : []),
            ...(history.module === 'loads' &&
            used.some(
                (choice, index) =>
                    typeof TAGS[choice.tags] === 'function' &&
                    used
                        .slice(index + 1)
                        .some((other) => other !== choice && runnerIdentity(other) === runnerIdentity(choice)),
            )
                ? ['same tag function']
                : []),
            ...(history.module === 'loads' && used.some((choice) => used.some((other) => oneOptionApart(choice, other)))
                ? ['one option apart']
                : []),
            ...(history.module === 'loads' && history.together && new Set(identities).size < identities.length
                ? ['first runs at once']
                : []),
            ...(history.module === 'fails once' && used.length > 1 ? ['load tried again'] : []),
            ...(history.module === 'loads' &&
            history.calls.some(
                (call) =>
                    call.prefix !== null &&
                    brokenCacheRules(history.options[call.options % history.options.length]!).length === 0,
            )
                ? ['own key prefix']
                : []),
        ]
    },
    model: runnerModel,
    driver: runRunners,
    check: traceCheck('vitehub/cache-runners'),
    calibrations: [
        {
            name: 'equivalent options define two runners',
            law: 'vitehub/cache-runners',
            history: { constructed: 'equivalent options' },
            corrupt: (trace) => replaceAt(trace, 'call 1', (value) => ({ ...(value as object), runner: 1 })),
        },
        {
            name: 'key from the raw query',
            law: 'vitehub/cache-runners',
            history: { constructed: 'only given options' },
            corrupt: (trace) =>
                replaceAt(trace, 'call 0', (value) => ({ ...(value as object), key: 'games:fields id;' })),
        },
    ],
})

// The 65th distinct set of options gives up the first runner, which a later run defines again.
oracleProperty<number, readonly Entry[]>({
    id: 'vitehub/cache-runner-bound',
    owns: ['src/vitehub/cache.ts', 'src/vitehub/shared.ts'],
    law: {
        statement:
            'For every number n of distinct cache option sets used in turn, running the first set again reuses its runner when n is at most 64 and defines it anew when n is more than 64.',
        authority:
            'src/vitehub/cache.ts MAX_CACHED_RUNNERS; Decision by Liry24 (GitHub liry24), 2026-12-08 (maintainer decision E3): the bound of 64 runners is a law.',
        limits: 'Evicting the oldest runner first is the current design.',
    },
    histories: {
        arbitrary: fc.integer({ min: 1, max: 70 }),
        runs: 20,
        fixedSeeds: SEEDS,
        states: ['within the bound', 'past the bound'],
        constructed: [
            { name: 'within the bound', enters: ['within the bound'], build: () => 64 },
            { name: 'past the bound', enters: ['past the bound'], build: () => 65 },
        ],
    },
    reached: (count) => [count > 64 ? 'past the bound' : 'within the bound'],
    model: (count) => [['first options defined again', count > 64]],
    driver: async (count, observe) => {
        let definitions = 0
        mockCacheModule({
            defineCachedFunction: () => {
                definitions += 1
                return async () => []
            },
        })
        const { normalizeCacheOptions, runCached } = await fresh<RunnerModule>(
            () => import('../../src/vitehub/cache.ts'),
        )
        const sets = Array.from({ length: count }, (_, index) => normalizeCacheOptions({ maxAge: index + 1 }))
        for (const options of sets) await runCached(options, 'games', 'query', 'fields id;', async () => [])
        // Re-running an existing runner at capacity must reuse it without calling setBounded or evicting sets[0].
        if (sets.length >= 2) await runCached(sets[1]!, 'games', 'query', 'fields id;', async () => [])
        const before = definitions
        await runCached(sets[0]!, 'games', 'query', 'fields id;', async () => [])
        observe('first options defined again', definitions > before)
    },
    check: traceCheck('vitehub/cache-runner-bound'),
    calibrations: [
        {
            name: 'unbounded runners',
            law: 'vitehub/cache-runner-bound',
            history: { constructed: 'past the bound' },
            corrupt: (trace) => replaceAt(trace, 'first options defined again', () => false),
        },
    ],
})
