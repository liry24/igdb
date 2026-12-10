/*
This oracle owns the batch query `client.multiquery((q) => ({ ... }))`: the sub-query builder `q(endpoint)`,
`q.from(query)` and `.count()`, the batch's `build()`, its runs by `execute()`, `await` and `then()`, and how an
emulator answers it. It owns `src/multiquery.ts`, and the parts of `src/query.ts` and `src/query-state.ts` that only a
batch reaches (`getQuerySnapshot` for `q.from()`, plans with a mode, the endpoint allowlist).

```ts
const batch = igdb.multiquery((q) => ({
    total: q('games').where((g) => gte(g.rating, 80)).count(),
    items: q('games').fields('id', 'name').limit(5),
    reused: q.from(igdb.query('platforms').fields('id', 'name')),
}))
batch.build()
// query games/count "total" { where rating >= 80; };
// query games "items" { fields id,name; limit 5; };
// query platforms "reused" { fields id,name; };
await batch // one POST /v4/multiquery -> { total: 42, items: [...], reused: [...] }
```

The laws. A batch holds 1 to 10 named sub-queries in the order of the callback's object; build() writes one line per
entry, `query {endpoint} "{name}" { {text} };` with the text a query of the same calls would build, or
`query {endpoint}/count "{name}" { {count text} };` (`{}` when empty) for a count. multiquery() throws a TypeError for a
callback that is no function or returns no object of sub-queries made by this callback, a name that is empty, reserved
(__proto__, constructor, prototype) or holds a control character, a quote, a backslash, a brace or a semicolon, and the
errors of the calls inside the callback; a RangeError for no entry or more than 10. Each run sends one request with the
text and the structured plan, and resolves to an object of the entries' rows and counts taken from the reply items with
the same own name, or rejects with IgdbError INVALID_RESPONSE (IGDB API docs "Multi-Query"; JSDoc of multiquery,
IgdbMultiQuery and MultiqueryBuilder; README; tests/multiquery.test.ts; maintainer decisions B6 and C6). On an emulator
client each entry answers as its query or count alone would.

How the oracle knows. The sub-query calls are plain records; the model writes their texts and plans with the documented
clause order, as the query oracle does, and reads reply items from labels. The emulator law is differential: it runs each
entry alone on the same emulator.

Limits. Which error is thrown when several apply, and the messages, are outside the laws (B6). Sub-query clause grammar
beyond the calls here (field paths, filters, strings) is the query and expressions oracles' law.
*/
import { oracleProperty, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { createIgdbEmulator } from '../../src/emulator.ts'
import { asc, desc, eq, gte } from '../../src/expressions.ts'
import { createIgdbClient, IgdbError } from '../../src/index.ts'
import { createMultiQuery, getMultiQueryEntries } from '../../src/multiquery.ts'
import { createQuery, getQuerySnapshot } from '../../src/query.ts'
import type { Transport } from '../../src/transport.ts'
import { compareTrace, errorClass, outcome, replaceAt, SEEDS, type Entry } from './support.ts'

// When several errors are owed, any one of them is the law's answer (B6): settle a choice on the observed one.
function settleChoices(observations: ReadonlyArray<Observation>, expected: readonly Entry[]): readonly Entry[] {
    return expected.map(([checkpoint, value]): Entry => {
        const observed = observations.find((entry) => entry.checkpoint === checkpoint)?.value
        const choices =
            typeof value === 'object' && value !== null && 'oneOf' in value ? (value.oneOf as unknown[]) : undefined
        return choices !== undefined && choices.some((choice) => JSON.stringify(choice) === JSON.stringify(observed))
            ? [checkpoint, observed]
            : [checkpoint, value]
    })
}
const choice = (answers: readonly unknown[]): unknown => {
    const unique = [...new Map(answers.map((answer) => [JSON.stringify(answer), answer])).values()]
    return unique.length === 1 ? unique[0] : { oneOf: unique }
}
function ownCopy(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(ownCopy)
    if (typeof value !== 'object' || value === null) return value
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, ownCopy(entry)]))
}

// ---------------------------------------------------------------------------------------------------------------
// Sub-queries: plain call records.

const SEARCHABLE: ReadonlySet<string> = new Set(['characters', 'collections', 'games', 'platforms', 'search', 'themes'])
type Call =
    | { readonly kind: 'fields'; readonly paths: readonly string[] }
    | { readonly kind: 'exclude'; readonly paths: readonly string[] }
    | { readonly kind: 'where'; readonly filter: 'id' | 'rating' | 'none'; readonly value: number }
    | { readonly kind: 'orderBy'; readonly field: 'id' | 'name' | 'rating'; readonly direction: 'asc' | 'desc' }
    | { readonly kind: 'search'; readonly text: string }
    | { readonly kind: 'limit'; readonly count: number }
    | { readonly kind: 'offset'; readonly count: number }
const call: fc.Arbitrary<Call> = fc.oneof(
    fc.record({
        kind: fc.constant('fields' as const),
        paths: fc.uniqueArray(fc.constantFrom('id', 'name', 'rating', 'cover', 'cover.image_id', '*'), {
            minLength: 1,
            maxLength: 3,
        }),
    }),
    fc.record({
        kind: fc.constant('exclude' as const),
        paths: fc.uniqueArray(fc.constantFrom('name', 'rating'), { minLength: 1, maxLength: 2 }),
    }),
    fc.record({
        kind: fc.constant('where' as const),
        filter: fc.constantFrom('id' as const, 'rating' as const, 'none' as const),
        value: fc.constantFrom(1, 2, 3, 80, 90),
    }),
    fc.record({
        kind: fc.constant('orderBy' as const),
        field: fc.constantFrom('id' as const, 'name' as const, 'rating' as const),
        direction: fc.constantFrom('asc' as const, 'desc' as const),
    }),
    fc.record({ kind: fc.constant('search' as const), text: fc.constantFrom('Alpha', 'a"b', 'mma') }),
    fc.record({
        kind: fc.constant('limit' as const),
        count: fc.oneof(
            { weight: 12, arbitrary: fc.integer({ min: 1, max: 3 }) },
            { weight: 1, arbitrary: fc.constantFrom(0, 501, 1.5) },
        ),
    }),
    fc.record({
        kind: fc.constant('offset' as const),
        count: fc.oneof(
            { weight: 12, arbitrary: fc.integer({ min: 0, max: 2 }) },
            { weight: 1, arbitrary: fc.constantFrom(-1, 0.5) },
        ),
    }),
)

// A sub-query's settings, replaced one call at a time (the query oracle's rules).
type Settings = {
    readonly fields: readonly string[]
    readonly exclude?: readonly string[]
    readonly search?: string
    readonly where?: { readonly path: 'id' | 'rating'; readonly op: '=' | '>='; readonly value: number }
    readonly sort?: { readonly field: string; readonly direction: 'asc' | 'desc' }
    readonly limit?: number
    readonly offset?: number
}
type Applied = { readonly settings: Settings; readonly error?: 'TypeError' | 'RangeError' }
const INITIAL: Settings = { fields: ['id'] }
function apply(settings: Settings, step: Call, endpoint: string): Applied {
    switch (step.kind) {
        case 'fields':
            return { settings: { ...settings, fields: step.paths } }
        case 'exclude':
            return { settings: { ...settings, exclude: step.paths } }
        case 'where': {
            if (step.filter === 'none') {
                const { where: _cleared, ...rest } = settings
                return { settings: rest }
            }
            return {
                settings: {
                    ...settings,
                    where: { path: step.filter, op: step.filter === 'id' ? '=' : '>=', value: step.value },
                },
            }
        }
        case 'orderBy':
            return { settings: { ...settings, sort: { field: step.field, direction: step.direction } } }
        case 'search':
            return SEARCHABLE.has(endpoint)
                ? { settings: { ...settings, search: step.text } }
                : { settings, error: 'TypeError' }
        case 'limit':
            return Number.isInteger(step.count) && step.count >= 1 && step.count <= 500
                ? { settings: { ...settings, limit: step.count } }
                : { settings, error: 'RangeError' }
        default:
            // offset()
            return Number.isSafeInteger(step.count) && step.count >= 0
                ? { settings: { ...settings, offset: step.count } }
                : { settings, error: 'RangeError' }
    }
}
const whereText = (settings: Settings): string[] =>
    settings.where === undefined ? [] : [`where ${settings.where.path} ${settings.where.op} ${settings.where.value};`]
const searchText = (settings: Settings): string[] =>
    settings.search === undefined ? [] : [`search ${JSON.stringify(settings.search)};`]
const queryText = (settings: Settings): string =>
    [
        `fields ${settings.fields.join(',')};`,
        ...(settings.exclude === undefined ? [] : [`exclude ${settings.exclude.join(',')};`]),
        ...searchText(settings),
        ...whereText(settings),
        ...(settings.sort === undefined ? [] : [`sort ${settings.sort.field} ${settings.sort.direction};`]),
        ...(settings.limit === undefined ? [] : [`limit ${settings.limit};`]),
        ...(settings.offset === undefined ? [] : [`offset ${settings.offset};`]),
    ].join(' ')
const countText = (settings: Settings): string => [...searchText(settings), ...whereText(settings)].join(' ')
const whereAst = (settings: Settings): unknown =>
    settings.where === undefined ? undefined : { kind: 'compare', ...settings.where }
function planOf(settings: Settings, endpoint: string, count: boolean): unknown {
    return count
        ? { mode: 'count', endpoint, fields: settings.fields, where: whereAst(settings), search: settings.search }
        : {
              mode: 'query',
              endpoint,
              fields: settings.fields,
              exclude: settings.exclude,
              where: whereAst(settings),
              orderBy:
                  settings.sort === undefined
                      ? undefined
                      : { path: settings.sort.field, direction: settings.sort.direction },
              search: settings.search,
              limit: settings.limit,
              offset: settings.offset,
          }
}

// ---------------------------------------------------------------------------------------------------------------
// Batches.

// Where an entry's sub-query comes from: q(endpoint), q.from() of a client query, or a value that is no sub-query of
// this callback.
type Source =
    | { readonly kind: 'q'; readonly endpoint: string | number }
    | { readonly kind: 'from'; readonly endpoint: string; readonly before: readonly Call[] }
    | { readonly kind: 'from no query'; readonly value: 'number' | 'object' | 'null' }
    | { readonly kind: 'branch'; readonly of: number }
    | {
          readonly kind: 'not a sub-query'
          readonly value: 'foreign' | 'foreign count' | 'query' | 'builder' | 'object' | 'null' | 'number'
      }
type BatchEntry = {
    readonly name: string
    readonly source: Source
    readonly calls: readonly Call[]
    readonly count: boolean
}
type Callback = 'callback' | 'no function' | 'returns null' | 'returns an array' | 'returns text' | 'returns empty text'
type BatchHistory = { readonly callback: Callback; readonly entries: readonly BatchEntry[] }

const NAMES_VALID = ['items', 'total', 'a', 'top games', 'café', '🎮', 'x-1', '2', '10', 'Ω']
const NAMES_INVALID = [
    '',
    '__proto__',
    'constructor',
    'prototype',
    'a"b',
    'a\\b',
    'a{b',
    'a}b',
    'a;b',
    'tab\t',
    'nul\u0000',
    'us\u001f',
    'del\u007f',
]
const ENDPOINTS_VALID = ['games', 'platforms', 'covers', 'characters', 'search']
const source: fc.Arbitrary<Source> = fc.oneof(
    {
        weight: 12,
        arbitrary: fc.record({
            kind: fc.constant('q' as const),
            endpoint: fc.constantFrom<string | number>(...ENDPOINTS_VALID),
        }),
    },
    {
        weight: 1,
        arbitrary: fc.record({
            kind: fc.constant('q' as const),
            endpoint: fc.constantFrom<string | number>('not_an_endpoint', 'Games', 5),
        }),
    },
    {
        weight: 4,
        arbitrary: fc.record({
            kind: fc.constant('from' as const),
            endpoint: fc.constantFrom(...ENDPOINTS_VALID),
            before: fc.array(call, { maxLength: 2 }),
        }),
    },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('branch' as const), of: fc.nat({ max: 9 }) }) },
    {
        weight: 1,
        arbitrary: fc.record({
            kind: fc.constant('from no query' as const),
            value: fc.constantFrom('number' as const, 'object' as const, 'null' as const),
        }),
    },
    {
        weight: 1,
        arbitrary: fc.record({
            kind: fc.constant('not a sub-query' as const),
            value: fc.constantFrom(
                'foreign' as const,
                'foreign count' as const,
                'query' as const,
                'builder' as const,
                'object' as const,
                'null' as const,
                'number' as const,
            ),
        }),
    },
)
const batchEntry = (name: fc.Arbitrary<string>): fc.Arbitrary<BatchEntry> =>
    fc.record({ name, source, calls: fc.array(call, { maxLength: 3 }), count: fc.boolean() })
const batchHistory: fc.Arbitrary<BatchHistory> = fc.record({
    callback: fc.oneof(
        { weight: 24, arbitrary: fc.constant<Callback>('callback') },
        {
            weight: 1,
            arbitrary: fc.constantFrom<Callback>(
                'no function',
                'returns null',
                'returns an array',
                'returns text',
                'returns empty text',
            ),
        },
    ),
    entries: fc.oneof(
        {
            weight: 12,
            arbitrary: fc.uniqueArray(batchEntry(fc.constantFrom(...NAMES_VALID)), {
                minLength: 1,
                maxLength: 4,
                selector: (entry) => entry.name,
            }),
        },
        {
            weight: 2,
            arbitrary: fc.uniqueArray(
                batchEntry(
                    fc.oneof(
                        { weight: 3, arbitrary: fc.constantFrom(...NAMES_VALID) },
                        { weight: 1, arbitrary: fc.constantFrom(...NAMES_INVALID) },
                    ),
                ),
                { minLength: 1, maxLength: 4, selector: (entry) => entry.name },
            ),
        },
        {
            weight: 1,
            arbitrary: fc.uniqueArray(batchEntry(fc.string({ unit: 'grapheme-ascii', minLength: 1, maxLength: 3 })), {
                minLength: 0,
                maxLength: 12,
                selector: (entry) => entry.name,
            }),
        },
    ),
})

const INTEGER_KEY = /^(?:0|[1-9]\d*)$/
// The order of an object's own string keys: integer keys ascending, then the others as they were added.
function propertyOrder(names: readonly string[]): string[] {
    const integers = names.filter((name) => INTEGER_KEY.test(name) && Number(name) < 2 ** 32 - 1)
    integers.sort((a, b) => Number(a) - Number(b))
    return [...integers, ...names.filter((name) => !integers.includes(name))]
}
const isValidName = (name: string): boolean =>
    name.length > 0 &&
    !['__proto__', 'constructor', 'prototype'].includes(name) &&
    !Array.from(name).some((char) => char < ' ' || char === '\u007f' || '"\\{};'.includes(char))

type Compiled = {
    readonly name: string
    readonly endpoint: string
    readonly settings: Settings
    readonly count: boolean
}
type Built = { readonly built: readonly Compiled[] } | { readonly threw: unknown; readonly inCallback?: true }

// The settings of each entry's sub-query, in the callback's call order, or the errors the callback would throw.
function compile(history: BatchHistory): Built {
    if (history.callback !== 'callback') return { threw: 'TypeError' }
    const errors: string[] = []
    const made: ({ readonly endpoint: string; readonly settings: Settings } | undefined)[] = []
    for (const entry of history.entries) {
        const start = startOf(entry.source, made, errors)
        let current = start
        if (current !== undefined)
            for (const step of entry.calls) {
                const applied = apply(current.settings, step, current.endpoint)
                if (applied.error !== undefined) errors.push(applied.error)
                current = { endpoint: current.endpoint, settings: applied.settings }
            }
        if (current !== undefined && entry.count && current.endpoint === 'search') errors.push('TypeError')
        made.push(current)
    }
    // The callback throws at its first error, so the calls after it never run.
    if (errors.length > 0) return { threw: errors[0], inCallback: true }
    const names = history.entries.map((entry) => entry.name)
    const order = propertyOrder(names)
    if (order.length === 0 || order.length > 10) {
        const others = history.entries.some((entry, index) => !isValidName(entry.name) || made[index] === undefined)
        return { threw: others ? { oneOf: ['RangeError', 'TypeError'] } : 'RangeError' }
    }
    if (history.entries.some((entry, index) => !isValidName(entry.name) || made[index] === undefined))
        return { threw: 'TypeError' }
    return {
        built: order.map((name) => {
            const index = names.indexOf(name)
            const entry = history.entries[index]!
            return { name, endpoint: made[index]!.endpoint, settings: made[index]!.settings, count: entry.count }
        }),
    }
}
// The sub-query an entry starts from, or undefined for a value that is no sub-query (an error when it is used).
function startOf(
    origin: Source,
    made: readonly ({ readonly endpoint: string; readonly settings: Settings } | undefined)[],
    errors: string[],
): { readonly endpoint: string; readonly settings: Settings } | undefined {
    if (origin.kind === 'q') {
        if (typeof origin.endpoint !== 'string' || !ENDPOINTS_VALID.includes(origin.endpoint)) {
            errors.push('TypeError')
            return undefined
        }
        return { endpoint: origin.endpoint, settings: INITIAL }
    }
    if (origin.kind === 'from') {
        let settings = INITIAL
        for (const step of origin.before) {
            const applied = apply(settings, step, origin.endpoint)
            if (applied.error === undefined) settings = applied.settings
        }
        return { endpoint: origin.endpoint, settings }
    }
    if (origin.kind === 'from no query') {
        errors.push('TypeError')
        return undefined
    }
    if (origin.kind === 'branch')
        return made.length === 0 ? { endpoint: 'games', settings: INITIAL } : made[origin.of % made.length]
    return undefined
}
const lineOf = (entry: Compiled): string => {
    const text = entry.count ? countText(entry.settings) : queryText(entry.settings)
    return `query ${entry.endpoint}${entry.count ? '/count' : ''} ${JSON.stringify(entry.name)} ${text === '' ? '{}' : `{ ${text} }`};`
}
const textOf = (built: readonly Compiled[]): string => built.map(lineOf).join('\n')

// ---------------------------------------------------------------------------------------------------------------
// The driver's half of the sub-queries: the same records as real calls.

type Loose = Record<string, (...args: readonly unknown[]) => Loose>
type LooseFields = { readonly [name: string]: LooseFields }
function callOn(query: Loose, step: Call): Loose {
    switch (step.kind) {
        case 'fields':
            return query.fields!(...step.paths)
        case 'exclude':
            return query.exclude!(...step.paths)
        case 'where':
            return query.where!((fields: unknown) => {
                const field = (fields as LooseFields)[step.filter === 'none' ? 'id' : step.filter] as never
                return step.filter === 'none'
                    ? undefined
                    : step.filter === 'id'
                      ? eq(field, step.value)
                      : gte(field, step.value)
            })
        case 'orderBy':
            return query.orderBy!((fields: unknown) =>
                (step.direction === 'asc' ? asc : desc)((fields as LooseFields)[step.field] as never),
            )
        case 'search':
            return query.search!(step.text)
        case 'limit':
            return query.limit!(step.count)
        default:
            // offset()
            return query.offset!(step.count)
    }
}
const applyAll = (start: Loose, steps: readonly Call[]): Loose => steps.reduce(callOn, start)
// A client query after the calls of `before`, skipping those that throw.
function clientQuery(endpoint: string, before: readonly Call[], transport: Transport): Loose {
    let query = createQuery(endpoint as never, transport) as unknown as Loose
    for (const step of before) {
        try {
            query = callOn(query, step)
        } catch {
            // A rejected call leaves the query as it was.
        }
    }
    return query
}

type Builder = ((endpoint: unknown) => Loose) & { from(query: unknown): Loose }
// The callback of a history, run against the real builder.
function callbackOf(
    history: BatchHistory,
    transport: Transport,
    foreign: () => unknown,
    foreignCount: () => unknown,
): unknown {
    if (history.callback === 'no function') return { a: 1 }
    return (q: Builder) => {
        if (history.callback === 'returns null') return null
        if (history.callback === 'returns an array') return [q('games')]
        if (history.callback === 'returns text') return 'items'
        if (history.callback === 'returns empty text') return ''
        // Each entry's sub-query before count(), or the value that is none, which is passed on untouched.
        const made: { readonly value: unknown; readonly sub: boolean }[] = []
        const values = history.entries.map((entry) => {
            const start = startValue(entry.source, q, made, transport, foreign, foreignCount)
            if (!start.sub) {
                made.push(start)
                return [entry.name, start.value] as const
            }
            const queried = applyAll(start.value as Loose, entry.calls)
            made.push({ value: queried, sub: true })
            return [entry.name, entry.count ? queried.count!() : queried] as const
        })
        return Object.fromEntries(values)
    }
}
function startValue(
    origin: Source,
    q: Builder,
    made: readonly { readonly value: unknown; readonly sub: boolean }[],
    transport: Transport,
    foreign: () => unknown,
    foreignCount: () => unknown,
): { readonly value: unknown; readonly sub: boolean } {
    if (origin.kind === 'q') return { value: q(origin.endpoint), sub: true }
    if (origin.kind === 'from')
        return { value: q.from(clientQuery(origin.endpoint, origin.before, transport)), sub: true }
    if (origin.kind === 'from no query')
        return {
            value: q.from(origin.value === 'number' ? 5 : origin.value === 'null' ? null : { endpoint: 'games' }),
            sub: true,
        }
    if (origin.kind === 'branch')
        return made.length === 0 ? { value: q('games'), sub: true } : made[origin.of % made.length]!
    const values = {
        foreign: foreign,
        'foreign count': foreignCount,
        query: () => clientQuery('games', [], transport),
        builder: () => q,
        object: () => ({ endpoint: 'games' }),
        null: () => null,
        number: () => 1,
    }
    return { value: values[origin.value](), sub: false }
}

function recordingTransport(answer: () => Promise<unknown>): Transport & { readonly requests: unknown[] } {
    const requests: unknown[] = []
    return {
        requests,
        request: (endpoint, body, options, plan) => {
            requests.push({ endpoint, body, options, plan })
            return answer()
        },
        requestHttp: () => Promise.reject(new Error('A multiquery never sends a raw HTTP request.')),
    }
}
// A sub-query (or count sub-query) made by another batch's callback.
function foreignSubQuery(transport: Transport, count = false): () => unknown {
    return () => {
        let leaked: unknown
        createMultiQuery(transport, (q) => {
            const sub = q('games')
            leaked = count ? sub.count() : sub
            return { a: q('games') }
        })
        return leaked
    }
}

// ---------------------------------------------------------------------------------------------------------------
// multiquery/build.

const describe = (error: unknown): string => errorClass(error)
function buildModel(history: BatchHistory): readonly Entry[] {
    const compiled = compile(history)
    if ('threw' in compiled)
        return [
            ['created', { threw: compiled.threw }],
            ['requests', 0],
        ]
    const text = textOf(compiled.built)
    return [
        ['created', 'a batch'],
        ['entries', { returned: compiled.built.map((entry) => entry.name) }],
        ['non-batch entries', [{ threw: 'TypeError' }, { threw: 'TypeError' }, { threw: 'TypeError' }]],
        ['non-query snapshots', [{ threw: 'TypeError' }, { threw: 'TypeError' }, { threw: 'TypeError' }]],
        ['build', text],
        ['build again', text],
        ['requests', 0],
    ]
}
function runBuild(history: BatchHistory, observe: (checkpoint: string, value: unknown) => void): void {
    const transport = recordingTransport(() => Promise.reject(new Error('Building never sends a request.')))
    let batch: { build(): string }
    try {
        batch = createMultiQuery(
            transport,
            callbackOf(history, transport, foreignSubQuery(transport), foreignSubQuery(transport, true)) as never,
        )
    } catch (error) {
        observe('created', { threw: describe(error) })
        observe('requests', transport.requests.length)
        return
    }
    observe('created', 'a batch')
    observe(
        'entries',
        outcome(() => getMultiQueryEntries(batch).map((entry) => entry.name)),
    )
    observe('non-batch entries', [
        outcome(() => getMultiQueryEntries(null as never)),
        outcome(() => getMultiQueryEntries({})),
        outcome(() => getMultiQueryEntries(5 as never)),
    ])
    observe('non-query snapshots', [
        outcome(() => getQuerySnapshot(null as never)),
        outcome(() => getQuerySnapshot({})),
        outcome(() => getQuerySnapshot(5 as never)),
    ])
    observe('build', batch.build())
    observe('build again', batch.build())
    observe('requests', transport.requests.length)
}
const settleThrown = (observations: ReadonlyArray<Observation>, expected: readonly Entry[]): readonly Entry[] =>
    expected.map(([checkpoint, value]): Entry => {
        const thrown = (value as { threw?: unknown } | undefined)?.threw
        if (checkpoint !== 'created' || typeof thrown !== 'object' || thrown === null) return [checkpoint, value]
        const observed = (
            observations.find((entry) => entry.checkpoint === checkpoint)?.value as { threw?: unknown } | undefined
        )?.threw
        return (thrown as { oneOf: unknown[] }).oneOf.includes(observed)
            ? [checkpoint, { threw: observed }]
            : [checkpoint, value]
    })

const ENTRY: BatchEntry = { name: 'items', source: { kind: 'q', endpoint: 'games' }, calls: [], count: false }
const batchOf = (...entries: Partial<BatchEntry>[]): BatchHistory => ({
    callback: 'callback',
    entries: entries.map((entry) => ({ ...ENTRY, ...entry })),
})
const BUILD_STATES = [
    'one entry',
    'several entries',
    'counted',
    'empty count',
    'from a query',
    'branched',
    'integer names first',
    'ten entries',
    'no entries',
    'too many entries',
    'name refused',
    'not a sub-query',
    'callback refused',
    'call refused',
] as const
function buildReached(history: BatchHistory): string[] {
    const compiled = compile(history)
    const states = new Set<string>()
    if (history.callback !== 'callback') return ['callback refused']
    const count = history.entries.length
    if (count === 0) states.add('no entries')
    if (count > 10) states.add('too many entries')
    if (count === 10) states.add('ten entries')
    if (history.entries.some((entry) => !isValidName(entry.name))) states.add('name refused')
    if (
        history.entries.some(
            (entry) => entry.source.kind === 'not a sub-query' || entry.source.kind === 'from no query',
        )
    )
        states.add('not a sub-query')
    if ('threw' in compiled) {
        if (compiled.inCallback === true) states.add('call refused')
        return [...states]
    }
    states.add(count === 1 ? 'one entry' : 'several entries')
    for (const entry of compiled.built) {
        if (entry.count) states.add(countText(entry.settings) === '' ? 'empty count' : 'counted')
    }
    if (history.entries.some((entry) => entry.source.kind === 'from')) states.add('from a query')
    if (history.entries.some((entry) => entry.source.kind === 'branch')) states.add('branched')
    const names = history.entries.map((entry) => entry.name)
    if (propertyOrder(names).join('\u0000') !== names.join('\u0000')) states.add('integer names first')
    return [...states]
}
const TEN = Array.from({ length: 10 }, (_, index): Partial<BatchEntry> => ({ name: `q${index + 1}` }))
oracleProperty<BatchHistory, readonly Entry[]>({
    id: 'multiquery/build',
    owns: ['src/multiquery.ts', 'src/query.ts', 'src/query-state.ts', 'src/errors.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            "For every callback and every object of named sub-queries it returns (q(endpoint) chains, q.from(query) chains, branches of an earlier entry, counts, and values that are no sub-query of this callback), multiquery(callback) sends no request and either returns a batch whose build() (the same each time) is one line per entry in the object's property order (integer names first): `query {endpoint} \"{name}\" { {text} };` with the text the same calls would build on a query, or `query {endpoint}/count \"{name}\" { {count text} };` (`{}` when the count text is empty) for a count, the name written as a JSON string; or throws: a TypeError when the callback is no function or returns no object, a name is empty, __proto__, constructor or prototype or holds a control character, '\"', '\\\\', '{', '}' or ';', a value is no sub-query made by this callback, q() gets no IGDB endpoint, q.from() gets no client query, or count() is called on search; a RangeError for no entry or more than 10; the error of the first call inside the callback that throws; and either one when both a TypeError and a RangeError apply.",
        authority:
            'IGDB API docs "Multi-Query" (up to 10 queries, `query {endpoint} "{name}" { ... };`); JSDoc of IgdbMultiQuery.build, IgdbSubQuery (mirrors IgdbQuery clauses; count()), MultiqueryBuilder (q.from imports a configured IgdbQuery) and createMultiQuery; README "multiquery"; tests/multiquery.test.ts "builds and executes a multiquery combining rows, count, and q.from()", "rejects empty batches, >10 queries, and foreign sub-queries", "rejects empty, syntax-breaking, and prototype-polluting multiquery keys"; maintainer decision B6.',
        limits: "Which error is thrown when several apply, and the messages, are outside the law (B6). The clause grammar of the calls is the query oracle's law; here the calls are a small set.",
    },
    histories: {
        arbitrary: batchHistory,
        runs: 300,
        fixedSeeds: SEEDS,
        states: BUILD_STATES,
        constructed: [
            {
                name: 'rows, count and from',
                enters: ['several entries', 'counted', 'from a query'],
                build: () =>
                    batchOf(
                        { name: 'total', calls: [{ kind: 'where', filter: 'rating', value: 80 }], count: true },
                        {
                            name: 'items',
                            calls: [
                                { kind: 'fields', paths: ['id', 'name'] },
                                { kind: 'limit', count: 2 },
                            ],
                        },
                        {
                            name: 'a',
                            source: {
                                kind: 'from',
                                endpoint: 'platforms',
                                before: [{ kind: 'fields', paths: ['id', 'name'] }],
                            },
                        },
                    ),
            },
            { name: 'an empty count', enters: ['one entry', 'empty count'], build: () => batchOf({ count: true }) },
            {
                name: 'a branch',
                enters: ['several entries', 'branched'],
                build: () =>
                    batchOf(
                        { name: 'a', calls: [{ kind: 'limit', count: 1 }] },
                        { name: 'items', source: { kind: 'branch', of: 0 }, calls: [{ kind: 'offset', count: 2 }] },
                    ),
            },
            {
                name: 'integer names',
                enters: ['several entries', 'integer names first'],
                build: () => batchOf({ name: 'items' }, { name: '10' }, { name: '2' }),
            },
            { name: 'ten', enters: ['several entries', 'ten entries'], build: () => batchOf(...TEN) },
            { name: 'none', enters: ['no entries'], build: () => ({ callback: 'callback', entries: [] }) },
            {
                name: 'eleven',
                enters: ['too many entries'],
                build: () =>
                    batchOf(
                        ...Array.from({ length: 11 }, (_, index): Partial<BatchEntry> => ({ name: `q${index + 1}` })),
                    ),
            },
            { name: 'a reserved name', enters: ['name refused'], build: () => batchOf({ name: '__proto__' }) },
            { name: 'a brace in a name', enters: ['name refused'], build: () => batchOf({ name: 'a}b' }) },
            {
                name: 'a foreign sub-query',
                enters: ['not a sub-query'],
                build: () => batchOf({ source: { kind: 'not a sub-query', value: 'foreign' } }),
            },
            {
                name: 'a foreign count sub-query',
                enters: ['not a sub-query'],
                build: () => batchOf({ source: { kind: 'not a sub-query', value: 'foreign count' } }),
            },
            {
                name: 'q.from a number',
                enters: ['not a sub-query'],
                build: () => batchOf({ source: { kind: 'from no query', value: 'number' } }),
            },
            {
                name: 'a search count',
                enters: ['call refused'],
                build: () => batchOf({ source: { kind: 'q', endpoint: 'search' }, count: true }),
            },
            {
                name: 'no function',
                enters: ['callback refused'],
                build: () => ({ callback: 'no function', entries: [ENTRY] }),
            },
            {
                name: 'callback returns null',
                enters: ['callback refused'],
                build: () => ({ callback: 'returns null', entries: [ENTRY] }),
            },
            {
                name: 'callback returns array',
                enters: ['callback refused'],
                build: () => ({ callback: 'returns an array', entries: [ENTRY] }),
            },
            {
                name: 'callback returns empty text',
                enters: ['callback refused'],
                build: () => ({ callback: 'returns empty text', entries: [ENTRY] }),
            },
        ],
    },
    reached: buildReached,
    model: buildModel,
    driver: runBuild,
    check: (_history, observations, expected) =>
        compareTrace('multiquery/build', observations, settleThrown(observations, expected)),
    calibrations: [
        {
            name: 'the count written with fields',
            law: 'multiquery/build',
            history: { constructed: 'an empty count' },
            corrupt: (trace) => replaceAt(trace, 'build', () => 'query games/count "items" { fields id; };'),
        },
        {
            name: 'the entries in insertion order',
            law: 'multiquery/build',
            history: { constructed: 'integer names' },
            corrupt: (trace) =>
                replaceAt(trace, 'build', () =>
                    ['items', '10', '2']
                        .map((name) => `query games ${JSON.stringify(name)} { fields id; };`)
                        .join('\n'),
                ),
        },
        {
            name: 'a reserved name accepted',
            law: 'multiquery/build',
            history: { constructed: 'a reserved name' },
            corrupt: (trace) => replaceAt(trace, 'created', () => 'a batch'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// multiquery/execute.

// A reply item for an entry, named: the answer, or one way of getting it wrong.
type ItemKind =
    | 'answer'
    | 'missing'
    | 'name inherited'
    | 'value inherited'
    | 'twice'
    | 'other kind'
    | 'count zero'
    | 'count negative'
    | 'count beyond safe'
    | 'count fraction'
    | 'count text'
    | 'rows not an array'
    | 'row null'
    | 'row an array'
type Reply =
    | { readonly odd: 'object' | 'null' | 'item null' | 'item an array' | 'nameless extra' | 'name a number' }
    | { readonly items: readonly ItemKind[]; readonly extra: boolean; readonly reversed: boolean }
type Run = 'execute' | 'await' | 'then'
type ExecuteHistory = {
    readonly entries: readonly BatchEntry[]
    readonly reply: Reply
    readonly runs: readonly Run[]
    readonly options: 'none' | 'timeout'
    readonly delivery: 'handed' | 'wire'
}
const validEntry = (name: fc.Arbitrary<string>): fc.Arbitrary<BatchEntry> =>
    fc.record({
        name,
        source: fc.oneof(
            fc.record({
                kind: fc.constant('q' as const),
                endpoint: fc.constantFrom<string | number>('games', 'platforms'),
            }),
            fc.record({
                kind: fc.constant('from' as const),
                endpoint: fc.constantFrom('games', 'covers'),
                before: fc.array(call, { maxLength: 0 }),
            }),
        ),
        calls: fc.array(
            fc.oneof(
                fc.record({ kind: fc.constant('limit' as const), count: fc.integer({ min: 1, max: 3 }) }),
                fc.record({
                    kind: fc.constant('where' as const),
                    filter: fc.constantFrom('id' as const, 'rating' as const),
                    value: fc.constantFrom(1, 2, 80),
                }),
            ),
            { maxLength: 2 },
        ),
        count: fc.boolean(),
    })
const ITEM_KINDS: readonly ItemKind[] = [
    'missing',
    'name inherited',
    'value inherited',
    'twice',
    'other kind',
    'count zero',
    'count negative',
    'count beyond safe',
    'count fraction',
    'count text',
    'rows not an array',
    'row null',
    'row an array',
]
const executeHistory: fc.Arbitrary<ExecuteHistory> = fc.record({
    entries: fc.uniqueArray(validEntry(fc.constantFrom(...NAMES_VALID)), {
        minLength: 1,
        maxLength: 4,
        selector: (entry) => entry.name,
    }),
    reply: fc.oneof(
        {
            weight: 12,
            arbitrary: fc.record({
                items: fc.array(
                    fc.oneof(
                        { weight: 24, arbitrary: fc.constant<ItemKind>('answer') },
                        { weight: 1, arbitrary: fc.constantFrom(...ITEM_KINDS) },
                    ),
                    { maxLength: 4 },
                ),
                extra: fc.boolean(),
                reversed: fc.boolean(),
            }),
        },
        {
            weight: 1,
            arbitrary: fc.record({
                odd: fc.constantFrom(
                    'object' as const,
                    'null' as const,
                    'item null' as const,
                    'item an array' as const,
                    'nameless extra' as const,
                    'name a number' as const,
                ),
            }),
        },
    ),
    runs: fc.array(fc.constantFrom<Run>('execute', 'await', 'then'), { minLength: 1, maxLength: 2 }),
    options: fc.constantFrom('none' as const, 'timeout' as const),
    delivery: fc.constantFrom('handed' as const, 'wire' as const),
})
// The rows and counts each entry is answered with: fixed per position, so that a mix-up shows.
const rowsAt = (index: number): object[] =>
    Array.from({ length: (index % 2) + 1 }, (_, row) => ({ id: index * 10 + row }))
const countAt = (index: number, kind?: ItemKind): number => (kind === 'count zero' ? 0 : index * 7 + 3)
// The reply items, as data the model reads: an own item, plus what sits on its prototype.
type Item = { readonly own: Record<string, unknown>; readonly inherited?: Record<string, unknown> }
function itemsOf(history: ExecuteHistory, built: readonly Compiled[]): Item[] | { readonly odd: string } {
    const reply = history.reply
    if ('odd' in reply) return { odd: reply.odd }
    const items: Item[] = []
    built.forEach((entry, index) => {
        // The reply item for the entry at this position: its answer when the history names none.
        const kind = reply.items[index] ?? 'answer'
        const value = entry.count ? { count: countAt(index, kind) } : { result: rowsAt(index) }
        const wrongValue = entry.count ? { result: rowsAt(index) } : { count: countAt(index) }
        const make: Record<ItemKind, () => Item[]> = {
            answer: () => [{ own: { name: entry.name, ...value } }],
            missing: () => [],
            'name inherited': () => [{ own: value, inherited: { name: entry.name } }],
            'value inherited': () => [{ own: { name: entry.name }, inherited: value }],
            twice: () => [{ own: { name: entry.name, ...value } }, { own: { name: entry.name, ...value } }],
            'other kind': () => [{ own: { name: entry.name, ...wrongValue } }],
            'count zero': () => [{ own: { name: entry.name, ...value } }],
            'count negative': () => [{ own: { name: entry.name, ...(entry.count ? { count: -1 } : value) } }],
            'count beyond safe': () => [{ own: { name: entry.name, ...(entry.count ? { count: 2 ** 53 } : value) } }],
            'count fraction': () => [{ own: { name: entry.name, ...(entry.count ? { count: 1.5 } : value) } }],
            'count text': () => [{ own: { name: entry.name, ...(entry.count ? { count: '3' } : value) } }],
            'rows not an array': () => [
                { own: { name: entry.name, ...(entry.count ? value : { result: { id: 1 } }) } },
            ],
            'row null': () => [{ own: { name: entry.name, ...(entry.count ? value : { result: [{ id: 1 }, null] }) } }],
            'row an array': () => [{ own: { name: entry.name, ...(entry.count ? value : { result: [[]] }) } }],
        }
        items.push(...make[kind]())
    })
    if (reply.extra) items.push({ own: { name: 'zz extra', result: [] } })
    if (reply.reversed) items.reverse()
    return items
}
// What crosses the wire: own fields only.
const received = (item: Item, delivery: 'handed' | 'wire'): Item => (delivery === 'wire' ? { own: item.own } : item)

const INVALID_RESPONSE = { class: 'IgdbError', code: 'INVALID_RESPONSE', phase: 'request', status: undefined }
function answerOf(history: ExecuteHistory, built: readonly Compiled[]): unknown {
    const items = itemsOf(history, built)
    if (!Array.isArray(items)) return { rejected: INVALID_RESPONSE }
    const byName = new Map<string, Record<string, unknown>>()
    for (const item of items.map((each) => received(each, history.delivery))) {
        const name = item.own.name
        if (typeof name !== 'string' || byName.has(name)) return { rejected: INVALID_RESPONSE }
        byName.set(name, item.own)
    }
    const answer: Record<string, unknown> = {}
    for (const entry of built) {
        const own = byName.get(entry.name)
        if (own === undefined) return { rejected: INVALID_RESPONSE }
        if (entry.count) {
            const count = own.count
            if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
                return { rejected: INVALID_RESPONSE }
            answer[entry.name] = count
        } else {
            const rows = own.result
            if (
                !Array.isArray(rows) ||
                rows.some((row: unknown) => typeof row !== 'object' || row === null || Array.isArray(row))
            )
                return { rejected: INVALID_RESPONSE }
            answer[entry.name] = rows
        }
    }
    return { resolved: answer }
}
function executeModel(history: ExecuteHistory): readonly Entry[] {
    const compiled = compile({ callback: 'callback', entries: history.entries })
    if ('threw' in compiled) return [['created', compiled]]
    const built = compiled.built
    const plan = {
        mode: 'multiquery',
        endpoint: 'games',
        fields: ['id'],
        multiquery: built.map((entry) => ({
            name: entry.name,
            plan: planOf(entry.settings, entry.endpoint, entry.count),
        })),
    }
    const answer = answerOf(history, built)
    return [
        ['created', 'a batch'],
        ...history.runs.flatMap((run, index): Entry[] => [
            [
                `request ${index}`,
                {
                    endpoint: 'multiquery',
                    body: textOf(built),
                    options: run === 'execute' && history.options === 'timeout' ? { timeout: 1000 } : undefined,
                    plan,
                },
            ],
            [`answer ${index}`, run === 'then' ? { resolved: { through: answer } } : answer],
        ]),
        ['callback calls', 1],
    ]
}
function replyValue(history: ExecuteHistory, built: readonly Compiled[]): unknown {
    const items = itemsOf(history, built)
    if (!Array.isArray(items)) {
        const odd = items.odd
        if (odd === 'object') return { name: 'items', result: [] }
        if (odd === 'null') return null
        if (odd === 'item null') return [null]
        if (odd === 'item an array') return [[]]
        if (odd === 'nameless extra') return [{ result: [] }]
        return [{ name: 5, result: [] }]
    }
    const value = items.map((item) =>
        Object.assign(Object.create(item.inherited ?? Object.prototype) as object, structuredClone(item.own)),
    )
    return history.delivery === 'wire' ? JSON.parse(JSON.stringify(value)) : value
}
const describeError = (error: unknown): unknown =>
    error instanceof IgdbError
        ? { class: errorClass(error), code: error.code, phase: error.phase, status: error.status }
        : { class: errorClass(error) }
async function runExecute(
    history: ExecuteHistory,
    observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
    const compiled = compile({ callback: 'callback', entries: history.entries })
    const built = 'built' in compiled ? compiled.built : []
    const transport = recordingTransport(() => Promise.resolve(replyValue(history, built)))
    let batch: { execute(options?: unknown): Promise<unknown> } & PromiseLike<unknown>
    let callbackCalls = 0
    try {
        const inner = callbackOf(
            { callback: 'callback', entries: history.entries },
            transport,
            foreignSubQuery(transport),
            foreignSubQuery(transport, true),
        ) as (q: unknown) => Record<string, never>
        batch = createMultiQuery(transport, (q) => {
            callbackCalls += 1
            return inner(q)
        }) as never
    } catch (error) {
        observe('created', { threw: errorClass(error) })
        return
    }
    observe('created', 'a batch')
    for (const [index, run] of history.runs.entries()) {
        const before = transport.requests.length
        let answer: unknown
        try {
            const value =
                run === 'execute'
                    ? await batch.execute(history.options === 'timeout' ? { timeout: 1000 } : undefined)
                    : run === 'await'
                      ? await batch
                      : await batch.then(
                            (resolved) => ({ through: { resolved: ownCopy(resolved) } }),
                            (error: unknown) => ({ through: { rejected: describeError(error) } }),
                        )
            answer = { resolved: run === 'then' ? value : ownCopy(value) }
        } catch (error) {
            answer = { rejected: describeError(error) }
        }
        observe(
            `request ${index}`,
            transport.requests.length === before + 1 ? transport.requests[before] : transport.requests.slice(before),
        )
        observe(`answer ${index}`, answer)
    }
    observe('callback calls', callbackCalls)
}
const ONE: ExecuteHistory = {
    entries: [
        { name: 'total', source: { kind: 'q', endpoint: 'games' }, calls: [], count: true },
        { name: 'items', source: { kind: 'q', endpoint: 'games' }, calls: [{ kind: 'limit', count: 2 }], count: false },
    ],
    reply: { items: ['answer', 'answer'], extra: false, reversed: false },
    runs: ['execute'],
    options: 'none',
    delivery: 'wire',
}
const replying = (items: readonly ItemKind[], change: Partial<ExecuteHistory> = {}): ExecuteHistory => ({
    ...ONE,
    reply: { items, extra: false, reversed: false },
    ...change,
})
const EXECUTE_STATES = [
    'answered',
    'answered out of order',
    'extra item ignored',
    'reply refused',
    'name inherited',
    'run again',
] as const
oracleProperty<ExecuteHistory, readonly Entry[]>({
    id: 'multiquery/execute',
    owns: ['src/multiquery.ts', 'src/query-state.ts', 'src/errors.ts'],
    law: {
        statement:
            'For every batch, reply and run (execute(options), await, then(onFulfilled, onRejected)), each run sends one request to multiquery with the batch text, the options of execute() (none for await and then), and the plan { mode: "multiquery", endpoint: "games", fields: ["id"], multiquery: [{ name, plan }] } with each entry\'s query or count plan; and it resolves to an object with, in the entries\' order, each count entry\'s count and each query entry\'s rows, taken from the reply item whose own name is the entry\'s name, when the reply is an array of objects whose own names are distinct strings, and each entry\'s item has an own count that is a non-negative safe integer (count) or an own array of objects named result (query); items for no entry are ignored; any other reply rejects with IgdbError INVALID_RESPONSE. then() settles with what its callbacks return.',
        authority:
            'IGDB API docs "Multi-Query" (the reply is an array of { name, result } or { name, count }); JSDoc of IgdbMultiQuery.execute ("An object mapping each requested key to its rows array or count number"; @throws IgdbError when response shape validation fails) and then ("Each call fetches again"); tests/multiquery.test.ts "builds and executes a multiquery combining rows, count, and q.from()"; maintainer decision C6 (inherited properties are not read).',
        limits: 'The transport is a recording stand-in: how a request travels and fails is the transport law.',
    },
    histories: {
        arbitrary: executeHistory,
        runs: 300,
        fixedSeeds: SEEDS,
        states: EXECUTE_STATES,
        constructed: [
            { name: 'answered', enters: ['answered'], build: () => ONE },
            {
                name: 'out of order with an extra',
                enters: ['answered', 'answered out of order', 'extra item ignored'],
                build: () => ({ ...ONE, reply: { items: ['answer', 'answer'], extra: true, reversed: true } }),
            },
            { name: 'missing', enters: ['reply refused'], build: () => replying(['answer', 'missing']) },
            {
                name: 'name inherited',
                enters: ['reply refused', 'name inherited'],
                build: () => replying(['name inherited', 'answer'], { delivery: 'handed' }),
            },
            {
                name: 'count inherited',
                enters: ['reply refused'],
                build: () => replying(['value inherited', 'answer'], { delivery: 'handed' }),
            },
            { name: 'twice', enters: ['reply refused'], build: () => replying(['answer', 'twice']) },
            { name: 'count zero', enters: ['answered'], build: () => replying(['count zero', 'answer']) },
            {
                name: 'count beyond safe',
                enters: ['reply refused'],
                build: () => replying(['count beyond safe', 'answer']),
            },
            { name: 'count text', enters: ['reply refused'], build: () => replying(['count text', 'answer']) },
            { name: 'row null', enters: ['reply refused'], build: () => replying(['answer', 'row null']) },
            {
                name: 'every run',
                enters: ['answered', 'run again'],
                build: () => ({ ...ONE, runs: ['execute', 'await'], options: 'timeout' }),
            },
            { name: 'then', enters: ['answered'], build: () => ({ ...ONE, runs: ['then'] }) },
            {
                name: 'rejected then',
                enters: ['reply refused'],
                build: () => replying(['answer', 'missing'], { runs: ['then'] }),
            },
        ],
    },
    reached: (history) => {
        const compiled = compile({ callback: 'callback', entries: history.entries })
        if ('threw' in compiled) return []
        const states = new Set<string>()
        const answer = answerOf(history, compiled.built) as { resolved?: unknown }
        if (history.runs.length > 1) states.add('run again')
        if ('odd' in history.reply) return [...states, 'reply refused']
        if (history.reply.items.includes('name inherited') && history.delivery === 'handed')
            states.add('name inherited')
        if ('resolved' in answer) {
            states.add('answered')
            if (history.reply.reversed && compiled.built.length > 1) states.add('answered out of order')
            if (history.reply.extra) states.add('extra item ignored')
        } else states.add('reply refused')
        return [...states]
    },
    model: executeModel,
    driver: runExecute,
    check: (_history, observations, expected) => compareTrace('multiquery/execute', observations, expected),
    calibrations: [
        {
            name: 'an inherited name matched',
            law: 'multiquery/execute',
            history: { constructed: 'name inherited' },
            corrupt: (trace) =>
                replaceAt(trace, 'answer 0', () => ({ resolved: { total: countAt(0), items: rowsAt(1) } })),
        },
        {
            name: 'a missing entry left out',
            law: 'multiquery/execute',
            history: { constructed: 'missing' },
            corrupt: (trace) => replaceAt(trace, 'answer 0', () => ({ resolved: { total: countAt(0) } })),
        },
        {
            name: 'await sending the options of an earlier run',
            law: 'multiquery/execute',
            history: { constructed: 'every run' },
            corrupt: (trace) =>
                replaceAt(trace, 'request 1', (value) => ({ ...(value as object), options: { timeout: 1000 } })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// multiquery/emulator: each entry answers as it would alone.

const DATASET = {
    games: [
        { id: 1, name: 'Alpha', rating: 95, cover: 10 },
        { id: 2, name: 'Beta', rating: 70 },
        { id: 3, name: 'Gamma', rating: 88, cover: 11 },
    ],
    platforms: [{ id: 6, name: 'PC' }],
    covers: [
        { id: 10, game: 1, image_id: 'abc' },
        { id: 11, game: 3, image_id: 'def' },
    ],
    characters: [{ id: 7, name: 'Hero' }],
}
type EmulatorHistory = { readonly entries: readonly BatchEntry[]; readonly onQuery: boolean }
const emulatorHistory: fc.Arbitrary<EmulatorHistory> = fc.record({
    entries: fc.uniqueArray(
        fc.record({
            name: fc.constantFrom(...NAMES_VALID),
            source: fc.oneof(
                {
                    weight: 4,
                    arbitrary: fc.record({
                        kind: fc.constant('q' as const),
                        endpoint: fc.constantFrom<string | number>(...ENDPOINTS_VALID),
                    }),
                },
                {
                    weight: 1,
                    arbitrary: fc.record({
                        kind: fc.constant('from' as const),
                        endpoint: fc.constantFrom(...ENDPOINTS_VALID),
                        before: fc.array(call, { maxLength: 2 }),
                    }),
                },
            ),
            calls: fc.array(call, { maxLength: 3 }),
            count: fc.boolean(),
        }),
        { minLength: 1, maxLength: 4, selector: (entry) => entry.name },
    ),
    onQuery: fc.boolean(),
})
type Alone = { readonly name: string; readonly answer: unknown }
async function runEmulator(
    history: EmulatorHistory,
    observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
    const contexts: unknown[] = []
    const emulator = createIgdbEmulator({
        mode: 'replace',
        data: DATASET,
        ...(history.onQuery ? { onQuery: (context: unknown) => void contexts.push(context) } : {}),
    })
    const client = createIgdbClient({ emulator })
    const compiled = compile({ callback: 'callback', entries: history.entries })
    if ('threw' in compiled) {
        observe('skipped', 'the batch is refused by multiquery/build')
        return
    }
    let answer: unknown
    const inner = callbackOf(
        { callback: 'callback', entries: history.entries },
        undefined as never,
        () => undefined,
        () => undefined,
    )
    try {
        answer = {
            resolved: ownCopy(await client.multiquery(inner as never)),
        }
    } catch (error) {
        answer = { rejected: describeError(error) }
    }
    const batchContexts = contexts.splice(0)
    const alone: Alone[] = []
    for (const entry of compiled.built) {
        const query = client.query(entry.endpoint as never) as unknown as Loose
        const original = history.entries.find((each) => each.name === entry.name)!
        const start =
            original.source.kind === 'from'
                ? applyAll(
                      query,
                      original.source.before.filter((step) => apply(INITIAL, step, entry.endpoint).error === undefined),
                  )
                : query
        alone.push({ name: entry.name, answer: await settleAlone(applyAll(start, original.calls), entry.count) })
    }
    observe('answer', answer)
    observe('alone', alone)
    observe(
        'hook',
        batchContexts.map((context) => ({ ...(context as object) })),
    )
}
async function settleAlone(query: Loose, count: boolean): Promise<unknown> {
    try {
        const value: unknown = await Promise.resolve<unknown>(count ? query.count!() : query)
        return { resolved: ownCopy(value) }
    } catch (error) {
        return { rejected: describeError(error) }
    }
}
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'multiquery/emulator',
    owns: ['src/multiquery.ts', 'src/emulator.ts'],
    law: {
        statement:
            'For every batch of sub-queries and counts on an emulator client, the batch resolves to an object with each entry\'s answer when it runs alone on the same emulator (its rows, or its count), and rejects with the error of an entry that rejects alone; an onQuery hook sees the batch once, as { endpoint: "multiquery", mode: "multiquery", query: the batch text }.',
        authority:
            'JSDoc of createIgdbEmulator and IgdbEmulatorQueryContext (endpoint "multiquery", mode "multiquery"); tests/multiquery.test.ts "runs multiquery in the emulator and through ViteHub" (each entry answers as its query and count do); README "Testing with the emulator".',
        limits: "What a query alone answers on the emulator is the emulator oracle's law; this law relates the two.",
    },
    histories: {
        arbitrary: emulatorHistory,
        runs: 200,
        fixedSeeds: SEEDS,
        states: ['rows', 'count', 'filtered count', 'search', 'refused alone', 'hooked'],
        constructed: [
            {
                name: 'rows and counts',
                enters: ['rows', 'count', 'filtered count', 'hooked'],
                build: () => ({
                    entries: [
                        {
                            name: 'total',
                            source: { kind: 'q', endpoint: 'games' },
                            calls: [{ kind: 'where', filter: 'rating', value: 80 }],
                            count: true,
                        },
                        {
                            name: 'items',
                            source: { kind: 'q', endpoint: 'games' },
                            calls: [{ kind: 'fields', paths: ['id', 'name'] }],
                            count: false,
                        },
                        { name: 'a', source: { kind: 'q', endpoint: 'platforms' }, calls: [], count: true },
                    ],
                    onQuery: true,
                }),
            },
            {
                name: 'search with a sort',
                enters: ['search', 'refused alone'],
                build: () => ({
                    entries: [
                        {
                            name: 'items',
                            source: { kind: 'q', endpoint: 'games' },
                            calls: [
                                { kind: 'search', text: 'Alpha' },
                                { kind: 'orderBy', field: 'id', direction: 'asc' },
                            ],
                            count: false,
                        },
                    ],
                    onQuery: false,
                }),
            },
        ],
    },
    reached: (history) => {
        const compiled = compile({ callback: 'callback', entries: history.entries })
        if ('threw' in compiled) return []
        const states = new Set<string>()
        if (history.onQuery) states.add('hooked')
        for (const entry of compiled.built) {
            states.add(entry.count ? (entry.settings.where === undefined ? 'count' : 'filtered count') : 'rows')
            if (entry.settings.search !== undefined) states.add('search')
            if (!entry.count && entry.settings.search !== undefined && entry.settings.sort !== undefined)
                states.add('refused alone')
        }
        return [...states]
    },
    // The model is the entries alone: the check reads them from the trace.
    model: (history) => {
        const compiled = compile({ callback: 'callback', entries: history.entries })
        if ('threw' in compiled) return [['skipped', 'the batch is refused by multiquery/build']]
        return [
            ['answer', 'each entry as alone'],
            ['alone', 'as observed'],
            [
                'hook',
                history.onQuery ? [{ endpoint: 'multiquery', mode: 'multiquery', query: textOf(compiled.built) }] : [],
            ],
        ]
    },
    driver: runEmulator,
    check: (_history, observations, expected) => {
        const alone = observations.find((entry) => entry.checkpoint === 'alone')?.value as Alone[] | undefined
        const settled = expected.map(([checkpoint, value]): Entry => {
            if (checkpoint === 'alone') return [checkpoint, alone]
            if (checkpoint !== 'answer' || alone === undefined) return [checkpoint, value]
            const refused = alone.filter((each) => 'rejected' in (each.answer as object))
            if (refused.length > 0) return [checkpoint, choice(refused.map((each) => each.answer))]
            return [
                checkpoint,
                {
                    resolved: Object.fromEntries(
                        alone.map((each) => [each.name, (each.answer as { resolved: unknown }).resolved]),
                    ),
                },
            ]
        })
        return compareTrace('multiquery/emulator', observations, settleChoices(observations, settled))
    },
    calibrations: [
        {
            name: 'a count answered with rows',
            law: 'multiquery/emulator',
            history: { constructed: 'rows and counts' },
            corrupt: (trace) =>
                replaceAt(trace, 'answer', (value) => ({
                    resolved: { ...(value as { resolved: object }).resolved, total: [{ id: 1 }] },
                })),
        },
        {
            name: 'the hook seeing each entry',
            law: 'multiquery/emulator',
            history: { constructed: 'rows and counts' },
            corrupt: (trace) => replaceAt(trace, 'hook', (value) => [...(value as unknown[]), ...(value as unknown[])]),
        },
    ],
})
