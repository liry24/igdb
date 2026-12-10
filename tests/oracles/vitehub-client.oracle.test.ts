/*
This oracle owns options validation, answering-source selection, query chain building/immutability, and pagination of `@liry24/igdb/vitehub`.
It owns `src/vitehub/client.ts` and `src/vitehub/shared.ts`.
*/
import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbEmulator, defaultEmulatorDataset } from '../../src/emulator.ts'
import { asc, createIgdbClient, createMemoryTokenCache, createRateLimiter, desc, eq } from '../../src/index.ts'
import { resetIgdbEmulator, setIgdbEmulator } from '../../src/testing.ts'
import { useIgdbMode, useIgdbMultiquery, useIgdbQuery } from '../../src/vitehub.ts'
import {
    errorClass,
    oneOfChoices,
    outcome as outcomeOf,
    replaceAt,
    sameJson,
    SEEDS,
    settled as settledOf,
    settledTraceCheck,
    traceCheck,
    urlOf,
    weighted,
    type Entry,
    type Observe,
} from './support.ts'
import {
    ABORTED_RESULT as ABORTED,
    apiAnswer,
    summary,
    TOKEN_URL,
    tokenAnswer,
    tokenRequest,
    UPSTREAM_500_RESULT as UPSTREAM_500,
    type Answer,
} from './vitehub-support.ts'

const doubles = vi.hoisted(() => ({
    serverEnv: (): unknown => ({}),
    definitions: 0,
    coreClients: 0,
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
vi.mock('vite-hub/env', async (importOriginal) => {
    const actual = await importOriginal<typeof import('vite-hub/env')>()
    return {
        ...actual,
        useServerEnv: () => doubles.serverEnv(),
    }
})
vi.mock('vite-hub/cache', () => ({
    defineCachedFunction(_fn: (...args: unknown[]) => Promise<unknown>) {
        doubles.definitions += 1
        return async () => []
    },
}))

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
    timeout: weighted(
        [3, fc.constant('absent' as const)],
        [1, fc.constantFrom(25 as const, 'max' as const, 0 as const, -1 as const, 'NaN' as const)],
        [1, fc.constantFrom('too long' as const, 'text' as const)],
    ),
    credential: fc.constantFrom('none' as const, 'accessToken' as const, 'clientSecret' as const, 'both' as const),
    tokenCache: weighted(
        [3, fc.constant('absent' as const)],
        [1, fc.constantFrom('cache' as const, 'not a cache' as const)],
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
    dev: weighted([4, fc.constant('absent' as const)], [1, fc.constantFrom('true' as const, 'false' as const)]),
    transport: weighted(
        [3, fc.constantFrom<TransportChoice>('absent', 'valid')],
        [
            1,
            fc.constantFrom<TransportChoice>(
                'http remote baseURL',
                'negative retry',
                'negative retryDelay',
                'status 99',
                'foreign rateLimit',
            ),
        ],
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
            'Synchronous programming and option TypeError guards plus eager baseURL, retry, rateLimit, and env validation; JSDoc of ViteHubIgdbOptions in src/vitehub/types.ts; README "ViteHub".',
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
    check: traceCheck('vitehub/options'),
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
    testing: weighted([4, fc.constant(false)], [1, fc.constant(true)]),
    emulator: weighted(
        [3, fc.constantFrom('absent' as const, 'false' as const, 'fallback' as const)],
        [1, fc.constantFrom('true' as const, 'options' as const, 'instance' as const)],
    ),
    clientId: givenChoice,
    credential: fc.record({
        kind: fc.constantFrom('none' as const, 'accessToken' as const, 'clientSecret' as const),
        value: fc.constantFrom<Given>('usable', 'blank'),
    }),
    env: weighted(
        [5, fc.constantFrom('server env' as const, 'object' as const, 'function' as const)],
        [1, fc.constant('required missing' as const)],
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
        ['network during useIgdbMode()', 0],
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
            observe('network during useIgdbMode()', sent.length + tokens.length)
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
            "JSDoc of useIgdbMode and ViteHubIgdbOptions; source precedence across @liry24/igdb/testing, emulator options, env flags, credentials, and emulator: 'fallback'; maintainer decision D7 (live core clients shared per fetch).",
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
    check: traceCheck('vitehub/answering-source'),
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
            'Synchronous zero-I/O query building, immutability, cache(false) clearing, JSDoc of ViteHubIgdbQuery ("reusable, immutable"; where "Returning `undefined` removes the existing filter"; count "Count matching records via POST /v4/{endpoint}/count"), ViteHubMultiqueryBuilder.from and ViteHubIgdbMultiQuery.',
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
    check: traceCheck('vitehub/query-chain'),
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
    options: weighted(
        [1, fc.record({ kind: fc.constant('none' as const) })],
        [
            1,
            fc.record({
                kind: fc.constant('not an object' as const),
                value: fc.constantFrom('null' as const, 'array' as const, 'number' as const),
            }),
        ],
        [
            6,
            fc.record({
                kind: fc.constant('object' as const),
                pageSize: weighted(
                    [4, fc.constantFrom<PageSizeChoice>('absent', 1, 2, 3, 500)],
                    [1, fc.constantFrom<PageSizeChoice>(0, 501, 1.5)],
                ),
                maxPages: weighted(
                    [4, fc.constantFrom<MaxPagesChoice>('absent', 1, 2)],
                    [1, fc.constantFrom<MaxPagesChoice>(0, 2.5)],
                ),
                extra: weighted(
                    [4, fc.constantFrom<PaginateExtra>('none', 'timeout', 'signal')],
                    [1, fc.constantFrom<PaginateExtra>('invalid timeout', 'aborted signal', 'aborts after a page')],
                ),
            }),
        ],
    ),
    pages: fc.array(
        weighted(
            [8, fc.record({ kind: fc.constant('records' as const), count: fc.nat({ max: 4 }) })],
            [1, fc.record({ kind: fc.constant('fails' as const) })],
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
            ['paginate', oneOfChoices([...broken])],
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
            yieldPage(index, UPSTREAM_500)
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
            ...(pageEntries.some(([, value]) => sameJson(value, UPSTREAM_500)) ? ['failed page'] : []),
            ...(pageEntries.some(([, value]) => sameJson(value, ABORTED))
                ? [requests > 0 ? 'aborted after a page' : 'aborted']
                : []),
        ]
    },
    model: paginateModel,
    driver: runPaginate,
    check: settledTraceCheck('vitehub/paginate'),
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
