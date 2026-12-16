/*
This oracle owns cached live queries, timeouts, live transport forwarding, KV token credentials, and shared live core clients of `@liry24/igdb/vitehub`.
It owns `src/vitehub/client.ts`, `src/vitehub/shared.ts`, and `src/client.ts`.
*/
import { getEventListeners } from 'node:events'

import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbEmulator } from '../../src/emulator.ts'
import { createIgdbClient, createMemoryTokenCache, createRateLimiter, eq } from '../../src/index.ts'
import { useIgdbMultiquery, useIgdbQuery } from '../../src/vitehub.ts'
import {
    errorClass,
    replaceAt,
    sameJson,
    SEEDS,
    sha256Hex as sha256,
    traceCheck,
    urlOf,
    weighted,
    withOracleClock,
    type Entry,
    type Observe,
} from './support.ts'
import {
    ABORTED_RESULT as ABORTED,
    apiAnswer,
    createKvStore,
    createMultiStoreKv,
    nextTurn,
    summary,
    TOKEN_URL,
    tokenAnswer,
    tokenRequest,
    turnsUntil,
    UPSTREAM_500_RESULT,
    type Answer,
} from './vitehub-support.ts'

type Options = NonNullable<Parameters<typeof useIgdbQuery>[1]>

const doubles = vi.hoisted(() => ({
    serverEnv: (): unknown => ({}),
    definitions: 0,
    calls: 0,
    running: 0,
    storageFails: false,
    coreClients: 0,
    tokenCaches: 0,
    kv: undefined as unknown,
    keys: [] as string[],
}))
vi.mock('../../src/index.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/index.ts')>()
    return {
        ...actual,
        createIgdbClient: (...args: Parameters<typeof actual.createIgdbClient>) => {
            doubles.coreClients += 1
            return actual.createIgdbClient(...args)
        },
    }
})
vi.mock('../../src/vitehub/kv-cache.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/vitehub/kv-cache.ts')>()
    return {
        ...actual,
        createKvTokenCache: (...args: Parameters<typeof actual.createKvTokenCache>) => {
            doubles.tokenCaches += 1
            return actual.createKvTokenCache(...args)
        },
    }
})
vi.mock('vite-hub/kv', () => ({
    get kv() {
        return doubles.kv
    },
}))
vi.mock('vite-hub/env', async (importOriginal) => {
    const actual = await importOriginal<typeof import('vite-hub/env')>()
    return {
        ...actual,
        useServerEnv: () => doubles.serverEnv(),
    }
})
type CachedFunctionOptions = {
    readonly maxAge: number
    readonly staleIfError?: number
    readonly getKey: (...args: unknown[]) => string
}
vi.mock('vite-hub/cache', () => ({
    defineCachedFunction(fn: (...args: unknown[]) => Promise<unknown>, options: CachedFunctionOptions) {
        doubles.definitions += 1
        const stored = new Map<string, { readonly value: unknown; readonly at: number }>()
        const pending = new Map<string, Promise<unknown>>()
        return async (...args: unknown[]): Promise<unknown> => {
            doubles.calls += 1
            const key = options.getKey(...args)
            doubles.keys.push(key)
            const entry = stored.get(key)
            const age = entry === undefined ? Number.POSITIVE_INFINITY : (Date.now() - entry.at) / 1000
            if (entry !== undefined && age < options.maxAge) return entry.value
            const inFlight = pending.get(key)
            if (inFlight !== undefined) return inFlight
            doubles.running += 1
            const run = (async () => {
                let value: unknown
                try {
                    value = await fn(...args)
                } catch (error) {
                    const stale = options.staleIfError
                    if (entry !== undefined && stale !== undefined && age < options.maxAge + stale) return entry.value
                    throw error
                } finally {
                    pending.delete(key)
                    doubles.running -= 1
                }
                if (doubles.storageFails) throw new Error('storage failed')
                stored.set(key, { value, at: Date.now() })
                return value
            })()
            pending.set(key, run)
            return run
        }
    },
}))

const LIVE_ROW_ID = 5
const CORE_BUILDER = createIgdbClient({ clientId: '0', accessToken: '0' })
const FAILURES = {
    500: UPSTREAM_500_RESULT,
    network: { error: 'IGDB_NETWORK_ERROR', data: { phase: 'request' } },
    'store fails': { rejected: 'Error' },
} as const

// ---------------------------------------------------------------------------------------------------------------
// Cached live requests.

type Caller = 'waits' | 'waits with a signal' | 'aborted before' | 'aborts while resolving' | 'aborts while pending'
type RequestKind = 'rows' | 'count' | 'multiquery'
type Base = 'default' | 'proxy' | 'proxy/'
type CachedBase = Base | 'proxy//'
type Body = 'limit 1' | 'id 2, limit 2'
type Round = {
    readonly advance: 0 | 30 | 120 | 1000
    // Requests of a kind and base URL, for one of two query bodies: every game one at a time, or the game with ID 2
    // two at a time (a filter, so that the two count bodies differ too).
    readonly kind: RequestKind
    readonly base: CachedBase
    readonly body: Body
    readonly callers: readonly Caller[]
    readonly upstream: 'rows' | '500' | 'network' | 'store fails'
}
type CachedHistory = { readonly staleIfError: 600 | null; readonly rounds: readonly Round[] }
const round: fc.Arbitrary<Round> = fc.record({
    advance: fc.constantFrom(0 as const, 30 as const, 120 as const, 1000 as const),
    kind: fc.constantFrom<RequestKind>('rows', 'rows', 'count', 'multiquery'),
    base: fc.constantFrom<CachedBase>('default', 'default', 'proxy', 'proxy/', 'proxy//'),
    body: fc.constantFrom<Body>('limit 1', 'limit 1', 'id 2, limit 2'),
    callers: fc.array(
        weighted(
            [3, fc.constantFrom('waits' as const, 'waits with a signal' as const)],
            [
                1,
                fc.constantFrom(
                    'aborted before' as const,
                    'aborts while resolving' as const,
                    'aborts while pending' as const,
                ),
            ],
        ),
        { minLength: 1, maxLength: 3 },
    ),
    upstream: fc.constantFrom(
        'rows' as const,
        'rows' as const,
        '500' as const,
        'network' as const,
        'store fails' as const,
    ),
})
const cachedHistory: fc.Arbitrary<CachedHistory> = fc.record({
    staleIfError: fc.constantFrom(600 as const, null),
    rounds: fc.array(round, { minLength: 1, maxLength: 4 }),
})
const MAX_AGE = 60
const BASE_URLS: Record<CachedBase, string | undefined> = {
    default: undefined,
    proxy: 'https://proxy.example/v4',
    'proxy/': 'https://proxy.example/v4/',
    'proxy//': 'https://proxy.example/v4//',
}
const limitOf = (body: Body): number => (body === 'limit 1' ? 1 : 2)
const filterOf =
    (body: Body) =>
    (fields: { readonly id: never }): ReturnType<typeof eq> | undefined =>
        body === 'limit 1' ? undefined : eq(fields.id, 2)
// The key a request is cached under: its base URL without trailing slashes, its endpoint (the count endpoint for a
// count) and the SHA-256 of its body.
function cacheKey(each: Round): string {
    const query = CORE_BUILDER.query('games')
        .where(filterOf(each.body) as never)
        .limit(limitOf(each.body))
    const [endpoint, body] =
        each.kind === 'rows'
            ? ['games', query.build()]
            : each.kind === 'count'
              ? ['games/count', query.buildCount()]
              : [
                    'multiquery',
                    CORE_BUILDER.multiquery((q) => ({
                        page: q('games')
                            .where(filterOf(each.body) as never)
                            .limit(limitOf(each.body)),
                    })).build(),
                ]
    return `${each.base === 'default' ? '' : 'https://proxy.example/v4::'}${endpoint}:${sha256(body)}`
}
// What a request of the kind answers when the API answers rows with this ID (and counts with it).
const answerOf = (kind: RequestKind, id: number): object =>
    kind === 'rows' ? { rows: [id] } : kind === 'count' ? { count: id } : { page: [id] }
const waits = (caller: Caller): boolean => caller === 'waits' || caller === 'waits with a signal'
function cachedModel(history: CachedHistory): readonly Entry[] {
    let now = 0
    // The stored answer of each cache key.
    const stored = new Map<string, { readonly value: object; readonly at: number }>()
    return history.rounds.flatMap((each, index): Entry[] => {
        now += each.advance
        const key = cacheKey(each)
        const entry = stored.get(key)
        const age = entry === undefined ? Number.POSITIVE_INFINITY : now - entry.at
        const fresh = entry !== undefined && age < MAX_AGE
        // A caller that aborts while its query resolves has already started it.
        const live = each.callers.some((caller) => caller !== 'aborted before')
        const runs = !fresh && live
        let outcome: unknown = ABORTED
        if (fresh) outcome = entry.value
        else if (runs && each.upstream === 'rows') {
            stored.set(key, { value: answerOf(each.kind, index + 1), at: now })
            outcome = answerOf(each.kind, index + 1)
        } else if (
            runs &&
            each.upstream !== 'store fails' &&
            entry !== undefined &&
            history.staleIfError !== null &&
            age < MAX_AGE + history.staleIfError
        )
            outcome = entry.value
        else if (runs) outcome = FAILURES[each.upstream as keyof typeof FAILURES]
        // Only a caller that waits gets the shared answer: a fresh answer comes before anyone aborts while pending.
        const answers = each.callers.map((caller) =>
            waits(caller) || (caller === 'aborts while pending' && !runs) ? outcome : ABORTED,
        )
        return [
            [`listeners while the request runs ${index}`, 0],
            [`round ${index}`, answers],
            [`keys ${index}`, live ? [key] : []],
            [`requests ${index}`, runs ? 1 : 0],
            [`shared request aborted ${index}`, false],
            [`listeners left ${index}`, 0],
            [`unhandled rejections ${index}`, 0],
        ]
    })
}
const listenersOn = (signals: readonly AbortSignal[]): number =>
    signals.reduce((total, signal) => total + getEventListeners(signal, 'abort').length, 0)
let cacheNumber = 0
async function runCachedRounds(history: CachedHistory, observe: Observe): Promise<void> {
    await withOracleClock({ epoch: Date.UTC(2026, 0, 1) }, async () => {
        cacheNumber += 1
        // A name of its own, so that no runner or stored row survives from another history.
        const options = {
            maxAge: MAX_AGE,
            name: `cached-${cacheNumber}`,
            ...(history.staleIfError === null ? {} : { staleIfError: history.staleIfError }),
        }
        // Server Env is read while a request resolves its source: the caller named here aborts at that moment.
        const resolving: { controller: AbortController | undefined } = { controller: undefined }
        doubles.serverEnv = () => {
            resolving.controller?.abort()
            return {}
        }
        // A rejection nobody handles, which Node.js reports after the turn it happens in.
        let unhandled = 0
        const onUnhandled = (): void => {
            unhandled += 1
        }
        process.on('unhandledRejection', onUnhandled)
        try {
            let requests = 0
            const signals: AbortSignal[] = []
            // A request waits behind the gate until its round has aborted its callers, and answers at once after.
            const gate: { open: boolean; readonly waiting: (() => void)[] } = { open: false, waiting: [] }
            const openGate = (): void => {
                gate.open = true
                for (const settle of gate.waiting.splice(0)) settle()
            }
            let upstream: Round['upstream'] = 'rows'
            let rowId = 0
            const fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
                requests += 1
                if (init?.signal) signals.push(init.signal)
                const answer = { upstream, rowId }
                return new Promise<Response>((resolve, reject) => {
                    const settle = (): void => {
                        if (answer.upstream === 'network') reject(new TypeError('fetch failed'))
                        else if (answer.upstream === '500') resolve(new Response('upstream', { status: 500 }))
                        else resolve(apiAnswer(input, [{ id: answer.rowId }], answer.rowId))
                    }
                    if (gate.open) settle()
                    else gate.waiting.push(settle)
                })
            }
            for (const [index, each] of history.rounds.entries()) {
                vi.setSystemTime(Date.now() + each.advance * 1000)
                upstream = each.upstream
                doubles.storageFails = each.upstream === 'store fails'
                rowId = index + 1
                gate.open = false
                const before = requests
                const unhandledBefore = unhandled
                const callsBefore = doubles.calls
                const keysBefore = doubles.keys.length
                const signalsBefore = signals.length
                const live: Options = {
                    clientId: 'cid',
                    accessToken: 'tok',
                    fetch,
                    kv: false,
                    ...(BASE_URLS[each.base] === undefined ? {} : { baseURL: BASE_URLS[each.base] }),
                }
                const limit = limitOf(each.body)
                const filter = filterOf(each.body) as never
                // Each caller makes its request with useIgdbQuery() or useIgdbMultiquery(), as a request handler does.
                const start = (request: { signal: AbortSignal } | undefined): Promise<unknown> =>
                    each.kind === 'rows'
                        ? useIgdbQuery('games', live).cache(options).where(filter).limit(limit).execute(request)
                        : each.kind === 'count'
                          ? useIgdbQuery('games', live).where(filter).limit(limit).cache(options).count(request)
                          : useIgdbMultiquery((q) => ({ page: q('games').where(filter).limit(limit) }), live)
                                .cache(options)
                                .execute(request)
                const controllers = each.callers.map(() => new AbortController())
                for (const [at, caller] of each.callers.entries())
                    if (caller === 'aborted before') controllers[at]!.abort()
                const settled = new Set<number>()
                const answers = each.callers.map((caller, at) => {
                    let pending: Promise<unknown>
                    try {
                        if (caller === 'aborts while resolving') resolving.controller = controllers[at]
                        pending = start(caller === 'waits' ? undefined : { signal: controllers[at]!.signal })
                    } catch (error) {
                        pending = Promise.reject(error)
                    } finally {
                        resolving.controller = undefined
                    }
                    return pending
                        .then((answer) => summary(answer as Answer))
                        .catch((error: unknown) => ({ rejected: errorClass(error) }))
                        .finally(() => settled.add(at))
                })
                // Every caller not aborted before it starts reaches the cache before the request answers, as callers of one
                // round do, even one that has already answered IGDB_ABORTED.
                const reaching = each.callers.filter((caller) => caller !== 'aborted before').length
                await turnsUntil(() => doubles.calls - callsBefore >= reaching, 5000)
                await turnsUntil(() => requests > before || doubles.running === 0, 5000)
                for (const [at, caller] of each.callers.entries())
                    if (caller === 'aborts while pending') controllers[at]!.abort()
                await turnsUntil(() => each.callers.every((caller, at) => waits(caller) || settled.has(at)), 5000)
                const aborted = controllers.filter((controller) => controller.signal.aborted)
                observe(
                    `listeners while the request runs ${index}`,
                    listenersOn(aborted.map((controller) => controller.signal)),
                )
                openGate()
                observe(`round ${index}`, await Promise.all(answers))
                observe(`keys ${index}`, [...new Set(doubles.keys.slice(keysBefore))])
                observe(`requests ${index}`, requests - before)
                observe(
                    `shared request aborted ${index}`,
                    signals.slice(signalsBefore).some((signal) => signal.aborted),
                )
                // The shared request stores its rows even when every caller has gone.
                await turnsUntil(() => doubles.running === 0, 5000)
                observe(`listeners left ${index}`, listenersOn(controllers.map((controller) => controller.signal)))
                await nextTurn()
                observe(`unhandled rejections ${index}`, unhandled - unhandledBefore)
            }
        } finally {
            process.off('unhandledRejection', onUnhandled)
            doubles.storageFails = false
            doubles.serverEnv = () => ({})
        }
    })
}
const CACHED_STATES = [
    'fresh rows',
    'shared request',
    'abort while shared',
    'abort while resolving',
    'stale after a failure',
    'failure',
    'store fails',
    'requests kept apart',
    'count',
    'multiquery',
    'one base URL spelled two ways',
] as const
const ROUND: Round = {
    advance: 0,
    kind: 'rows',
    base: 'default',
    body: 'limit 1',
    callers: ['waits'],
    upstream: 'rows',
}
oracleProperty<CachedHistory, readonly Entry[]>({
    id: 'vitehub/cached-live',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            "For every sequence of rounds of callers of a cached live request (rows of a query, its count, or a multiquery, over one of two query bodies and one of two base URLs), each made with its own useIgdbQuery() or useIgdbMultiquery() call and with the clock moving between rounds, a request is cached under its base URL without trailing slashes, its endpoint (the count endpoint for a count, `multiquery` for a multiquery) and the SHA-256 of its body; a round answers from the answer stored under its key while it is younger than maxAge, without a request; otherwise one request serves every caller of the round, its answer is stored under its key, and a failure answers the stored answer while it is younger than maxAge + staleIfError and else the failure's Result error (HTTP 500: IGDB_UPSTREAM_ERROR, a network error: IGDB_NETWORK_ERROR), while an error of the cache itself rejects the callers with that error; a caller whose signal is aborted before it starts gets IGDB_ABORTED without a request, one whose signal aborts while its request resolves its source gets IGDB_ABORTED although its request has started, one whose signal aborts while the request is in flight gets IGDB_ABORTED at once, the request itself is never aborted by a caller, once a caller has its answer no listener stays on its signal, and a shared run that fails after its callers have gone leaves no rejection unhandled.",
        authority:
            'JSDoc of ViteHubIgdbQuery.cache ("keyed by endpoint and the .build() body") and ViteHubIgdbMultiQuery.cache ("keyed by the .build() body"); single-flight request sharing across concurrent callers, abort isolation, and staleIfError fallback behavior.',
        limits: "The stand-in keeps the rules vite-hub/cache documents; its real implementation needs a Nitro server. That an error of the cache itself rejects the request, that no listener stays on a caller's signal, that a failure nobody waits for is not left unhandled (Node.js ends the process on one by default), and that the base URL is part of the key are the current design.",
    },
    histories: {
        arbitrary: cachedHistory,
        runs: 80,
        fixedSeeds: SEEDS,
        states: CACHED_STATES,
        constructed: [
            {
                name: 'fresh rows',
                enters: ['fresh rows'],
                build: () => ({
                    staleIfError: null,
                    rounds: [ROUND, { ...ROUND, advance: 30, callers: ['waits', 'waits with a signal'] }],
                }),
            },
            {
                name: 'abort while shared',
                enters: ['abort while shared', 'shared request'],
                build: () => ({
                    staleIfError: null,
                    rounds: [{ ...ROUND, callers: ['aborts while pending', 'waits with a signal'] }],
                }),
            },
            {
                name: 'abort while resolving',
                enters: ['abort while resolving', 'shared request', 'multiquery'],
                build: () => ({
                    staleIfError: null,
                    rounds: [
                        { ...ROUND, kind: 'multiquery', callers: ['aborts while resolving', 'waits'] },
                        { ...ROUND, callers: ['aborts while resolving'] },
                    ],
                }),
            },
            {
                name: 'stale after a failure',
                enters: ['stale after a failure', 'failure', 'count'],
                build: () => ({
                    staleIfError: 600,
                    rounds: [
                        { ...ROUND, kind: 'count' },
                        { ...ROUND, kind: 'count', advance: 120, upstream: '500' },
                        { ...ROUND, kind: 'count', advance: 1000, upstream: 'network' },
                    ],
                }),
            },
            {
                name: 'store fails',
                enters: ['store fails', 'failure'],
                build: () => ({
                    staleIfError: 600,
                    rounds: [
                        { ...ROUND, upstream: 'store fails', callers: ['waits', 'aborts while pending'] },
                        { ...ROUND, advance: 30 },
                        // A run that fails with no caller left to answer.
                        {
                            ...ROUND,
                            body: 'id 2, limit 2',
                            upstream: 'store fails',
                            callers: ['aborts while resolving'],
                        },
                    ],
                }),
            },
            {
                name: 'requests kept apart',
                enters: ['requests kept apart', 'count', 'multiquery'],
                build: () => ({
                    staleIfError: null,
                    rounds: [
                        ROUND,
                        { ...ROUND, kind: 'count', body: 'id 2, limit 2' },
                        { ...ROUND, kind: 'multiquery', base: 'proxy' },
                        { ...ROUND, advance: 30, body: 'id 2, limit 2' },
                    ],
                }),
            },
            {
                name: 'one base URL spelled two ways',
                enters: ['one base URL spelled two ways', 'fresh rows'],
                build: () => ({
                    staleIfError: null,
                    rounds: [
                        { ...ROUND, base: 'proxy//' },
                        { ...ROUND, base: 'proxy', advance: 30 },
                    ],
                }),
            },
        ],
    },
    reached: (history) => {
        const states = new Set<string>()
        let now = 0
        // When each key was stored, and the base URL spelling that stored it.
        const storedAt = new Map<string, { readonly at: number; readonly base: CachedBase }>()
        for (const each of history.rounds) {
            now += each.advance
            const key = cacheKey(each)
            const entry = storedAt.get(key)
            const age = entry === undefined ? Number.POSITIVE_INFINITY : now - entry.at
            const live = each.callers.filter((caller) => caller !== 'aborted before').length
            const freshElsewhere = [...storedAt].some(([other, stored]) => other !== key && now - stored.at < MAX_AGE)
            if (age >= MAX_AGE && freshElsewhere && live > 0) states.add('requests kept apart')
            if (each.callers.includes('aborts while resolving')) states.add('abort while resolving')
            if (age < MAX_AGE) {
                states.add('fresh rows')
                if (entry !== undefined && entry.base !== each.base) states.add('one base URL spelled two ways')
            } else if (live > 0) {
                if (each.kind !== 'rows') states.add(each.kind)
                if (live > 1) states.add('shared request')
                if (each.callers.includes('aborts while pending')) states.add('abort while shared')
                if (each.upstream === 'rows') storedAt.set(key, { at: now, base: each.base })
                else {
                    states.add('failure')
                    if (each.upstream === 'store fails') states.add('store fails')
                    else if (history.staleIfError !== null && age < MAX_AGE + history.staleIfError)
                        states.add('stale after a failure')
                }
            }
        }
        return [...states]
    },
    model: cachedModel,
    driver: runCachedRounds,
    check: traceCheck('vitehub/cached-live'),
    calibrations: [
        {
            name: 'a fresh round requested again',
            law: 'vitehub/cached-live',
            history: { constructed: 'fresh rows' },
            corrupt: (trace) => replaceAt(trace, 'requests 1', () => 1),
        },
        {
            name: 'an abort cancels the shared request',
            law: 'vitehub/cached-live',
            history: { constructed: 'abort while shared' },
            corrupt: (trace) =>
                replaceAt(
                    replaceAt(trace, 'round 0', () => [ABORTED, ABORTED]),
                    'shared request aborted 0',
                    () => true,
                ),
        },
        {
            name: 'a listener left on a signal',
            law: 'vitehub/cached-live',
            history: { constructed: 'abort while shared' },
            corrupt: (trace) => replaceAt(trace, 'listeners left 0', () => 1),
        },
        {
            name: 'a failed run left unhandled',
            law: 'vitehub/cached-live',
            history: { constructed: 'store fails' },
            corrupt: (trace) => replaceAt(trace, 'unhandled rejections 0', () => 1),
        },
        {
            name: 'a count cached under the rows endpoint',
            law: 'vitehub/cached-live',
            history: { constructed: 'requests kept apart' },
            corrupt: (trace) =>
                replaceAt(trace, 'keys 1', (value) => (value as string[]).map((key) => key.replace('/count', ''))),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Timeouts.

type Timeout = 'absent' | 1000 | 5000
type RequestTimeout = Timeout | 0 | 'NaN' | 'too long'
type TimeoutHistory = {
    // 'unconfigured': no credentials and no emulator, so no request is ever made.
    readonly source: 'live' | 'emulator' | 'unconfigured'
    readonly kind: RequestKind
    readonly cached: 'none' | 'on' | 'cleared'
    readonly clientTimeout: Timeout
    readonly requestTimeout: RequestTimeout
    readonly signal: boolean
    // How long the API or the emulator takes to answer.
    readonly duration: 500 | 3000 | 8000 | 12_000
}
const timeoutHistory: fc.Arbitrary<TimeoutHistory> = fc.record({
    source: fc.constantFrom('live' as const, 'emulator' as const, 'unconfigured' as const),
    kind: fc.constantFrom<RequestKind>('rows', 'rows', 'count', 'multiquery'),
    cached: fc.constantFrom<'none' | 'on' | 'cleared'>('none', 'on', 'cleared'),
    clientTimeout: fc.constantFrom<Timeout>('absent', 1000, 5000),
    requestTimeout: weighted(
        [4, fc.constantFrom<RequestTimeout>('absent', 1000, 5000)],
        [1, fc.constantFrom<RequestTimeout>(0, 'NaN', 'too long')],
    ),
    signal: fc.boolean(),
    duration: fc.constantFrom(500 as const, 3000 as const, 8000 as const, 12_000 as const),
})
const DEFAULT_TIMEOUT = 10_000
const TIMEOUT_ROW_ID = 9
const INVALID_TIMEOUTS = { NaN: Number.NaN, 'too long': 2_147_483_648 } as const
const positive = (value: RequestTimeout): number | undefined =>
    typeof value === 'number' && value > 0 ? value : undefined
function timeoutModel(history: TimeoutHistory): readonly Entry[] {
    if (history.requestTimeout !== 'absent' && positive(history.requestTimeout) === undefined)
        return [
            ['answer', { rejected: 'TypeError' }],
            ['requests', 0],
            ['cache definitions', 0],
        ]
    if (history.source === 'unconfigured')
        return [
            ['answer', { error: 'IGDB_CONFIG_MISSING', data: {} }],
            ['requests', 0],
            ['cache definitions', 0],
        ]
    const limit = positive(history.requestTimeout) ?? positive(history.clientTimeout) ?? DEFAULT_TIMEOUT
    return [
        [
            'answer',
            history.duration < limit
                ? // The source holds one row: its count is 1.
                  history.kind === 'count'
                    ? { count: 1 }
                    : answerOf(history.kind, TIMEOUT_ROW_ID)
                : { error: 'IGDB_TIMEOUT', data: { phase: 'request' } },
        ],
        ['requests', history.source === 'live' ? 1 : 0],
        ['cache definitions', history.source === 'live' && history.cached === 'on' ? 1 : 0],
    ]
}
let timeoutNumber = 0
async function runTimeouts(history: TimeoutHistory, observe: Observe): Promise<void> {
    await withOracleClock({}, async () => {
        timeoutNumber += 1
        const definitionsBefore = doubles.definitions
        let requests = 0
        // The API answers after the history's duration, unless the request is aborted first.
        const fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
            requests += 1
            return new Promise<Response>((resolve, reject) => {
                const timer = setTimeout(() => resolve(apiAnswer(input, [{ id: TIMEOUT_ROW_ID }])), history.duration)
                init?.signal?.addEventListener(
                    'abort',
                    () => {
                        clearTimeout(timer)
                        reject(new DOMException('The request was aborted.', 'AbortError'))
                    },
                    { once: true },
                )
            })
        }
        const source =
            history.source === 'live'
                ? { clientId: 'cid', accessToken: 'tok', fetch, kv: false as const }
                : history.source === 'unconfigured'
                  ? { emulator: false as const, env: {} }
                  : {
                        emulator: createIgdbEmulator({
                            mode: 'replace',
                            data: { games: [{ id: TIMEOUT_ROW_ID }] },
                            delayMs: history.duration,
                        }),
                    }
        const options: Options = {
            ...source,
            ...(history.clientTimeout === 'absent' ? {} : { timeout: history.clientTimeout }),
        }
        const cache = { maxAge: 60, name: `timeouts-${timeoutNumber}` }
        const query = useIgdbQuery('games', options).fields('id').limit(1)
        const batch = useIgdbMultiquery((q) => ({ page: q('games').fields('id').limit(1) }), options)
        const timeout =
            history.requestTimeout === 'absent'
                ? undefined
                : typeof history.requestTimeout === 'number'
                  ? history.requestTimeout
                  : INVALID_TIMEOUTS[history.requestTimeout]
        const given = {
            ...(timeout === undefined ? {} : { timeout }),
            ...(history.signal ? { signal: new AbortController().signal } : {}),
        }
        const request = Object.keys(given).length === 0 ? undefined : given
        const start = (): Promise<unknown> => {
            if (history.kind === 'multiquery') {
                const chosen =
                    history.cached === 'on'
                        ? batch.cache(cache)
                        : history.cached === 'cleared'
                          ? batch.cache(cache).cache(false)
                          : batch
                return chosen.execute(request)
            }
            const chosen =
                history.cached === 'on'
                    ? query.cache(cache)
                    : history.cached === 'cleared'
                      ? query.cache(cache).cache(false)
                      : query
            return history.kind === 'count' ? chosen.count(request) : chosen.execute(request)
        }
        let settled = false
        let outcome: unknown = 'pending'
        const answer = (async (): Promise<void> => {
            try {
                outcome = summary((await start()) as Answer)
            } catch (error) {
                outcome = { rejected: errorClass(error) }
            } finally {
                settled = true
            }
        })()
        // The clock moves to the next timer only after the microtasks and turns started so far have finished.
        const done = (): boolean => settled
        for (let step = 0; step < 20 && !done(); step += 1) {
            await turnsUntil(done, 20)
            if (!done()) await vi.advanceTimersToNextTimerAsync()
        }
        if (settled) await answer
        observe('answer', outcome)
        observe('requests', requests)
        observe('cache definitions', doubles.definitions - definitionsBefore)
    })
}
const TIMEOUT_BASE: TimeoutHistory = {
    source: 'live',
    kind: 'rows',
    cached: 'none',
    clientTimeout: 'absent',
    requestTimeout: 'absent',
    signal: false,
    duration: 3000,
}
oracleProperty<TimeoutHistory, readonly Entry[]>({
    id: 'vitehub/timeouts',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            'For every source (the IGDB API, an emulator, or none configured), request (rows, a count or a multiquery), cached or not, timeout option, per-request timeout and signal, a request that takes longer than its limit answers IGDB_TIMEOUT with data { phase: "request" }, and one that finishes sooner answers its rows, count or multiquery; the limit is the per-request timeout, else the timeout option, else 10 seconds, and a cached request passes it on to the shared request; a request with no source configured answers IGDB_CONFIG_MISSING; a per-request timeout that is not a positive number up to 2147483647 rejects the request with a TypeError before any request, whatever the source.',
        authority:
            'JSDoc of ViteHubIgdbOptions.timeout ("Default request timeout in milliseconds") and of RequestOptions.timeout; README "Timeouts"; synchronous validation of invalid request timeouts; the core client\'s default of 10000 ms in src/transport.ts.',
        limits: 'A duration equal to the limit is not generated. The 10-second default belongs to the core client.',
    },
    histories: {
        arbitrary: timeoutHistory,
        runs: 60,
        fixedSeeds: SEEDS,
        states: [
            'request timeout',
            'client timeout',
            'live client timeout',
            'default timeout',
            'in time',
            'invalid request timeout',
            'cached live',
            'cache bypassed',
            'invalid timeout without a source',
            'count',
            'multiquery',
        ],
        constructed: [
            {
                name: 'request timeout',
                enters: ['request timeout', 'cached live'],
                build: () => ({ ...TIMEOUT_BASE, cached: 'on', clientTimeout: 5000, requestTimeout: 1000 }),
            },
            {
                name: 'client timeout',
                enters: ['client timeout', 'cache bypassed'],
                build: () => ({
                    ...TIMEOUT_BASE,
                    source: 'emulator',
                    cached: 'on',
                    clientTimeout: 1000,
                    signal: true,
                }),
            },
            {
                name: 'cache bypassed',
                enters: ['cache bypassed'],
                build: () => ({ ...TIMEOUT_BASE, source: 'live', cached: 'cleared' }),
            },
            {
                name: 'unconfigured cached',
                enters: ['cache bypassed'],
                build: () => ({ ...TIMEOUT_BASE, source: 'unconfigured', cached: 'on' }),
            },
            {
                name: 'live client timeout',
                enters: ['live client timeout', 'client timeout', 'multiquery'],
                build: () => ({ ...TIMEOUT_BASE, kind: 'multiquery', clientTimeout: 1000 }),
            },
            {
                name: 'default timeout',
                enters: ['default timeout', 'count'],
                build: () => ({ ...TIMEOUT_BASE, kind: 'count', duration: 12_000, signal: true }),
            },
            {
                name: 'in time',
                enters: ['in time', 'request timeout'],
                build: () => ({ ...TIMEOUT_BASE, source: 'emulator', clientTimeout: 1000, requestTimeout: 5000 }),
            },
            {
                name: 'invalid timeout without a source',
                enters: ['invalid timeout without a source', 'invalid request timeout'],
                build: () => ({ ...TIMEOUT_BASE, source: 'unconfigured', requestTimeout: 'NaN' }),
            },
            {
                name: 'invalid request timeout',
                enters: ['invalid request timeout'],
                build: () => ({ ...TIMEOUT_BASE, source: 'emulator', cached: 'on', requestTimeout: 'too long' }),
            },
            {
                name: 'invalid count timeout',
                enters: ['invalid request timeout', 'count'],
                build: () => ({ ...TIMEOUT_BASE, kind: 'count', requestTimeout: 0 }),
            },
            {
                name: 'invalid multiquery timeout',
                enters: ['invalid request timeout', 'multiquery'],
                build: () => ({ ...TIMEOUT_BASE, kind: 'multiquery', requestTimeout: 'NaN' }),
            },
        ],
    },
    reached: (history) => {
        const kinds = history.kind === 'rows' ? [] : [history.kind]
        if (history.requestTimeout !== 'absent' && positive(history.requestTimeout) === undefined)
            return [
                'invalid request timeout',
                ...kinds,
                ...(history.source === 'unconfigured' ? ['invalid timeout without a source'] : []),
            ]
        if (history.source === 'unconfigured') return history.cached === 'on' ? ['cache bypassed'] : []
        const request = positive(history.requestTimeout)
        const client = positive(history.clientTimeout)
        const limit = request ?? client ?? DEFAULT_TIMEOUT
        const timedOut = history.duration >= limit
        return [
            ...kinds,
            ...(request !== undefined ? ['request timeout'] : []),
            ...(request === undefined && client !== undefined && timedOut ? ['client timeout'] : []),
            ...(request === undefined && client !== undefined && timedOut && history.source === 'live'
                ? ['live client timeout']
                : []),
            ...(request === undefined && client === undefined && timedOut ? ['default timeout'] : []),
            ...(timedOut ? [] : ['in time']),
            ...(history.cached === 'on' && history.source === 'live' ? ['cached live'] : []),
            ...(history.cached === 'cleared' || (history.cached === 'on' && history.source !== 'live')
                ? ['cache bypassed']
                : []),
        ]
    },
    model: timeoutModel,
    driver: runTimeouts,
    check: traceCheck('vitehub/timeouts'),
    calibrations: [
        {
            name: 'the client timeout ignored',
            law: 'vitehub/timeouts',
            history: { constructed: 'client timeout' },
            corrupt: (trace) => replaceAt(trace, 'answer', () => ({ rows: [TIMEOUT_ROW_ID] })),
        },
        {
            name: 'an invalid count timeout accepted',
            law: 'vitehub/timeouts',
            history: { constructed: 'invalid count timeout' },
            corrupt: (trace) =>
                replaceAt(
                    replaceAt(trace, 'answer', () => ({ count: 1 })),
                    'requests',
                    () => 1,
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Transport options of live requests.

type FailureStatus = 503 | 500 | 418
type TransportHistory = {
    readonly auth: 'token' | 'secret'
    readonly kind: RequestKind
    readonly retry: 'absent' | false | 0 | 1 | 2
    readonly retryDelay: 'absent' | 250 | 'function'
    readonly retryStatusCodes: 'absent' | 'only 503' | 'only 418'
    readonly rateLimit: 'absent' | 'one at a time'
    // The statuses the API fails with, in the order requests reach it, before it answers.
    readonly failures: readonly FailureStatus[]
    // Requests made at once with the same query.
    readonly requests: 1 | 2
}
const transportHistory: fc.Arbitrary<TransportHistory> = fc.record({
    auth: fc.constantFrom('token' as const, 'token' as const, 'secret' as const),
    kind: fc.constantFrom<RequestKind>('rows', 'rows', 'count', 'multiquery'),
    retry: fc.constantFrom('absent' as const, false as const, 0 as const, 1 as const, 2 as const, 2 as const),
    retryDelay: fc.constantFrom('absent' as const, 250 as const, 'function' as const),
    retryStatusCodes: fc.constantFrom('absent' as const, 'absent' as const, 'only 503' as const, 'only 418' as const),
    rateLimit: fc.constantFrom('absent' as const, 'one at a time' as const),
    failures: fc.array(fc.constantFrom<FailureStatus>(503, 500, 418), { maxLength: 3 }),
    requests: fc.constantFrom(1 as const, 2 as const),
})
// The documented default of retryStatusCodes (README "Options").
const DEFAULT_RETRY_STATUSES: readonly number[] = [408, 409, 425, 429, 500, 502, 503, 504]
const retriesOf = (history: TransportHistory): number => (typeof history.retry === 'number' ? history.retry : 0)
const retriedStatusesOf = (history: TransportHistory): readonly number[] =>
    history.retryStatusCodes === 'absent'
        ? DEFAULT_RETRY_STATUSES
        : [history.retryStatusCodes === 'only 503' ? 503 : 418]
const delayOf = ({ attempt }: { readonly attempt: number }): number => 100 * attempt
// The transport options of the history, made afresh for each client: a rate limiter holds the requests it let through.
function transportOptions(
    history: TransportHistory,
): Pick<Options, 'retry' | 'retryDelay' | 'retryStatusCodes' | 'rateLimit'> {
    return {
        ...(history.retry === 'absent' ? {} : { retry: history.retry }),
        ...(history.retryDelay === 'absent'
            ? {}
            : { retryDelay: history.retryDelay === 'function' ? delayOf : history.retryDelay }),
        ...(history.retryStatusCodes === 'absent' ? {} : { retryStatusCodes: retriedStatusesOf(history) }),
        ...(history.rateLimit === 'absent'
            ? {}
            : { rateLimit: createRateLimiter({ maxPerSecond: 1000, maxConcurrent: 1 }) }),
    }
}
type TransportRun = { readonly sent: readonly number[]; readonly mostInFlight: number; readonly answers: unknown[] }
// Make the history's requests at once through `request`, over an API that fails with the history's statuses first,
// and record when each request reached it (milliseconds of the controlled clock), the most requests it had in flight
// at once, and the answers: their data, or the HTTP status they failed with.
type ApiFetch = (input: unknown, init?: RequestInit) => Promise<Response>
async function transportRun(
    history: TransportHistory,
    request: (fetch: ApiFetch) => () => Promise<unknown>,
): Promise<TransportRun> {
    const start = Date.now()
    const sent: number[] = []
    let inFlight = 0
    let mostInFlight = 0
    const fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
        if (urlOf(input) === TOKEN_URL) return tokenAnswer(`oauth-${tokenRequest(init).secret}`)
        const status = history.failures[sent.length]
        sent.push(Date.now() - start)
        inFlight += 1
        mostInFlight = Math.max(mostInFlight, inFlight)
        // The answer comes a turn later, so that requests made at once are in flight together.
        await nextTurn()
        inFlight -= 1
        return status === undefined ? apiAnswer(input, [{ id: LIVE_ROW_ID }]) : new Response('failed', { status })
    }
    const make = request(fetch)
    let settled = 0
    const results: unknown[] = Array.from({ length: history.requests }, () => 'pending')
    const answers = Array.from({ length: history.requests }, async (_, index) => {
        try {
            results[index] = await make()
        } finally {
            settled += 1
        }
    })
    // The clock moves to the next timer only after the turns started so far (including fetch's nextTurn) have finished.
    const done = (): boolean => settled === history.requests
    for (let step = 0; step < 30 && !done(); step += 1) {
        await turnsUntil(done, 20)
        if (!done()) await vi.advanceTimersToNextTimerAsync()
    }
    if (done()) await Promise.all(answers)
    return { sent, mostInFlight, answers: results }
}
async function runTransport(history: TransportHistory, observe: Observe): Promise<void> {
    await withOracleClock({}, async () => {
        const credentials = history.auth === 'token' ? { accessToken: 'tok' } : { clientSecret: 'sec' }
        const ours = await transportRun(history, (fetch) => {
            const options: Options = { clientId: 'cid', ...credentials, fetch, kv: false, ...transportOptions(history) }
            const query = useIgdbQuery('games', options).fields('id').limit(1)
            const batch = useIgdbMultiquery((q) => ({ page: q('games').fields('id').limit(1) }), options)
            return async () => {
                const [error, data] = (await (history.kind === 'rows'
                    ? query.execute()
                    : history.kind === 'count'
                      ? query.count()
                      : batch.execute())) as Answer
                return error === undefined
                    ? summary([undefined, data])
                    : { failed: (error.data as { readonly status?: number }).status }
            }
        })
        const core = await transportRun(history, (fetch) => {
            const transport = { clientId: 'cid', fetch, ...transportOptions(history) }
            const client =
                history.auth === 'token'
                    ? createIgdbClient({ ...transport, accessToken: 'tok' })
                    : createIgdbClient({ ...transport, clientSecret: 'sec' })
            return async () => {
                try {
                    const data: unknown = await (history.kind === 'rows'
                        ? client.query('games').fields('id').limit(1).execute()
                        : history.kind === 'count'
                          ? client.query('games').fields('id').limit(1).count()
                          : client.multiquery((q) => ({ page: q('games').fields('id').limit(1) })))
                    return summary([undefined, data])
                } catch (error) {
                    return { failed: (error as { readonly status?: number }).status }
                }
            }
        })
        observe('requests', sameJson(ours.sent, core.sent) ? 'the core requests' : { ours: ours.sent, core: core.sent })
        observe(
            'most in flight',
            ours.mostInFlight === core.mostInFlight
                ? 'the core most in flight'
                : { ours: ours.mostInFlight, core: core.mostInFlight },
        )
        observe(
            'answers',
            sameJson(ours.answers, core.answers) ? 'the core answers' : { ours: ours.answers, core: core.answers },
        )
    })
}
const TRANSPORT_BASE: TransportHistory = {
    auth: 'token',
    kind: 'rows',
    retry: 2,
    retryDelay: 'absent',
    retryStatusCodes: 'absent',
    rateLimit: 'absent',
    failures: [],
    requests: 1,
}
oracleProperty<TransportHistory, readonly Entry[]>({
    id: 'vitehub/live-transport',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            'For every live request (rows, a count or a multiquery, with an access token or a client secret), made once or twice at once with one query, with the transport options retry, retryDelay (milliseconds or a function), retryStatusCodes and rateLimit given or not, over an API that fails with a series of HTTP statuses before it answers, the requests reach the API as those of a core client that createIgdbClient() makes with the same options and credentials: as many, at the same times, never more in flight at once, and with the same answers (the data, or the status of the failure).',
        authority:
            'JSDoc of ViteHubIgdbOptions retry, retryDelay, retryStatusCodes and rateLimit (the options of createIgdbClient()); JSDoc of createRateLimiter ("Pass the returned instance to createIgdbClient({ ..., rateLimit: createRateLimiter() }) or useIgdbQuery(\'games\', { rateLimit: createRateLimiter() })"); README "Options" (retry, retryDelay, retryStatusCodes and rateLimit and their defaults).',
        limits: 'What the core client does with these options belongs to the transport oracle; this law holds the ViteHub entry points to it. A 429 and its Retry-After are not generated.',
    },
    histories: {
        arbitrary: transportHistory,
        runs: 60,
        fixedSeeds: SEEDS,
        states: [
            'retried',
            'retry delay',
            'delay function',
            'status not retried',
            'own status codes',
            'rate limited',
            'client secret',
            'count',
            'multiquery',
        ],
        constructed: [
            {
                name: 'retried after a delay',
                enters: ['retried', 'retry delay'],
                build: () => ({ ...TRANSPORT_BASE, retryDelay: 250, failures: [503, 500] }),
            },
            {
                name: 'delay function and own status codes',
                enters: ['retried', 'delay function', 'own status codes', 'count'],
                build: () => ({
                    ...TRANSPORT_BASE,
                    kind: 'count',
                    retryDelay: 'function',
                    retryStatusCodes: 'only 418',
                    failures: [418, 418],
                }),
            },
            {
                name: 'status not retried',
                enters: ['status not retried', 'own status codes'],
                build: () => ({ ...TRANSPORT_BASE, retryStatusCodes: 'only 503', failures: [500] }),
            },
            {
                name: 'one at a time',
                enters: ['rate limited', 'client secret', 'multiquery'],
                build: () => ({
                    ...TRANSPORT_BASE,
                    auth: 'secret',
                    kind: 'multiquery',
                    retry: 'absent',
                    rateLimit: 'one at a time',
                    requests: 2,
                }),
            },
        ],
    },
    reached: (history) => {
        const first = history.failures[0]
        const retried = retriesOf(history) > 0 && first !== undefined && retriedStatusesOf(history).includes(first)
        return [
            ...(retried ? ['retried'] : []),
            ...(retried && history.retryDelay === 250 ? ['retry delay'] : []),
            ...(retried && history.retryDelay === 'function' ? ['delay function'] : []),
            ...(retriesOf(history) > 0 && first !== undefined && !retried ? ['status not retried'] : []),
            ...(history.retryStatusCodes !== 'absent' && first !== undefined ? ['own status codes'] : []),
            ...(history.rateLimit !== 'absent' && history.requests === 2 ? ['rate limited'] : []),
            ...(history.auth === 'secret' ? ['client secret'] : []),
            ...(history.kind === 'rows' ? [] : [history.kind]),
        ]
    },
    model: () => [
        ['requests', 'the core requests'],
        ['most in flight', 'the core most in flight'],
        ['answers', 'the core answers'],
    ],
    driver: runTransport,
    check: traceCheck('vitehub/live-transport'),
    calibrations: [
        {
            name: 'the retry delay ignored',
            law: 'vitehub/live-transport',
            history: { constructed: 'retried after a delay' },
            corrupt: (trace) => replaceAt(trace, 'requests', () => ({ ours: [0, 0, 0], core: [0, 250, 500] })),
        },
        {
            name: 'the rate limiter ignored',
            law: 'vitehub/live-transport',
            history: { constructed: 'one at a time' },
            corrupt: (trace) => replaceAt(trace, 'most in flight', () => ({ ours: 2, core: 1 })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Live credentials and token stores.

type KvMode = 'false' | 'absent' | 'true' | 'store' | 'handle' | 'options' | 'token cache'
type Seeded = 'none' | 'default' | 'tokens' | 'tokens p:' | 'handle' | 'token cache'
type Credentials = 'A token' | 'A secret' | 'A other secret' | 'B secret'
// A query held from the start (0 or 1), or one made by its own useIgdbQuery() call, as a request handler makes it.
type Holder = 0 | 1 | 'new'
type CredentialQuery = { readonly client: Holder; readonly credentials: Credentials }
type CredentialHistory = {
    readonly kv: KvMode
    // A token for client A and its first secret that a store already holds, written by another server.
    readonly seeded: Seeded
    readonly queries: readonly CredentialQuery[]
}
const credentialHistory: fc.Arbitrary<CredentialHistory> = fc.record({
    kv: fc.constantFrom<KvMode>('false', 'absent', 'true', 'store', 'handle', 'options', 'token cache'),
    seeded: fc.constantFrom<Seeded>('none', 'none', 'default', 'tokens', 'tokens p:', 'handle', 'token cache'),
    queries: fc.array(
        fc.record({
            client: fc.constantFrom<Holder>(0, 1, 'new'),
            credentials: fc.constantFrom<Credentials>('A token', 'A secret', 'A secret', 'A other secret', 'B secret'),
        }),
        { minLength: 1, maxLength: 6 },
    ),
})
const CREDENTIALS: Record<
    Credentials,
    { readonly clientId: 'A' | 'B'; readonly token?: string; readonly secret?: string }
> = {
    'A token': { clientId: 'A', token: 'tok' },
    'A secret': { clientId: 'A', secret: 's1' },
    'A other secret': { clientId: 'A', secret: 's2' },
    'B secret': { clientId: 'B', secret: 's1' },
}
// Where each kv choice keeps tokens: a store and a key prefix, or the client's own tokenCache.
const TOKEN_STORE: Record<KvMode, Seeded | undefined> = {
    false: undefined,
    absent: 'default',
    true: 'default',
    store: 'tokens',
    handle: 'handle',
    options: 'tokens p:',
    'token cache': 'token cache',
}
// Options that let calls over one fetch share a live core client (maintainer decision D7).
const SHARABLE: Record<KvMode, boolean> = {
    false: true,
    absent: true,
    true: true,
    store: true,
    handle: false,
    options: false,
    'token cache': false,
}
const usesKv = (kv: KvMode): boolean => kv !== 'false' && kv !== 'token cache'
type CredentialStep = {
    readonly clientId: 'A' | 'B'
    readonly authorization: string
    readonly tokenRequests: number
    readonly credentials: Credentials
    // Where the core client came from: the query's own, the ones shared per fetch, or a new one.
    readonly via: 'own' | 'shared' | 'new'
}
function credentialSteps(history: CredentialHistory): { readonly steps: CredentialStep[]; readonly stores: number } {
    const location = TOKEN_STORE[history.kv]
    // The tokens in the clients' store, by client ID and secret.
    const store = new Map<string, string>()
    if (location !== undefined && location === history.seeded) store.set('A|s1', 'seeded')
    // A core client holds the token it requested or read.
    type Core = { token?: string }
    const shared = new Map<string, Core>()
    const held: ({ readonly key: string; readonly core: Core } | undefined)[] = [undefined, undefined]
    const storeMade = [false, false]
    let stores = 0
    const steps = history.queries.map((query): CredentialStep => {
        const { clientId, token, secret } = CREDENTIALS[query.credentials]
        const key = token === undefined ? `${clientId}|${secret}` : `${clientId}|token`
        const own = query.client === 'new' ? undefined : held[query.client]
        let via: CredentialStep['via'] = 'own'
        let core = own?.key === key ? own.core : undefined
        if (core === undefined && SHARABLE[history.kv]) {
            via = 'shared'
            core = shared.get(key)
        }
        if (core === undefined) {
            via = 'new'
            core = {}
            if (SHARABLE[history.kv]) shared.set(key, core)
            // A query makes its KV token store once, with its first client-secret core client.
            if (secret !== undefined && usesKv(history.kv)) {
                if (query.client === 'new') stores += 1
                else if (!storeMade[query.client]) {
                    storeMade[query.client] = true
                    stores += 1
                }
            }
        }
        if (query.client !== 'new') held[query.client] = { key, core }
        let tokenRequests = 0
        if (secret !== undefined && core.token === undefined) {
            const stored = location === undefined ? undefined : store.get(key)
            if (stored === undefined) {
                tokenRequests = 1
                core.token = `oauth-${clientId}-${secret}`
                if (location !== undefined) store.set(key, core.token)
            } else core.token = stored
        }
        return {
            clientId,
            authorization: `Bearer ${secret === undefined ? token : core.token}`,
            tokenRequests,
            credentials: query.credentials,
            via,
        }
    })
    return { steps, stores }
}
function credentialModel(history: CredentialHistory): readonly Entry[] {
    const { steps, stores } = credentialSteps(history)
    return [
        ...steps.flatMap((step, index): Entry[] => [
            [
                `query ${index}`,
                { clientId: step.clientId, authorization: step.authorization, tokenRequests: step.tokenRequests },
            ],
            [`core clients ${index}`, step.via === 'new' ? 1 : 0],
        ]),
        ['token stores made', stores],
    ]
}
let credentialNumber = 0
async function runCredentials(history: CredentialHistory, observe: Observe): Promise<void> {
    credentialNumber += 1
    // Client IDs of this history alone: the shared memory tiers outlive a history.
    const ids = { A: `A${credentialNumber}`, B: `B${credentialNumber}` }
    const label = (text: string | null): string => (text ?? '').replaceAll(ids.A, 'A').replaceAll(ids.B, 'B')
    const data = {
        default: new Map<string, unknown>(),
        tokens: new Map<string, unknown>(),
        handle: new Map<string, unknown>(),
    }
    doubles.kv = createMultiStoreKv(data.default, (name) => (name === 'tokens' ? data.tokens : new Map()))
    const handle = createKvStore(data.handle)
    const tokenCache = createMemoryTokenCache()
    // The key the core client keeps a token under (the transport oracle's law on token keys).
    const seededKey = `igdb:token:v1:${sha256(`${ids.A.length}:${ids.A}:s1`)}`
    const seeded = { accessToken: 'seeded', expiresAt: Date.now() + 3_600_000 }
    if (history.seeded === 'default') data.default.set(seededKey, seeded)
    if (history.seeded === 'tokens') data.tokens.set(seededKey, seeded)
    if (history.seeded === 'tokens p:') data.tokens.set(`p:${seededKey}`, seeded)
    if (history.seeded === 'handle') data.handle.set(seededKey, seeded)
    if (history.seeded === 'token cache') await tokenCache.set(seededKey, seeded)
    let group: Record<string, string> = {}
    let tokenRequests = 0
    const sent: { clientId: string; authorization: string }[] = []
    const fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
        if (urlOf(input) === TOKEN_URL) {
            tokenRequests += 1
            const { clientId, secret } = tokenRequest(init)
            return tokenAnswer(`oauth-${clientId}-${secret}`)
        }
        const headers = new Headers(init?.headers)
        sent.push({ clientId: label(headers.get('Client-ID')), authorization: label(headers.get('Authorization')) })
        return Response.json([{ id: LIVE_ROW_ID }])
    }
    const STORES: Record<KvMode, Options> = {
        false: { kv: false },
        absent: {},
        true: { kv: true },
        store: { kv: 'tokens' },
        handle: { kv: handle },
        options: { kv: { kv: 'tokens', prefix: 'p:' } },
        'token cache': { tokenCache },
    }
    const make = () =>
        useIgdbQuery('games', { env: () => group, fetch, ...STORES[history.kv] })
            .fields('id')
            .limit(1)
    try {
        const held = [make(), make()]
        const storesBefore = doubles.tokenCaches
        for (const [index, query] of history.queries.entries()) {
            const { clientId, token, secret } = CREDENTIALS[query.credentials]
            // The credentials Server Env holds now, read when the query executes.
            group = {
                clientId: ids[clientId],
                ...(token === undefined ? { clientSecret: secret ?? '' } : { accessToken: token }),
            }
            const chosen = query.client === 'new' ? make() : held[query.client]!
            const before = { tokenRequests, sent: sent.length, core: doubles.coreClients }
            try {
                const [error] = (await chosen) as unknown as Answer
                observe(
                    `query ${index}`,
                    error === undefined && sent.length > before.sent
                        ? { ...sent[before.sent], tokenRequests: tokenRequests - before.tokenRequests }
                        : { error: error?.code },
                )
            } catch (error) {
                observe(`query ${index}`, { threw: errorClass(error) })
            }
            observe(`core clients ${index}`, doubles.coreClients - before.core)
        }
        observe('token stores made', doubles.tokenCaches - storesBefore)
    } finally {
        doubles.kv = undefined
    }
}
const credentialHistoryOf = (kv: KvMode, seeded: Seeded, queries: readonly CredentialQuery[]): CredentialHistory => ({
    kv,
    seeded,
    queries,
})
oracleProperty<CredentialHistory, readonly Entry[]>({
    id: 'vitehub/live-credentials',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            'For every token store choice (kv: false, the default store, a store name, a KV handle, KV options with a prefix, or a tokenCache), token another server already stored, and sequence of executions of two held useIgdbQuery() queries and of queries made for one execution, all over one fetch, whose env credentials change between executions, each request carries the client ID and credential resolved when it executes: an access token as it is, and for a client secret a token that is requested only when the core client serving it holds none and the store holds none (a stored token is used as it is), a requested token going to the store. A query keeps the core client of its last credentials; otherwise it uses the core client an earlier query made for the same credentials when its options let core clients be shared (no tokenCache, KV handle or KV options), and else makes a new one. A query makes its KV token store once, with its first client-secret core client.',
        authority:
            'JSDoc of useIgdbQuery ("resolves useServerEnv(), SecretEnv.unseal(), vite-hub/kv token caching, and emulator selection at execution time") and of ViteHubIgdbOptions.kv and tokenCache; README "Token caching"; maintainer decision D7 (live core clients shared per fetch).',
        limits: 'A query whose options keep core clients unshared keeps one core client, so going back to earlier credentials makes a new one, which reads the token from its store; counting core clients and token stores states the current design.',
    },
    histories: {
        arbitrary: credentialHistory,
        runs: 80,
        fixedSeeds: SEEDS,
        states: [
            'token reused',
            'credentials changed',
            'shared core client',
            'token from the store',
            'stored token used',
            'stored elsewhere',
            'query per execution',
            'not shared',
        ],
        constructed: [
            {
                name: 'token reused',
                enters: ['token reused', 'credentials changed', 'shared core client'],
                build: () =>
                    credentialHistoryOf('false', 'none', [
                        { client: 0, credentials: 'A secret' },
                        { client: 0, credentials: 'A secret' },
                        { client: 0, credentials: 'A other secret' },
                        { client: 0, credentials: 'B secret' },
                        { client: 0, credentials: 'A token' },
                        { client: 0, credentials: 'A secret' },
                    ]),
            },
            {
                name: 'shared across queries',
                enters: ['shared core client', 'query per execution'],
                build: () =>
                    credentialHistoryOf('absent', 'none', [
                        { client: 0, credentials: 'A secret' },
                        { client: 1, credentials: 'A secret' },
                        { client: 'new', credentials: 'B secret' },
                        { client: 1, credentials: 'B secret' },
                        { client: 'new', credentials: 'A secret' },
                    ]),
            },
            {
                name: 'stored token used',
                enters: ['stored token used'],
                build: () =>
                    credentialHistoryOf('store', 'tokens', [
                        { client: 1, credentials: 'A secret' },
                        { client: 0, credentials: 'A secret' },
                    ]),
            },
            {
                name: 'stored elsewhere',
                enters: ['stored elsewhere'],
                build: () => credentialHistoryOf('options', 'tokens', [{ client: 0, credentials: 'A secret' }]),
            },
            {
                name: 'handle store',
                enters: ['stored token used', 'not shared'],
                build: () =>
                    credentialHistoryOf('handle', 'handle', [
                        { client: 0, credentials: 'A token' },
                        { client: 0, credentials: 'A secret' },
                        { client: 'new', credentials: 'A secret' },
                    ]),
            },
            {
                name: 'token cache option',
                enters: ['stored token used', 'token from the store', 'not shared'],
                build: () =>
                    credentialHistoryOf('token cache', 'token cache', [
                        { client: 0, credentials: 'A secret' },
                        { client: 1, credentials: 'B secret' },
                        { client: 0, credentials: 'B secret' },
                    ]),
            },
        ],
    },
    reached: (history) => {
        const { steps } = credentialSteps(history)
        const states = new Set<string>()
        const previous: (Credentials | undefined)[] = [undefined, undefined]
        const seen = new Set<Credentials>()
        for (const [index, step] of steps.entries()) {
            const { client } = history.queries[index]!
            const secret = CREDENTIALS[step.credentials].secret !== undefined
            if (client === 'new') states.add('query per execution')
            else {
                const before = previous[client]
                if (before !== undefined && before !== step.credentials) states.add('credentials changed')
                previous[client] = step.credentials
            }
            if (secret && step.via === 'own') states.add('token reused')
            if (step.via === 'shared') states.add('shared core client')
            if (step.authorization === 'Bearer seeded') states.add('stored token used')
            else if (secret && step.via === 'new' && step.tokenRequests === 0) states.add('token from the store')
            if (!SHARABLE[history.kv] && step.via === 'new' && seen.has(step.credentials)) states.add('not shared')
            seen.add(step.credentials)
        }
        const location = TOKEN_STORE[history.kv]
        if (
            history.seeded !== 'none' &&
            location !== history.seeded &&
            history.queries.some((query) => query.credentials === 'A secret')
        )
            states.add('stored elsewhere')
        return [...states]
    },
    model: credentialModel,
    driver: runCredentials,
    check: traceCheck('vitehub/live-credentials'),
    calibrations: [
        {
            name: 'a token requested for every query',
            law: 'vitehub/live-credentials',
            history: { constructed: 'token reused' },
            corrupt: (trace) => replaceAt(trace, 'query 1', (value) => ({ ...(value as object), tokenRequests: 1 })),
        },
        {
            name: 'the stored token ignored',
            law: 'vitehub/live-credentials',
            history: { constructed: 'stored token used' },
            corrupt: (trace) =>
                replaceAt(trace, 'query 0', () => ({
                    clientId: 'A',
                    authorization: 'Bearer oauth-A-s1',
                    tokenRequests: 1,
                })),
        },
        {
            name: 'a query of its own makes a new core client',
            law: 'vitehub/live-credentials',
            history: { constructed: 'shared across queries' },
            corrupt: (trace) => replaceAt(trace, 'core clients 4', () => 1),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Core clients shared per fetch.

type ShareKv = 'absent' | 'false' | 'true' | 'tokens' | '0' | '1'
type Unshared = 'none' | 'tokenCache' | 'retryDelay' | 'retryStatusCodes' | 'rateLimit' | 'kv handle' | 'kv options'
type ShareCall = {
    readonly secret: number
    readonly fetch: 'first' | 'second'
    readonly baseURL: 'absent' | 'proxy' | 'proxy/'
    readonly timeout: 'absent' | 5000 | 8000
    readonly retry: 'absent' | 1 | 2 | false
    readonly kv: ShareKv
    readonly unshared: Unshared
    // The call's query runs once more after every call has run.
    readonly later: boolean
}
const shareCall: fc.Arbitrary<ShareCall> = fc.record({
    secret: weighted([4, fc.integer({ min: 0, max: 2 })], [1, fc.integer({ min: 0, max: 39 })]),
    fetch: fc.constantFrom('first' as const, 'first' as const, 'first' as const, 'second' as const),
    baseURL: fc.constantFrom('absent' as const, 'absent' as const, 'proxy' as const, 'proxy/' as const),
    timeout: fc.constantFrom('absent' as const, 'absent' as const, 5000 as const, 8000 as const),
    retry: fc.constantFrom('absent' as const, 'absent' as const, 1 as const, 2 as const, false as const),
    kv: fc.constantFrom<ShareKv>('absent', 'false', 'true', 'tokens', '0', '1'),
    later: weighted([3, fc.constant(false)], [1, fc.constant(true)]),
    unshared: weighted(
        [5, fc.constant<Unshared>('none')],
        [
            1,
            fc.constantFrom<Unshared>(
                'tokenCache',
                'retryDelay',
                'retryStatusCodes',
                'rateLimit',
                'kv handle',
                'kv options',
            ),
        ],
    ),
})
// Where a call keeps tokens: nowhere (kv: false), a KV store by name and prefix, or a tokenCache of its own.
function storeOfCall(call: ShareCall, index: number): string | undefined {
    if (call.unshared === 'tokenCache') return `tokenCache of call ${index}`
    if (call.unshared === 'kv handle') return 'handle'
    if (call.unshared === 'kv options') return 'store tokens, prefix p:'
    if (call.kv === 'false') return undefined
    return call.kv === 'absent' || call.kv === 'true' ? 'default store' : `store ${call.kv}`
}
const MAX_SHARED = 32
type ShareStep = { readonly made: 0 | 1; readonly tokenRequests: 0 | 1; readonly url: string }
// How a call came by its core client: one kept for its setup (the oldest of a full set, or another), a new one for a
// setup never kept or one dropped from the set, or one of its own for options that are never shared.
type SharePath = 'kept' | 'kept as the oldest of 32' | 'new' | 'new after it was dropped' | 'unshared'
// Everything that sets a core client up: credentials, base URL as given, timeout, retry and token store.
const setupOf = (call: ShareCall, index: number): string =>
    JSON.stringify([call.secret, call.baseURL, call.timeout, call.retry, storeOfCall(call, index) ?? null])
// The model: core clients that may be shared are kept per fetch by their setup, the 32 made last; a call uses a kept
// one, which holds its token, or makes one, which reads the token from its store or requests it. A query run again
// keeps its own core client and token, kept per fetch or not.
type Shared = {
    readonly steps: readonly { readonly step: ShareStep; readonly path: SharePath }[]
    readonly kept: { readonly first: ReadonlySet<string>; readonly second: ReadonlySet<string> }
}
function shareModel(calls: readonly ShareCall[]): readonly Entry[] {
    const { steps } = shareSteps(calls)
    return [
        ...steps.map(({ step }, index): Entry => [`call ${index}`, step]),
        ...calls.flatMap((call, index): Entry[] =>
            call.later ? [[`again ${index}`, { made: 0, tokenRequests: 0, url: steps[index]!.step.url }]] : [],
        ),
    ]
}
function shareSteps(calls: readonly ShareCall[]): Shared {
    const kept = { first: new Set<string>(), second: new Set<string>() }
    const everKept = { first: new Set<string>(), second: new Set<string>() }
    const held = new Map<string, Set<number>>()
    const steps = calls.map((call, index): Shared['steps'][number] => {
        const store = storeOfCall(call, index)
        const url = `${call.baseURL === 'absent' ? 'https://api.igdb.com/v4' : 'https://proxy.example/v4'}/games`
        const setup = setupOf(call, index)
        const bucket = kept[call.fetch]
        let path: SharePath = 'unshared'
        if (call.unshared === 'none') {
            if (bucket.has(setup)) {
                const oldest = bucket.size === MAX_SHARED && bucket.values().next().value === setup
                return { step: { made: 0, tokenRequests: 0, url }, path: oldest ? 'kept as the oldest of 32' : 'kept' }
            }
            path = everKept[call.fetch].has(setup) ? 'new after it was dropped' : 'new'
            everKept[call.fetch].add(setup)
            if (bucket.size >= MAX_SHARED) bucket.delete(bucket.values().next().value as string)
            bucket.add(setup)
        }
        const tokens = store === undefined ? undefined : (held.get(store) ?? new Set<number>())
        if (store !== undefined && tokens !== undefined) held.set(store, tokens)
        const tokenRequests = tokens?.has(call.secret) === true ? 0 : 1
        tokens?.add(call.secret)
        return { step: { made: 1, tokenRequests, url }, path }
    })
    return { steps, kept }
}
let shareNumber = 0
async function runShare(calls: readonly ShareCall[], observe: Observe): Promise<void> {
    shareNumber += 1
    // A client ID of this history alone: the shared memory tiers of the token stores outlive a history.
    const clientId = `S${shareNumber}`
    const maps = new Map<string, Map<string, unknown>>()
    const mapOf = (name: string): Map<string, unknown> => {
        const existing = maps.get(name)
        if (existing !== undefined) return existing
        const made = new Map<string, unknown>()
        maps.set(name, made)
        return made
    }
    doubles.kv = createMultiStoreKv(mapOf('default'), (name) => mapOf(`store ${name}`))
    const handle = createKvStore(mapOf('handle'))
    let tokenRequests = 0
    const urls: string[] = []
    const makeFetch =
        () =>
        async (input: unknown, init?: RequestInit): Promise<Response> => {
            if (urlOf(input) === TOKEN_URL) {
                tokenRequests += 1
                const { secret } = tokenRequest(init)
                return tokenAnswer(`oauth-${secret}`)
            }
            urls.push(urlOf(input))
            return Response.json([{ id: LIVE_ROW_ID }])
        }
    const fetches = { first: makeFetch(), second: makeFetch() }
    const UNSHARED: Record<Unshared, () => Options> = {
        none: () => ({}),
        tokenCache: () => ({ tokenCache: createMemoryTokenCache() }),
        retryDelay: () => ({ retryDelay: 0 }),
        retryStatusCodes: () => ({ retryStatusCodes: [503] }),
        rateLimit: () => ({ rateLimit: createRateLimiter() }),
        'kv handle': () => ({ kv: handle }),
        'kv options': () => ({ kv: { kv: 'tokens', prefix: 'p:' } }),
    }
    const KV: Record<ShareKv, Options> = {
        absent: {},
        false: { kv: false },
        true: { kv: true },
        tokens: { kv: 'tokens' },
        0: { kv: '0' },
        1: { kv: '1' },
    }
    const run = async (checkpoint: string, query: PromiseLike<unknown>): Promise<void> => {
        const before = { core: doubles.coreClients, tokenRequests, urls: urls.length }
        try {
            const [error] = (await query) as Answer
            observe(
                checkpoint,
                error === undefined
                    ? {
                          made: doubles.coreClients - before.core,
                          tokenRequests: tokenRequests - before.tokenRequests,
                          url: urls[before.urls],
                      }
                    : { error: error.code },
            )
        } catch (error) {
            observe(checkpoint, { threw: errorClass(error) })
        }
    }
    try {
        const queries = calls.map((call) =>
            useIgdbQuery('games', {
                clientId,
                clientSecret: `s${call.secret}`,
                fetch: fetches[call.fetch],
                ...(call.unshared === 'tokenCache' ? {} : KV[call.kv]),
                ...(call.baseURL === 'absent' ? {} : { baseURL: BASE_URLS[call.baseURL] }),
                ...(call.timeout === 'absent' ? {} : { timeout: call.timeout }),
                ...(call.retry === 'absent' ? {} : { retry: call.retry }),
                ...UNSHARED[call.unshared](),
            })
                .fields('id')
                .limit(1),
        )
        for (const [index, query] of queries.entries()) await run(`call ${index}`, query)
        for (const [index, query] of queries.entries()) if (calls[index]!.later) await run(`again ${index}`, query)
    } finally {
        doubles.kv = undefined
    }
}
const SHARE_CALL: ShareCall = {
    secret: 0,
    fetch: 'first',
    baseURL: 'absent',
    timeout: 'absent',
    retry: 'absent',
    kv: 'false',
    unshared: 'none',
    later: false,
}
// Calls for secrets from to from + count - 1, each made once.
const distinct = (count: number, from = 0): ShareCall[] =>
    Array.from({ length: count }, (_, at) => ({ ...SHARE_CALL, secret: from + at }))
oracleProperty<readonly ShareCall[], readonly Entry[]>({
    id: 'vitehub/shared-live-clients',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            'For every sequence of executions of useIgdbQuery() queries with a client secret, each with its own options over one of two fetch functions, an execution uses the core client an earlier execution made, with the token it holds and no new token request, exactly when both pass the same fetch, credentials, base URL, timeout, retry and token store (kv: false, the default store for kv: true or no kv, or a store by its name) and neither passes a tokenCache, retryDelay, retryStatusCodes, rateLimit, a KV handle or KV options, while that core client is among the 32 made last for the fetch; otherwise it makes a new core client, which uses the token its store holds and else requests one, and each request goes to the base URL of its options. A query run again after all of them uses its own core client and token again, whether the fetch still keeps that core client or not.',
        authority:
            'Maintainer decision D7 ("Workers per-fetch cache sharing is a law"); src/vitehub/client.ts canShareLiveClient and MAX_SHARED_CLIENTS_PER_FETCH; JSDoc of ViteHubIgdbOptions.kv ("store name"); maintainer decisions D3 and E3 (the bounds of the shared stores are laws).',
        limits: 'Two spellings of one base URL, and a timeout or retry equal to the default, do not share a core client: the current design. The fetch is always given: sharing over the global fetch is not generated.',
    },
    histories: {
        // Long enough for the constructed histories that fill the set of 32; generated ones stay short.
        arbitrary: fc.array(shareCall, { minLength: 1, maxLength: MAX_SHARED + 3 }),
        runs: 80,
        fixedSeeds: SEEDS,
        states: [
            'shared',
            'apart by setup',
            'apart by fetch',
            'never shared',
            'token from the store',
            'default store spelled two ways',
            'store names apart from kv flags',
            'kept at the bound',
            'evicted',
            'run again',
            'run again after it was dropped',
        ],
        constructed: [
            {
                name: 'apart by setup',
                enters: ['shared', 'apart by setup', 'apart by fetch'],
                build: () => [
                    SHARE_CALL,
                    SHARE_CALL,
                    { ...SHARE_CALL, timeout: 5000 },
                    { ...SHARE_CALL, timeout: 8000 },
                    { ...SHARE_CALL, retry: 1 },
                    { ...SHARE_CALL, retry: 2 },
                    { ...SHARE_CALL, baseURL: 'proxy' },
                    { ...SHARE_CALL, baseURL: 'proxy/' },
                    { ...SHARE_CALL, fetch: 'second' },
                ],
            },
            {
                name: 'run again after it was dropped',
                enters: ['run again', 'run again after it was dropped', 'shared'],
                build: () => [
                    { ...SHARE_CALL, later: true },
                    { ...SHARE_CALL, later: true },
                    { ...SHARE_CALL, unshared: 'rateLimit', later: true },
                    ...distinct(MAX_SHARED, 1),
                ],
            },
            {
                name: 'never shared',
                enters: ['never shared', 'token from the store'],
                build: () => [
                    { ...SHARE_CALL, kv: 'true', unshared: 'rateLimit' },
                    { ...SHARE_CALL, kv: 'true', unshared: 'rateLimit' },
                    { ...SHARE_CALL, unshared: 'tokenCache' },
                    { ...SHARE_CALL, unshared: 'kv options' },
                    { ...SHARE_CALL, unshared: 'kv options' },
                ],
            },
            {
                name: 'default store spelled two ways',
                enters: ['default store spelled two ways', 'shared'],
                build: () => [
                    { ...SHARE_CALL, kv: 'absent' },
                    { ...SHARE_CALL, kv: 'true' },
                ],
            },
            {
                name: 'store names apart from kv flags',
                enters: ['store names apart from kv flags', 'token from the store'],
                build: () => [
                    { ...SHARE_CALL, kv: 'false' },
                    { ...SHARE_CALL, kv: '0' },
                    { ...SHARE_CALL, kv: '0', unshared: 'retryDelay' },
                    { ...SHARE_CALL, kv: 'true' },
                    { ...SHARE_CALL, kv: '1' },
                ],
            },
            {
                name: 'kept at the bound',
                enters: ['kept at the bound', 'shared'],
                build: () => [...distinct(MAX_SHARED), { ...SHARE_CALL, secret: 1 }, SHARE_CALL],
            },
            {
                name: 'evicted',
                enters: ['evicted', 'shared'],
                build: () => [...distinct(MAX_SHARED + 1), SHARE_CALL, { ...SHARE_CALL, secret: 2 }],
            },
        ],
    },
    reached: (calls) => {
        const states = new Set<string>()
        const PATH_STATES: Partial<Record<SharePath, string>> = {
            'kept as the oldest of 32': 'kept at the bound',
            'new after it was dropped': 'evicted',
        }
        const { steps, kept } = shareSteps(calls)
        for (const [index, { step, path }] of steps.entries()) {
            const call = calls[index]!
            if (call.later) {
                states.add('run again')
                if (path === 'unshared' || !kept[call.fetch].has(setupOf(call, index)))
                    states.add('run again after it was dropped')
            }
            // Earlier shareable calls for the same secret and their setups.
            const earlier = calls
                .slice(0, index)
                .map((other, at) => ({ other, setup: setupOf(other, at) }))
                .filter(({ other }) => other.secret === call.secret && other.unshared === 'none')
            const setup = setupOf(call, index)
            const pathState = PATH_STATES[path]
            if (pathState !== undefined) states.add(pathState)
            if (step.made === 0) states.add('shared')
            if (step.made === 0 && earlier.some(({ other, setup: their }) => their === setup && other.kv !== call.kv))
                states.add('default store spelled two ways')
            if (step.made === 1 && step.tokenRequests === 0) states.add('token from the store')
            if (path === 'unshared' && calls.slice(0, index).some((other) => other.secret === call.secret))
                states.add('never shared')
            if (path === 'new' && earlier.some(({ other }) => other.fetch !== call.fetch)) states.add('apart by fetch')
            if (path === 'new' && earlier.some(({ other }) => other.fetch === call.fetch)) states.add('apart by setup')
            const flag = call.kv === '0' ? ['false'] : call.kv === '1' ? ['true', 'absent'] : []
            if (
                path === 'new' &&
                earlier.some(
                    ({ other }) =>
                        other.fetch === call.fetch &&
                        flag.includes(other.kv) &&
                        setupOf({ ...other, kv: call.kv }, index) === setup,
                )
            )
                states.add('store names apart from kv flags')
        }
        return [...states]
    },
    model: shareModel,
    driver: runShare,
    check: traceCheck('vitehub/shared-live-clients'),
    calibrations: [
        {
            name: 'a core client shared across timeouts',
            law: 'vitehub/shared-live-clients',
            history: { constructed: 'apart by setup' },
            corrupt: (trace) =>
                replaceAt(trace, 'call 2', (value) => ({ ...(value as object), made: 0, tokenRequests: 0 })),
        },
        {
            name: 'the bound off by one',
            law: 'vitehub/shared-live-clients',
            history: { constructed: 'evicted' },
            corrupt: (trace) =>
                replaceAt(trace, `call ${MAX_SHARED + 1}`, (value) => ({
                    ...(value as object),
                    made: 0,
                    tokenRequests: 0,
                })),
        },
    ],
})
