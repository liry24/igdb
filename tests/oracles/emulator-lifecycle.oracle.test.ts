/*
This oracle owns the emulator's lifecycle: which options createIgdbEmulator accepts, how a request waits for the
delay and reports to onQuery, and which data an emulator shares with its caller. It checks what createIgdbEmulator and
createIgdbClient({ emulator }) do on a controlled clock, and owns `src/emulator.ts` and `src/emulator-bridge.ts`.

```ts
createIgdbEmulator({ mode: 'MERGE' }) // TypeError: emulator mode must be 'merge' or 'replace'.
const igdb = createIgdbClient({ emulator: createIgdbEmulator({ delayMs: 30, onQuery }) })
await igdb.query('games').fields('id').limit(1).execute({ timeout: 50 }) // at 30 ms, after onQuery({ endpoint, mode, query, options })
```

The laws. Options: createIgdbEmulator throws a TypeError exactly when `mode` is neither absent nor
'merge' or 'replace', `delayMs` is neither absent nor a finite number from 0 to 2147483647, or `onQuery` is neither
absent nor a function; otherwise it answers after `delayMs`, from the built-in fixtures unless the mode is 'replace'
(JSDoc of IgdbEmulatorOptions; the TypeError messages in src/emulator.ts). Requests: each request waits `delayMs`, then
calls onQuery once with { endpoint, mode, query, options } (${endpoint}/count and mode 'count' for count(),
'multiquery' for a multiquery; options only when the caller passed them, as the same object),
then answers; an abort or a timeout that comes first rejects with IgdbError ABORTED or TIMEOUT and calls no onQuery; an
error that onQuery throws or rejects with is the request's error, as it is; no timer is left once a request settles
(JSDoc of IgdbEmulatorOptions.delayMs and onQuery; README "inject `IgdbError` failures"). Isolation: changing the records or aliases given to createIgdbEmulator, or the rows it
returned, changes no later answer, and the exported built-in fixtures are deeply frozen and refuse writes.

How the oracle knows. The driver loads src/emulator.ts with a dynamic import, so a module that fails to load is an
observation, and runs each history on the oracle clock: it advances virtual time past every timer and records when
each request settled, what onQuery received, and how many timers were pending at that moment. The model computes the
same from the option values, the request timings, and the records.

Limits. `null` options and fractional delays are not generated: `mode: null` and `delayMs: null` are accepted as
absent while `onQuery: null` is rejected, and when a fractional delay fires is the timer's business; both are open
questions. Times are chosen so that no two timers fire at the same moment: which of two simultaneous timers wins is
not decided. The messages of its TypeErrors are outside the laws.
*/
import { isDeepStrictEqual } from 'node:util'

import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbClient } from '../../src/client.ts'
import { IgdbError } from '../../src/errors.ts'
import {
    choice,
    drainMicrotasks,
    errorClass,
    replaceAt,
    SEEDS,
    traceCheck,
    withOracleClock,
    type Choice,
    type Entry,
    type Observe,
} from './support.ts'

// ---------------------------------------------------------------------------------------------------------------
// The module under test, loaded by the drivers so that a failure to load is observed.

type EmulatorModule = typeof import('../../src/emulator.ts')
const loadEmulator = (): Promise<EmulatorModule> => import('../../src/emulator.ts')
// The built-in games, as the module exports them; the model of 'merge' mode starts from them.
const FIXTURE_GAME_IDS: readonly number[] = await loadEmulator()
    .then((module) => (module.defaultEmulatorDataset?.games ?? []).map((game) => game.id))
    .catch(() => [])

const describeError = (error: unknown, injected?: unknown): unknown =>
    error instanceof IgdbError
        ? {
              igdb: error.code,
              phase: error.phase,
              ...(error.status === undefined ? {} : { status: error.status }),
              ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
              injected: error === injected,
          }
        : { threw: errorClass(error) }

// ---------------------------------------------------------------------------------------------------------------
// Options.

const MODES = {
    absent: choice(false),
    undefined: choice(true, undefined),
    merge: choice(true, 'merge'),
    replace: choice(true, 'replace'),
    MERGE: choice(true, 'MERGE'),
    empty: choice(true, ''),
    zero: choice(true, 0),
} as const
const DELAYS = {
    absent: choice(false),
    undefined: choice(true, undefined),
    '0': choice(true, 0),
    '-0': choice(true, -0),
    '30': choice(true, 30),
    max: choice(true, 2_147_483_647),
    'max + 1': choice(true, 2_147_483_648),
    '-1': choice(true, -1),
    NaN: choice(true, Number.NaN),
    Infinity: choice(true, Number.POSITIVE_INFINITY),
    "'30'": choice(true, '30'),
    true: choice(true, true),
} as const
const HOOKS = {
    absent: choice(false),
    undefined: choice(true, undefined),
    function: choice(true, 'function'),
    string: choice(true, 'onQuery'),
    object: choice(true, 'object'),
} as const
const SHAPES = {
    object: 'object',
    null: null,
    string: 'invalid',
    array: [],
} as const
type OptionsHistory = {
    readonly shape: keyof typeof SHAPES
    readonly mode: keyof typeof MODES
    readonly delayMs: keyof typeof DELAYS
    readonly onQuery: keyof typeof HOOKS
}
const chosen = <T>(entry: Choice<T>): T | undefined => (entry.given ? entry.value : undefined)

function optionsInput(history: OptionsHistory): unknown {
    if (history.shape !== 'object') return SHAPES[history.shape]
    const input: Record<string, unknown> = {}
    const mode: Choice<unknown> = MODES[history.mode]
    const delay: Choice<unknown> = DELAYS[history.delayMs]
    const hook: Choice<unknown> = HOOKS[history.onQuery]
    if (mode.given) input.mode = mode.value
    if (delay.given) input.delayMs = delay.value
    if (hook.given) {
        input.onQuery = hook.value === 'function' ? () => {} : hook.value === 'object' ? {} : hook.value
    }
    return input
}

// The documented domain of each option, read from the history's own values.
function invalidOptions(history: OptionsHistory): string[] {
    if (history.shape !== 'object') return ['shape']
    const mode = chosen<unknown>(MODES[history.mode])
    const ms = chosen<unknown>(DELAYS[history.delayMs])
    const hook = chosen<unknown>(HOOKS[history.onQuery])
    const invalid: string[] = []
    if (mode !== undefined && mode !== 'merge' && mode !== 'replace') invalid.push('mode')
    if (ms !== undefined && !(typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= 2_147_483_647)) {
        invalid.push('delayMs')
    }
    if (hook !== undefined && hook !== 'function') invalid.push('onQuery')
    return invalid
}
const delayOf = (history: OptionsHistory): number => {
    const value = chosen<unknown>(DELAYS[history.delayMs])
    return typeof value === 'number' ? value : 0
}
const answers = (history: OptionsHistory): boolean => delayOf(history) < 2_147_483_647

function optionsModel(history: OptionsHistory): readonly Entry[] {
    const invalid = invalidOptions(history)
    if (invalid.length > 0) return [['created', { threw: 'TypeError' }]]
    const replace = chosen<unknown>(MODES[history.mode]) === 'replace'
    return [
        ['created', 'emulator'],
        ...(answers(history)
            ? ([
                  // A delay of -0 answers at 0.
                  ['answer', { at: delayOf(history) + 0, ids: replace ? [] : FIXTURE_GAME_IDS }],
                  ['timers', 0],
              ] as const)
            : []),
    ]
}

const ids = (rows: readonly { readonly id?: unknown }[]) => rows.map((row) => row.id)
async function runOptions(history: OptionsHistory, observe: Observe): Promise<void> {
    await withOracleClock({}, async () => {
        let emulator: ReturnType<EmulatorModule['createIgdbEmulator']>
        try {
            const module = await loadEmulator()
            emulator = module.createIgdbEmulator(optionsInput(history) as never)
        } catch (error) {
            observe('created', describeError(error))
            return
        }
        observe('created', 'emulator')
        if (!answers(history)) return
        const client = createIgdbClient({ emulator })
        const started = Date.now()
        let settled: { at: number; ids: unknown } | undefined
        let timers: number | undefined
        // A query that throws at once is recorded as its answer.
        void (async () => client.query('games').fields('id').limit(500).execute({ timeout: 2_147_483_647 }))()
            .then(
                (rows) => ({ at: Date.now() - started, ids: ids(rows) }),
                (error: unknown) => ({ at: Date.now() - started, ids: describeError(error) }),
            )
            .then((result) => {
                settled = result
                timers = vi.getTimerCount()
            })
        await vi.advanceTimersByTimeAsync(delayOf(history))
        observe('answer', settled ?? 'pending')
        observe('timers', timers ?? 'pending')
    })
}

const OPTION_STATES = [
    'non-object options',
    'invalid mode',
    'invalid delay',
    'invalid onQuery',
    'default mode',
    'longest delay',
] as const
const optionsHistory = fc.record({
    shape: fc.constantFrom<'object' | 'null' | 'string' | 'array'>(
        'object',
        'object',
        'object',
        'null',
        'string',
        'array',
    ),
    mode: fc.constantFrom(...(Object.keys(MODES) as (keyof typeof MODES)[])),
    delayMs: fc.constantFrom(...(Object.keys(DELAYS) as (keyof typeof DELAYS)[])),
    onQuery: fc.constantFrom(...(Object.keys(HOOKS) as (keyof typeof HOOKS)[])),
})
const VALID: OptionsHistory = { shape: 'object', mode: 'replace', delayMs: '30', onQuery: 'function' }
oracleProperty<OptionsHistory, readonly Entry[]>({
    id: 'emulator/options',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            "For every options argument, createIgdbEmulator(options) throws a TypeError when options is not a plain object, mode is present and neither 'merge' nor 'replace', delayMs is present and not a finite number from 0 to 2147483647, or onQuery is present and not a function; otherwise the emulator answers a request after delayMs milliseconds, from the built-in fixtures unless mode is 'replace', and leaves no timer behind.",
        authority:
            'JSDoc of IgdbEmulatorOptions (mode: "merge" (default) / "replace"; delayMs; onQuery); the TypeError messages of createIgdbEmulator; Maintainer Decision C12.',
        limits: 'Fractional delays are not generated (open questions); the message of the TypeError is outside the law (maintainer decision B6).',
    },
    histories: {
        arbitrary: optionsHistory,
        runs: 60,
        fixedSeeds: SEEDS,
        states: OPTION_STATES,
        constructed: [
            { name: 'non-object options', enters: ['non-object options'], build: () => ({ ...VALID, shape: 'null' }) },
            { name: 'invalid mode', enters: ['invalid mode'], build: () => ({ ...VALID, mode: 'empty' }) },
            { name: 'invalid delay', enters: ['invalid delay'], build: () => ({ ...VALID, delayMs: 'max + 1' }) },
            { name: 'invalid onQuery', enters: ['invalid onQuery'], build: () => ({ ...VALID, onQuery: 'object' }) },
            { name: 'default mode', enters: ['default mode'], build: () => ({ ...VALID, mode: 'undefined' }) },
            { name: 'longest delay', enters: ['longest delay'], build: () => ({ ...VALID, delayMs: 'max' }) },
        ],
    },
    reached: (history) => {
        const invalid = invalidOptions(history)
        return [
            ...(invalid.includes('shape') ? ['non-object options'] : []),
            ...(invalid.includes('mode') ? ['invalid mode'] : []),
            ...(invalid.includes('delayMs') ? ['invalid delay'] : []),
            ...(invalid.includes('onQuery') ? ['invalid onQuery'] : []),
            ...(invalid.length === 0 && chosen<unknown>(MODES[history.mode]) === undefined ? ['default mode'] : []),
            ...(history.delayMs === 'max' && invalid.length === 0 ? ['longest delay'] : []),
        ]
    },
    model: optionsModel,
    driver: runOptions,
    check: traceCheck('emulator/options'),
    calibrations: [
        {
            name: 'non-object options accepted',
            law: 'emulator/options',
            history: { constructed: 'non-object options' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'emulator'),
        },
        {
            name: 'a delay past the timer limit accepted',
            law: 'emulator/options',
            history: { constructed: 'invalid delay' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'emulator'),
        },
        {
            name: 'an omitted mode treated as replace',
            law: 'emulator/options',
            history: { constructed: 'default mode' },
            corrupt: (trace) => replaceAt(trace, 'answer', () => ({ at: 30, ids: [] })),
        },
        {
            name: 'an onQuery that is not a function accepted',
            law: 'emulator/options',
            history: { constructed: 'invalid onQuery' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'emulator'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Requests: the delay, onQuery, and what cuts a request short.

type Hook = 'none' | 'record' | 'throw IgdbError' | 'reject IgdbError' | 'throw TypeError'
type Request = {
    // A page through query(), its count(), or a multiquery holding the page under one name.
    readonly kind: 'page' | 'count' | 'multiquery'
    readonly endpoint: 'games' | 'covers'
    readonly field: 'id' | 'name'
    readonly limit: 1 | 2
    readonly timeout: 20 | 50 | 1000 | null
    readonly abort: 'before' | 10 | 60 | null
    readonly emptyOptions: boolean
}
type RequestsHistory = { readonly delayMs: 0 | 30 | 100; readonly onQuery: Hook; readonly requests: readonly Request[] }

const REQUEST_DATA = {
    games: [{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }, { id: 3 }],
    covers: [{ id: 10 }],
} as const
const DEFAULT_TIMEOUT = 10_000
// Passed options: a timeout and a signal when the request has them, an empty object when asked, otherwise none.
const passesOptions = (request: Request): boolean =>
    request.timeout !== null || request.abort !== null || request.emptyOptions

// What onQuery receives besides the options: where the request goes, its mode, and its APIcalypse text. A count
// sends only its where and search clauses; a multiquery sends each named query in braces.
const CONTEXTS: Record<Request['kind'], (endpoint: Request['endpoint'], page: string) => object> = {
    page: (endpoint, page) => ({ endpoint, mode: 'query', query: page }),
    count: (endpoint) => ({ endpoint: `${endpoint}/count`, mode: 'count', query: '' }),
    multiquery: (endpoint, page) => ({
        endpoint: 'multiquery',
        mode: 'multiquery',
        query: `query ${endpoint} "page" { ${page} };`,
    }),
}

function requestsModel(history: RequestsHistory): readonly Entry[] {
    const contexts: unknown[] = []
    return [
        ...history.requests.flatMap((request, index): Entry[] => {
            const abortAt =
                request.abort === null ? Number.POSITIVE_INFINITY : request.abort === 'before' ? 0 : request.abort
            const timeoutAt = request.timeout ?? DEFAULT_TIMEOUT
            let settled: { at: number; outcome: unknown }
            if (request.abort === 'before')
                settled = { at: 0, outcome: { igdb: 'ABORTED', phase: 'request', injected: false } }
            else if (abortAt < history.delayMs && abortAt < timeoutAt) {
                settled = { at: abortAt, outcome: { igdb: 'ABORTED', phase: 'request', injected: false } }
            } else if (timeoutAt < history.delayMs) {
                settled = { at: timeoutAt, outcome: { igdb: 'TIMEOUT', phase: 'request', injected: false } }
            } else {
                if (history.onQuery !== 'none') {
                    contexts.push({
                        ...CONTEXTS[request.kind](request.endpoint, `fields ${request.field}; limit ${request.limit};`),
                        ...(passesOptions(request) ? { options: 'the request options' } : {}),
                    })
                }
                const rows = REQUEST_DATA[request.endpoint].slice(0, request.limit).map((row) => ({
                    id: row.id,
                    ...(request.field === 'name' && 'name' in row ? { name: row.name } : {}),
                }))
                const answered = {
                    page: { rows },
                    // A count reads neither the fields nor the limit.
                    count: { count: REQUEST_DATA[request.endpoint].length },
                    multiquery: { result: { page: rows } },
                }[request.kind]
                const outcome =
                    history.onQuery === 'throw IgdbError' || history.onQuery === 'reject IgdbError'
                        ? { igdb: 'HTTP_ERROR', phase: 'request', status: 429, retryAfter: 3, injected: true }
                        : history.onQuery === 'throw TypeError'
                          ? { threw: 'TypeError' }
                          : answered
                settled = { at: history.delayMs, outcome }
            }
            return [
                // Without a delay nothing waits for a timer: the request settles before any timer runs.
                ...(history.delayMs === 0 ? [[`request ${index} without timers`, settled] as const] : []),
                [`request ${index}`, settled],
                [`contexts after ${index}`, [...contexts]],
                [`timers after ${index}`, 0],
            ]
        }),
        ['fetch calls', 0],
    ]
}

async function runRequests(history: RequestsHistory, observe: Observe): Promise<void> {
    await withOracleClock({}, async () => {
        const originalFetch = globalThis.fetch
        let fetchCalls = 0
        globalThis.fetch = () => {
            fetchCalls += 1
            return Promise.reject(new Error('emulator must never call fetch'))
        }
        try {
            const module = await loadEmulator()
            const contexts: unknown[] = []
            const injected = new IgdbError('HTTP_ERROR', 'request', { status: 429, retryAfter: 3 })
            let current: unknown
            const record = (context: {
                readonly endpoint: string
                readonly mode: string
                readonly query: string
                readonly options?: unknown
            }) => {
                contexts.push({
                    endpoint: context.endpoint,
                    mode: context.mode,
                    query: context.query,
                    ...('options' in context
                        ? { options: context.options === current ? 'the request options' : String(context.options) }
                        : {}),
                })
            }
            const HOOK_RUNS: Record<
                Exclude<Hook, 'none'>,
                (context: Parameters<typeof record>[0]) => void | Promise<void>
            > = {
                record,
                'throw IgdbError': (context) => {
                    record(context)
                    throw injected
                },
                'reject IgdbError': async (context) => {
                    record(context)
                    await Promise.resolve()
                    throw injected
                },
                'throw TypeError': (context) => {
                    record(context)
                    throw new TypeError('injected')
                },
            }
            const client = createIgdbClient({
                emulator: module.createIgdbEmulator({
                    mode: 'replace',
                    data: REQUEST_DATA,
                    delayMs: history.delayMs,
                    ...(history.onQuery === 'none' ? {} : { onQuery: HOOK_RUNS[history.onQuery] }),
                }),
            })
            for (const [index, request] of history.requests.entries()) {
                const controller = request.abort === null ? undefined : new AbortController()
                if (request.abort === 'before') controller!.abort()
                const options = passesOptions(request)
                    ? {
                          ...(request.timeout === null ? {} : { timeout: request.timeout }),
                          ...(controller ? { signal: controller.signal } : {}),
                      }
                    : undefined
                current = options
                const abortTimer =
                    typeof request.abort === 'number' ? setTimeout(() => controller!.abort(), request.abort) : undefined
                const started = Date.now()
                let settled: { at: number; outcome: unknown } | undefined
                let timers: number | undefined
                const finish = (outcome: unknown) => {
                    settled = { at: Date.now() - started, outcome }
                    clearTimeout(abortTimer)
                    timers = vi.getTimerCount()
                }
                // One endpoint's type stands for both: the fields used exist on every row type.
                const endpoint = request.endpoint as 'games'
                const page = () => {
                    const base = client.query(endpoint)
                    return (request.field === 'id' ? base.fields('id') : base.fields('name')).limit(request.limit)
                }
                const RUNS: Record<Request['kind'], () => Promise<object>> = {
                    page: async () => ({ rows: await page().execute(options) }),
                    count: async () => ({ count: await page().count(options) }),
                    multiquery: async () => ({
                        result: await client
                            .multiquery((q) => {
                                const sub = q(endpoint)
                                return {
                                    page: (request.field === 'id' ? sub.fields('id') : sub.fields('name')).limit(
                                        request.limit,
                                    ),
                                }
                            })
                            .execute(options),
                    }),
                }
                void RUNS[request.kind]().then(finish, (error: unknown) => finish(describeError(error, injected)))
                if (history.delayMs === 0) {
                    // Microtasks only: the clock stands still, so no timer runs.
                    await drainMicrotasks(() => settled !== undefined)
                    observe(`request ${index} without timers`, settled ?? 'pending')
                }
                await vi.advanceTimersByTimeAsync(2 * DEFAULT_TIMEOUT)
                clearTimeout(abortTimer)
                observe(`request ${index}`, settled ?? 'pending')
                observe(`contexts after ${index}`, [...contexts])
                observe(`timers after ${index}`, timers ?? 'pending')
            }
            observe('fetch calls', fetchCalls)
        } finally {
            globalThis.fetch = originalFetch
        }
    })
}

const REQUEST_STATES = [
    'abort during the delay',
    'timeout during the delay',
    'aborted before the start',
    'onQuery error',
    'options given',
    'no delay',
    'count request',
    'multiquery request',
] as const
const request = fc.record({
    kind: fc.constantFrom('page' as const, 'count' as const, 'multiquery' as const),
    endpoint: fc.constantFrom('games' as const, 'covers' as const),
    field: fc.constantFrom('id' as const, 'name' as const),
    limit: fc.constantFrom(1 as const, 2 as const),
    timeout: fc.constantFrom(null, 20 as const, 50 as const, 1000 as const),
    abort: fc.constantFrom(null, 'before' as const, 10 as const, 60 as const),
    emptyOptions: fc.boolean(),
})
const requestsHistory = fc.record({
    delayMs: fc.constantFrom(0 as const, 30 as const, 100 as const),
    onQuery: fc.constantFrom<Hook>('none', 'record', 'throw IgdbError', 'reject IgdbError', 'throw TypeError'),
    requests: fc.array(request, { minLength: 1, maxLength: 3 }),
})
const PLAIN: Request = {
    kind: 'page',
    endpoint: 'games',
    field: 'name',
    limit: 2,
    timeout: null,
    abort: null,
    emptyOptions: false,
}
const delayed = (requests: readonly Request[], onQuery: Hook = 'record'): RequestsHistory => ({
    delayMs: 30,
    onQuery,
    requests,
})
oracleProperty<RequestsHistory, readonly Entry[]>({
    id: 'emulator/requests',
    // The deadline, the abort and the emulator's half of the client live in the transport.
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts', 'src/transport.ts', 'src/client.ts'],
    law: {
        statement:
            "For every emulator delay, onQuery and sequence of requests, each request waits delayMs (with no delay, it settles without waiting for any timer) and never calls fetch, then calls onQuery once with { endpoint, mode, query, options } (for a page its endpoint, mode 'query' and its query text; for count() '<endpoint>/count', mode 'count' and only its where and search clauses; for a multiquery 'multiquery', mode 'multiquery' and its named queries; options only when the caller passed them, as that same object), then answers with its page, its count, or its results by name; an abort or a timeout that comes before the delay ends rejects at that moment with IgdbError ABORTED or TIMEOUT (phase request) and calls no onQuery; an error that onQuery throws or rejects with is the request's error, unchanged; and no timer is pending once a request settles.",
        authority:
            'JSDoc of IgdbEmulatorOptions.delayMs and onQuery ("Throw an IgdbError here to simulate 429 / 502 / 503"); README "inject `IgdbError` failures".',
        limits: 'Times never tie: which of two timers due at the same moment fires first is not decided.',
    },
    histories: {
        arbitrary: requestsHistory,
        runs: 80,
        fixedSeeds: SEEDS,
        states: REQUEST_STATES,
        constructed: [
            {
                name: 'abort during the delay',
                enters: ['abort during the delay', 'options given'],
                build: () => delayed([{ ...PLAIN, abort: 10 }, PLAIN]),
            },
            {
                name: 'timeout during the delay',
                enters: ['timeout during the delay', 'options given'],
                build: () => delayed([{ ...PLAIN, timeout: 20 }, PLAIN]),
            },
            {
                name: 'aborted before the start',
                enters: ['aborted before the start', 'options given'],
                build: () => delayed([{ ...PLAIN, abort: 'before' }]),
            },
            {
                name: 'onQuery error',
                enters: ['onQuery error'],
                build: () => delayed([PLAIN], 'reject IgdbError'),
            },
            {
                name: 'options given',
                enters: ['options given'],
                build: () =>
                    delayed([
                        { ...PLAIN, emptyOptions: true },
                        { ...PLAIN, timeout: 1000, abort: 60 },
                    ]),
            },
            {
                name: 'no delay',
                enters: ['no delay'],
                build: () => ({ ...delayed([{ ...PLAIN, abort: 10 }]), delayMs: 0 }),
            },
            {
                name: 'count and multiquery',
                enters: ['count request', 'multiquery request', 'options given'],
                build: () =>
                    delayed([
                        { ...PLAIN, kind: 'count', field: 'id', limit: 1 },
                        { ...PLAIN, kind: 'multiquery', endpoint: 'covers', emptyOptions: true },
                    ]),
            },
        ],
    },
    reached: (history) => {
        const states = new Set<string>()
        for (const each of history.requests) {
            if (typeof each.abort === 'number' && each.abort < history.delayMs) states.add('abort during the delay')
            if (each.timeout !== null && each.timeout < history.delayMs) states.add('timeout during the delay')
            if (each.abort === 'before') states.add('aborted before the start')
            if (passesOptions(each)) states.add('options given')
            if (each.kind !== 'page') states.add(`${each.kind} request`)
        }
        if (history.onQuery !== 'none' && history.onQuery !== 'record') states.add('onQuery error')
        if (history.delayMs === 0) states.add('no delay')
        return [...states]
    },
    model: requestsModel,
    driver: runRequests,
    check: traceCheck('emulator/requests'),
    calibrations: [
        {
            name: 'onQuery called after an abort during the delay',
            law: 'emulator/requests',
            history: { constructed: 'abort during the delay' },
            corrupt: (trace) =>
                replaceAt(trace, 'contexts after 0', () => [
                    {
                        endpoint: 'games',
                        mode: 'query',
                        query: 'fields name; limit 2;',
                        options: 'the request options',
                    },
                ]),
        },
        {
            name: 'a count reported as a query of its page',
            law: 'emulator/requests',
            history: { constructed: 'count and multiquery' },
            corrupt: (trace) =>
                replaceAt(trace, 'contexts after 0', () => [
                    { endpoint: 'games', mode: 'query', query: 'fields id; limit 1;' },
                ]),
        },
        {
            name: 'a multiquery answered with the bare rows',
            law: 'emulator/requests',
            history: { constructed: 'count and multiquery' },
            corrupt: (trace) =>
                replaceAt(trace, 'request 1', (value) => ({ ...(value as object), outcome: { rows: [{ id: 10 }] } })),
        },
        {
            name: 'no delay still waits for a timer',
            law: 'emulator/requests',
            history: { constructed: 'no delay' },
            corrupt: (trace) => replaceAt(trace, 'request 0 without timers', () => 'pending'),
        },
        {
            name: 'a timer left after a timeout',
            law: 'emulator/requests',
            history: { constructed: 'timeout during the delay' },
            corrupt: (trace) => replaceAt(trace, 'timers after 0', () => 1),
        },
        {
            name: 'the injected error wrapped',
            law: 'emulator/requests',
            history: { constructed: 'onQuery error' },
            corrupt: (trace) =>
                replaceAt(trace, 'request 0', () => ({
                    at: 30,
                    outcome: { igdb: 'HTTP_ERROR', phase: 'request', status: 429, retryAfter: 3, injected: false },
                })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Isolation: the emulator's records are its own, and the built-in fixtures are frozen.

type Mutation =
    | 'rename a given record'
    | 'change a given embedded record'
    | 'push into a given list'
    | 'replace a given record'
    | 'add a given record'
    | 'add a given alias'
    | 'add a given alias key'
    | 'rename a returned row'
    | 'change a returned embedded record'
    | 'push into a returned list'
type IsolationHistory = { readonly mutations: readonly Mutation[]; readonly target: 0 | 1 }

type Game = { id: number; name: string; cover: { id: number; image_id: string }; platforms: number[] }
const ISOLATION_GAMES: readonly Game[] = [
    { id: 1, name: 'Alpha', cover: { id: 10, image_id: 'c10' }, platforms: [6] },
    { id: 2, name: 'Beta', cover: { id: 11, image_id: 'c11' }, platforms: [48, 6] },
]
const ISOLATION_ALIASES: Readonly<Record<number, readonly string[]>> = { 1: ['al'], 2: ['be'] }
const SEARCHES = ['al', 'be', 'zz'] as const

function isolationModel(history: IsolationHistory): readonly Entry[] {
    // The answers before any change, again after every change.
    const table = ISOLATION_GAMES.map((game) => structuredClone(game))
    const found = SEARCHES.map((text) =>
        ISOLATION_GAMES.filter(
            (game) =>
                game.name.toLowerCase().includes(text) ||
                (ISOLATION_ALIASES[game.id] ?? []).some((a) => a.includes(text)),
        ).map((game) => game.id),
    )
    return [
        ['unfrozen fixtures', []],
        ['fixture mutations', { refused: true, unchanged: true }],
        ['table before', table],
        ['search before', found],
        ...history.mutations.flatMap((_mutation, index): Entry[] => [
            [`table after ${index}`, table],
            [`search after ${index}`, found],
        ]),
    ]
}

// The paths in a value that are objects or arrays and not frozen (a missing root fixture counts as unfrozen).
function unfrozen(value: unknown, at: string, root = false): string[] {
    if (typeof value !== 'object' || value === null) return root ? [at] : []
    const own = Object.isFrozen(value) ? [] : [at]
    return [...own, ...Object.entries(value).flatMap(([key, item]) => unfrozen(item, `${at}.${key}`))]
}
function fixtureMutations(module: EmulatorModule): unknown {
    try {
        const before = structuredClone({
            dataset: module.defaultEmulatorDataset,
            aliases: module.defaultEmulatorAliases,
        })
        const tables = Object.values(
            module.defaultEmulatorDataset as unknown as Readonly<Record<string, readonly Record<string, unknown>[]>>,
        )
        const nestedList = tables
            .flat()
            .flatMap((row) =>
                Object.values(row).filter((value): value is unknown[] => Array.isArray(value) && value.length > 0),
            )[0]!
        const aliasList = Object.values(module.defaultEmulatorAliases).find(
            (value) => Array.isArray(value) && value.length > 0,
        )!
        const attempts: readonly [object, 'set' | 'delete' | 'add'][] = [
            [module.defaultEmulatorDataset, 'set'],
            [tables[0]!, 'add'],
            [tables.flat()[3]!, 'set'],
            [nestedList, 'add'],
            [module.defaultEmulatorAliases, 'set'],
            [aliasList, 'delete'],
        ]
        const refused = attempts.every(([target, change]) => {
            const key = Object.keys(target)[0]!
            return !(change === 'set'
                ? Reflect.set(target, key, 'changed')
                : change === 'delete'
                  ? Reflect.deleteProperty(target, key)
                  : Reflect.set(
                        target,
                        Array.isArray(target) ? String((target as unknown[]).length) : 'added',
                        'added',
                    ))
        })
        return {
            refused,
            unchanged: isDeepStrictEqual(
                { dataset: module.defaultEmulatorDataset, aliases: module.defaultEmulatorAliases },
                before,
            ),
        }
    } catch (error) {
        return { threw: errorClass(error) }
    }
}

async function runIsolation(history: IsolationHistory, observe: Observe): Promise<void> {
    const module = await loadEmulator()
    observe('unfrozen fixtures', [
        ...unfrozen(module.defaultEmulatorDataset, 'defaultEmulatorDataset', true),
        ...unfrozen(module.defaultEmulatorAliases, 'defaultEmulatorAliases', true),
    ])
    observe('fixture mutations', fixtureMutations(module))
    const games = ISOLATION_GAMES.map((game) => structuredClone(game))
    const aliases = structuredClone(ISOLATION_ALIASES) as Record<number, string[]>
    const client = createIgdbClient({
        emulator: module.createIgdbEmulator({ mode: 'replace', data: { games }, aliases }),
    })
    const table = async () => (await client.query('games').fields('*', 'cover.*').limit(500)) as unknown as Game[]
    const search = async () =>
        Promise.all(
            SEARCHES.map(async (text) => (await client.query('games').fields('id').search(text)).map((row) => row.id)),
        )
    let returned = await table()
    observe('table before', structuredClone(returned))
    observe('search before', await search())
    const { target } = history
    const MUTATE: Record<Mutation, () => void> = {
        'rename a given record': () => {
            games[target]!.name = 'zz'
        },
        'change a given embedded record': () => {
            games[target]!.cover.image_id = 'zz'
        },
        'push into a given list': () => {
            games[target]!.platforms.push(130)
        },
        'replace a given record': () => {
            games[target] = { id: target + 1, name: 'zz', cover: { id: 12, image_id: 'zz' }, platforms: [] }
        },
        'add a given record': () => {
            games.push({ id: 3, name: 'zz', cover: { id: 12, image_id: 'zz' }, platforms: [] })
        },
        'add a given alias': () => {
            aliases[target + 1]!.push('zz')
        },
        'add a given alias key': () => {
            aliases[3 - (target + 1)] = ['zz']
        },
        'rename a returned row': () => {
            returned[target]!.name = 'zz'
        },
        'change a returned embedded record': () => {
            returned[target]!.cover.image_id = 'zz'
        },
        'push into a returned list': () => {
            returned[target]!.platforms.push(130)
        },
    }
    for (const [index, mutation] of history.mutations.entries()) {
        MUTATE[mutation]()
        returned = await table()
        observe(`table after ${index}`, structuredClone(returned))
        observe(`search after ${index}`, await search())
    }
}

const MUTATIONS: readonly Mutation[] = [
    'rename a given record',
    'change a given embedded record',
    'push into a given list',
    'replace a given record',
    'add a given record',
    'add a given alias',
    'add a given alias key',
    'rename a returned row',
    'change a returned embedded record',
    'push into a returned list',
]
const ISOLATION_STATES = ['given record changed', 'given alias changed', 'returned row changed'] as const
const isolationHistory = fc.record({
    mutations: fc.array(fc.constantFrom(...MUTATIONS), { minLength: 1, maxLength: 4 }),
    target: fc.constantFrom(0 as const, 1 as const),
})
oracleProperty<IsolationHistory, readonly Entry[]>({
    id: 'emulator/isolation',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            'For every sequence of changes to the records and aliases given to createIgdbEmulator, and to the rows it returned, every later answer equals the answer before the changes; and every object and array in the exported defaultEmulatorDataset and defaultEmulatorAliases is frozen and refuses writes.',
        authority:
            'JSDoc of IgdbEmulatorOptions ("does not leak mutations"), Readonly types of defaultEmulatorDataset and defaultEmulatorAliases in src/emulator.ts, and deep-freeze immutability of returned objects and built-in fixtures.',
        limits: 'Only replace mode is changed from outside; merge-mode fixtures are covered by the frozen check.',
    },
    histories: {
        arbitrary: isolationHistory,
        runs: 60,
        fixedSeeds: SEEDS,
        states: ISOLATION_STATES,
        constructed: [
            {
                name: 'given record changed',
                enters: ['given record changed'],
                build: () => ({
                    mutations: ['rename a given record', 'change a given embedded record', 'push into a given list'],
                    target: 0,
                }),
            },
            {
                name: 'given alias changed',
                enters: ['given alias changed'],
                build: () => ({ mutations: ['add a given alias', 'add a given alias key'], target: 1 }),
            },
            {
                name: 'returned row changed',
                enters: ['returned row changed'],
                build: () => ({
                    mutations: [
                        'rename a returned row',
                        'change a returned embedded record',
                        'push into a returned list',
                    ],
                    target: 1,
                }),
            },
        ],
    },
    reached: (history) => [
        ...(history.mutations.some((m) => m.includes('given') && !m.includes('alias')) ? ['given record changed'] : []),
        ...(history.mutations.some((m) => m.includes('alias')) ? ['given alias changed'] : []),
        ...(history.mutations.some((m) => m.includes('returned')) ? ['returned row changed'] : []),
    ],
    model: isolationModel,
    driver: runIsolation,
    check: traceCheck('emulator/isolation'),
    calibrations: [
        {
            name: 'a renamed given record leaks',
            law: 'emulator/isolation',
            history: { constructed: 'given record changed' },
            corrupt: (trace) =>
                replaceAt(trace, 'table after 0', (value) =>
                    (value as Game[]).map((row) => (row.id === 1 ? { ...row, name: 'zz' } : row)),
                ),
        },
        {
            name: 'a fixture left unfrozen',
            law: 'emulator/isolation',
            history: { constructed: 'given alias changed' },
            corrupt: (trace) => replaceAt(trace, 'unfrozen fixtures', () => ['defaultEmulatorDataset.games.0']),
        },
        {
            name: 'a nested fixture record mutated',
            law: 'emulator/isolation',
            history: { constructed: 'given record changed' },
            corrupt: (trace) => replaceAt(trace, 'fixture mutations', () => ({ refused: false, unchanged: false })),
        },
    ],
})
