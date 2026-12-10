/*
This oracle owns how the entry points of `@liry24/igdb/vitehub` answer: `useIgdbQuery(endpoint, options)`,
`useIgdbMultiquery(callback, options)` and `useIgdbMode(options)`. It covers the options they accept, which source
answers a request (an emulator that `@liry24/igdb/testing` installed, an emulator the options name, the IGDB API with the
resolved credentials, or nobody), how a `ViteHubIgdbQuery` or `ViteHubIgdbMultiQuery` replays onto the client that
answers it, how cached live requests share one request, how `paginate()` walks pages, and how calls over one fetch share
a live core client and its token. It owns `src/vitehub/client.ts`.

```ts
useIgdbMode({ env: 'igdb', emulator: 'fallback' }) // 'live' | 'emulator' | 'unconfigured'
const [error, rows] = await useIgdbQuery('games', options).fields('name').where((g) => eq(g.id, 1)).limit(5)
const [, batch] = await useIgdbMultiquery((q) => ({ top: q('games').limit(3) }), options)
await useIgdbQuery('games', options).limit(1).cache({ maxAge: 60, staleIfError: 600 }).execute({ signal })
for await (const [error, page] of useIgdbQuery('games', options).paginate({ pageSize: 50 })) {}
```

The laws. Every entry point throws a TypeError exactly when an option is invalid: a timeout that is not a positive
number up to 2147483647, both accessToken and clientSecret, a tokenCache without get/set/delete or beside accessToken or
kv, a kv that is no boolean, string or object, a fetch that is no function, an emulator that is no boolean, "fallback"
or object, the removed `dev`, a transport option createIgdbClient() rejects, or a multiquery callback that is no
function (tests/vitehub.test.ts "still throws programming errors synchronously and rejects invalid options"; JSDoc of
ViteHubIgdbOptions). `useIgdbMode()` names the source by this precedence, and an execution uses that same source: an
installed testing emulator; `emulator: true` or an emulator or its options; a true `emulator` flag of the env group
unless `emulator: false`; the API with a usable client ID and an access token (unless a client secret is given
explicitly) or a client secret, where an access token and a client secret that both come from the env group are a
TypeError; the built-in emulator for `emulator: 'fallback'` when the group has no flag; otherwise nobody, and the request
answers IGDB_CONFIG_MISSING (tests "reports the answering source with mode() and agrees with execution", "applies a
declared env emulator flag wherever it is set, below the emulator option", "throws from mode() and execution alike when
env supplies both credential modes"; JSDoc of useIgdbMode). A query chain builds the text and count text the core
query builder builds for the same chain, leaves every earlier query as it was, a multiquery built from it builds what
the core multiquery builds, and each answers what the core client answers over an equal emulator. A cached live request
(rows, a count or a multiquery) runs one request for all callers while it is in flight, under the key of its base URL,
endpoint and body, answers from the stored rows while they are fresh (maxAge) and, after a failure, for staleIfError
seconds more, maps a failure to its Result error otherwise, and a caller whose signal aborts gets IGDB_ABORTED at once
while the shared request goes on for the others (JSDoc of ViteHubIgdbQuery.cache; tests "caches live results under the
endpoint and a SHA-256 of the query body", "shares one in-flight request across callers and keeps it running when a
caller aborts"). `paginate()` checks its options when called and walks pages as the core paginate() does, yielding
Result tuples and ending after an error tuple (JSDoc of ViteHubIgdbQuery.paginate). A live request reaches the API as a
core client made with the same retry, retryDelay, retryStatusCodes and rateLimit would send it (JSDoc of
ViteHubIgdbOptions and createRateLimiter). Calls over one fetch share a live core client, and the token it holds, when
their credentials, base URL, timeout, retry and token store agree and their options allow sharing, up to the 32 made
last, and a query run again keeps its own (maintainer decision D7).

How the oracle knows. The option law lists the rules each generated options object breaks. The source law replays the
precedence over explicit options and an env group read from `useServerEnv()` (replaced by a stand-in), an env object
or an env function; a fetch stand-in answers the API with a marker row and records the credentials it was sent, and a
token request with a token derived from the client secret. The chain law runs the same chain through the core client
over an equal emulator in the driver and compares. The cache law replaces `vite-hub/cache` with a stand-in that keeps
its documented rules (fresh for maxAge, shared while in flight, staleIfError after a failure) and records the keys it is
given, and a fetch that answers when the history says so, under a controlled clock. The paginate law answers pages from
a stand-in API and compares each request body with the core builder's. The sharing laws count the core clients and
token requests each call makes, over KV stores kept in maps.

Limits. The message of a TypeError, and which rule it names when several are broken, are outside the laws (maintainer
decision B6). Whether a client secret given explicitly should hide an env access token is the current design. The
fixtures the built-in emulator answers with are read from `defaultEmulatorDataset`. Two spellings of one base URL, or a
timeout equal to the default, do not share a core client: the current design.
*/
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'

import { oracleProperty, useOracleClock, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbEmulator, defaultEmulatorDataset } from '../../src/emulator.ts'
import { asc, createIgdbClient, createMemoryTokenCache, createRateLimiter, desc, eq } from '../../src/index.ts'
import { resetIgdbEmulator, setIgdbEmulator } from '../../src/testing.ts'
import { useIgdbMode, useIgdbMultiquery, useIgdbQuery } from '../../src/vitehub.ts'
import {
    compareTrace,
    errorClass,
    outcome as outcomeOf,
    replaceAt,
    SEEDS,
    settled as settledOf,
    type Entry,
} from './support.ts'

type Observe = (checkpoint: string, value: unknown) => void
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
// The core client and the KV token cache as they are, counting how many the entry points make.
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
// vite-hub/cache by its documented rules: rows stored per key with their time and fresh for maxAge seconds, one run
// shared while it is in flight, and the stored rows served for staleIfError seconds more when a run fails.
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
                // A store that fails rejects the run with its own error, which is no IGDB failure.
                if (doubles.storageFails) throw new Error('storage failed')
                stored.set(key, { value, at: Date.now() })
                return value
            })()
            pending.set(key, run)
            return run
        }
    },
}))

const TOKEN_URL = 'https://id.twitch.tv/oauth2/token'
const urlOf = (input: unknown): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
// Real turns of the event loop, which the controlled clock does not fake, until `done` or the turns run out.
async function turnsUntil(done: () => boolean, turns = 200): Promise<void> {
    for (let turn = 0; turn < turns && !done(); turn += 1) await nextTurn()
}
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
type Rows = readonly { readonly id: unknown }[]
type Answer = readonly [{ readonly code: string; readonly data: unknown } | undefined, unknown?]
// A Result tuple by what it answers: an error, the row IDs of rows, a count, or the row IDs of the multiquery `page`.
function summary([error, data]: Answer): unknown {
    if (error !== undefined) return { error: error.code, data: error.data }
    if (typeof data === 'number') return { count: data }
    if (Array.isArray(data)) return { rows: (data as Rows).map((row) => row.id) }
    return { page: (data as { readonly page: Rows }).page.map((row) => row.id) }
}
// The API's answer to a request for rows, for their count, or for a multiquery of one query named `page`.
function apiAnswer(input: unknown, rows: Rows, count = rows.length): Response {
    const url = urlOf(input)
    if (url.endsWith('/count')) return Response.json({ count })
    if (url.endsWith('/multiquery')) return Response.json([{ name: 'page', result: rows }])
    return Response.json(rows)
}
// The client secret a token request carries, and the token the stand-in answers it with.
function tokenRequest(init: RequestInit | undefined): { readonly clientId: string; readonly secret: string } {
    const body = init?.body
    const params = body instanceof URLSearchParams ? body : new URLSearchParams(typeof body === 'string' ? body : '')
    return { clientId: params.get('client_id') ?? '', secret: params.get('client_secret') ?? '' }
}
const tokenAnswer = (token: string): Response =>
    Response.json({ access_token: token, expires_in: 3600, token_type: 'bearer' })
// A KV store over a map, answering with [error, value] tuples as vite-hub/kv does.
const kvStore = (data: Map<string, unknown>) => ({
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
const LIVE_ROW_ID = 5

// ---------------------------------------------------------------------------------------------------------------
// Options.

type TransportChoice =
    | 'absent'
    | 'valid'
    | 'http remote baseURL'
    | 'negative retry'
    | 'negative retryDelay'
    | 'status 99'
    | 'foreign rateLimit'
type EntryPoint = 'query' | 'multiquery' | 'mode' | 'multiquery without a callback'
type OptionsHistory = {
    readonly entry: EntryPoint
    readonly timeout: 'absent' | 25 | 'max' | 0 | -1 | 'NaN' | 'too long' | 'text'
    readonly credential: 'none' | 'accessToken' | 'clientSecret' | 'both'
    readonly tokenCache: 'absent' | 'cache' | 'not a cache'
    readonly kv: 'absent' | 'false' | 'true' | 'store' | 'handle' | 'options' | 'number'
    readonly fetch: 'absent' | 'function' | 'text'
    readonly emulator: 'absent' | 'true' | 'false' | 'fallback' | 'auto' | 'options' | 'number' | 'null'
    readonly dev: 'absent' | 'true' | 'false'
    readonly transport: TransportChoice
}
const optionsHistory: fc.Arbitrary<OptionsHistory> = fc.record({
    entry: fc.constantFrom<EntryPoint>('query', 'multiquery', 'mode', 'query', 'multiquery without a callback'),
    timeout: fc.oneof(
        { weight: 3, arbitrary: fc.constant('absent' as const) },
        { weight: 1, arbitrary: fc.constantFrom(25 as const, 'max' as const, 0 as const, -1 as const, 'NaN' as const) },
        { weight: 1, arbitrary: fc.constantFrom('too long' as const, 'text' as const) },
    ),
    credential: fc.constantFrom('none' as const, 'accessToken' as const, 'clientSecret' as const, 'both' as const),
    tokenCache: fc.oneof(
        { weight: 3, arbitrary: fc.constant('absent' as const) },
        { weight: 1, arbitrary: fc.constantFrom('cache' as const, 'not a cache' as const) },
    ),
    kv: fc.constantFrom(
        'absent' as const,
        'false' as const,
        'true' as const,
        'store' as const,
        'handle' as const,
        'options' as const,
        'number' as const,
    ),
    fetch: fc.constantFrom('absent' as const, 'function' as const, 'text' as const),
    emulator: fc.constantFrom(
        'absent' as const,
        'true' as const,
        'false' as const,
        'fallback' as const,
        'auto' as const,
        'options' as const,
        'number' as const,
        'null' as const,
    ),
    dev: fc.oneof(
        { weight: 4, arbitrary: fc.constant('absent' as const) },
        { weight: 1, arbitrary: fc.constantFrom('true' as const, 'false' as const) },
    ),
    transport: fc.oneof(
        { weight: 3, arbitrary: fc.constantFrom<TransportChoice>('absent', 'valid') },
        {
            weight: 1,
            arbitrary: fc.constantFrom<TransportChoice>(
                'http remote baseURL',
                'negative retry',
                'negative retryDelay',
                'status 99',
                'foreign rateLimit',
            ),
        },
    ),
})
// The rules an options object and its entry point break, by name.
function brokenRules(history: OptionsHistory): readonly string[] {
    const tokenGiven = history.credential === 'accessToken' || history.credential === 'both'
    const broken: string[] = []
    if (history.timeout !== 'absent' && history.timeout !== 25 && history.timeout !== 'max') broken.push('timeout')
    if (history.credential === 'both') broken.push('one credential')
    if (history.tokenCache === 'not a cache') broken.push('tokenCache shape')
    if (history.tokenCache !== 'absent' && tokenGiven) broken.push('tokenCache with accessToken')
    if (history.tokenCache !== 'absent' && history.kv !== 'absent' && history.kv !== 'false')
        broken.push('tokenCache with kv')
    if (history.kv === 'number') broken.push('kv')
    if (history.fetch === 'text') broken.push('fetch')
    if (['auto', 'number', 'null'].includes(history.emulator)) broken.push('emulator')
    if (history.dev !== 'absent') broken.push('dev')
    if (history.transport !== 'absent' && history.transport !== 'valid') broken.push('transport')
    if (history.entry === 'multiquery without a callback') broken.push('callback')
    return broken
}
const OPTION_VALUES = {
    timeout: { 25: 25, max: 2_147_483_647, 0: 0, '-1': -1, NaN: Number.NaN, 'too long': 2_147_483_648, text: '10' },
    kv: {
        false: false,
        true: true,
        store: 'tokens',
        handle: { get: () => undefined, set: () => undefined, delete: () => undefined },
        options: { prefix: 'p:' },
        number: 5,
    },
    emulator: {
        true: true,
        false: false,
        fallback: 'fallback',
        auto: 'auto',
        options: { mode: 'replace' },
        number: 5,
        null: null,
    },
} as const
// Transport options as createIgdbClient() takes them: all of them valid, or one of them broken.
const TRANSPORT_OPTIONS: Record<Exclude<TransportChoice, 'absent'>, () => Record<string, unknown>> = {
    valid: () => ({
        baseURL: 'https://proxy.example/v4/',
        retry: 2,
        retryDelay: () => 100,
        retryStatusCodes: [503],
        rateLimit: createRateLimiter(),
    }),
    'http remote baseURL': () => ({ baseURL: 'http://proxy.example/v4' }),
    'negative retry': () => ({ retry: -1 }),
    'negative retryDelay': () => ({ retryDelay: -1 }),
    'status 99': () => ({ retryStatusCodes: [99] }),
    'foreign rateLimit': () => ({ rateLimit: {} }),
}
function optionsOf(history: OptionsHistory): Record<string, unknown> {
    const options: Record<string, unknown> = {}
    if (history.timeout !== 'absent') options.timeout = OPTION_VALUES.timeout[history.timeout]
    if (history.credential === 'accessToken' || history.credential === 'both') options.accessToken = 'tok'
    if (history.credential === 'clientSecret' || history.credential === 'both') options.clientSecret = 'sec'
    if (history.tokenCache === 'cache') options.tokenCache = createMemoryTokenCache()
    if (history.tokenCache === 'not a cache') options.tokenCache = { get: () => undefined }
    if (history.kv !== 'absent') options.kv = OPTION_VALUES.kv[history.kv]
    if (history.fetch === 'function') options.fetch = async () => Response.json([])
    if (history.fetch === 'text') options.fetch = 'fetch'
    if (history.emulator !== 'absent') options.emulator = OPTION_VALUES.emulator[history.emulator]
    if (history.dev !== 'absent') options.dev = history.dev === 'true'
    return history.transport === 'absent' ? options : { ...options, ...TRANSPORT_OPTIONS[history.transport]() }
}
// Each entry point of @liry24/igdb/vitehub, given the options.
const ENTRY_POINTS: Record<EntryPoint, (options: Record<string, unknown>) => unknown> = {
    query: (options) => useIgdbQuery('games', options),
    multiquery: (options) => useIgdbMultiquery((q) => ({ page: q('games') }), options),
    mode: (options) => useIgdbMode(options),
    'multiquery without a callback': (options) => useIgdbMultiquery('games' as never, options),
}
const VALID_OPTIONS: OptionsHistory = {
    entry: 'query',
    timeout: 25,
    credential: 'clientSecret',
    tokenCache: 'cache',
    kv: 'false',
    fetch: 'function',
    emulator: 'fallback',
    dev: 'absent',
    transport: 'absent',
}
const OPTION_STATES = [
    'valid',
    'one broken rule',
    'several broken rules',
    'removed dev option',
    'transport options',
    'multiquery',
    'mode',
] as const
// Each rule broken alone over the valid options, so that its own check is the only one that can throw.
const SOLE_RULES: Record<string, Partial<OptionsHistory>> = {
    timeout: { timeout: 'NaN' },
    'one credential': { credential: 'both', tokenCache: 'absent' },
    'tokenCache shape': { tokenCache: 'not a cache' },
    'tokenCache with accessToken': { credential: 'accessToken' },
    'tokenCache with kv': { kv: 'true' },
    kv: { tokenCache: 'absent', kv: 'number' },
    fetch: { fetch: 'text' },
    emulator: { emulator: 'null' },
    'http remote baseURL': { transport: 'http remote baseURL' },
    'negative retry': { transport: 'negative retry' },
    'negative retryDelay': { transport: 'negative retryDelay' },
    'status 99': { transport: 'status 99' },
    'foreign rateLimit': { transport: 'foreign rateLimit' },
}
oracleProperty<OptionsHistory, readonly Entry[]>({
    id: 'vitehub/options',
    owns: ['src/vitehub/client.ts', 'src/vitehub/shared.ts'],
    law: {
        statement:
            'For every options object and entry point (useIgdbQuery(endpoint, options), useIgdbMultiquery(callback, options), useIgdbMode(options)), the call returns when no rule is broken and otherwise throws a TypeError: timeout a positive number up to 2147483647; at most one of accessToken and clientSecret; a tokenCache with get, set and delete, never beside accessToken or a kv other than false; kv a boolean, a store name, a KV handle or options; fetch a function; emulator a boolean, "fallback", an IgdbEmulator or its options; no `dev` option; baseURL, retry, retryDelay, retryStatusCodes and rateLimit as createIgdbClient() takes them; and for useIgdbMultiquery a callback that is a function.',
        authority:
            'tests/vitehub.test.ts "still throws programming errors synchronously and rejects invalid options", "validates baseURL, retry, and rateLimit eagerly in useIgdb() and enables emulator env when sources.emulator is passed"; JSDoc of ViteHubIgdbOptions in src/vitehub/types.ts; README "ViteHub".',
        limits: 'The message of the TypeError, and which rule it names when several are broken, are outside the law (maintainer decision B6). The fields of emulator options are checked by createIgdbEmulator() when the first emulator request runs, which rejects with its TypeError: the current design.',
    },
    // Each check fails fast: an options object with a broken rule must not run on to a later failure.
    work: { ratio: 1.02 },
    histories: {
        arbitrary: optionsHistory,
        runs: 150,
        fixedSeeds: SEEDS,
        states: OPTION_STATES,
        constructed: [
            ...Object.entries(SOLE_RULES).map(([rule, change]) => ({
                name: `${rule} alone`,
                enters: ['one broken rule', ...(change.transport === undefined ? [] : ['transport options'])],
                build: (): OptionsHistory => ({ ...VALID_OPTIONS, ...change }),
            })),
            { name: 'valid', enters: ['valid'], build: () => VALID_OPTIONS },
            {
                name: 'longest timeout through mode',
                enters: ['valid', 'mode'],
                build: () => ({ ...VALID_OPTIONS, entry: 'mode', timeout: 'max' }),
            },
            {
                name: 'one broken rule',
                enters: ['one broken rule', 'multiquery'],
                build: () => ({ ...VALID_OPTIONS, entry: 'multiquery', kv: 'store' }),
            },
            {
                name: 'several broken rules',
                enters: ['several broken rules'],
                build: () => ({ ...VALID_OPTIONS, credential: 'both', fetch: 'text', emulator: 'auto' }),
            },
            {
                name: 'removed dev option',
                enters: ['removed dev option', 'one broken rule'],
                build: () => ({ ...VALID_OPTIONS, dev: 'false' }),
            },
            {
                name: 'transport options',
                enters: ['transport options', 'valid'],
                build: () => ({ ...VALID_OPTIONS, transport: 'valid' }),
            },
            {
                name: 'broken transport option',
                enters: ['transport options', 'one broken rule', 'mode'],
                build: () => ({ ...VALID_OPTIONS, entry: 'mode', emulator: 'true', transport: 'foreign rateLimit' }),
            },
            {
                name: 'multiquery without a callback',
                enters: ['one broken rule', 'multiquery'],
                build: () => ({ ...VALID_OPTIONS, entry: 'multiquery without a callback' }),
            },
        ],
    },
    reached: (history) => {
        const broken = brokenRules(history)
        return [
            ...(broken.length === 0 ? ['valid'] : []),
            ...(broken.length === 1 ? ['one broken rule'] : []),
            ...(broken.length > 1 ? ['several broken rules'] : []),
            ...(history.dev !== 'absent' ? ['removed dev option'] : []),
            ...(history.transport !== 'absent' ? ['transport options'] : []),
            ...(history.entry.startsWith('multiquery') ? ['multiquery'] : []),
            ...(history.entry === 'mode' ? ['mode'] : []),
        ]
    },
    model: (history) => [['options', brokenRules(history).length === 0 ? 'returned' : { threw: 'TypeError' }]],
    driver: (history, observe) => {
        try {
            ENTRY_POINTS[history.entry](optionsOf(history))
            observe('options', 'returned')
        } catch (error) {
            observe('options', { threw: errorClass(error) })
        }
    },
    check: (_history, observations, expected) => compareTrace('vitehub/options', observations, expected),
    calibrations: [
        {
            name: 'a store name rejected',
            law: 'vitehub/options',
            history: { constructed: 'valid' },
            corrupt: (trace) => replaceAt(trace, 'options', () => ({ threw: 'TypeError' })),
        },
        {
            name: 'a foreign rate limiter accepted',
            law: 'vitehub/options',
            history: { constructed: 'broken transport option' },
            corrupt: (trace) => replaceAt(trace, 'options', () => 'returned'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The answering source.

type Given = 'absent' | 'usable' | 'blank'
type SourceHistory = {
    readonly testing: boolean
    readonly emulator: 'absent' | 'true' | 'false' | 'fallback' | 'options' | 'instance'
    readonly clientId: Given
    // At most one explicit credential: both are an invalid option.
    readonly credential: { readonly kind: 'none' | 'accessToken' | 'clientSecret'; readonly value: Given }
    readonly env: 'server env' | 'object' | 'function' | 'required missing'
    readonly group: {
        readonly clientId: Given
        readonly accessToken: Given
        readonly clientSecret: Given
        readonly emulator: 'absent' | 'true' | 'false' | 'text'
    }
}
const givenChoice = fc.constantFrom<Given>('absent', 'usable', 'blank')
const sourceHistory: fc.Arbitrary<SourceHistory> = fc.record({
    testing: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
    emulator: fc.oneof(
        { weight: 3, arbitrary: fc.constantFrom('absent' as const, 'false' as const, 'fallback' as const) },
        { weight: 1, arbitrary: fc.constantFrom('true' as const, 'options' as const, 'instance' as const) },
    ),
    clientId: givenChoice,
    credential: fc.record({
        kind: fc.constantFrom('none' as const, 'accessToken' as const, 'clientSecret' as const),
        value: fc.constantFrom<Given>('usable', 'blank'),
    }),
    env: fc.oneof(
        { weight: 5, arbitrary: fc.constantFrom('server env' as const, 'object' as const, 'function' as const) },
        { weight: 1, arbitrary: fc.constant('required missing' as const) },
    ),
    group: fc.record({
        clientId: givenChoice,
        accessToken: givenChoice,
        clientSecret: givenChoice,
        emulator: fc.constantFrom('absent' as const, 'true' as const, 'false' as const, 'text' as const),
    }),
})
// Values by where they come from, so that the answer tells which one was used.
const TEXTS = {
    explicit: { clientId: 'cid', accessToken: 'tok', clientSecret: 'sec' },
    group: { clientId: 'gid', accessToken: 'gtok', clientSecret: 'gsec' },
} as const
const BLANK = '  '
const TESTING_ROW_ID = 3
const OPTIONS_ROW_ID = 77
const INSTANCE_ROW_ID = 88
// The first built-in game, which a default emulator answers `fields id; limit 1;` with.
const BUILT_IN_ROW_ID = defaultEmulatorDataset.games?.[0]?.id

type Source =
    | { readonly mode: 'emulator'; readonly rowId: unknown }
    | { readonly mode: 'live'; readonly clientId: string; readonly authorization: string; readonly tokenFor?: string }
    | { readonly mode: 'unconfigured'; readonly envKey?: string }
    | { readonly threw: 'TypeError' | 'Error' }
function sourceOf(history: SourceHistory): Source {
    if (history.testing) return { mode: 'emulator', rowId: TESTING_ROW_ID }
    if (history.emulator === 'true') return { mode: 'emulator', rowId: BUILT_IN_ROW_ID }
    if (history.emulator === 'options') return { mode: 'emulator', rowId: OPTIONS_ROW_ID }
    if (history.emulator === 'instance') return { mode: 'emulator', rowId: INSTANCE_ROW_ID }
    const explicit = (name: 'clientId' | 'accessToken' | 'clientSecret'): Given =>
        name === 'clientId' ? history.clientId : history.credential.kind === name ? history.credential.value : 'absent'
    if (
        history.env === 'required missing' &&
        !(
            history.emulator === 'false' &&
            explicit('clientId') === 'usable' &&
            (explicit('accessToken') === 'usable' || explicit('clientSecret') === 'usable')
        )
    ) {
        return { threw: 'Error' }
    }
    // An explicit option, when given, is the value; else the group's. Only a usable value counts.
    const resolved = (name: 'clientId' | 'accessToken' | 'clientSecret'): string | undefined => {
        const own = explicit(name)
        if (own !== 'absent') return own === 'usable' ? TEXTS.explicit[name] : undefined
        return history.group[name] === 'usable' ? TEXTS.group[name] : undefined
    }
    const flag = history.group.emulator === 'true' ? true : history.group.emulator === 'false' ? false : undefined
    if (history.emulator !== 'false' && flag === true) return { mode: 'emulator', rowId: BUILT_IN_ROW_ID }
    const clientId = resolved('clientId')
    const accessToken = resolved('accessToken')
    const clientSecret = resolved('clientSecret')
    if (clientId !== undefined) {
        if (accessToken !== undefined && clientSecret !== undefined && history.credential.kind === 'none')
            return { threw: 'TypeError' }
        if (accessToken !== undefined && explicit('clientSecret') === 'absent')
            return { mode: 'live', clientId, authorization: `Bearer ${accessToken}` }
        if (clientSecret !== undefined)
            return { mode: 'live', clientId, authorization: `Bearer oauth-${clientSecret}`, tokenFor: clientSecret }
    }
    if (history.emulator === 'fallback' && flag === undefined) return { mode: 'emulator', rowId: BUILT_IN_ROW_ID }
    return history.env === 'server env' ? { mode: 'unconfigured', envKey: 'igdb' } : { mode: 'unconfigured' }
}
function sourceModel(history: SourceHistory): readonly Entry[] {
    const source = sourceOf(history)
    if ('threw' in source)
        return [
            ['mode', { threw: source.threw }],
            ['answer', { threw: source.threw }],
            ['multiquery answer', { threw: source.threw }],
            ['answer again', { threw: source.threw }],
            ['core clients made', [0, 0, 0]],
            ['secrets leaked', false],
        ]
    const rows = [source.mode === 'emulator' ? source.rowId : LIVE_ROW_ID]
    // Every answer of the API shows what it was sent, and the client secrets exchanged for a token so far.
    const answer = (value: object): object => {
        if (source.mode === 'unconfigured')
            return { error: 'IGDB_CONFIG_MISSING', data: source.envKey === undefined ? {} : { envKey: source.envKey } }
        if (source.mode === 'emulator') return value
        return {
            ...value,
            sent: { clientId: source.clientId, authorization: source.authorization },
            tokens: source.tokenFor === undefined ? [] : [source.tokenFor],
        }
    }
    return [
        ['mode', source.mode],
        ['network during mode()', 0],
        ['answer', answer({ rows })],
        ['multiquery answer', answer({ page: rows })],
        ['answer again', answer({ rows })],
        // A query makes its core client once; a multiquery makes its own for an emulator and shares the query's for the
        // API, together with its token.
        ['core clients made', source.mode === 'unconfigured' ? [0, 0, 0] : [1, source.mode === 'live' ? 0 : 1, 0]],
        ['secrets leaked', false],
    ]
}
function groupOf(history: SourceHistory): Record<string, unknown> {
    const group: Record<string, unknown> = {}
    for (const name of ['clientId', 'accessToken', 'clientSecret'] as const) {
        const value = history.group[name]
        if (value !== 'absent') group[name] = value === 'usable' ? TEXTS.group[name] : BLANK
    }
    if (history.group.emulator !== 'absent')
        group.emulator = history.group.emulator === 'text' ? 'true' : history.group.emulator === 'true'
    return group
}
async function runSource(history: SourceHistory, observe: Observe): Promise<void> {
    const group = groupOf(history)
    doubles.serverEnv =
        history.env === 'required missing'
            ? () => {
                  throw Object.assign(new Error('missing'), { code: 'ENV_REQUIRED_MISSING' })
              }
            : () => ({ igdb: group })
    const sent: { clientId: string | null; authorization: string | null }[] = []
    const tokens: string[] = []
    const fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
        if (urlOf(input) === TOKEN_URL) {
            const { secret } = tokenRequest(init)
            tokens.push(secret)
            return tokenAnswer(`oauth-${secret}`)
        }
        const headers = new Headers(init?.headers)
        sent.push({ clientId: headers.get('Client-ID'), authorization: headers.get('Authorization') })
        return apiAnswer(input, [{ id: LIVE_ROW_ID }])
    }
    if (history.testing) setIgdbEmulator({ mode: 'replace', data: { games: [{ id: TESTING_ROW_ID }] } })
    try {
        const options: Record<string, unknown> = { fetch, kv: false }
        if (history.clientId !== 'absent')
            options.clientId = history.clientId === 'usable' ? TEXTS.explicit.clientId : BLANK
        if (history.credential.kind !== 'none')
            options[history.credential.kind] =
                history.credential.value === 'usable' ? TEXTS.explicit[history.credential.kind] : BLANK
        if (history.env === 'object') options.env = group
        if (history.env === 'function') options.env = () => group
        const optionsData = { games: [{ id: OPTIONS_ROW_ID }] }
        const EMULATORS = {
            absent: undefined,
            true: true,
            false: false,
            fallback: 'fallback',
            options: { mode: 'replace', data: optionsData },
            instance: createIgdbEmulator({ mode: 'replace', data: { games: [{ id: INSTANCE_ROW_ID }] } }),
        }
        if (history.emulator !== 'absent') options.emulator = EMULATORS[history.emulator]
        try {
            observe('mode', useIgdbMode(options))
            observe('network during mode()', sent.length + tokens.length)
        } catch (error) {
            observe('mode', { threw: errorClass(error) })
        }
        const made: number[] = []
        let secretsLeaked = false
        const secretsToCheck = [
            TEXTS.explicit.clientSecret,
            TEXTS.explicit.accessToken,
            TEXTS.group.clientSecret,
            TEXTS.group.accessToken,
        ]
        const ask = async (checkpoint: string, run: () => PromiseLike<unknown>): Promise<void> => {
            const before = { sent: sent.length, core: doubles.coreClients }
            try {
                const rawResult = (await run()) as Answer
                const [resError] = rawResult
                if (resError !== undefined) {
                    const message = Reflect.get(resError, 'message')
                    const serialized = `${JSON.stringify(resError)}|${typeof message === 'string' ? message : ''}`
                    if (secretsToCheck.some((s) => serialized.includes(s))) secretsLeaked = true
                }
                const summarized = summary(rawResult) as object
                observe(
                    checkpoint,
                    sent.length > before.sent
                        ? { ...summarized, sent: sent[before.sent], tokens: [...tokens] }
                        : summarized,
                )
            } catch (error) {
                observe(checkpoint, { threw: errorClass(error) })
            }
            made.push(doubles.coreClients - before.core)
        }
        const query = useIgdbQuery('games', options).fields('id').limit(1)
        await ask('answer', () => query)
        await ask('multiquery answer', () =>
            useIgdbMultiquery((q) => ({ page: q('games').fields('id').limit(1) }), options),
        )
        // Options changed after the first emulator query: an emulator made from them already holds its data.
        optionsData.games.unshift({ id: 1 })
        await ask('answer again', () => query)
        observe('core clients made', made)
        observe('secrets leaked', secretsLeaked)
    } finally {
        resetIgdbEmulator()
        doubles.serverEnv = () => ({})
    }
}
const SOURCE_STATES = [
    'testing emulator',
    'env flag',
    'access token',
    'client secret',
    'both credentials from env',
    'fallback',
    'unconfigured',
    'explicit secret hides env token',
    'required env missing',
] as const
const NO_CREDENTIALS = {
    clientId: 'absent',
    accessToken: 'absent',
    clientSecret: 'absent',
    emulator: 'absent',
} as const
const BARE_SOURCE: SourceHistory = {
    testing: false,
    emulator: 'absent',
    clientId: 'absent',
    credential: { kind: 'none', value: 'usable' },
    env: 'server env',
    group: NO_CREDENTIALS,
}
oracleProperty<SourceHistory, readonly Entry[]>({
    id: 'vitehub/answering-source',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            "For every testing emulator, emulator option, explicit credentials and env group, useIgdbMode(options) names, without any network request, the source that then answers a query and a multiquery made with the same options: an emulator installed by @liry24/igdb/testing; else the emulator that emulator: true (built-in fixtures), emulator options or an emulator instance name; else the built-in emulator when the group's boolean emulator flag is true and emulator is not false; else the IGDB API when a usable client ID comes with a usable access token (sent as the bearer token, unless a client secret is given explicitly) or client secret (exchanged for a token), a value given explicitly hiding the group's, and an access token and client secret that both come from the group are a TypeError from useIgdbMode() and the requests alike; else the built-in emulator for emulator: 'fallback' when the group has no flag; else nobody: the request answers IGDB_CONFIG_MISSING with the env group's key when it read Server Env. A query answers alike a second time from the same source: it makes one core client, and reads emulator options once, on its first emulator request; a multiquery made later makes its own emulator client, and for the API shares the query's core client and its token.",
        authority:
            'JSDoc of useIgdbMode and ViteHubIgdbOptions; tests/vitehub.test.ts "reports the answering source with mode() and agrees with execution", "applies a declared env emulator flag wherever it is set, below the emulator option", "throws from mode() and execution alike when env supplies both credential modes", "leaves paths that do not read useServerEnv() unaffected" (testing emulator), "falls back to the emulator only with emulator: \'fallback\'"; maintainer decision D7 (live core clients shared per fetch).',
        limits: 'That an explicit client secret, even an unusable one, keeps an access token from the group from being used is the current design. Making one core client per source and reading emulator options once are the current design; no document states them.',
    },
    histories: {
        arbitrary: sourceHistory,
        runs: 150,
        fixedSeeds: SEEDS,
        states: SOURCE_STATES,
        constructed: [
            {
                name: 'testing emulator',
                enters: ['testing emulator'],
                build: () => ({ ...BARE_SOURCE, testing: true, emulator: 'false', clientId: 'usable' }),
            },
            {
                name: 'env flag',
                enters: ['env flag'],
                build: () => ({
                    ...BARE_SOURCE,
                    group: { clientId: 'usable', accessToken: 'usable', clientSecret: 'absent', emulator: 'true' },
                }),
            },
            {
                name: 'access token',
                enters: ['access token'],
                build: () => ({
                    ...BARE_SOURCE,
                    env: 'object',
                    clientId: 'usable',
                    group: { clientId: 'usable', accessToken: 'usable', clientSecret: 'absent', emulator: 'false' },
                }),
            },
            {
                name: 'client secret',
                enters: ['client secret'],
                build: () => ({
                    ...BARE_SOURCE,
                    env: 'function',
                    emulator: 'false',
                    clientId: 'usable',
                    credential: { kind: 'clientSecret', value: 'usable' },
                }),
            },
            {
                name: 'both credentials from env',
                enters: ['both credentials from env'],
                build: () => ({
                    ...BARE_SOURCE,
                    group: { clientId: 'usable', accessToken: 'usable', clientSecret: 'usable', emulator: 'absent' },
                }),
            },
            { name: 'fallback', enters: ['fallback'], build: () => ({ ...BARE_SOURCE, emulator: 'fallback' }) },
            { name: 'unconfigured', enters: ['unconfigured'], build: () => BARE_SOURCE },
            {
                name: 'explicit secret hides env token',
                enters: ['explicit secret hides env token', 'unconfigured'],
                build: () => ({
                    ...BARE_SOURCE,
                    credential: { kind: 'clientSecret', value: 'blank' },
                    group: { clientId: 'usable', accessToken: 'usable', clientSecret: 'absent', emulator: 'absent' },
                }),
            },
            {
                name: 'required env missing',
                enters: ['required env missing'],
                build: () => ({
                    ...BARE_SOURCE,
                    emulator: 'fallback',
                    env: 'required missing',
                }),
            },
        ],
    },
    reached: (history) => {
        const source = sourceOf(history)
        const states = new Set<string>()
        if (history.testing) states.add('testing emulator')
        if (history.env === 'required missing' && 'threw' in source) states.add('required env missing')
        else if ('threw' in source) states.add('both credentials from env')
        else if (source.mode === 'live') states.add(source.tokenFor === undefined ? 'access token' : 'client secret')
        else if (source.mode === 'unconfigured') states.add('unconfigured')
        else if (!history.testing && history.group.emulator === 'true' && history.emulator !== 'true')
            states.add('env flag')
        else if (!history.testing && history.emulator === 'fallback') states.add('fallback')
        if (
            !('threw' in source) &&
            source.mode !== 'emulator' &&
            history.credential.kind === 'clientSecret' &&
            history.group.accessToken === 'usable'
        )
            states.add('explicit secret hides env token')
        return [...states]
    },
    model: sourceModel,
    driver: runSource,
    check: (_history, observations, expected) => compareTrace('vitehub/answering-source', observations, expected),
    calibrations: [
        {
            name: 'the env flag ignored',
            law: 'vitehub/answering-source',
            history: { constructed: 'env flag' },
            corrupt: (trace) => replaceAt(trace, 'mode', () => 'live'),
        },
        {
            name: 'the env token used despite an explicit secret',
            law: 'vitehub/answering-source',
            history: { constructed: 'explicit secret hides env token' },
            corrupt: (trace) =>
                replaceAt(trace, 'answer', () => ({
                    rows: [LIVE_ROW_ID],
                    sent: { clientId: 'gid', authorization: 'Bearer gtok' },
                    tokens: [],
                })),
        },
        {
            name: 'a multiquery requests a token of its own',
            law: 'vitehub/answering-source',
            history: { constructed: 'client secret' },
            corrupt: (trace) =>
                replaceAt(trace, 'multiquery answer', (value) => ({ ...(value as object), tokens: ['sec', 'sec'] })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Query chains.

const FIELD_SETS = [['name'], ['name', 'rating'], ['slug', 'cover.image_id'], ['*']] as const
const EXCLUDED_SETS = [['rating'], ['slug', 'rating']] as const
type ChainStep =
    | { readonly kind: 'fields'; readonly paths: (typeof FIELD_SETS)[number] }
    | { readonly kind: 'exclude'; readonly paths: (typeof EXCLUDED_SETS)[number] }
    | { readonly kind: 'where'; readonly id: 1 | 2 | 3 | null }
    | { readonly kind: 'orderBy'; readonly field: 'id' | 'rating' | 'name'; readonly direction: 'asc' | 'desc' }
    | { readonly kind: 'search'; readonly text: 'nova' | 'a' }
    | { readonly kind: 'limit'; readonly count: 1 | 2 | 5 }
    | { readonly kind: 'offset'; readonly count: 0 | 1 | 3 }
    | { readonly kind: 'cache'; readonly on: boolean }
type MultiqueryCache = 'none' | 'on' | 'cleared'
type ChainHistory = { readonly steps: readonly ChainStep[]; readonly multiqueryCache: MultiqueryCache }
const chainStep: fc.Arbitrary<ChainStep> = fc.oneof(
    fc.record({ kind: fc.constant('fields' as const), paths: fc.constantFrom(...FIELD_SETS) }),
    fc.record({ kind: fc.constant('exclude' as const), paths: fc.constantFrom(...EXCLUDED_SETS) }),
    fc.record({ kind: fc.constant('where' as const), id: fc.constantFrom(1 as const, 2 as const, 3 as const, null) }),
    fc.record({
        kind: fc.constant('orderBy' as const),
        field: fc.constantFrom('id' as const, 'rating' as const, 'name' as const),
        direction: fc.constantFrom('asc' as const, 'desc' as const),
    }),
    fc.record({ kind: fc.constant('search' as const), text: fc.constantFrom('nova' as const, 'a' as const) }),
    fc.record({ kind: fc.constant('limit' as const), count: fc.constantFrom(1 as const, 2 as const, 5 as const) }),
    fc.record({ kind: fc.constant('offset' as const), count: fc.constantFrom(0 as const, 1 as const, 3 as const) }),
    fc.record({ kind: fc.constant('cache' as const), on: fc.boolean() }),
)
const CHAIN_DATA = {
    games: [
        { id: 1, name: 'Nova', slug: 'nova', rating: 80, cover: 10 },
        { id: 2, name: 'Alpha Nova', slug: 'alpha-nova', rating: 60 },
        { id: 3, name: 'Beta', slug: 'beta', rating: 90, cover: 11 },
        { id: 4, name: 'Supernova', slug: 'supernova' },
    ],
    covers: [
        { id: 10, image_id: 'c10' },
        { id: 11, image_id: 'c11' },
    ],
}
// The same step on a ViteHub query or a core query: both have every method the steps use.
type Chainable = {
    fields(...paths: readonly string[]): Chainable
    exclude(...paths: readonly string[]): Chainable
    where(callback: (fields: unknown) => unknown): Chainable
    orderBy(callback: (fields: unknown) => unknown): Chainable
    search(text: string): Chainable
    limit(count: number): Chainable
    offset(count: number): Chainable
    cache?(options: unknown): Chainable
    build(): string
    buildCount(): string
    count(): Promise<unknown>
}
type Fields = Record<string, unknown>
function applyStep(query: Chainable, step: ChainStep, cacheName: string): Chainable {
    switch (step.kind) {
        case 'fields':
            return query.fields(...step.paths)
        case 'exclude':
            return query.exclude(...step.paths)
        case 'where':
            return query.where((fields) => (step.id === null ? undefined : eq((fields as Fields).id as never, step.id)))
        case 'orderBy':
            return query.orderBy((fields) =>
                (step.direction === 'asc' ? asc : desc)((fields as Fields)[step.field] as never),
            )
        case 'search':
            return query.search(step.text)
        case 'limit':
            return query.limit(step.count)
        case 'offset':
            return query.offset(step.count)
        default:
            // The core query has no cache; on an emulator a cache changes nothing.
            return query.cache === undefined ? query : query.cache(step.on ? { maxAge: 60, name: cacheName } : false)
    }
}
// The core builder's queries for the chain: the query before any step, then after each step, up to a step it rejects.
function coreChain(steps: readonly ChainStep[]): {
    readonly queries: readonly Chainable[]
    readonly rejected?: { readonly index: number; readonly threw: string }
} {
    let query = createIgdbClient({ clientId: '0', accessToken: '0' }).query('games') as unknown as Chainable
    const queries = [query]
    for (const [index, step] of steps.entries()) {
        try {
            query = applyStep(query, step, 'core')
        } catch (error) {
            return { queries, rejected: { index, threw: errorClass(error) } }
        }
        queries.push(query)
    }
    return { queries }
}
const CORE_BUILDER = createIgdbClient({ clientId: '0', accessToken: '0' })
let chainNumber = 0
const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right)
// A Result tuple as the core client answers: its data, or the code of its error.
async function unwrap(run: () => PromiseLike<unknown>): Promise<unknown> {
    const [error, data] = (await run()) as Answer
    return error === undefined ? data : { error: error.code }
}
const BARE_CHAIN: ChainHistory = { steps: [], multiqueryCache: 'none' }
oracleProperty<ChainHistory, readonly Entry[]>({
    id: 'vitehub/query-chain',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            'For every chain of fields, exclude, where (a callback that returns undefined removes the filter), orderBy, search, limit, offset and cache calls on a useIgdbQuery() query, each query builds the text and the count text the core query builder builds for the same chain (a step, or a combination of steps such as search with orderBy, that the core builder rejects is rejected with the same error), every earlier query in the chain still builds what it built, a useIgdbMultiquery() whose sub-query is q.from(the last query), cached, uncached or cleared with cache(false), builds what the core multiquery of the same core query builds, and over an equal emulator the last query and the multiquery answer (each through then(), as await uses it) what the core client answers, and its count() answers the core count, each with the data of its Result tuple or the same rejection; count() on the search endpoint rejects with a TypeError whatever would answer it, with no source configured and with a signal aborted before alike.',
        authority:
            'tests/vitehub.test.ts "builds queries synchronously with zero I/O and maintains immutability", "keeps cache options through derived queries and removes them with cache(false)" (an uncached query builds what the cached one builds); JSDoc of ViteHubIgdbQuery ("reusable, immutable"; where "Returning `undefined` removes the existing filter"; count "Count matching records via POST /v4/{endpoint}/count"), ViteHubMultiqueryBuilder.from and ViteHubIgdbMultiQuery.',
        limits: 'Steps that the core builder rejects for their values (an invalid limit, a search on an endpoint without search) are not generated: their errors belong to the query oracle. The message of the TypeError is outside the law (B6).',
    },
    histories: {
        arbitrary: fc.record({
            steps: fc.array(chainStep, { minLength: 1, maxLength: 6 }),
            multiqueryCache: fc.constantFrom<MultiqueryCache>('none', 'on', 'cleared'),
        }),
        runs: 120,
        fixedSeeds: SEEDS,
        states: ['filter removed', 'fields replaced', 'cached and uncached', 'fields excluded', 'multiquery cleared'],
        constructed: [
            {
                name: 'filter removed',
                enters: ['filter removed'],
                build: () => ({
                    ...BARE_CHAIN,
                    steps: [
                        { kind: 'where', id: 1 },
                        { kind: 'limit', count: 2 },
                        { kind: 'where', id: null },
                    ],
                }),
            },
            {
                name: 'fields replaced',
                enters: ['fields replaced'],
                build: () => ({
                    ...BARE_CHAIN,
                    steps: [
                        { kind: 'fields', paths: FIELD_SETS[1] },
                        { kind: 'orderBy', field: 'rating', direction: 'desc' },
                        { kind: 'fields', paths: FIELD_SETS[2] },
                    ],
                }),
            },
            {
                name: 'cached and uncached',
                enters: ['cached and uncached', 'multiquery cleared'],
                build: () => ({
                    multiqueryCache: 'cleared',
                    steps: [
                        { kind: 'cache', on: true },
                        { kind: 'search', text: 'nova' },
                        { kind: 'cache', on: false },
                        { kind: 'offset', count: 1 },
                    ],
                }),
            },
            {
                name: 'fields excluded',
                enters: ['fields excluded'],
                build: () => ({
                    multiqueryCache: 'on',
                    steps: [
                        { kind: 'fields', paths: FIELD_SETS[3] },
                        { kind: 'exclude', paths: EXCLUDED_SETS[1] },
                        { kind: 'where', id: 3 },
                    ],
                }),
            },
        ],
    },
    reached: ({ steps, multiqueryCache }) => {
        const kinds = steps.map((step) => step.kind)
        const { rejected } = coreChain(steps)
        return [
            ...(steps.some((step, index) => step.kind === 'where' && step.id === null && kinds.indexOf('where') < index)
                ? ['filter removed']
                : []),
            ...(kinds.filter((kind) => kind === 'fields').length > 1 ? ['fields replaced'] : []),
            ...(steps.some((step) => step.kind === 'cache' && step.on) &&
            steps.some((step) => step.kind === 'cache' && !step.on)
                ? ['cached and uncached']
                : []),
            ...(kinds.includes('exclude') && rejected === undefined ? ['fields excluded'] : []),
            ...(multiqueryCache === 'cleared' && rejected === undefined ? ['multiquery cleared'] : []),
        ]
    },
    model: ({ steps }) => {
        const { queries, rejected } = coreChain(steps)
        // A combination of steps the builder rejects (search with orderBy) throws when the text is built.
        const builds = queries.map((query) => outcomeOf(() => query.build()))
        const entries = builds.slice(1).map((build, index): Entry => [`build ${index}`, build])
        if (rejected !== undefined) return [...entries, [`build ${rejected.index}`, { threw: rejected.threw }]]
        const last = queries.at(-1)
        return [
            ...entries,
            ['builds afterwards', builds],
            ['count builds', queries.map((query) => outcomeOf(() => query.buildCount()))],
            [
                'multiquery build',
                outcomeOf(() => CORE_BUILDER.multiquery((q) => ({ page: q.from(last as never) })).build()),
            ],
            ['answer', 'the core answer'],
            ['count', 'the core answer'],
            ['multiquery answer', 'the core answer'],
            ['multiquery callback calls', 1],
            ['cache definitions', 0],
            [
                'count on the search endpoint',
                [{ rejected: 'TypeError' }, { rejected: 'TypeError' }, { rejected: 'TypeError' }],
            ],
        ]
    },
    driver: async ({ steps, multiqueryCache }, observe) => {
        chainNumber += 1
        const cacheName = `chain-${chainNumber}`
        const definitionsBefore = doubles.definitions
        const options = { emulator: createIgdbEmulator({ mode: 'replace', data: CHAIN_DATA }), kv: false as const }
        let query = useIgdbQuery('games', options) as unknown as Chainable
        const queries = [query]
        for (const [index, step] of steps.entries()) {
            try {
                query = applyStep(query, step, cacheName)
            } catch (error) {
                observe(`build ${index}`, { threw: errorClass(error) })
                return
            }
            queries.push(query)
            observe(
                `build ${index}`,
                outcomeOf(() => query.build()),
            )
        }
        observe(
            'builds afterwards',
            queries.map((each) => outcomeOf(() => each.build())),
        )
        observe(
            'count builds',
            queries.map((each) => outcomeOf(() => each.buildCount())),
        )
        const last = query
        let callbackCalls = 0
        let multiquery: ReturnType<typeof useIgdbMultiquery> | undefined
        observe(
            'multiquery build',
            outcomeOf(() => {
                const made = useIgdbMultiquery((q) => {
                    callbackCalls += 1
                    return { page: q.from(last as never) }
                }, options)
                const cachedBatch = multiqueryCache === 'none' ? made : made.cache({ maxAge: 60, name: cacheName })
                multiquery = multiqueryCache === 'cleared' ? cachedBatch.cache(false) : cachedBatch
                return multiquery.build()
            }),
        )
        if (!multiquery) return
        const readyMultiquery = multiquery
        const coreClient = createIgdbClient({ emulator: createIgdbEmulator({ mode: 'replace', data: CHAIN_DATA }) })
        let core = coreClient.query('games') as unknown as Chainable
        for (const step of steps) core = applyStep(core, step, cacheName)
        const compare = async (
            checkpoint: string,
            ours: () => PromiseLike<unknown>,
            theirs: () => PromiseLike<unknown>,
        ): Promise<void> => {
            const answer = await settledOf(() => unwrap(ours))
            const coreAnswer = await settledOf(async () => theirs())
            observe(checkpoint, sameJson(answer, coreAnswer) ? 'the core answer' : { answer, core: coreAnswer })
        }
        // Through then(), as await and a promise chain use it: it returns a promise of the answer.
        await compare(
            'answer',
            () => (query as unknown as PromiseLike<Answer>).then<Answer>((answer) => answer),
            () => core as unknown as PromiseLike<unknown>,
        )
        await compare(
            'count',
            () => query.count(),
            () => core.count(),
        )
        await compare(
            'multiquery answer',
            () => readyMultiquery.then((answer) => answer),
            () => coreClient.multiquery((q) => ({ page: q.from(core as never) })),
        )
        // Re-executing must not invoke the multiquery builder callback again.
        await settledOf(() => unwrap(() => readyMultiquery.execute()))
        observe('multiquery callback calls', callbackCalls)
        observe('cache definitions', doubles.definitions - definitionsBefore)
        // Over the emulator, with no source configured, and with a signal aborted before the call.
        const searchCounts: unknown[] = []
        for (const [source, request] of [
            [options, undefined],
            [{ emulator: false, env: {} }, undefined],
            [options, { signal: AbortSignal.abort() }],
        ] as const) {
            try {
                searchCounts.push(summary(await useIgdbQuery('search', source).count(request)))
            } catch (error) {
                searchCounts.push({ rejected: errorClass(error) })
            }
        }
        observe('count on the search endpoint', searchCounts)
    },
    check: (_history, observations, expected) => compareTrace('vitehub/query-chain', observations, expected),
    calibrations: [
        {
            name: 'an earlier query changed by a later step',
            law: 'vitehub/query-chain',
            history: { constructed: 'fields replaced' },
            corrupt: (trace) =>
                replaceAt(trace, 'builds afterwards', (value) =>
                    (value as unknown[]).map((build, index) =>
                        index === 1 ? { returned: 'fields slug,cover.image_id;' } : build,
                    ),
                ),
        },
        {
            name: 'a multiquery from() that loses the query',
            law: 'vitehub/query-chain',
            history: { constructed: 'fields excluded' },
            corrupt: (trace) =>
                replaceAt(trace, 'multiquery build', () => ({ returned: 'query games "page" { fields id; };' })),
        },
    ],
})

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
        fc.oneof(
            { weight: 3, arbitrary: fc.constantFrom('waits' as const, 'waits with a signal' as const) },
            {
                weight: 1,
                arbitrary: fc.constantFrom(
                    'aborted before' as const,
                    'aborts while resolving' as const,
                    'aborts while pending' as const,
                ),
            },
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
const ABORTED = { error: 'IGDB_ABORTED', data: { phase: 'request' } }
const FAILURES = {
    500: { error: 'IGDB_UPSTREAM_ERROR', data: { status: 500 } },
    network: { error: 'IGDB_NETWORK_ERROR', data: { phase: 'request' } },
    'store fails': { rejected: 'Error' },
} as const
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
    const clock = useOracleClock()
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
        vi.setSystemTime(Date.UTC(2026, 0, 1))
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
            for (const [at, caller] of each.callers.entries()) if (caller === 'aborted before') controllers[at]!.abort()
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
            // round do, even one that has already answered IGDB_ABORTED. Hashing the key takes real time, so the
            // budgets are wide; the waits end long before them in practice.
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
        clock.release()
    }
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
            'JSDoc of ViteHubIgdbQuery.cache ("keyed by endpoint and the .build() body") and ViteHubIgdbMultiQuery.cache ("keyed by the .build() body"); tests/vitehub.test.ts "caches live results under the endpoint and a SHA-256 of the query body", "shares one in-flight request across callers and keeps it running when a caller aborts", "serves stored rows on IGDB errors within staleIfError and returns the error otherwise".',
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
    check: (_history, observations: ReadonlyArray<Observation>, expected) =>
        compareTrace('vitehub/cached-live', observations, expected),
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
    requestTimeout: fc.oneof(
        { weight: 4, arbitrary: fc.constantFrom<RequestTimeout>('absent', 1000, 5000) },
        { weight: 1, arbitrary: fc.constantFrom<RequestTimeout>(0, 'NaN', 'too long') },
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
    const clock = useOracleClock()
    timeoutNumber += 1
    const definitionsBefore = doubles.definitions
    try {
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
        const answer = (async (): Promise<unknown> => {
            try {
                return summary((await start()) as Answer)
            } catch (error) {
                return { rejected: errorClass(error) }
            } finally {
                settled = true
            }
        })()
        // The clock moves to the next timer only after the real work started so far has had turns to finish.
        const done = (): boolean => settled
        for (let step = 0; step < 20 && !done(); step += 1) {
            await turnsUntil(done)
            if (!done()) await vi.advanceTimersToNextTimerAsync()
        }
        observe('answer', await answer)
        observe('requests', requests)
        observe('cache definitions', doubles.definitions - definitionsBefore)
    } finally {
        clock.release()
    }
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
            'JSDoc of ViteHubIgdbOptions.timeout ("Default request timeout in milliseconds") and of RequestOptions.timeout; README "Timeouts"; tests/vitehub.test.ts "still throws programming errors synchronously and rejects invalid options"; the core client\'s default of 10000 ms in src/transport.ts.',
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
    check: (_history, observations, expected) => compareTrace('vitehub/timeouts', observations, expected),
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
    const answers = Array.from({ length: history.requests }, async () => {
        try {
            return await make()
        } finally {
            settled += 1
        }
    })
    // The clock moves to the next timer only after the real work started so far has had turns to finish.
    const done = (): boolean => settled === history.requests
    for (let step = 0; step < 30 && !done(); step += 1) {
        await turnsUntil(done)
        if (!done()) await vi.advanceTimersToNextTimerAsync()
    }
    return { sent, mostInFlight, answers: await Promise.all(answers) }
}
async function runTransport(history: TransportHistory, observe: Observe): Promise<void> {
    const clock = useOracleClock()
    try {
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
    } finally {
        clock.release()
    }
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
    check: (_history, observations, expected) => compareTrace('vitehub/live-transport', observations, expected),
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
// Pages.

type PageSizeChoice = 'absent' | 1 | 2 | 3 | 500 | 0 | 501 | 1.5
type MaxPagesChoice = 'absent' | 1 | 2 | 0 | 2.5
type PaginateExtra = 'none' | 'timeout' | 'invalid timeout' | 'signal' | 'aborted signal' | 'aborts after a page'
type PaginateOptionsChoice =
    | { readonly kind: 'none' }
    | { readonly kind: 'not an object'; readonly value: 'null' | 'array' | 'number' }
    | {
          readonly kind: 'object'
          readonly pageSize: PageSizeChoice
          readonly maxPages: MaxPagesChoice
          readonly extra: PaginateExtra
      }
type PageAnswer = { readonly kind: 'records'; readonly count: number } | { readonly kind: 'fails' }
type PaginateHistory = {
    readonly limit: 'absent' | 1 | 2 | 3
    readonly offset: 'absent' | 0 | 1 | 4 | 'near the end'
    readonly options: PaginateOptionsChoice
    readonly pages: readonly PageAnswer[]
    readonly consume: number
}
const NEAR_END = Number.MAX_SAFE_INTEGER - 3
const paginateHistory: fc.Arbitrary<PaginateHistory> = fc.record({
    limit: fc.constantFrom('absent' as const, 'absent' as const, 1 as const, 2 as const, 3 as const),
    offset: fc.constantFrom(
        'absent' as const,
        'absent' as const,
        0 as const,
        1 as const,
        4 as const,
        'near the end' as const,
    ),
    options: fc.oneof(
        { weight: 1, arbitrary: fc.record({ kind: fc.constant('none' as const) }) },
        {
            weight: 1,
            arbitrary: fc.record({
                kind: fc.constant('not an object' as const),
                value: fc.constantFrom('null' as const, 'array' as const, 'number' as const),
            }),
        },
        {
            weight: 6,
            arbitrary: fc.record({
                kind: fc.constant('object' as const),
                pageSize: fc.oneof(
                    { weight: 4, arbitrary: fc.constantFrom<PageSizeChoice>('absent', 1, 2, 3, 500) },
                    { weight: 1, arbitrary: fc.constantFrom<PageSizeChoice>(0, 501, 1.5) },
                ),
                maxPages: fc.oneof(
                    { weight: 4, arbitrary: fc.constantFrom<MaxPagesChoice>('absent', 1, 2) },
                    { weight: 1, arbitrary: fc.constantFrom<MaxPagesChoice>(0, 2.5) },
                ),
                extra: fc.oneof(
                    { weight: 4, arbitrary: fc.constantFrom<PaginateExtra>('none', 'timeout', 'signal') },
                    {
                        weight: 1,
                        arbitrary: fc.constantFrom<PaginateExtra>(
                            'invalid timeout',
                            'aborted signal',
                            'aborts after a page',
                        ),
                    },
                ),
            }),
        },
    ),
    pages: fc.array(
        fc.oneof(
            { weight: 8, arbitrary: fc.record({ kind: fc.constant('records' as const), count: fc.nat({ max: 4 }) }) },
            { weight: 1, arbitrary: fc.record({ kind: fc.constant('fails' as const) }) },
        ),
        { maxLength: 5 },
    ),
    consume: fc.integer({ min: 1, max: 6 }),
})
const pageIds = (index: number, count: number): number[] => Array.from({ length: count }, (_, at) => index * 100 + at)
const offsetOf = (history: PaginateHistory): number | undefined =>
    history.offset === 'absent' ? undefined : history.offset === 'near the end' ? NEAR_END : history.offset
// The core builder's text for the query of the history at a page size and an offset.
function pageBody(history: PaginateHistory, pageSize: number, offset: number | undefined): string {
    let query = CORE_BUILDER.query('games').fields('id')
    if (history.limit !== 'absent') query = query.limit(history.limit)
    const own = offsetOf(history)
    if (own !== undefined) query = query.offset(own)
    query = query.limit(pageSize)
    return (offset === undefined ? query : query.offset(offset)).build()
}
// The model: paginate() checks its options when called and throws, sending nothing: a TypeError for options that are
// no object or a timeout that is no positive number up to 2147483647, a RangeError for a page size (the option, the
// query's limit, or 500) that is no integer from 1 to 500 or a maxPages that is no positive safe integer. It then walks
// pages as the core paginate() does: `limit <page size>` at the running offset (none while the query has none and the
// offset is 0), each non-empty page yielded as [undefined, rows], stopping after an empty page (not yielded), a short
// page, maxPages pages, an offset that would pass the largest safe integer, or the consumer stopping; a page that fails
// is yielded as its Result error and ends the walk, and a page whose signal has aborted answers IGDB_ABORTED without a
// request.
function paginateModel(history: PaginateHistory): readonly Entry[] {
    const { options } = history
    if (options.kind === 'not an object')
        return [
            ['paginate', 'TypeError'],
            ['requests', 0],
        ]
    const given = options.kind === 'object' ? options : undefined
    const limit = history.limit === 'absent' ? undefined : history.limit
    const pageSize = given !== undefined && given.pageSize !== 'absent' ? given.pageSize : (limit ?? 500)
    const maxPages = given !== undefined && given.maxPages !== 'absent' ? given.maxPages : undefined
    const broken = new Set<string>()
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) broken.add('RangeError')
    if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) broken.add('RangeError')
    if (given?.extra === 'invalid timeout') broken.add('TypeError')
    // Which error comes first when several rules are broken is outside the law (B6).
    if (broken.size > 0)
        return [
            ['paginate', broken.size === 1 ? [...broken][0] : { oneOf: [...broken] }],
            ['requests', 0],
        ]
    const entries: Entry[] = [
        ['paginate', 'generator'],
        ['requests before iterating', 0],
    ]
    const own = offsetOf(history)
    let offset = own ?? 0
    let requests = 0
    let end: unknown = 'done'
    // The consumer stops after its last wanted page, whatever that page is, before the walk decides whether to go on.
    const yieldPage = (index: number, page: unknown): boolean => {
        entries.push([`page ${index}`, page])
        if (index + 1 < history.consume) return false
        end = 'stopped by the consumer'
        return true
    }
    for (let index = 0; index < (maxPages ?? Number.POSITIVE_INFINITY); index += 1) {
        const aborted = given?.extra === 'aborted signal' || (given?.extra === 'aborts after a page' && index > 0)
        if (aborted) {
            yieldPage(index, ABORTED)
            break
        }
        requests += 1
        entries.push([
            `request ${index}`,
            pageBody(history, pageSize, offset === 0 && own === undefined ? undefined : offset),
        ])
        const answer = history.pages[index] ?? { kind: 'records', count: 0 }
        if (answer.kind === 'fails') {
            yieldPage(index, FAILURES[500])
            break
        }
        if (answer.count === 0) break
        if (yieldPage(index, { rows: pageIds(index, answer.count) })) break
        if (answer.count < pageSize) break
        if (offset > Number.MAX_SAFE_INTEGER - pageSize) break
        offset += pageSize
    }
    entries.push(['end', end], ['requests', requests])
    return entries
}
const NOT_AN_OBJECT = { null: null, array: [], number: 2 } as const
async function runPaginate(history: PaginateHistory, observe: Observe): Promise<void> {
    const bodies: string[] = []
    const fetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
        const index = bodies.length
        bodies.push(typeof init?.body === 'string' ? init.body : '')
        const answer = history.pages[index] ?? { kind: 'records', count: 0 }
        if (answer.kind === 'fails') return new Response('upstream', { status: 500 })
        return Response.json(pageIds(index, answer.count).map((id) => ({ id })))
    }
    let query = useIgdbQuery('games', { clientId: 'cid', accessToken: 'tok', fetch, kv: false, retry: false }).fields(
        'id',
    )
    if (history.limit !== 'absent') query = query.limit(history.limit)
    const own = offsetOf(history)
    if (own !== undefined) query = query.offset(own)
    const controller = new AbortController()
    const { options } = history
    const EXTRAS: Record<PaginateExtra, object> = {
        none: {},
        timeout: { timeout: 1000 },
        'invalid timeout': { timeout: 0 },
        signal: { signal: controller.signal },
        'aborted signal': { signal: AbortSignal.abort() },
        'aborts after a page': { signal: controller.signal },
    }
    const passed: unknown[] =
        options.kind === 'none'
            ? []
            : options.kind === 'not an object'
              ? [NOT_AN_OBJECT[options.value]]
              : [
                    {
                        ...(options.pageSize === 'absent' ? {} : { pageSize: options.pageSize }),
                        ...(options.maxPages === 'absent' ? {} : { maxPages: options.maxPages }),
                        ...EXTRAS[options.extra],
                    },
                ]
    const paginating = query as unknown as { paginate(...args: unknown[]): AsyncGenerator<unknown, void, undefined> }
    let pages: AsyncGenerator<unknown, void, undefined>
    try {
        pages = paginating.paginate(...passed)
    } catch (error) {
        observe('paginate', errorClass(error))
        observe('requests', bodies.length)
        return
    }
    observe('paginate', 'generator')
    observe('requests before iterating', bodies.length)
    let index = 0
    let end: unknown = 'done'
    try {
        for await (const page of pages) {
            if (index < bodies.length) observe(`request ${index}`, bodies[index])
            observe(`page ${index}`, summary(page as Answer))
            index += 1
            if (options.kind === 'object' && options.extra === 'aborts after a page') controller.abort()
            if (index >= history.consume) {
                end = 'stopped by the consumer'
                break
            }
        }
    } catch (error) {
        end = { threw: errorClass(error) }
    }
    // Requests whose page was not yielded (an empty one) are read after the walk.
    for (; index < bodies.length; index += 1) observe(`request ${index}`, bodies[index])
    observe('end', end)
    observe('requests', bodies.length)
}
const PAGINATE_STATES = [
    'several pages',
    'short page ends the walk',
    'empty page ends the walk',
    'maxPages reached',
    'consumer stops',
    'starts at the query offset',
    'page size from the query limit',
    'offset at the end of the range',
    'failed page',
    'aborted',
    'aborted after a page',
    'options rejected',
] as const
const BARE_PAGINATE: PaginateHistory = {
    limit: 'absent',
    offset: 'absent',
    options: { kind: 'none' },
    pages: [],
    consume: 6,
}
const records = (...counts: number[]): PageAnswer[] => counts.map((count) => ({ kind: 'records', count }))
// The number of rows of a page the model yields, or -1 for an error page.
const rowsOf = (value: unknown): number =>
    typeof value === 'object' && value !== null && 'rows' in value ? (value.rows as unknown[]).length : -1
oracleProperty<PaginateHistory, readonly Entry[]>({
    id: 'vitehub/paginate',
    owns: ['src/vitehub/client.ts', 'src/client.ts'],
    law: {
        statement:
            "For every query limit and offset, paginate options and sequence of page answers, a useIgdbQuery() query's paginate(options) throws, sending nothing, a TypeError when options is given and is no object or carries a timeout that is no positive number up to 2147483647, and a RangeError when the page size (options.pageSize, else the query's limit, else 500) is no integer from 1 to 500 or a given maxPages is no positive safe integer; otherwise it sends nothing until iterated, then requests one page at a time with the query's text at `limit <page size>` and the running offset (starting at the query's offset, and without an offset clause while the query has none and the offset is 0), carrying the caller's other request options, yields each non-empty page as [undefined, rows], and stops after an empty page (which it does not yield), after a page shorter than the page size, after maxPages pages, when the next offset would pass Number.MAX_SAFE_INTEGER, or when the consumer stops; a page that fails, or whose signal has aborted (answered without a request), is yielded as its Result error and ends the walk.",
        authority:
            'JSDoc of ViteHubIgdbQuery.paginate ("Iterate through pages sequentially, yielding [error, page] tuples. Stops after yielding a non-empty error tuple, an empty page, a short page, or maxPages") and PaginateOptions ("Defaults to the query\'s .limit() or 500"); the core paginate() and its law query/paginate.',
        limits: 'Which error comes first when several options are broken is outside the law (B6). Stopping before the offset passes Number.MAX_SAFE_INTEGER is the current design.',
    },
    histories: {
        arbitrary: paginateHistory,
        runs: 150,
        fixedSeeds: SEEDS,
        states: PAGINATE_STATES,
        constructed: [
            {
                name: 'several pages',
                enters: ['several pages', 'short page ends the walk'],
                build: () => ({
                    ...BARE_PAGINATE,
                    options: { kind: 'object', pageSize: 2, maxPages: 'absent', extra: 'signal' },
                    pages: records(2, 2, 1),
                }),
            },
            {
                name: 'empty page ends the walk',
                enters: ['empty page ends the walk', 'page size from the query limit'],
                build: () => ({ ...BARE_PAGINATE, limit: 3, pages: records(3) }),
            },
            {
                name: 'maxPages reached',
                enters: ['maxPages reached', 'starts at the query offset'],
                build: () => ({
                    ...BARE_PAGINATE,
                    offset: 1,
                    options: { kind: 'object', pageSize: 2, maxPages: 1, extra: 'timeout' },
                    pages: records(2, 2),
                }),
            },
            {
                name: 'consumer stops',
                enters: ['consumer stops'],
                build: () => ({
                    ...BARE_PAGINATE,
                    options: { kind: 'object', pageSize: 1, maxPages: 'absent', extra: 'none' },
                    pages: records(1, 1, 1),
                    consume: 2,
                }),
            },
            {
                name: 'offset at the end of the range',
                enters: ['offset at the end of the range', 'starts at the query offset'],
                build: () => ({
                    ...BARE_PAGINATE,
                    offset: 'near the end',
                    options: { kind: 'object', pageSize: 2, maxPages: 'absent', extra: 'none' },
                    pages: records(2, 2, 2),
                }),
            },
            {
                name: 'failed page',
                enters: ['failed page'],
                build: () => ({
                    ...BARE_PAGINATE,
                    offset: 0,
                    options: { kind: 'object', pageSize: 1, maxPages: 'absent', extra: 'none' },
                    pages: [...records(1), { kind: 'fails' }, ...records(1)],
                }),
            },
            {
                name: 'aborted',
                enters: ['aborted'],
                build: () => ({
                    ...BARE_PAGINATE,
                    options: { kind: 'object', pageSize: 'absent', maxPages: 'absent', extra: 'aborted signal' },
                    pages: records(1),
                }),
            },
            {
                name: 'aborted after a page',
                enters: ['aborted after a page'],
                build: () => ({
                    ...BARE_PAGINATE,
                    options: { kind: 'object', pageSize: 1, maxPages: 'absent', extra: 'aborts after a page' },
                    pages: records(1, 1, 1),
                }),
            },
            {
                name: 'options rejected',
                enters: ['options rejected'],
                build: () => ({
                    ...BARE_PAGINATE,
                    options: { kind: 'object', pageSize: 'absent', maxPages: 'absent', extra: 'invalid timeout' },
                }),
            },
        ],
    },
    reached: (history) => {
        const expected = paginateModel(history)
        if (expected[0]?.[1] !== 'generator') return ['options rejected']
        const pageEntries = expected.filter(([checkpoint]) => checkpoint.startsWith('page '))
        const requests = expected.filter(([checkpoint]) => checkpoint.startsWith('request ')).length
        const end = expected.find(([checkpoint]) => checkpoint === 'end')?.[1]
        const { options } = history
        const given = options.kind === 'object' ? options : undefined
        const limit = history.limit === 'absent' ? undefined : history.limit
        const pageSize = given !== undefined && given.pageSize !== 'absent' ? given.pageSize : (limit ?? 500)
        const maxPages = given !== undefined && given.maxPages !== 'absent' ? given.maxPages : undefined
        const last = pageEntries.at(-1)?.[1]
        const lastAnswer = history.pages[requests - 1] ?? { kind: 'records', count: 0 }
        return [
            ...(pageEntries.filter(([, value]) => rowsOf(value) > 0).length >= 2 ? ['several pages'] : []),
            ...(end === 'done' && rowsOf(last) > 0 && rowsOf(last) < pageSize ? ['short page ends the walk'] : []),
            ...(end === 'done' && lastAnswer.kind === 'records' && lastAnswer.count === 0 && requests > 0
                ? ['empty page ends the walk']
                : []),
            ...(maxPages !== undefined && requests === maxPages && rowsOf(last) === pageSize && end === 'done'
                ? ['maxPages reached']
                : []),
            ...(end === 'stopped by the consumer' ? ['consumer stops'] : []),
            ...(offsetOf(history) !== undefined && (offsetOf(history) ?? 0) > 0 && requests > 0
                ? ['starts at the query offset']
                : []),
            ...(given?.pageSize === undefined || given.pageSize === 'absent'
                ? limit !== undefined && requests > 0
                    ? ['page size from the query limit']
                    : []
                : []),
            ...(history.offset === 'near the end' && pageEntries.length >= 2 ? ['offset at the end of the range'] : []),
            ...(pageEntries.some(([, value]) => sameJson(value, FAILURES[500])) ? ['failed page'] : []),
            ...(pageEntries.some(([, value]) => sameJson(value, ABORTED))
                ? [requests > 0 ? 'aborted after a page' : 'aborted']
                : []),
        ]
    },
    model: paginateModel,
    driver: runPaginate,
    check: (_history, observations, expected) => {
        // Several broken options: the error of any one of them passes.
        const allowed = expected[0]?.[1]
        const observed = observations[0]?.value
        const settled =
            typeof allowed === 'object' &&
            allowed !== null &&
            'oneOf' in allowed &&
            (allowed.oneOf as unknown[]).includes(observed)
                ? expected.map(([checkpoint, value], index): Entry => [checkpoint, index === 0 ? observed : value])
                : expected
        return compareTrace('vitehub/paginate', observations, settled)
    },
    calibrations: [
        {
            name: 'empty page yielded',
            law: 'vitehub/paginate',
            history: { constructed: 'empty page ends the walk' },
            corrupt: (trace) => [
                ...trace.filter((entry) => entry.checkpoint !== 'end' && entry.checkpoint !== 'requests'),
                { checkpoint: 'page 1', value: { rows: [] } },
                ...trace.filter((entry) => entry.checkpoint === 'end' || entry.checkpoint === 'requests'),
            ],
        },
        {
            name: 'the walk goes on after a failed page',
            law: 'vitehub/paginate',
            history: { constructed: 'failed page' },
            corrupt: (trace) => replaceAt(trace, 'requests', () => 3),
        },
        {
            name: 'the signal kept from later pages',
            law: 'vitehub/paginate',
            history: { constructed: 'aborted after a page' },
            corrupt: (trace) => replaceAt(trace, 'page 1', () => ({ rows: [100] })),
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
    doubles.kv = {
        ...kvStore(data.default),
        store: (name: string) => kvStore(name === 'tokens' ? data.tokens : new Map()),
    }
    const handle = kvStore(data.handle)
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
            'JSDoc of useIgdbQuery ("resolves useServerEnv(), SecretEnv.unseal(), vite-hub/kv token caching, and emulator selection at execution time") and of ViteHubIgdbOptions.kv and tokenCache; README "Token caching"; tests/vitehub.test.ts "reuses OAuth tokens across queries when kv is false"; maintainer decision D7 (live core clients shared per fetch).',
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
    check: (_history, observations, expected) => compareTrace('vitehub/live-credentials', observations, expected),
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
    secret: fc.oneof(
        { weight: 4, arbitrary: fc.integer({ min: 0, max: 2 }) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 39 }) },
    ),
    fetch: fc.constantFrom('first' as const, 'first' as const, 'first' as const, 'second' as const),
    baseURL: fc.constantFrom('absent' as const, 'absent' as const, 'proxy' as const, 'proxy/' as const),
    timeout: fc.constantFrom('absent' as const, 'absent' as const, 5000 as const, 8000 as const),
    retry: fc.constantFrom('absent' as const, 'absent' as const, 1 as const, 2 as const, false as const),
    kv: fc.constantFrom<ShareKv>('absent', 'false', 'true', 'tokens', '0', '1'),
    later: fc.oneof({ weight: 3, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
    unshared: fc.oneof(
        { weight: 5, arbitrary: fc.constant<Unshared>('none') },
        {
            weight: 1,
            arbitrary: fc.constantFrom<Unshared>(
                'tokenCache',
                'retryDelay',
                'retryStatusCodes',
                'rateLimit',
                'kv handle',
                'kv options',
            ),
        },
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
    doubles.kv = { ...kvStore(mapOf('default')), store: (name: string) => kvStore(mapOf(`store ${name}`)) }
    const handle = kvStore(mapOf('handle'))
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
    check: (_history, observations, expected) => compareTrace('vitehub/shared-live-clients', observations, expected),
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
