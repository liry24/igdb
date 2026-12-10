/*
This oracle owns the client options, endpoint-path guards, and IgdbError constructor of `@liry24/igdb`.
It owns `src/transport.ts`, `src/errors.ts`, and `src/client.ts`.
*/
import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { createIgdbClient } from '../../src/client.ts'
import { endpoints as ALL_ENDPOINTS } from '../../src/endpoints.ts'
import { IgdbError, type IgdbErrorCode } from '../../src/errors.ts'
import { createMemoryTokenCache, createRateLimiter, createTransport } from '../../src/transport.ts'
import {
    errorClass,
    readSchemaEndpointMap,
    replaceAt,
    SEEDS,
    traceCheck,
    weighted,
    type Entry,
    type Observe,
} from './support.ts'
import {
    asCallable,
    CLIENT_ID,
    describeError,
    described,
    jsonResponse,
    QUERY_TEXT,
    SECRET,
    STATIC_TOKEN,
    TOKEN_URL,
} from './transport-support.ts'

// ---------------------------------------------------------------------------------------------------------------
// Options.

// Each option's values; 'set to undefined' gives the option as undefined, which the types allow for an option not given.
const OPTION_VALUES = {
    clientId: {
        absent: undefined,
        'set to undefined': undefined,
        valid: 'cid',
        blank: ' ',
        'line break': 'c\nid',
        'inner space': 'c id',
        'non-ASCII': 'cïd',
        number: 7,
    },
    accessToken: {
        absent: undefined,
        'set to undefined': undefined,
        valid: 'tok',
        blank: '',
        'line break': 't\rok',
        tab: 'to\tk',
    },
    clientSecret: {
        absent: undefined,
        'set to undefined': undefined,
        valid: 'sec',
        blank: '  ',
        'line break': 's\nec',
        NUL: 's\0ec',
    },
    tokenCache: {
        absent: undefined,
        'set to undefined': undefined,
        valid: 'cache',
        'no delete': 'no delete',
        'no get': 'no get',
        'no set': 'no set',
        string: 'tokenCache',
        null: null,
    },
    dedupeAuth: { absent: undefined, 'set to undefined': undefined, true: true, false: false, string: 'yes' },
    fetch: { absent: undefined, 'set to undefined': undefined, given: 'fetch', 'not a function': 42 },
    emulator: {
        absent: undefined,
        'set to undefined': undefined,
        valid: 'emulator',
        forged: 'forged',
        null: null,
        true: true,
        string: 'fallback',
    },
    timeout: {
        absent: undefined,
        'set to undefined': undefined,
        '1': 1,
        max: 2_147_483_647,
        '0': 0,
        'max + 1': 2_147_483_648,
        NaN: Number.NaN,
        '-5': -5,
    },
    // Each spelling with the rule it breaks, from the baseURL JSDoc and messages: an https URL, or http on a loopback
    // host, with no query, hash or credentials.
    baseURL: {
        absent: undefined,
        'set to undefined': undefined,
        proxy: 'https://proxy.example/v4/',
        'loopback http': 'http://localhost:8080/igdb',
        'loopback 127': 'http://127.0.0.1:8080/igdb',
        'loopback v6': 'http://[::1]:8080/igdb',
        'remote http': 'http://proxy.example/v4',
        query: 'https://proxy.example/v4?x=1',
        'bare query': 'https://proxy.example/v4?',
        'bare hash': 'https://proxy.example/v4#',
        credentials: 'https://u:p@proxy.example/v4',
        'username only': 'https://user@proxy.example/v4',
        'stringable object': 'stringable',
        blank: ' ',
        relative: 'proxy',
        number: 1,
    },
    retry: {
        absent: undefined,
        'set to undefined': undefined,
        false: false,
        '0': 0,
        '3': 3,
        '-1': -1,
        '1.5': 1.5,
        true: true,
    },
    retryDelay: {
        absent: undefined,
        'set to undefined': undefined,
        '0': 0,
        '250': 250,
        max: 2_147_483_647,
        function: 'delay function',
        '-1': -1,
        Infinity: Number.POSITIVE_INFINITY,
        'max + 1': 2_147_483_648,
        string: '5',
    },
    retryStatusCodes: {
        absent: undefined,
        'set to undefined': undefined,
        '429 and 503': [429, 503],
        '100 and 599': [100, 599],
        none: [],
        '99': [99],
        '600': [600],
        '429.5': [429.5],
        string: '429',
    },
    rateLimit: {
        absent: undefined,
        'set to undefined': undefined,
        false: false,
        limiter: 'limiter',
        forged: 'forged',
        true: true,
    },
} as const
type OptionName = keyof typeof OPTION_VALUES
type OptionsHistory = { readonly shape: 'object' | 'null' | 'string' | 'function' } & {
    readonly [K in OptionName]: keyof (typeof OPTION_VALUES)[K]
}
const value = (history: OptionsHistory, name: OptionName): unknown =>
    (OPTION_VALUES[name] as Record<string, unknown>)[history[name] as string]
const SCHEMA_ENDPOINTS = readSchemaEndpointMap()

// A credential: a non-empty string of printable ASCII characters, none of them whitespace or a control character.
const credential = (input: unknown) => typeof input === 'string' && input !== '' && !/[^!-~]/u.test(input)
const PRINTABLE = 'must be a non-empty printable ASCII string without whitespace or control characters.'
const BASE_URL_RULES: Readonly<Record<keyof typeof OPTION_VALUES.baseURL, string | undefined>> = {
    absent: undefined,
    'set to undefined': undefined,
    proxy: undefined,
    'loopback http': undefined,
    'loopback 127': undefined,
    'loopback v6': undefined,
    'remote http': 'baseURL must use https: (http: is only allowed for loopback hosts).',
    query: 'baseURL must not include query parameters or a hash fragment.',
    'bare query': 'baseURL must not include query parameters or a hash fragment.',
    'bare hash': 'baseURL must not include query parameters or a hash fragment.',
    credentials: 'baseURL must not include embedded credentials.',
    'username only': 'baseURL must not include embedded credentials.',
    'stringable object': 'baseURL must be a non-empty HTTPS URL string.',
    blank: 'baseURL must be a non-empty HTTPS URL string.',
    relative: 'baseURL must be a valid HTTPS URL.',
    number: 'baseURL must be a non-empty HTTPS URL string.',
}
// The options that authenticate, shape the HTTP transport or fetch, none of which an emulator takes.
const NOT_WITH_EMULATOR = [
    'clientId',
    'accessToken',
    'clientSecret',
    'tokenCache',
    'dedupeAuth',
    'fetch',
    'baseURL',
    'retry',
    'retryDelay',
    'retryStatusCodes',
    'rateLimit',
] as const
const inRange = (input: unknown, low: number, high: number) =>
    typeof input === 'number' && Number.isFinite(input) && input >= low && input <= high
// Which documented rules the options break, each with its message.
function brokenRules(history: OptionsHistory): string[] {
    if (history.shape !== 'object') return ['createIgdbClient() requires an options object.']
    const given = (name: OptionName) => value(history, name) !== undefined
    const broken: string[] = []
    const timeout = value(history, 'timeout')
    if (given('timeout') && !(inRange(timeout, 0, 2_147_483_647) && timeout !== 0)) {
        broken.push('timeout must be a positive number no greater than 2147483647.')
    }
    if (given('emulator')) {
        if (NOT_WITH_EMULATOR.some(given)) {
            broken.push('emulator cannot be combined with authentication, transport, or fetch options.')
        }
        if (value(history, 'emulator') !== 'emulator')
            broken.push('emulator must be created with createIgdbEmulator().')
        return broken
    }
    if (!credential(value(history, 'clientId'))) broken.push(`clientId ${PRINTABLE}`)
    if (given('accessToken') === given('clientSecret'))
        broken.push('Provide exactly one of accessToken or clientSecret.')
    else if (!credential(value(history, given('accessToken') ? 'accessToken' : 'clientSecret'))) {
        broken.push(`The authentication credential ${PRINTABLE}`)
    }
    if (given('fetch') && value(history, 'fetch') !== 'fetch') broken.push('fetch must be a function.')
    if (given('accessToken') && (given('tokenCache') || given('dedupeAuth'))) {
        broken.push('tokenCache and dedupeAuth are only supported with clientSecret.')
    }
    if (given('tokenCache') && value(history, 'tokenCache') !== 'cache')
        broken.push('tokenCache must implement get(), set(), and delete().')
    if (given('dedupeAuth') && typeof value(history, 'dedupeAuth') !== 'boolean')
        broken.push('dedupeAuth must be a boolean.')
    const baseRule = BASE_URL_RULES[history.baseURL]
    if (baseRule !== undefined) broken.push(baseRule)
    const retry = value(history, 'retry')
    if (given('retry') && retry !== false && !(Number.isSafeInteger(retry) && (retry as number) >= 0)) {
        broken.push('retry must be false or a non-negative safe integer.')
    }
    const delay = value(history, 'retryDelay')
    if (given('retryDelay') && delay !== 'delay function' && !inRange(delay, 0, 2_147_483_647)) {
        broken.push('retryDelay must be a non-negative finite number or function.')
    }
    const codes = value(history, 'retryStatusCodes')
    if (
        given('retryStatusCodes') &&
        !(Array.isArray(codes) && codes.every((code: unknown) => Number.isInteger(code) && inRange(code, 100, 599)))
    ) {
        broken.push('retryStatusCodes must be an array of HTTP status codes (100-599).')
    }
    const limiter = value(history, 'rateLimit')
    if (given('rateLimit') && limiter !== false && limiter !== 'limiter') {
        broken.push('rateLimit must be false or created with createRateLimiter().')
    }
    return broken
}
const ENDPOINT_PROBES = [
    'games',
    'covers',
    'search',
    'Games',
    'game',
    '',
    'constructor',
    'toString',
    'games ',
    'gamés',
] as const

function optionsModel(history: OptionsHistory): readonly Entry[] {
    const broken = brokenRules(history)
    if (broken.length > 0) return [['created', { threw: 'TypeError' }]]
    return [
        ['created', 'client'],
        ...(history.rateLimit === 'limiter' ? ([['rateLimiterSymbol', true]] as const) : []),
        ['endpoints', ENDPOINT_PROBES.map((endpoint) => (SCHEMA_ENDPOINTS.has(endpoint) ? 'query' : 'TypeError'))],
        ['allSchemaEndpoints', true],
    ]
}
const noop = (): undefined => undefined

async function runOptions(history: OptionsHistory, observe: Observe): Promise<void> {
    const { createIgdbEmulator } = await import('../../src/emulator.ts')
    let limiterRef: ReturnType<typeof createRateLimiter> | undefined
    let client: ReturnType<typeof createIgdbClient>
    try {
        let rawInput: unknown
        if (history.shape === 'null') {
            rawInput = null
        } else if (history.shape === 'string') {
            rawInput = 'bad'
        } else {
            const input: Record<string, unknown> = {}
            for (const name of Object.keys(OPTION_VALUES) as OptionName[]) {
                if (history[name] === 'absent') continue
                const raw = value(history, name)
                input[name] =
                    raw === 'cache'
                        ? createMemoryTokenCache()
                        : raw === 'no delete'
                          ? { get: noop, set: noop }
                          : raw === 'no get'
                            ? { set: noop, delete: noop }
                            : raw === 'no set'
                              ? { get: noop, delete: noop }
                              : raw === 'fetch'
                                ? () => Promise.reject(new Error('no network'))
                                : raw === 'emulator'
                                  ? createIgdbEmulator({ mode: 'replace' })
                                  : raw === 'forged'
                                    ? name === 'rateLimit'
                                        ? { [Symbol.for('@liry24/igdb/rate-limiter')]: 'not a function' }
                                        : { [Symbol.for('@liry24/igdb/emulator-transport')]: 'not a function' }
                                    : raw === 'limiter'
                                      ? (limiterRef = createRateLimiter())
                                      : raw === 'delay function'
                                        ? () => 0
                                        : raw === 'stringable'
                                          ? { toString: () => 'https://proxy.example/v4', includes: () => false }
                                          : Array.isArray(raw)
                                            ? [...(raw as number[])]
                                            : raw
            }
            rawInput = history.shape === 'function' ? asCallable(input) : input
        }
        client = createIgdbClient(rawInput as Parameters<typeof createIgdbClient>[0])
    } catch (error) {
        observe('created', { threw: errorClass(error) })
        return
    }
    observe('created', 'client')
    if (history.rateLimit === 'limiter' && limiterRef !== undefined) {
        observe(
            'rateLimiterSymbol',
            Object.getOwnPropertySymbols(limiterRef).includes(Symbol.for('@liry24/igdb/rate-limiter')),
        )
    }
    observe(
        'endpoints',
        ENDPOINT_PROBES.map((endpoint) => {
            try {
                return typeof client.query(endpoint as 'games').build === 'function' ? 'query' : 'no query'
            } catch (error) {
                return errorClass(error)
            }
        }),
    )
    observe(
        'allSchemaEndpoints',
        ALL_ENDPOINTS.length === SCHEMA_ENDPOINTS.size &&
            ALL_ENDPOINTS.every(
                (endpoint) => SCHEMA_ENDPOINTS.has(endpoint) && typeof client.query(endpoint).build === 'function',
            ),
    )
}
const optionsArbitrary = fc.record({
    shape: fc.constantFrom<'object' | 'null' | 'string' | 'function'>(
        'object',
        'object',
        'object',
        'object',
        'null',
        'string',
        'function',
    ),
    ...(Object.fromEntries(
        (Object.keys(OPTION_VALUES) as OptionName[]).map((name) => [
            name,
            weighted([4, fc.constant('absent')], [3, fc.constantFrom(...Object.keys(OPTION_VALUES[name]))]),
        ]),
    ) as { [K in OptionName]: fc.Arbitrary<keyof (typeof OPTION_VALUES)[K]> }),
})
const NOTHING: OptionsHistory = {
    shape: 'object',
    clientId: 'absent',
    accessToken: 'absent',
    clientSecret: 'absent',
    tokenCache: 'absent',
    dedupeAuth: 'absent',
    fetch: 'absent',
    emulator: 'absent',
    timeout: 'absent',
    baseURL: 'absent',
    retry: 'absent',
    retryDelay: 'absent',
    retryStatusCodes: 'absent',
    rateLimit: 'absent',
}
// Options that make a client, each option of which is now and then replaced, so that one rule alone is often broken.
const VALID_OPTIONS: readonly OptionsHistory[] = [
    { ...NOTHING, clientId: 'valid', clientSecret: 'valid', tokenCache: 'valid', dedupeAuth: 'true', fetch: 'given' },
    {
        ...NOTHING,
        clientId: 'valid',
        accessToken: 'valid',
        fetch: 'given',
        baseURL: 'proxy',
        retry: '3',
        retryDelay: 'function',
        retryStatusCodes: '429 and 503',
        rateLimit: 'limiter',
    },
    { ...NOTHING, emulator: 'valid', timeout: '1' },
]
const nearly = (base: OptionsHistory): fc.Arbitrary<OptionsHistory> =>
    fc.record({
        shape: fc.constantFrom<'object' | 'null' | 'string' | 'function'>(
            'object',
            'object',
            'object',
            'object',
            'null',
            'string',
            'function',
        ),
        ...(Object.fromEntries(
            (Object.keys(OPTION_VALUES) as OptionName[]).map((name) => [
                name,
                weighted([9, fc.constant(base[name])], [1, fc.constantFrom(...Object.keys(OPTION_VALUES[name]))]),
            ]),
        ) as { [K in OptionName]: fc.Arbitrary<keyof (typeof OPTION_VALUES)[K]> }),
    })
const OPTION_STATES = [
    'non-object options',
    'valid secret client',
    'valid token client',
    'valid emulator client',
    'mixed emulator',
    'bad timeout',
    'one rule broken',
    'option set to undefined',
    'transport options',
    'bad transport option',
    'non-object emulator',
] as const
oracleProperty<OptionsHistory, readonly Entry[]>({
    id: 'transport/options',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            "For every options argument, createIgdbClient(options) throws a TypeError when options is not an object or breaks one of these rules (an option set to undefined is one not given): timeout a positive finite number at most 2147483647; an emulator (any value given, null included) from createIgdbEmulator and no option that authenticates, shapes the HTTP transport or fetches; otherwise a clientId and exactly one accessToken or clientSecret that are non-empty printable ASCII without whitespace or control characters, a fetch function, tokenCache and dedupeAuth only with clientSecret, a tokenCache with get, set and delete, a boolean dedupeAuth, a baseURL that is an https URL (or http on localhost, 127.0.0.1 or [::1]) without query, hash or credentials, retry false or a non-negative safe integer, retryDelay a number from 0 to 2147483647 or a function, retryStatusCodes a list of integers from 100 to 599, and rateLimit false or from createRateLimiter; and a client's query(endpoint) accepts every endpoint of src/schema.ts EndpointMap (matching src/endpoints.ts) and rejects all others.",
        authority:
            'The IgdbClientOptions union and its JSDoc (every option optional, so undefined where not given); the TypeError messages of createTransport, validateURL, normalizeRetry, validateRetryDelay, normalizeRetryStatusCodes, resolveRateLimiter and createIgdbClient; the maintainer decisions D1 (credentials with U+0000 are refused) and C12 (a non-object emulator is a TypeError).',
        limits: 'Which message a TypeError carries, and which rule it names when several are broken, are outside the law (maintainer decision B6).',
    },
    histories: {
        arbitrary: fc.oneof(optionsArbitrary, ...VALID_OPTIONS.map(nearly)),
        runs: 150,
        fixedSeeds: SEEDS,
        states: OPTION_STATES,
        constructed: [
            {
                name: 'non-object options',
                enters: ['non-object options'],
                build: () => ({ ...NOTHING, shape: 'null' }),
            },
            {
                name: 'valid secret client',
                enters: ['valid secret client'],
                build: () => ({
                    ...NOTHING,
                    clientId: 'valid',
                    clientSecret: 'valid',
                    tokenCache: 'valid',
                    dedupeAuth: 'true',
                }),
            },
            {
                name: 'valid token client',
                enters: ['valid token client'],
                build: () => ({
                    ...NOTHING,
                    clientId: 'valid',
                    accessToken: 'valid',
                    fetch: 'given',
                    timeout: 'max',
                }),
            },
            {
                name: 'valid emulator client',
                enters: ['valid emulator client'],
                build: () => ({ ...NOTHING, emulator: 'valid', timeout: '1' }),
            },
            {
                name: 'mixed emulator',
                enters: ['mixed emulator'],
                build: () => ({ ...NOTHING, emulator: 'valid', fetch: 'given' }),
            },
            {
                name: 'bad timeout',
                enters: ['bad timeout'],
                build: () => ({ ...NOTHING, emulator: 'valid', timeout: 'max + 1' }),
            },
            {
                name: 'one rule broken',
                enters: ['one rule broken', 'bad timeout'],
                build: () => ({ ...NOTHING, clientId: 'valid', accessToken: 'valid', timeout: '0' }),
            },
            {
                name: 'transport options',
                enters: ['transport options', 'valid token client'],
                build: () => VALID_OPTIONS[1]!,
            },
            {
                name: 'bad transport option',
                enters: ['bad transport option', 'one rule broken'],
                build: () => ({ ...VALID_OPTIONS[1]!, baseURL: 'remote http' }),
            },
            {
                name: 'non-object emulator',
                enters: ['non-object emulator'],
                build: () => ({ ...NOTHING, clientId: 'valid', accessToken: 'valid', emulator: 'true' }),
            },
            {
                name: 'option set to undefined',
                enters: ['option set to undefined', 'valid secret client'],
                build: () => ({
                    ...NOTHING,
                    clientId: 'valid',
                    clientSecret: 'valid',
                    accessToken: 'set to undefined',
                    emulator: 'set to undefined',
                }),
            },
            {
                name: 'function options',
                enters: ['non-object options'],
                build: () => ({ ...NOTHING, clientId: 'valid', accessToken: 'valid', shape: 'function' }),
            },
            {
                name: 'stringable baseURL',
                enters: ['bad transport option', 'one rule broken'],
                build: () => ({ ...VALID_OPTIONS[1]!, baseURL: 'stringable object' }),
            },
            {
                name: 'username only baseURL',
                enters: ['bad transport option', 'one rule broken'],
                build: () => ({ ...VALID_OPTIONS[1]!, baseURL: 'username only' }),
            },
            {
                name: 'max retryDelay',
                enters: ['transport options', 'valid token client'],
                build: () => ({ ...VALID_OPTIONS[1]!, retryDelay: 'max' }),
            },
            {
                name: 'boundary retryStatusCodes',
                enters: ['transport options', 'valid token client'],
                build: () => ({ ...VALID_OPTIONS[1]!, retryStatusCodes: '100 and 599' }),
            },
            {
                name: 'incomplete tokenCache',
                enters: ['one rule broken'],
                build: () => ({ ...VALID_OPTIONS[0]!, tokenCache: 'no delete' }),
            },
            {
                name: 'forged emulator',
                enters: ['one rule broken'],
                build: () => ({ ...NOTHING, emulator: 'forged' }),
            },
            {
                name: 'query baseURL',
                enters: ['bad transport option', 'one rule broken'],
                build: () => ({ ...VALID_OPTIONS[1]!, baseURL: 'query' }),
            },
            {
                name: 'disabled rateLimit',
                enters: ['transport options', 'valid token client'],
                build: () => ({ ...VALID_OPTIONS[1]!, rateLimit: 'false' }),
            },
            {
                name: 'forged rateLimit',
                enters: ['bad transport option', 'one rule broken'],
                build: () => ({ ...VALID_OPTIONS[1]!, rateLimit: 'forged' }),
            },
            {
                name: 'tokenCache missing get',
                enters: ['one rule broken'],
                build: () => ({ ...VALID_OPTIONS[0]!, tokenCache: 'no get' }),
            },
        ],
    },
    reached: (history) => {
        if (history.shape !== 'object') return ['non-object options']
        const broken = brokenRules(history)
        const states: string[] = []
        const given = (name: OptionName) => value(history, name) !== undefined
        if (broken.length === 0 && given('clientSecret')) states.push('valid secret client')
        if (broken.length === 0 && given('accessToken')) states.push('valid token client')
        if (broken.length === 0 && given('emulator')) states.push('valid emulator client')
        if (broken.length === 1) states.push('one rule broken')
        if (broken.length === 0 && Object.values(history).includes('set to undefined'))
            states.push('option set to undefined')
        if (broken.includes('emulator cannot be combined with authentication, transport, or fetch options.'))
            states.push('mixed emulator')
        if (broken.includes('timeout must be a positive number no greater than 2147483647.')) states.push('bad timeout')
        const transportOptions = (['baseURL', 'retry', 'retryDelay', 'retryStatusCodes', 'rateLimit'] as const).filter(
            given,
        )
        if (broken.length === 0 && transportOptions.length >= 3) states.push('transport options')
        if (broken.length === 1 && transportOptions.some((name) => broken[0]!.startsWith(name))) {
            states.push('bad transport option')
        }
        // A non-object emulator beside credentials: refused, where a client would be made if it were ignored.
        if (['null', 'true', 'string'].includes(history.emulator) && given('clientId') && given('accessToken'))
            states.push('non-object emulator')
        return states
    },
    model: optionsModel,
    driver: runOptions,
    check: traceCheck('transport/options'),
    calibrations: [
        {
            name: 'an emulator combined with fetch accepted',
            law: 'transport/options',
            history: { constructed: 'mixed emulator' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'client'),
        },
        {
            name: 'http to a remote host accepted',
            law: 'transport/options',
            history: { constructed: 'bad transport option' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'client'),
        },
        {
            name: 'a non-object emulator read as no emulator',
            law: 'transport/options',
            history: { constructed: 'non-object emulator' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'client'),
        },
        {
            name: 'a near-miss endpoint accepted',
            law: 'transport/options',
            history: { constructed: 'valid token client' },
            corrupt: (trace) => replaceAt(trace, 'endpoints', (seen) => (seen as string[]).map(() => 'query')),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The endpoint becomes a URL path, so the transport itself checks it before it sends anything.

const PATHS = [
    'games',
    'game_engines',
    'a1',
    'games/count',
    'webhooks',
    'games/webhooks',
    'games/webhooks/12',
    'dumps/',
    'dumps/games?x=1&y=2',
    'Dumps',
    'game-engines',
    '//example.com',
    'games?redirect=example.com',
    'games?redirect=https://x.example',
    'games/count/x',
    'games/counts',
    'games//webhooks',
    '../games',
    '-games',
    '1games',
    '',
    'games/',
    '_games',
    'gam es',
    'games\n',
    'games?',
] as const
// Where each baseURL spelling sends a request: its origin and path, trailing slashes dropped, the host in lower case.
const BASES = {
    default: { option: undefined, prefix: 'https://api.igdb.com/v4' },
    proxy: { option: 'https://proxy.example/v4/', prefix: 'https://proxy.example/v4' },
    'two slashes': { option: 'https://proxy.example/v4//', prefix: 'https://proxy.example/v4' },
    'upper-case host': { option: 'https://PROXY.example/V4', prefix: 'https://proxy.example/V4' },
    loopback: { option: 'http://localhost:8080/igdb', prefix: 'http://localhost:8080/igdb' },
} as const
type PathHistory = {
    readonly credential: 'access token' | 'client secret'
    // request() for an APIcalypse query, or requestHttp() with a method.
    readonly via: 'request' | 'GET' | 'POST' | 'DELETE' | 'PATCH'
    readonly path: (typeof PATHS)[number]
    readonly base: keyof typeof BASES
}
// An endpoint is a lowercase identifier (a letter, then letters, digits or underscores), optionally counted with /count.
const isEndpoint = (path: string): boolean => {
    const [name = '', count, ...rest] = path.split('/')
    return /^[a-z][a-z0-9_]*$/u.test(name) && (count === undefined || count === 'count') && rest.length === 0
}
// An API path: names of letters, digits, underscores and hyphens, joined by single slashes, the first starting with a
// letter or digit, maybe a trailing slash, then maybe a query of letters, digits, underscores, hyphens, = and &.
const isApiPath = (path: string): boolean => {
    const [route = '', query, ...rest] = path.split('?')
    if (rest.length > 0 || (query !== undefined && !/^[\w=&-]+$/u.test(query))) return false
    const names = (route.endsWith('/') ? route.slice(0, -1) : route).split('/')
    return names.every((name) => /^[\w-]+$/u.test(name)) && /^[A-Za-z0-9]/u.test(names[0]!)
}
const accepted = (history: PathHistory): boolean =>
    history.via === 'request' ? isEndpoint(history.path) : history.via !== 'PATCH' && isApiPath(history.path)
function pathModel(history: PathHistory): readonly Entry[] {
    if (!accepted(history))
        return [
            ['outcome', { threw: 'TypeError' }],
            ['calls', []],
        ]
    const token = history.credential === 'client secret' ? 'tok-A' : STATIC_TOKEN
    return [
        ['outcome', { rows: [{ id: 1 }] }],
        [
            'calls',
            [
                ...(history.credential === 'client secret' ? [{ url: TOKEN_URL, method: 'POST' }] : []),
                {
                    url: `${BASES[history.base].prefix}/${history.path}`,
                    method: history.via === 'request' ? 'POST' : history.via,
                    headers: {
                        'Content-Type': history.via === 'request' ? 'text/plain' : 'application/json',
                        'Client-ID': CLIENT_ID,
                        Authorization: `Bearer ${token}`,
                    },
                    body: history.via === 'request' ? QUERY_TEXT : history.via === 'POST' ? '{"a":1}' : undefined,
                },
            ],
        ],
    ]
}
async function runPath(history: PathHistory, observe: Observe): Promise<void> {
    const calls: unknown[] = []
    const fetch = ((url: string, init: RequestInit) => {
        calls.push(
            url === TOKEN_URL
                ? { url, method: init.method }
                : { url, method: init.method, headers: { ...(init.headers as object) }, body: init.body },
        )
        return Promise.resolve(
            jsonResponse(url === TOKEN_URL ? { access_token: 'tok-A', expires_in: 3600 } : [{ id: 1 }]),
        )
    }) as typeof globalThis.fetch
    const base = BASES[history.base].option
    const transport = createTransport({
        clientId: CLIENT_ID,
        ...(history.credential === 'access token' ? { accessToken: STATIC_TOKEN } : { clientSecret: SECRET }),
        fetch,
        ...(base === undefined ? {} : { baseURL: base }),
    })
    let outcome: unknown
    try {
        const rows =
            history.via === 'request'
                ? await transport.request(history.path, QUERY_TEXT)
                : await transport.requestHttp(history.via as 'GET', history.path, {
                      headers: { 'Content-Type': 'application/json' },
                      ...(history.via === 'POST' ? { body: '{"a":1}' } : {}),
                  })
        outcome = { rows }
    } catch (error) {
        outcome = describeError(error)
    }
    observe('outcome', outcome)
    observe('calls', calls)
}
const PATH_STATES = [
    'endpoint sent',
    'count sent',
    'unsafe path refused',
    'API path sent',
    'API path refused',
    'method refused',
    'base URL',
] as const
oracleProperty<PathHistory, readonly Entry[]>({
    id: 'transport/endpoint-paths',
    owns: ['src/transport.ts'],
    law: {
        statement:
            "For every credential, baseURL, method and path, the transport sends one request to <baseURL>/<path> (baseURL by default https://api.igdb.com/v4, else its origin and path with trailing slashes dropped) with the Client-ID and Bearer headers after the caller's, exactly when the path is acceptable: for request(), a POST of the query as text/plain to an endpoint that is a lowercase identifier, optionally followed by /count; for requestHttp(), a GET, POST or DELETE to names of letters, digits, underscores and hyphens joined by single slashes (the first starting with a letter or digit), an optional trailing slash and an optional query of letters, digits, _, =, & and -. Otherwise it rejects with a TypeError and calls fetch for nothing, not even a token.",
        authority:
            'JSDoc of IgdbClientOptions.baseURL ("Base URL for IGDB v4 requests (for example a CORS proxy)"); the TypeError messages of request and requestHttp.',
        limits: 'createTransport is internal: client.query reaches it only with the endpoints of EndpointMap, and the tags, dumps and webhooks APIs with their own paths.',
    },
    histories: {
        arbitrary: fc.record({
            credential: fc.constantFrom('access token' as const, 'client secret' as const),
            via: fc.constantFrom(
                'request' as const,
                'GET' as const,
                'POST' as const,
                'DELETE' as const,
                'PATCH' as const,
            ),
            path: fc.constantFrom(...PATHS),
            base: fc.constantFrom(...(Object.keys(BASES) as (keyof typeof BASES)[])),
        }),
        runs: 80,
        fixedSeeds: SEEDS,
        states: PATH_STATES,
        constructed: [
            {
                name: 'endpoint sent',
                enters: ['endpoint sent'],
                build: () => ({ credential: 'client secret', via: 'request', path: 'game_engines', base: 'default' }),
            },
            {
                name: 'count sent',
                enters: ['count sent', 'base URL'],
                build: () => ({ credential: 'access token', via: 'request', path: 'games/count', base: 'two slashes' }),
            },
            {
                name: 'unsafe path refused',
                enters: ['unsafe path refused'],
                build: () => ({ credential: 'client secret', via: 'request', path: '//example.com', base: 'default' }),
            },
            {
                name: 'API path sent',
                enters: ['API path sent', 'base URL'],
                build: () => ({
                    credential: 'client secret',
                    via: 'POST',
                    path: 'dumps/games?x=1&y=2',
                    base: 'upper-case host',
                }),
            },
            {
                name: 'API path refused',
                enters: ['API path refused'],
                build: () => ({ credential: 'access token', via: 'GET', path: '../games', base: 'default' }),
            },
            {
                name: 'method refused',
                enters: ['method refused'],
                build: () => ({ credential: 'access token', via: 'PATCH', path: 'webhooks', base: 'default' }),
            },
        ],
    },
    reached: (history) => {
        const takes = accepted(history)
        if (history.via === 'request') {
            return [
                takes ? (history.path.endsWith('/count') ? 'count sent' : 'endpoint sent') : 'unsafe path refused',
                ...(takes && history.base !== 'default' ? ['base URL'] : []),
            ]
        }
        if (history.via === 'PATCH') return ['method refused']
        return [
            takes ? 'API path sent' : 'API path refused',
            ...(takes && history.base !== 'default' ? ['base URL'] : []),
        ]
    },
    model: pathModel,
    driver: runPath,
    check: traceCheck('transport/endpoint-paths'),
    calibrations: [
        {
            name: 'a token fetched for a refused path',
            law: 'transport/endpoint-paths',
            history: { constructed: 'unsafe path refused' },
            corrupt: (trace) => replaceAt(trace, 'calls', () => [{ url: TOKEN_URL, method: 'POST' }]),
        },
        {
            name: 'the trailing slashes of a base kept',
            law: 'transport/endpoint-paths',
            history: { constructed: 'count sent' },
            corrupt: (trace) =>
                replaceAt(trace, 'calls', (seen) =>
                    (seen as { url: string }[]).map((call) => ({
                        ...call,
                        url: 'https://proxy.example/v4//games/count',
                    })),
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// IgdbError values, which the client makes and application code makes too (an emulator's onQuery hook throws them).

type ErrorValue = {
    readonly code: IgdbErrorCode
    readonly phase: 'auth' | 'request'
    // Whether details are passed at all, and what they hold.
    readonly details: boolean
    readonly status: 401 | 429 | 503 | null
    readonly retryAfter: 0 | 1.5 | 120 | null
}
const ERROR_CODES = ['HTTP_ERROR', 'NETWORK_ERROR', 'INVALID_RESPONSE', 'TIMEOUT', 'ABORTED'] as const
const detailsOf = (input: ErrorValue) => ({
    ...(input.status === null ? {} : { status: input.status }),
    ...(input.retryAfter === null ? {} : { retryAfter: input.retryAfter }),
})
const errorValueModel = (input: ErrorValue): readonly Entry[] => [
    [
        'error',
        {
            ...described({ code: input.code, phase: input.phase, ...(input.details ? detailsOf(input) : {}) }),
            anError: true,
            hasCause: false,
        },
    ],
]
function runErrorValue(input: ErrorValue, observe: Observe): void {
    const error = input.details
        ? new IgdbError(input.code, input.phase, detailsOf(input))
        : new IgdbError(input.code, input.phase)
    observe('error', { ...describeError(error), anError: error instanceof Error, hasCause: 'cause' in error })
}
oracleProperty<ErrorValue, readonly Entry[]>({
    id: 'transport/error-values',
    owns: ['src/errors.ts'],
    law: {
        statement:
            "For every code, phase and details, new IgdbError(code, phase, details) is an Error named 'IgdbError' with no cause property, carrying that code and phase, and the status and retryAfter given (undefined when not given).",
        authority:
            'README ("inject IgdbError failures" from an emulator\'s onQuery; "Failures throw IgdbError with code, phase, status, and retryAfter"); JSDoc of IgdbError ("An upstream failure without response bodies, credentials or unsafe causes") and of retryAfter.',
        limits: 'The wording of the message is outside the law (maintainer decision D10).',
    },
    histories: {
        arbitrary: fc.record({
            code: fc.constantFrom(...ERROR_CODES),
            phase: fc.constantFrom('auth' as const, 'request' as const),
            details: fc.boolean(),
            status: fc.constantFrom(null, 401 as const, 429 as const, 503 as const),
            retryAfter: fc.constantFrom(null, 0 as const, 1.5 as const, 120 as const),
        }),
        runs: 60,
        fixedSeeds: SEEDS,
        states: ['HTTP error without a status', 'details omitted'],
        constructed: [
            {
                name: 'HTTP error without a status',
                enters: ['HTTP error without a status'],
                build: () => ({ code: 'HTTP_ERROR', phase: 'request', details: true, status: null, retryAfter: 120 }),
            },
            {
                name: 'details omitted',
                enters: ['details omitted', 'HTTP error without a status'],
                build: () => ({ code: 'HTTP_ERROR', phase: 'auth', details: false, status: 429, retryAfter: 0 }),
            },
        ],
    },
    reached: (input) => [
        ...(input.code === 'HTTP_ERROR' && (!input.details || input.status === null)
            ? ['HTTP error without a status']
            : []),
        ...(input.details ? [] : ['details omitted']),
    ],
    model: errorValueModel,
    driver: runErrorValue,
    check: traceCheck('transport/error-values'),
    calibrations: [
        {
            name: 'an HTTP error without a status given status 0',
            law: 'transport/error-values',
            history: { constructed: 'HTTP error without a status' },
            corrupt: (trace) => replaceAt(trace, 'error', (error) => ({ ...(error as object), status: 0 })),
        },
        {
            name: 'an IgdbError named Error',
            law: 'transport/error-values',
            history: { constructed: 'details omitted' },
            corrupt: (trace) => replaceAt(trace, 'error', (error) => ({ ...(error as object), name: 'Error' })),
        },
    ],
})
