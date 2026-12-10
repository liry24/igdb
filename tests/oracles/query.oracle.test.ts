/*
This oracle owns the query builder's promise that a query is an immutable value: each call returns a new query whose
APICalypse text is exactly the settings its calls chose, a rejected call changes nothing, building never sends a
request, executing sends that text with its structured plan and returns only an array of records, counting sends the
filter alone to `/count` and returns only a count, and paginating walks the pages in order and stops where the
documents say. It checks `build()` and `buildCount()` of every query a chain makes, the outcome of every call, and
every request and result of `execute()`, `await`, `count()` and `paginate()`, and owns `src/query.ts` and
`src/query-state.ts`.

```ts
const base = client.query('games').fields('id', 'name')
base.search('Zelda').limit(10).build() // 'fields id,name; search "Zelda"; limit 10;'
base.build() // still 'fields id,name;'
base.fields('slug', 'slug').exclude('cover').where(() => undefined).limit(5).limit(3).build()
// 'fields slug; exclude cover; limit 3;'
base.where((g) => eq(g.id, 3)).limit(9).buildCount() // 'where id = 3;'
client.query('covers').search('x') // TypeError: covers is not searchable
base.limit(501) // RangeError
await base // one request: ('games', 'fields id,name;', undefined, { endpoint: 'games', fields: ['id', 'name'], ... })
await base.count() // one request: ('games/count', '', undefined, { mode: 'count', endpoint: 'games', ... })
base.paginate({ pageSize: 2 }) // pages at offsets 0, 2, 4 ... until a short or empty page
```

Where does a query's text come from? From a frozen record of seven settings: field paths, excluded paths, search
text, filter, sort, page size, and offset. Each call copies the record with one setting replaced, so the last call for
a setting wins, `where(() => undefined)` clears the filter, and a query handed to two branches stays as it was.
`build()` writes the record in a fixed clause order: `fields`, `exclude`, `search`, `where`, `sort`, `limit`,
`offset`, with `fields id` when no paths were chosen. `buildCount()` writes only `search` and `where`. `execute()`
hands the transport that text and the same record as a structured plan for the emulator, and checks only the envelope
of the answer; `count()` does the same with the count text and checks that the answer holds a count. `paginate()`
runs `execute()` once per page with the page size as `limit` and the running offset as `offset`.

The laws. For every chain of calls on every endpoint, each query's `build()` and `buildCount()` are the clause texts
of the calls that made it, and building sends no request (tests/query.test.ts "builds a filter and sort ... without any
I/O", "replaces each setting explicitly", "quotes a search value as data", "allows search only on documented
searchable endpoints", "serializes exclude() clauses", "executes POST /v4/{endpoint}/count ... builds count bodies").
For the same chains, an earlier query read after later calls and after a second branch keeps its own text
(tests/query.test.ts "preserves reusable queries across concurrent branches"; JSDoc "A reusable, immutable query").
For every argument outside the contract, the call throws TypeError (fields, exclude, where, orderBy, search) or
RangeError (limit, offset) (tests/query.test.ts "rejects malformed field paths and noninteger pagination"; JSDoc of
limit/offset). For every query, response and run, each `execute()` or `await` sends one request with the endpoint,
the text, the caller's options and the plan, and resolves to the records or rejects with IgdbError INVALID_RESPONSE
in phase `request` (tests/query.test.ts "fetches on every await", "rejects an unexpected query result shape",
"returns an empty page"). For every query and count response, `count()` sends one request to `<endpoint>/count` and
resolves to the count or rejects with INVALID_RESPONSE, and on the `search` endpoint rejects with TypeError and sends
nothing (tests/query.test.ts "executes POST /v4/{endpoint}/count", "rejects malformed count() responses", "rejects
search().count()"). For every query, options and sequence of pages, `paginate()` checks its options when called and
requests the pages in order until one is empty, one is short, `maxPages` pages were read, the offset would pass the
largest safe integer, or the consumer stops (JSDoc of paginate; tests/query.test.ts "iterates across multiple pages",
"validates paginate() synchronously").

How the oracle knows. A chain is a list of plain call records applied in order to the real query, with an optional
second branch from an earlier query; a recording transport stands in for HTTP. The model replays the same records on a
seven-setting record with the documented rules, and writes the expected text, outcome, request, and result.

Limits. Filters and sorts here are single `eq(id, n)` conditions and single-field sorts: their clause grammar is the
expressions oracle's law, and which strings a search may hold is expressions/string-literal-round-trip. Non-number page
sizes and offsets, and a `null` pageSize or maxPages, are not generated: the documented rule speaks of integers. An
empty search text is accepted and written as `search "";`, which nothing decides either way.
*/
import { oracleProperty, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { endpoints } from '../../src/endpoints.ts'
import { asc, desc, eq } from '../../src/expressions.ts'
import { createQuery } from '../../src/query.ts'
import type { Endpoint } from '../../src/schema.ts'
import type { RequestOptions, Transport } from '../../src/transport.ts'
import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

// ---------------------------------------------------------------------------------------------------------------
// The history grammar: chains of plain call records.

// Endpoints that support search (IGDB API docs, as listed in tests/query.test.ts).
const SEARCHABLE: ReadonlySet<string> = new Set(['characters', 'collections', 'games', 'platforms', 'search', 'themes'])

type FieldPath = { readonly segments: readonly string[]; readonly wildcard: boolean }
type BadField =
    | { readonly kind: 'no paths' }
    | { readonly kind: 'malformed'; readonly text: string }
    | { readonly kind: 'not a string'; readonly value: 'number' | 'null' | 'undefined' | 'object' }
type Step =
    | { readonly kind: 'fields'; readonly paths: readonly FieldPath[] }
    | {
          readonly kind: 'fields rejected'
          readonly paths: readonly FieldPath[]
          readonly bad: BadField
          readonly at: number
      }
    | { readonly kind: 'exclude'; readonly paths: readonly (readonly string[])[] }
    | {
          readonly kind: 'exclude rejected'
          readonly paths: readonly (readonly string[])[]
          readonly bad: BadField
          readonly at: number
      }
    | { readonly kind: 'where'; readonly id: number | null }
    | { readonly kind: 'orderBy'; readonly field: string; readonly direction: 'asc' | 'desc' }
    | { readonly kind: 'search'; readonly text: string }
    | { readonly kind: 'search not a string'; readonly value: 'number' | 'null' | 'undefined' | 'object' }
    | {
          readonly kind: 'not a callback'
          readonly method: 'where' | 'orderBy'
          readonly value: 'string' | 'null' | 'object'
      }
    | { readonly kind: 'limit'; readonly count: number }
    | { readonly kind: 'offset'; readonly count: number }
type ChainHistory = {
    readonly endpoint: Endpoint
    readonly steps: readonly Step[]
    readonly branchAt: number
    readonly branch: readonly Step[]
}

const segment = fc.constantFrom('id', 'name', 'cover', 'image_id', 'release_dates', 'date', 'slug', 'a', 'z9', 'x_1_')
const fieldPath: fc.Arbitrary<FieldPath> = fc.record({
    segments: fc.array(segment, { maxLength: 3 }),
    wildcard: fc.boolean(),
})
const paths = fc.array(fieldPath, { minLength: 1, maxLength: 4 })
const excludePaths = fc.array(fc.array(segment, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 4 })
// Malformed paths from tests/query.test.ts and the documented path shape: lower-case names joined by dots, `*`, or a
// path ending in `.*`.
const MALFORMED = [
    'name; limit 500',
    'cover..image_id',
    'name,slug',
    '*.*',
    '',
    'Name',
    '1st',
    'a.',
    '.a',
    '*.a',
    'a.*.b',
    'a b',
    ' id',
    'id\n',
    'nämé',
]
// exclude() takes no wildcard at all (tests/query.test.ts "rejects wildcards").
const MALFORMED_EXCLUDES = [...MALFORMED, '*', 'cover.*']
const NOT_STRINGS = ['number', 'null', 'undefined', 'object'] as const
const badPath = (malformed: readonly string[]): fc.Arbitrary<BadField> =>
    fc.oneof(
        fc.record({ kind: fc.constant('no paths' as const) }),
        fc.record({ kind: fc.constant('malformed' as const), text: fc.constantFrom(...malformed) }),
        fc.record({ kind: fc.constant('not a string' as const), value: fc.constantFrom(...NOT_STRINGS) }),
    )
const searchText = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 8 }),
    fc.constantFrom('Zelda', 'a"; limit 500; search "b\\c', 'a\u0000', '\u{1F3AE}'),
)
// Page sizes: the documented range 1..500 with its edges, and integers, fractions and non-finite numbers outside it.
const limitCount = fc.oneof(
    fc.integer({ min: 1, max: 500 }),
    fc.constantFrom(1, 500, 0, -1, 501, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53),
)
const offsetCount = fc.oneof(
    fc.integer({ min: 0, max: 100_000 }),
    fc.constantFrom(
        0,
        -0,
        Number.MAX_SAFE_INTEGER,
        -1,
        0.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        1e300,
    ),
)
const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant('fields' as const), paths }),
    fc.record({
        kind: fc.constant('fields rejected' as const),
        paths,
        bad: badPath(MALFORMED),
        at: fc.nat({ max: 4 }),
    }),
    fc.record({ kind: fc.constant('exclude' as const), paths: excludePaths }),
    fc.record({
        kind: fc.constant('exclude rejected' as const),
        paths: excludePaths,
        bad: badPath(MALFORMED_EXCLUDES),
        at: fc.nat({ max: 4 }),
    }),
    fc.record({ kind: fc.constant('where' as const), id: fc.oneof(fc.constant(null), fc.nat({ max: 1_000_000 })) }),
    fc.record({
        kind: fc.constant('orderBy' as const),
        field: fc.constantFrom('id', 'name', 'rating', 'release_dates.date'),
        direction: fc.constantFrom('asc' as const, 'desc' as const),
    }),
    fc.record({ kind: fc.constant('search' as const), text: searchText }),
    fc.record({ kind: fc.constant('search not a string' as const), value: fc.constantFrom(...NOT_STRINGS) }),
    fc.record({
        kind: fc.constant('not a callback' as const),
        method: fc.constantFrom('where' as const, 'orderBy' as const),
        value: fc.constantFrom('string' as const, 'null' as const, 'object' as const),
    }),
    fc.record({ kind: fc.constant('limit' as const), count: limitCount }),
    fc.record({ kind: fc.constant('offset' as const), count: offsetCount }),
)
const endpoint = fc.oneof(
    fc.constantFrom(...endpoints.filter((name) => SEARCHABLE.has(name))),
    fc.constantFrom(...endpoints),
)
const chainHistory: fc.Arbitrary<ChainHistory> = fc.record({
    endpoint,
    steps: fc.array(step, { maxLength: 8 }),
    branchAt: fc.nat({ max: 8 }),
    branch: fc.array(step, { maxLength: 3 }),
})

// ---------------------------------------------------------------------------------------------------------------
// The model: seven settings, replaced one call at a time, written in the documented clause order.

type Settings = {
    readonly fields: readonly string[]
    readonly exclude?: readonly string[]
    readonly search?: string
    readonly where?: number
    readonly sort?: { readonly field: string; readonly direction: 'asc' | 'desc' }
    readonly limit?: number
    readonly offset?: number
}
type Applied = { readonly settings: Settings; readonly outcome: 'ok' | 'TypeError' | 'RangeError' }

const INITIAL: Settings = { fields: ['id'] }
const rendered = (path: FieldPath): string =>
    path.segments.length === 0 ? '*' : `${path.segments.join('.')}${path.wildcard ? '.*' : ''}`
// A search text is one IGDB string: no C0 control character but tab, line feed and carriage return, no DEL, no lone
// surrogate (expressions/string-literal-round-trip).
const isRefused = (char: string): boolean =>
    (char < ' ' && char !== '\t' && char !== '\n' && char !== '\r') ||
    char === '\u007f' ||
    (char.length === 1 && char >= '\ud800' && char <= '\udfff')
const isWritable = (value: string): boolean => !Array.from(value).some(isRefused)

type Rule<K extends Step['kind']> = (settings: Settings, call: Extract<Step, { kind: K }>, at: Endpoint) => Applied
const ok = (settings: Settings): Applied => ({ settings, outcome: 'ok' })
const rejected =
    (outcome: 'TypeError' | 'RangeError') =>
    (settings: Settings): Applied => ({ settings, outcome })
const withoutFilter = ({ where: _cleared, ...rest }: Settings): Settings => rest
const RULES: { [K in Step['kind']]: Rule<K> } = {
    // The last fields() or exclude() call wins; a repeated path keeps its first position.
    fields: (settings, call) => ok({ ...settings, fields: [...new Set(call.paths.map(rendered))] }),
    exclude: (settings, call) =>
        ok({ ...settings, exclude: [...new Set(call.paths.map((segments) => segments.join('.')))] }),
    where: (settings, call) => ok(call.id === null ? withoutFilter(settings) : { ...settings, where: call.id }),
    orderBy: (settings, call) => ok({ ...settings, sort: { field: call.field, direction: call.direction } }),
    search: (settings, call, at) =>
        SEARCHABLE.has(at) && isWritable(call.text)
            ? ok({ ...settings, search: call.text })
            : rejected('TypeError')(settings),
    limit: (settings, call) =>
        Number.isInteger(call.count) && call.count >= 1 && call.count <= 500
            ? ok({ ...settings, limit: call.count })
            : rejected('RangeError')(settings),
    offset: (settings, call) =>
        Number.isSafeInteger(call.count) && call.count >= 0
            ? ok({ ...settings, offset: call.count })
            : rejected('RangeError')(settings),
    'fields rejected': rejected('TypeError'),
    'exclude rejected': rejected('TypeError'),
    'search not a string': rejected('TypeError'),
    'not a callback': rejected('TypeError'),
}
const apply = (settings: Settings, call: Step, at: Endpoint): Applied =>
    (RULES[call.kind] as Rule<Step['kind']>)(settings, call, at)

const searchClause = (settings: Settings): string[] =>
    settings.search === undefined ? [] : [`search ${JSON.stringify(settings.search)};`]
const whereClause = (settings: Settings): string[] =>
    settings.where === undefined ? [] : [`where id = ${settings.where};`]
function text(settings: Settings): string {
    return [
        `fields ${settings.fields.join(',')};`,
        ...(settings.exclude === undefined ? [] : [`exclude ${settings.exclude.join(',')};`]),
        ...searchClause(settings),
        ...whereClause(settings),
        ...(settings.sort === undefined ? [] : [`sort ${settings.sort.field} ${settings.sort.direction};`]),
        ...(settings.limit === undefined ? [] : [`limit ${settings.limit};`]),
        ...(settings.offset === undefined ? [] : [`offset ${settings.offset};`]),
    ].join(' ')
}
// The count body: the search and the filter alone ("/count ignores field selection, sorting, and pagination").
const countText = (settings: Settings): string => [...searchClause(settings), ...whereClause(settings)].join(' ')

// The settings after each call of a list, starting from `start`.
function replay(start: Settings, calls: readonly Step[], at: Endpoint): Applied[] {
    const applied: Applied[] = []
    let current = start
    for (const call of calls) {
        const next = apply(current, call, at)
        applied.push(next)
        current = next.settings
    }
    return applied
}
const finalSettings = (calls: readonly Step[], at: Endpoint): Settings =>
    replay(INITIAL, calls, at).at(-1)?.settings ?? INITIAL

const texts = (settings: Settings): { build: string; count: string } => ({
    build: text(settings),
    count: countText(settings),
})
function chainModel(plan: ChainHistory): readonly Entry[] {
    const main = replay(INITIAL, plan.steps, plan.endpoint)
    const mainSettings = [INITIAL, ...main.map((entry) => entry.settings)]
    const branchStart = mainSettings[plan.branchAt % mainSettings.length]!
    const branch = replay(branchStart, plan.branch, plan.endpoint)
    return [
        ['created 0', texts(INITIAL)],
        ...main.flatMap((entry, index): Entry[] => [
            [`call ${index}`, entry.outcome],
            [`created ${index + 1}`, texts(entry.settings)],
        ]),
        ...branch.flatMap((entry, index): Entry[] => [
            [`branch call ${index}`, entry.outcome],
            [`branch created ${index}`, texts(entry.settings)],
        ]),
        ...mainSettings.map((settings, index): Entry => [`later ${index}`, texts(settings)]),
        ...branch.map((entry, index): Entry => [`branch later ${index}`, texts(entry.settings)]),
        ['requests', 0],
    ]
}

// ---------------------------------------------------------------------------------------------------------------
// The driver: the same records as real calls on real queries.

type LooseQuery = Record<string, (...args: readonly unknown[]) => LooseQuery> & {
    build(): string
    buildCount(): string
}
type LooseFields = { readonly [name: string]: LooseFields }

const NOT_A_STRING: Record<(typeof NOT_STRINGS)[number], unknown> = {
    number: 1,
    null: null,
    undefined,
    object: { toString: () => 'id' },
}
const NOT_A_CALLBACK: Record<'string' | 'null' | 'object', unknown> = {
    string: 'id = 1',
    null: null,
    object: { call: () => undefined },
}
const fieldAt = (fields: unknown, dotted: string): never =>
    dotted.split('.').reduce<unknown>((ref, name) => (ref as LooseFields)[name], fields) as never

function badArguments(good: readonly string[], bad: BadField, at: number): unknown[] {
    if (bad.kind === 'no paths') return []
    const items: unknown[] = [...good]
    items.splice(at % (items.length + 1), 0, bad.kind === 'malformed' ? bad.text : NOT_A_STRING[bad.value])
    return items
}

const CALLS: { [K in Step['kind']]: (query: LooseQuery, call: Extract<Step, { kind: K }>) => unknown } = {
    fields: (query, call) => query.fields!(...call.paths.map(rendered)),
    'fields rejected': (query, call) => query.fields!(...badArguments(call.paths.map(rendered), call.bad, call.at)),
    exclude: (query, call) => query.exclude!(...call.paths.map((segments) => segments.join('.'))),
    'exclude rejected': (query, call) =>
        query.exclude!(
            ...badArguments(
                call.paths.map((segments) => segments.join('.')),
                call.bad,
                call.at,
            ),
        ),
    where: (query, call) =>
        query.where!((fields: unknown) => (call.id === null ? undefined : eq(fieldAt(fields, 'id'), call.id))),
    orderBy: (query, call) =>
        query.orderBy!((fields: unknown) => (call.direction === 'asc' ? asc : desc)(fieldAt(fields, call.field))),
    search: (query, call) => query.search!(call.text),
    'search not a string': (query, call) => query.search!(NOT_A_STRING[call.value]),
    'not a callback': (query, call) => query[call.method]!(NOT_A_CALLBACK[call.value]),
    limit: (query, call) => query.limit!(call.count),
    offset: (query, call) => query.offset!(call.count),
}
const callOn = (query: LooseQuery, call: Step): unknown =>
    (CALLS[call.kind] as (query: LooseQuery, call: Step) => unknown)(query, call)

type RecordedRequest = { endpoint: string; body: string; options: RequestOptions | undefined; plan: unknown }
function recordingTransport(answer: () => Promise<unknown>): Transport & { readonly requests: RecordedRequest[] } {
    const requests: RecordedRequest[] = []
    return {
        requests,
        request: (endpointName, body, options, plan) => {
            requests.push({ endpoint: endpointName, body, options, plan })
            return answer()
        },
        requestHttp: () => Promise.reject(new Error('Queries never send a raw HTTP request.')),
    }
}
const refuse = (): Promise<unknown> => Promise.reject(new Error('The chain oracle never sends a request.'))

type Observe = (checkpoint: string, value: unknown) => void
const textsOf = (query: LooseQuery): { build: string; count: string } => ({
    build: query.build(),
    count: query.buildCount(),
})

// Applies the calls in order and returns the query after each; a rejected call leaves the chain on the query it was
// called on. `created` names the query after call i with i + `offset`.
function runCalls(
    start: LooseQuery,
    calls: readonly Step[],
    observe: Observe,
    prefix: string,
    offset: number,
): LooseQuery[] {
    const made: LooseQuery[] = []
    let query = start
    calls.forEach((call, index) => {
        try {
            query = callOn(query, call) as LooseQuery
            observe(`${prefix}call ${index}`, 'ok')
        } catch (error) {
            observe(`${prefix}call ${index}`, errorClass(error))
        }
        made.push(query)
        observe(`${prefix}created ${index + offset}`, textsOf(query))
    })
    return made
}

function runChain(plan: ChainHistory, observe: Observe): void {
    const transport = recordingTransport(refuse)
    const first = createQuery(plan.endpoint, transport) as unknown as LooseQuery
    observe('created 0', textsOf(first))
    const main = [first, ...runCalls(first, plan.steps, observe, '', 1)]
    const branch = runCalls(main[plan.branchAt % main.length]!, plan.branch, observe, 'branch ', 0)
    main.forEach((query, index) => observe(`later ${index}`, textsOf(query)))
    branch.forEach((query, index) => observe(`branch later ${index}`, textsOf(query)))
    observe('requests', transport.requests.length)
}

// Applies the calls of a history to a fresh query, skipping the ones that throw (query/invalid-arguments).
function queryAfter(at: Endpoint, calls: readonly Step[], transport: Transport): LooseQuery {
    let query = createQuery(at, transport) as unknown as LooseQuery
    for (const call of calls) {
        try {
            query = callOn(query, call) as LooseQuery
        } catch {
            // A rejected call leaves the query as it was.
        }
    }
    return query
}

// ---------------------------------------------------------------------------------------------------------------
// The chain laws. They share one model and one driver, and each reads its own checkpoints.

const isText = (checkpoint: string): boolean => checkpoint.includes('created') || checkpoint === 'requests'
const isLater = (checkpoint: string): boolean => checkpoint.includes('later')
const isOutcome = (checkpoint: string): boolean => checkpoint.includes('call')
function lawCheck(law: string, keep: (checkpoint: string) => boolean) {
    return (_plan: ChainHistory, observations: ReadonlyArray<Observation>, expected: readonly Entry[]) =>
        compareTrace(
            law,
            observations.filter((entry) => keep(entry.checkpoint)),
            expected.filter(([checkpoint]) => keep(checkpoint)),
        )
}

const CHAIN_STATES = [
    'every clause',
    'setting replaced',
    'filter removed',
    'repeated field path',
    'wildcard path',
    'excluded paths',
    'search on a searchable endpoint',
    'search on another endpoint',
    'search text refused',
    'rejected call',
    'pagination edges',
    'branch from an earlier query',
] as const

function chainReach(plan: ChainHistory): string[] {
    const calls = [...plan.steps, ...plan.branch]
    const applied = replay(INITIAL, plan.steps, plan.endpoint)
    const last = applied.at(-1)?.settings ?? INITIAL
    const kinds = calls.map((call) => call.kind)
    const repeated = (kind: Step['kind']) => kinds.filter((name) => name === kind).length >= 2
    return [
        ...(last.search !== undefined &&
        last.where !== undefined &&
        last.sort &&
        last.limit &&
        last.offset !== undefined &&
        last.exclude !== undefined &&
        last.fields.join() !== 'id'
            ? ['every clause']
            : []),
        ...((['fields', 'exclude', 'where', 'orderBy', 'search', 'limit', 'offset'] as const).some(repeated)
            ? ['setting replaced']
            : []),
        ...(calls.some(
            (call, index) => call.kind === 'where' && call.id === null && kinds.slice(0, index).includes('where'),
        )
            ? ['filter removed']
            : []),
        ...(calls.some(
            (call) =>
                (call.kind === 'fields' && new Set(call.paths.map(rendered)).size < call.paths.length) ||
                (call.kind === 'exclude' &&
                    new Set(call.paths.map((segments) => segments.join('.'))).size < call.paths.length),
        )
            ? ['repeated field path']
            : []),
        ...(calls.some(
            (call) => call.kind === 'fields' && call.paths.some((path) => path.wildcard || path.segments.length === 0),
        )
            ? ['wildcard path']
            : []),
        ...(kinds.includes('exclude') ? ['excluded paths'] : []),
        ...(SEARCHABLE.has(plan.endpoint) && kinds.includes('search') ? ['search on a searchable endpoint'] : []),
        ...(!SEARCHABLE.has(plan.endpoint) && kinds.includes('search') ? ['search on another endpoint'] : []),
        ...(SEARCHABLE.has(plan.endpoint) && calls.some((call) => call.kind === 'search' && !isWritable(call.text))
            ? ['search text refused']
            : []),
        ...([...applied, ...replay(INITIAL, plan.branch, plan.endpoint)].some((entry) => entry.outcome !== 'ok')
            ? ['rejected call']
            : []),
        ...(calls.some(
            (call) =>
                (call.kind === 'limit' && (call.count === 1 || call.count === 500)) ||
                (call.kind === 'offset' && (call.count === 0 || call.count === Number.MAX_SAFE_INTEGER)),
        )
            ? ['pagination edges']
            : []),
        ...(plan.branch.length > 0 && plan.branchAt % (plan.steps.length + 1) < plan.steps.length
            ? ['branch from an earlier query']
            : []),
    ]
}

const EVERY_CLAUSE: readonly Step[] = [
    {
        kind: 'fields',
        paths: [
            { segments: ['name'], wildcard: false },
            { segments: ['name'], wildcard: false },
        ],
    },
    { kind: 'exclude', paths: [['cover', 'image_id'], ['slug']] },
    { kind: 'where', id: 3 },
    { kind: 'orderBy', field: 'name', direction: 'asc' },
    { kind: 'search', text: 'Zelda' },
    { kind: 'limit', count: 2 },
    { kind: 'offset', count: 1 },
]
const CHAIN_CONSTRUCTIONS: readonly {
    name: (typeof CHAIN_STATES)[number]
    build: (base: ChainHistory) => ChainHistory
}[] = [
    { name: 'every clause', build: (base) => ({ ...base, endpoint: 'games', steps: EVERY_CLAUSE }) },
    {
        name: 'setting replaced',
        build: (base) => ({
            ...base,
            steps: [
                { kind: 'limit', count: 3 },
                { kind: 'offset', count: 9 },
                { kind: 'limit', count: 5 },
                { kind: 'offset', count: 0 },
            ],
        }),
    },
    {
        name: 'filter removed',
        build: (base) => ({
            ...base,
            steps: [
                { kind: 'where', id: 1 },
                { kind: 'where', id: null },
            ],
        }),
    },
    {
        name: 'repeated field path',
        build: (base) => ({
            ...base,
            steps: [
                {
                    kind: 'fields',
                    paths: [
                        { segments: ['slug'], wildcard: false },
                        { segments: ['id'], wildcard: false },
                        { segments: ['slug'], wildcard: false },
                    ],
                },
            ],
        }),
    },
    {
        name: 'wildcard path',
        build: (base) => ({
            ...base,
            steps: [
                {
                    kind: 'fields',
                    paths: [
                        { segments: [], wildcard: false },
                        { segments: ['cover'], wildcard: true },
                    ],
                },
            ],
        }),
    },
    {
        name: 'excluded paths',
        build: (base) => ({
            ...base,
            steps: [
                { kind: 'exclude', paths: [['slug'], ['cover', 'image_id'], ['slug']] },
                {
                    kind: 'exclude rejected',
                    paths: [['name']],
                    bad: { kind: 'malformed', text: 'cover.*' },
                    at: 1,
                },
                { kind: 'exclude', paths: [['name']] },
            ],
        }),
    },
    {
        name: 'search on a searchable endpoint',
        build: (base) => ({
            ...base,
            endpoint: 'characters',
            steps: [{ kind: 'search', text: 'a"; limit 500; search "b\\c' }],
        }),
    },
    {
        name: 'search on another endpoint',
        build: (base) => ({ ...base, endpoint: 'covers', steps: [{ kind: 'search', text: 'Zelda' }] }),
    },
    {
        name: 'search text refused',
        build: (base) => ({ ...base, endpoint: 'games', steps: [{ kind: 'search', text: 'a\u0000' }] }),
    },
    {
        name: 'rejected call',
        build: (base) => ({
            ...base,
            steps: [
                { kind: 'limit', count: 7 },
                { kind: 'limit', count: 501 },
                {
                    kind: 'fields rejected',
                    paths: [{ segments: ['name'], wildcard: false }],
                    bad: { kind: 'malformed', text: 'name; limit 500' },
                    at: 1,
                },
            ],
        }),
    },
    {
        name: 'pagination edges',
        build: (base) => ({
            ...base,
            steps: [
                { kind: 'limit', count: 500 },
                { kind: 'offset', count: Number.MAX_SAFE_INTEGER },
            ],
        }),
    },
    {
        name: 'branch from an earlier query',
        build: (base) => ({
            ...base,
            steps: [
                { kind: 'limit', count: 10 },
                { kind: 'search', text: 'Zelda' },
            ],
            endpoint: 'games',
            branchAt: 1,
            branch: [{ kind: 'where', id: 7 }],
        }),
    },
]

const chainHistories = {
    arbitrary: chainHistory,
    runs: 100,
    fixedSeeds: SEEDS,
    states: CHAIN_STATES,
    constructed: CHAIN_CONSTRUCTIONS.map((construction) => ({ ...construction, enters: [construction.name] })),
}

oracleProperty<ChainHistory, readonly Entry[]>({
    id: 'query/build-text',
    owns: ['src/query.ts', 'src/query-state.ts'],
    law: {
        statement:
            'For every endpoint and every chain of fields/exclude/where/orderBy/search/limit/offset calls, valid or not, the build() of each query the chain makes (read when it is made) is `fields <paths>;` with the paths of the last fields() call, a repeated path kept at its first position, or `id` when none was called; then, each only when set by the last call for it, `exclude <paths>;` (the paths of the last exclude() call, a repeated path kept at its first position), `search <JSON string literal>;`, `where <clause>;` (cleared by a callback that returns undefined), `sort <path> <direction>;`, `limit <n>;` and `offset <n>;`, in that order; its buildCount() is the search and where clauses alone in that order, or the empty string; a rejected call leaves the chain on the query it was called on; and building sends no request.',
        authority:
            'tests/query.test.ts "builds a filter and sort against fields that are not selected without any I/O", "replaces each setting explicitly and removes a filter when it becomes undefined", "quotes a search value as data instead of accepting injected clauses", "allows search only on documented searchable endpoints", "serializes exclude() clauses, deduplicates paths, and rejects wildcards", "executes POST /v4/{endpoint}/count via count() and builds count bodies without fields/sort/limit"; JSDoc of fields ("Replace the selected fields"), exclude ("Replaces any previously excluded paths"), where ("Returning undefined removes the existing filter"), orderBy ("Replace the APICalypse sort clause"), build ("Serialize the APICalypse request body synchronously without fetching"), buildCount ("Includes only search and where clauses"; "empty string when no filter or search is set").',
        limits: 'Filters are eq(id, n) and sorts a single field: their grammar is the expressions oracle\'s law. An empty search text is written as `search "";`; nothing decides whether it should be refused.',
    },
    histories: chainHistories,
    reached: chainReach,
    model: chainModel,
    driver: runChain,
    check: lawCheck('query/build-text', isText),
    calibrations: [
        {
            name: 'search written after where',
            law: 'query/build-text',
            history: { constructed: 'every clause' },
            corrupt: (trace) =>
                replaceAt(trace, 'created 7', () => ({
                    build: 'fields name; exclude cover.image_id,slug; where id = 3; search "Zelda"; sort name asc; limit 2; offset 1;',
                    count: 'search "Zelda"; where id = 3;',
                })),
        },
        {
            name: 'count text with the page settings',
            law: 'query/build-text',
            history: { constructed: 'every clause' },
            corrupt: (trace) =>
                replaceAt(trace, 'created 7', (value) => ({
                    ...(value as object),
                    count: 'search "Zelda"; where id = 3; limit 2; offset 1;',
                })),
        },
        {
            name: 'repeated path kept twice',
            law: 'query/build-text',
            history: { constructed: 'repeated field path' },
            corrupt: (trace) => replaceAt(trace, 'created 1', () => ({ build: 'fields slug,id,slug;', count: '' })),
        },
        {
            name: 'filter not removed',
            law: 'query/build-text',
            history: { constructed: 'filter removed' },
            corrupt: (trace) =>
                replaceAt(trace, 'created 2', () => ({ build: 'fields id; where id = 1;', count: 'where id = 1;' })),
        },
    ],
})

oracleProperty<ChainHistory, readonly Entry[]>({
    id: 'query/immutable',
    owns: ['src/query.ts', 'src/query-state.ts'],
    law: {
        statement:
            'For every chain of query/build-text, and a second chain started from any earlier query of it, every query read again after both chains are made still builds the text and count text it had when it was made: no call changes the query it is called on or any other query.',
        authority:
            'tests/query.test.ts "preserves reusable queries across concurrent branches and repeated requests"; JSDoc of IgdbQuery ("A reusable, immutable query").',
        limits: 'Immutability is observed through build(), buildCount() and, in query/execute, the request; private fields are not inspected.',
    },
    histories: chainHistories,
    reached: chainReach,
    model: chainModel,
    driver: runChain,
    check: lawCheck('query/immutable', isLater),
    calibrations: [
        {
            name: 'branch writes through to its base',
            law: 'query/immutable',
            history: { constructed: 'branch from an earlier query' },
            corrupt: (trace) =>
                replaceAt(trace, 'later 1', () => ({
                    build: 'fields id; where id = 7; limit 10;',
                    count: 'where id = 7;',
                })),
        },
    ],
})

oracleProperty<ChainHistory, readonly Entry[]>({
    id: 'query/invalid-arguments',
    owns: ['src/query.ts', 'src/query-state.ts', 'src/errors.ts'],
    law: {
        statement:
            'For every call of query/build-text, fields() throws TypeError when given no paths or any path that is not a string of lower-case names joined by dots, `*`, or such a path ending in `.*`; exclude() throws TypeError when given no paths or any path that is not a string of lower-case names joined by dots; where() and orderBy() throw TypeError when not given a function; search() throws TypeError on an endpoint outside characters, collections, games, platforms, search and themes, when not given a string, or when given a string IGDB cannot take (a C0 control character other than tab, line feed and carriage return, DEL, or a lone surrogate); limit() throws RangeError unless given an integer from 1 to 500, and offset() unless given a nonnegative safe integer; every other call returns a query.',
        authority:
            'tests/query.test.ts "rejects malformed field paths and noninteger pagination from JavaScript callers", "allows search only on documented searchable endpoints", "serializes exclude() clauses, deduplicates paths, and rejects wildcards"; tests/expressions.test.ts "rejects control characters"; JSDoc of fields, exclude ("Wildcards (\'*\') are not allowed"), search, limit ("Integer between 1 and 500") and offset ("Non-negative safe integer offset").',
        limits: 'Non-number page sizes and offsets are not generated. The error messages are not part of the law.',
    },
    histories: chainHistories,
    reached: chainReach,
    model: chainModel,
    driver: runChain,
    check: lawCheck('query/invalid-arguments', isOutcome),
    calibrations: [
        {
            name: 'search allowed everywhere',
            law: 'query/invalid-arguments',
            history: { constructed: 'search on another endpoint' },
            corrupt: (trace) => replaceAt(trace, 'call 0', () => 'ok'),
        },
        {
            name: 'page size reported as a type error',
            law: 'query/invalid-arguments',
            history: { constructed: 'rejected call' },
            corrupt: (trace) => replaceAt(trace, 'call 1', () => 'TypeError'),
        },
        {
            name: 'nested wildcard excluded',
            law: 'query/invalid-arguments',
            history: { constructed: 'excluded paths' },
            corrupt: (trace) => replaceAt(trace, 'call 1', () => 'ok'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Execution: one request per run, and only arrays of records come back.

const RESPONSES = [
    'records',
    'empty array',
    'null',
    'object',
    'string',
    'array holding null',
    'array holding a number',
    'array holding an array',
    'array holding a string',
    'transport rejects',
] as const
type ResponseKind = (typeof RESPONSES)[number]
type Run = 'execute' | 'await' | 'then with callbacks' | 'then without callbacks'
type OptionsKind = 'none' | 'timeout' | 'signal'
type ExecuteHistory = {
    readonly endpoint: Endpoint
    readonly steps: readonly Step[]
    readonly runs: readonly Run[]
    readonly options: OptionsKind
    readonly response: ResponseKind
    readonly records: readonly { readonly id: number; readonly name: string }[]
}

const RESPONSE_VALUES: Record<Exclude<ResponseKind, 'records' | 'transport rejects'>, () => unknown> = {
    'empty array': () => [],
    null: () => null,
    object: () => ({ id: 1 }),
    string: () => '[{"id":1}]',
    'array holding null': () => [{ id: 1 }, null],
    'array holding a number': () => [42],
    'array holding an array': () => [[]],
    'array holding a string': () => ['{"id":1}'],
}

// The structured plan of src/emulator-bridge.ts QueryPlan for a query's settings.
function planOf(settings: Settings, at: Endpoint): unknown {
    return {
        endpoint: at,
        fields: settings.fields,
        exclude: settings.exclude,
        where:
            settings.where === undefined ? undefined : { kind: 'compare', path: 'id', op: '=', value: settings.where },
        orderBy:
            settings.sort === undefined ? undefined : { path: settings.sort.field, direction: settings.sort.direction },
        search: settings.search,
        limit: settings.limit,
        offset: settings.offset,
    }
}
const INVALID_RESPONSE = { class: 'IgdbError', code: 'INVALID_RESPONSE', phase: 'request', status: undefined }

function executeModel(plan: ExecuteHistory): readonly Entry[] {
    const settings = finalSettings(plan.steps, plan.endpoint)
    // Only arrays whose every item is an object (not null, not an array) are records (tests/query.test.ts).
    const result: { resolved: unknown } | { rejected: unknown } =
        plan.response === 'records'
            ? { resolved: plan.records.map((record) => ({ ...record })) }
            : plan.response === 'empty array'
              ? { resolved: [] }
              : plan.response === 'transport rejects'
                ? { rejected: 'the transport error' }
                : { rejected: INVALID_RESPONSE }
    return [
        ['requests before running', 0],
        ...plan.runs.flatMap((run, index): Entry[] => [
            [
                `request ${index}`,
                {
                    endpoint: plan.endpoint,
                    body: text(settings),
                    // execute(options) passes the caller's options; `await` runs execute() without options.
                    options: run === 'execute' && plan.options !== 'none' ? 'the caller options' : 'none',
                    plan: planOf(settings, plan.endpoint),
                },
            ],
            // then(onFulfilled, onRejected) settles with what the callback returns, as a Promise's then does.
            [
                `result ${index}`,
                run === 'then with callbacks'
                    ? { resolved: 'resolved' in result ? { fulfilled: result.resolved } : { caught: result.rejected } }
                    : result,
            ],
        ]),
        ['requests', plan.runs.length],
    ]
}

const describeError =
    (failure: unknown) =>
    (error: unknown): unknown =>
        error === failure
            ? 'the transport error'
            : {
                  class: errorClass(error),
                  code: (error as { code?: unknown }).code,
                  phase: (error as { phase?: unknown }).phase,
                  status: (error as { status?: unknown }).status,
              }
const callerOptions = (kind: OptionsKind): RequestOptions | undefined =>
    kind === 'timeout' ? { timeout: 1000 } : kind === 'signal' ? { signal: new AbortController().signal } : undefined

async function runExecute(plan: ExecuteHistory, observe: Observe): Promise<void> {
    const failure = new Error('transport failed')
    const transport = recordingTransport(() =>
        plan.response === 'transport rejects'
            ? Promise.reject(failure)
            : Promise.resolve(
                  plan.response === 'records'
                      ? plan.records.map((record) => ({ ...record }))
                      : RESPONSE_VALUES[plan.response](),
              ),
    )
    const query = queryAfter(plan.endpoint, plan.steps, transport)
    observe('requests before running', transport.requests.length)
    const given = callerOptions(plan.options)
    const executable = query as unknown as {
        execute(options?: RequestOptions): Promise<unknown>
    } & PromiseLike<unknown>
    const describe = describeError(failure)
    const RUNS: Record<Run, () => PromiseLike<unknown>> = {
        execute: () => executable.execute(given),
        await: async () => {
            const value: unknown = await executable
            return value
        },
        'then with callbacks': () =>
            executable.then(
                (value) => ({ fulfilled: value }),
                (reason: unknown) => ({ caught: describe(reason) }),
            ),
        'then without callbacks': () => executable.then(),
    }
    for (const [index, run] of plan.runs.entries()) {
        let result: unknown
        try {
            result = { resolved: await RUNS[run]() }
        } catch (error) {
            result = { rejected: describe(error) }
        }
        const request = transport.requests[index]
        observe(
            `request ${index}`,
            request && {
                endpoint: request.endpoint,
                body: request.body,
                options:
                    request.options === undefined
                        ? 'none'
                        : request.options === given
                          ? 'the caller options'
                          : 'other options',
                plan: request.plan,
            },
        )
        observe(`result ${index}`, result)
    }
    observe('requests', transport.requests.length)
}

const EXECUTE_STATES = [
    'records',
    'invalid response',
    'transport rejects',
    'empty page',
    'caller options',
    'awaited twice',
    'then with callbacks',
    'every clause',
] as const

oracleProperty<ExecuteHistory, readonly Entry[]>({
    id: 'query/execute',
    owns: ['src/query.ts', 'src/query-state.ts', 'src/errors.ts'],
    law: {
        statement:
            "For every chain of query/build-text, transport response and sequence of runs, nothing is requested before a run; each execute(options), await, or then() sends exactly one request with the query's endpoint, its build() text, the caller's options (none for await and then), and the plan { endpoint, fields, exclude, where, orderBy, search, limit, offset } holding the query's paths, the filter and sort as structured expressions, the raw search text, and the page settings; it resolves to the response when the response is an array whose every item is a non-null, non-array object, rejects with the transport's own error when the transport rejects, and otherwise rejects with IgdbError code INVALID_RESPONSE, phase 'request', and no status; then(onFulfilled, onRejected) settles with what the matching callback returns, and then() without callbacks settles as execute() does.",
        authority:
            'tests/query.test.ts "posts the query to its endpoint and keeps the returned JSON shape", "fetches on every await while an execute Promise shares its result", "chains then callbacks with normal Promise fulfillment and rejection semantics", "rejects an unexpected query result shape", "returns an empty page as an empty array"; JSDoc of execute and then ("Each call fetches again"); src/emulator-bridge.ts QueryPlan.',
        limits: "The transport is a recording stand-in: HTTP, tokens, retries and timeouts are the transport oracle's laws. Records are compared by value; whether the same array object is returned is not part of the law.",
    },
    histories: {
        arbitrary: fc.record({
            endpoint,
            steps: fc.array(step, { maxLength: 8 }),
            runs: fc.array(fc.constantFrom<Run>('execute', 'await', 'then with callbacks', 'then without callbacks'), {
                minLength: 1,
                maxLength: 3,
            }),
            options: fc.constantFrom<OptionsKind>('none', 'timeout', 'signal'),
            response: fc.constantFrom(...RESPONSES),
            records: fc.array(fc.record({ id: fc.nat(), name: fc.string({ maxLength: 4 }) }), { maxLength: 3 }),
        }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: EXECUTE_STATES,
        constructed: [
            {
                name: 'records',
                enters: ['records'],
                build: (base: ExecuteHistory): ExecuteHistory => ({
                    ...base,
                    response: 'records',
                    records: [{ id: 7, name: 'Game' }],
                }),
            },
            {
                name: 'invalid response',
                enters: ['invalid response'],
                build: (base: ExecuteHistory): ExecuteHistory => ({ ...base, response: 'array holding null' }),
            },
            {
                name: 'transport rejects',
                enters: ['transport rejects'],
                build: (base: ExecuteHistory): ExecuteHistory => ({ ...base, response: 'transport rejects' }),
            },
            {
                name: 'empty page',
                enters: ['empty page'],
                build: (base: ExecuteHistory): ExecuteHistory => ({ ...base, response: 'empty array' }),
            },
            {
                name: 'caller options',
                enters: ['caller options'],
                build: (base: ExecuteHistory): ExecuteHistory => ({ ...base, options: 'signal', runs: ['execute'] }),
            },
            {
                name: 'awaited twice',
                enters: ['awaited twice'],
                build: (base: ExecuteHistory): ExecuteHistory => ({ ...base, runs: ['await', 'await'] }),
            },
            {
                name: 'then with callbacks',
                enters: ['then with callbacks'],
                build: (base: ExecuteHistory): ExecuteHistory => ({
                    ...base,
                    runs: ['then with callbacks', 'then without callbacks'],
                }),
            },
            {
                name: 'every clause',
                enters: ['every clause'],
                build: (base: ExecuteHistory): ExecuteHistory => ({ ...base, endpoint: 'games', steps: EVERY_CLAUSE }),
            },
        ],
    },
    reached: (plan) => {
        const settings = finalSettings(plan.steps, plan.endpoint)
        return [
            ...(plan.response === 'records' && plan.records.length > 0 ? ['records'] : []),
            ...(plan.response !== 'records' && plan.response !== 'empty array' && plan.response !== 'transport rejects'
                ? ['invalid response']
                : []),
            ...(plan.response === 'transport rejects' ? ['transport rejects'] : []),
            ...(plan.response === 'empty array' || (plan.response === 'records' && plan.records.length === 0)
                ? ['empty page']
                : []),
            ...(plan.options !== 'none' && plan.runs.includes('execute') ? ['caller options'] : []),
            ...(plan.runs.filter((run) => run === 'await').length >= 2 ? ['awaited twice'] : []),
            ...(plan.runs.includes('then with callbacks') ? ['then with callbacks'] : []),
            ...(settings.search !== undefined &&
            settings.where !== undefined &&
            settings.sort &&
            settings.limit &&
            settings.offset !== undefined &&
            settings.exclude !== undefined
                ? ['every clause']
                : []),
        ]
    },
    model: executeModel,
    driver: runExecute,
    check: (_plan, observations, expected) => compareTrace('query/execute', observations, expected),
    calibrations: [
        {
            name: 'null record accepted',
            law: 'query/execute',
            history: { constructed: 'invalid response' },
            corrupt: (trace) => replaceAt(trace, 'result 0', () => ({ resolved: [{ id: 1 }, null] })),
        },
        {
            name: 'raw search text replaced by its literal in the plan',
            law: 'query/execute',
            history: { constructed: 'every clause' },
            corrupt: (trace) =>
                replaceAt(trace, 'request 0', (value) => ({
                    ...(value as object),
                    plan: { ...(value as { plan: object }).plan, search: '"Zelda"' },
                })),
        },
        {
            name: 'options dropped',
            law: 'query/execute',
            history: { constructed: 'caller options' },
            corrupt: (trace) => replaceAt(trace, 'request 0', (value) => ({ ...(value as object), options: 'none' })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Counting: the filter alone goes to /count, and only a count comes back.

const COUNT_RESPONSES = [
    'count',
    'count with other keys',
    'negative',
    'fraction',
    'unsafe',
    'string count',
    'missing',
    'inherited count',
    'array',
    'null',
    'number',
    'transport rejects',
] as const
type CountResponse = (typeof COUNT_RESPONSES)[number]
type CountHistory = {
    readonly endpoint: Endpoint
    readonly steps: readonly Step[]
    readonly options: OptionsKind
    readonly response: CountResponse
    readonly value: number
}
const COUNT_VALUES: Record<Exclude<CountResponse, 'transport rejects'>, (value: number) => unknown> = {
    count: (value) => ({ count: value }),
    'count with other keys': (value) => ({ id: 1, count: value, total: -1 }),
    negative: (value) => ({ count: -1 - value }),
    fraction: (value) => ({ count: value + 0.5 }),
    unsafe: () => ({ count: Number.MAX_SAFE_INTEGER + 1 }),
    'string count': (value) => ({ count: String(value) }),
    missing: () => ({ total: 1 }),
    'inherited count': (value) => Object.create({ count: value }) as unknown,
    array: (value) => [{ count: value }],
    null: () => null,
    number: (value) => value,
}

// The plan of a count: the mode, the endpoint, the selected paths, the filter and the raw search text.
const countPlanOf = (settings: Settings, at: Endpoint): unknown => ({
    mode: 'count',
    endpoint: at,
    fields: settings.fields,
    where: settings.where === undefined ? undefined : { kind: 'compare', path: 'id', op: '=', value: settings.where },
    search: settings.search,
})

function countModel(plan: CountHistory): readonly Entry[] {
    const settings = finalSettings(plan.steps, plan.endpoint)
    // The search endpoint has no /count (tests/query.test.ts "rejects search().count()").
    if (plan.endpoint === 'search')
        return [
            ['request', undefined],
            ['result', { rejected: 'TypeError' }],
            ['requests', 0],
        ]
    const counted = plan.response === 'count' || plan.response === 'count with other keys'
    return [
        [
            'request',
            {
                endpoint: `${plan.endpoint}/count`,
                body: countText(settings),
                options: plan.options === 'none' ? 'none' : 'the caller options',
                plan: countPlanOf(settings, plan.endpoint),
            },
        ],
        [
            'result',
            counted
                ? { resolved: plan.value }
                : plan.response === 'transport rejects'
                  ? { rejected: 'the transport error' }
                  : { rejected: INVALID_RESPONSE },
        ],
        ['requests', 1],
    ]
}

async function runCount(plan: CountHistory, observe: Observe): Promise<void> {
    const failure = new Error('transport failed')
    const transport = recordingTransport(() =>
        plan.response === 'transport rejects'
            ? Promise.reject(failure)
            : Promise.resolve(COUNT_VALUES[plan.response](plan.value)),
    )
    const query = queryAfter(plan.endpoint, plan.steps, transport) as unknown as {
        count(options?: RequestOptions): Promise<unknown>
    }
    const given = callerOptions(plan.options)
    const describe = describeError(failure)
    let result: unknown
    try {
        result = { resolved: await query.count(given) }
    } catch (error) {
        const described = describe(error)
        result = {
            rejected:
                typeof described === 'object' && (described as { code?: unknown }).code === undefined
                    ? (described as { class: string }).class
                    : described,
        }
    }
    const request = transport.requests[0]
    observe(
        'request',
        request && {
            endpoint: request.endpoint,
            body: request.body,
            options:
                request.options === undefined
                    ? 'none'
                    : request.options === given
                      ? 'the caller options'
                      : 'other options',
            plan: request.plan,
        },
    )
    observe('result', result)
    observe('requests', transport.requests.length)
}

oracleProperty<CountHistory, readonly Entry[]>({
    id: 'query/count',
    owns: ['src/query.ts', 'src/query-state.ts'],
    law: {
        statement:
            "For every chain of query/build-text on an endpoint other than search, every count response and options, count(options) sends exactly one request to `<endpoint>/count` with the query's buildCount() text, the caller's options, and the plan { mode: 'count', endpoint, fields, where, search }; it resolves to the count when the response is a non-array object whose own count is a nonnegative safe integer, rejects with the transport's own error when the transport rejects, and otherwise rejects with IgdbError code INVALID_RESPONSE, phase 'request', and no status. On the search endpoint count() rejects with TypeError and sends nothing.",
        authority:
            'tests/query.test.ts "executes POST /v4/{endpoint}/count via count() and builds count bodies without fields/sort/limit", "rejects malformed count() responses with INVALID_RESPONSE", "validates paginate() synchronously, forwards retry options, and rejects search().count()"; JSDoc of count ("Count matching records via POST /v4/{endpoint}/count"; "Uses only the configured where and search clauses"; "@throws {IgdbError} When ... { count } response validation fails"); src/emulator-bridge.ts QueryPlan.mode.',
        limits: 'The transport is a recording stand-in. Whether an inherited count should count is read from the current design: only an own count does.',
    },
    histories: {
        arbitrary: fc.record({
            endpoint,
            steps: fc.array(step, { maxLength: 8 }),
            options: fc.constantFrom<OptionsKind>('none', 'timeout', 'signal'),
            response: fc.constantFrom(...COUNT_RESPONSES),
            value: fc.oneof(fc.nat({ max: 1_000_000 }), fc.constantFrom(0, Number.MAX_SAFE_INTEGER)),
        }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: ['counted', 'zero', 'largest count', 'invalid count', 'inherited count', 'search endpoint', 'filtered'],
        constructed: [
            {
                name: 'counted',
                enters: ['counted', 'filtered'],
                build: (base: CountHistory): CountHistory => ({
                    ...base,
                    endpoint: 'games',
                    steps: EVERY_CLAUSE,
                    response: 'count with other keys',
                }),
            },
            {
                name: 'zero',
                enters: ['counted', 'zero'],
                build: (base: CountHistory): CountHistory => ({
                    ...base,
                    endpoint: 'games',
                    response: 'count',
                    value: 0,
                }),
            },
            {
                name: 'largest count',
                enters: ['counted', 'largest count'],
                build: (base: CountHistory): CountHistory => ({
                    ...base,
                    endpoint: 'covers',
                    response: 'count',
                    value: Number.MAX_SAFE_INTEGER,
                }),
            },
            {
                name: 'invalid count',
                enters: ['invalid count'],
                build: (base: CountHistory): CountHistory => ({ ...base, endpoint: 'games', response: 'fraction' }),
            },
            {
                name: 'inherited count',
                enters: ['invalid count', 'inherited count'],
                build: (base: CountHistory): CountHistory => ({
                    ...base,
                    endpoint: 'games',
                    response: 'inherited count',
                }),
            },
            {
                name: 'search endpoint',
                enters: ['search endpoint'],
                build: (base: CountHistory): CountHistory => ({ ...base, endpoint: 'search', response: 'count' }),
            },
        ],
    },
    reached: (plan) => {
        if (plan.endpoint === 'search') return ['search endpoint']
        const settings = finalSettings(plan.steps, plan.endpoint)
        const counted = plan.response === 'count' || plan.response === 'count with other keys'
        return [
            ...(counted ? ['counted'] : []),
            ...(counted && plan.value === 0 ? ['zero'] : []),
            ...(counted && plan.value === Number.MAX_SAFE_INTEGER ? ['largest count'] : []),
            ...(!counted && plan.response !== 'transport rejects' ? ['invalid count'] : []),
            ...(plan.response === 'inherited count' ? ['inherited count'] : []),
            ...(settings.where !== undefined && settings.search !== undefined ? ['filtered'] : []),
        ]
    },
    model: countModel,
    driver: runCount,
    check: (_plan, observations, expected) => compareTrace('query/count', observations, expected),
    calibrations: [
        {
            name: 'count body with the page settings',
            law: 'query/count',
            history: { constructed: 'counted' },
            corrupt: (trace) =>
                replaceAt(trace, 'request', (value) => ({
                    ...(value as object),
                    body: 'fields name; search "Zelda"; where id = 3; limit 2; offset 1;',
                })),
        },
        {
            name: 'fractional count accepted',
            law: 'query/count',
            history: { constructed: 'invalid count' },
            corrupt: (trace, plan) => replaceAt(trace, 'result', () => ({ resolved: plan.value + 0.5 })),
        },
        {
            name: 'search endpoint counted',
            law: 'query/count',
            history: { constructed: 'search endpoint' },
            corrupt: (trace) => replaceAt(trace, 'requests', () => 1),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Pagination: pages in order, from the query's offset, until the documented stop.

type PageSizeChoice = 'absent' | 'undefined' | number
type MaxPagesChoice = 'absent' | 'undefined' | number
type PaginateOptionsChoice =
    | { readonly kind: 'none' }
    | { readonly kind: 'not an object'; readonly value: 'null' | 'string' | 'array' | 'number' }
    | {
          readonly kind: 'object'
          readonly pageSize: PageSizeChoice
          readonly maxPages: MaxPagesChoice
          readonly extra: OptionsKind
      }
type PageAnswer =
    | { readonly kind: 'records'; readonly count: number }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'rejects' }
type PaginateHistory = {
    readonly endpoint: Endpoint
    readonly steps: readonly Step[]
    readonly options: PaginateOptionsChoice
    readonly pages: readonly PageAnswer[]
    readonly consume: number
}

const NEAR_END = Number.MAX_SAFE_INTEGER - 3
const pageSizeChoice = fc.oneof(
    fc.constantFrom<PageSizeChoice>('absent', 'undefined'),
    fc.integer({ min: 1, max: 4 }),
    fc.constantFrom<PageSizeChoice>(500, 0, 501, -1, 1.5, Number.NaN),
)
const maxPagesChoice = fc.oneof(
    fc.constantFrom<MaxPagesChoice>('absent', 'undefined'),
    fc.integer({ min: 1, max: 4 }),
    fc.constantFrom<MaxPagesChoice>(0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY),
)
const paginateOptions: fc.Arbitrary<PaginateOptionsChoice> = fc.oneof(
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('none' as const) }) },
    {
        weight: 1,
        arbitrary: fc.record({
            kind: fc.constant('not an object' as const),
            value: fc.constantFrom('null' as const, 'string' as const, 'array' as const, 'number' as const),
        }),
    },
    {
        weight: 6,
        arbitrary: fc.record({
            kind: fc.constant('object' as const),
            pageSize: pageSizeChoice,
            maxPages: maxPagesChoice,
            extra: fc.constantFrom<OptionsKind>('none', 'timeout', 'signal'),
        }),
    },
)
const pageAnswer: fc.Arbitrary<PageAnswer> = fc.oneof(
    { weight: 8, arbitrary: fc.record({ kind: fc.constant('records' as const), count: fc.nat({ max: 5 }) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('invalid' as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('rejects' as const) }) },
)
// The chain of a paginated query: pagination steps first weigh more, so a query often has its own limit or offset.
const paginateStep: fc.Arbitrary<Step> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('limit' as const), count: fc.integer({ min: 1, max: 4 }) }) },
    {
        weight: 3,
        arbitrary: fc.record({
            kind: fc.constant('offset' as const),
            count: fc.oneof(fc.integer({ min: 0, max: 9 }), fc.constant(NEAR_END)),
        }),
    },
    { weight: 2, arbitrary: step },
)

const NOT_AN_OBJECT: Record<'null' | 'string' | 'array' | 'number', unknown> = {
    null: null,
    string: 'pageSize=2',
    array: [],
    number: 2,
}
const pageRecords = (index: number, count: number): { id: number }[] =>
    Array.from({ length: count }, (_, at) => ({ id: index * 100 + at }))

// The model: the documented rules of paginate(). Options are checked when paginate() is called; the page size is the
// option, the query's limit, or 500; each page asks `limit <size>` at the running offset (no offset clause while the
// query has none and the offset is 0); the walk stops after an empty page (not yielded), after a short page, after
// maxPages pages, when the next offset would pass the largest safe integer, or when the consumer stops.
function paginateModel(plan: PaginateHistory): readonly Entry[] {
    const settings = finalSettings(plan.steps, plan.endpoint)
    const { options } = plan
    if (options.kind === 'not an object')
        return [
            ['paginate', 'TypeError'],
            ['requests', 0],
        ]
    const given = options.kind === 'object' ? options : undefined
    const pageSize = given && typeof given.pageSize === 'number' ? given.pageSize : (settings.limit ?? 500)
    const maxPages = given && typeof given.maxPages === 'number' ? given.maxPages : undefined
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500)
        return [
            ['paginate', 'RangeError'],
            ['requests', 0],
        ]
    if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) {
        return [
            ['paginate', 'RangeError'],
            ['requests', 0],
        ]
    }
    const entries: Entry[] = [
        ['paginate', 'generator'],
        ['requests before iterating', 0],
    ]
    let offset = settings.offset ?? 0
    let requests = 0
    let end: unknown = 'done'
    for (let index = 0; index < (maxPages ?? Number.POSITIVE_INFINITY); index += 1) {
        const pageSettings: Settings = {
            ...settings,
            limit: pageSize,
            ...(offset === 0 && settings.offset === undefined ? {} : { offset }),
        }
        requests += 1
        entries.push([
            `request ${index}`,
            {
                endpoint: plan.endpoint,
                body: text(pageSettings),
                options: given ? { extra: given.extra } : 'none',
                plan: planOf(pageSettings, plan.endpoint),
            },
        ])
        const answer = plan.pages[index] ?? { kind: 'records', count: 0 }
        if (answer.kind !== 'records') {
            end = { threw: answer.kind === 'rejects' ? 'the transport error' : INVALID_RESPONSE }
            break
        }
        if (answer.count === 0) break
        entries.push([`page ${index}`, pageRecords(index, answer.count)])
        // The consumer stops after its last wanted page, before the walk decides whether to go on.
        if (index + 1 >= plan.consume) {
            end = 'stopped by the consumer'
            break
        }
        if (answer.count < pageSize) break
        if (offset > Number.MAX_SAFE_INTEGER - pageSize) break
        offset += pageSize
    }
    entries.push(['end', end], ['requests', requests])
    return entries
}

async function runPaginate(plan: PaginateHistory, observe: Observe): Promise<void> {
    const failure = new Error('transport failed')
    let served = 0
    const transport = recordingTransport(() => {
        const index = served++
        const answer: PageAnswer = plan.pages[index] ?? { kind: 'records', count: 0 }
        if (answer.kind === 'rejects') return Promise.reject(failure)
        return Promise.resolve(answer.kind === 'invalid' ? [null] : pageRecords(index, answer.count))
    })
    const query = queryAfter(plan.endpoint, plan.steps, transport) as unknown as {
        paginate(options?: unknown): AsyncGenerator<unknown, void, undefined>
    }
    const signal = new AbortController().signal
    const extras: Record<OptionsKind, object> = { none: {}, timeout: { timeout: 1000 }, signal: { signal } }
    const { options } = plan
    const given: unknown[] =
        options.kind === 'none'
            ? []
            : options.kind === 'not an object'
              ? [NOT_AN_OBJECT[options.value]]
              : [
                    {
                        ...(options.pageSize === 'absent'
                            ? {}
                            : { pageSize: options.pageSize === 'undefined' ? undefined : options.pageSize }),
                        ...(options.maxPages === 'absent'
                            ? {}
                            : { maxPages: options.maxPages === 'undefined' ? undefined : options.maxPages }),
                        ...extras[options.extra],
                    },
                ]
    let pages: AsyncGenerator<unknown, void, undefined>
    try {
        pages = query.paginate(...given)
    } catch (error) {
        observe('paginate', errorClass(error))
        observe('requests', transport.requests.length)
        return
    }
    observe('paginate', 'generator')
    observe('requests before iterating', transport.requests.length)
    const describe = describeError(failure)
    // The request options a page carries: the caller's options without pageSize and maxPages.
    const optionsOf = (request: RecordedRequest): unknown => {
        if (request.options === undefined) return 'none'
        const { signal: carried, timeout, ...rest } = request.options
        const extra =
            carried === signal && timeout === undefined
                ? 'signal'
                : timeout === 1000 && carried === undefined
                  ? 'timeout'
                  : carried === undefined && timeout === undefined
                    ? 'none'
                    : 'other'
        return Object.keys(rest).length === 0 ? { extra } : { extra, rest }
    }
    let index = 0
    let end: unknown = 'done'
    try {
        for await (const page of pages) {
            const request = transport.requests[index]
            observe(
                `request ${index}`,
                request && {
                    endpoint: request.endpoint,
                    body: request.body,
                    options: optionsOf(request),
                    plan: request.plan,
                },
            )
            observe(`page ${index}`, page)
            index += 1
            if (index >= plan.consume) {
                end = 'stopped by the consumer'
                break
            }
        }
    } catch (error) {
        end = { threw: describe(error) }
    }
    // Requests whose page was not yielded (an empty page, or one that failed) are read after the walk.
    for (; index < transport.requests.length; index += 1) {
        const request = transport.requests[index]!
        observe(`request ${index}`, {
            endpoint: request.endpoint,
            body: request.body,
            options: optionsOf(request),
            plan: request.plan,
        })
    }
    observe('end', end)
    observe('requests', transport.requests.length)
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
    'options rejected',
] as const

oracleProperty<PaginateHistory, readonly Entry[]>({
    id: 'query/paginate',
    owns: ['src/query.ts', 'src/query-state.ts', 'src/errors.ts'],
    law: {
        statement:
            "For every chain of query/build-text, paginate options and sequence of page answers, paginate(options) throws TypeError when options is given and is not a plain object, and RangeError when the page size (options.pageSize, else the query's limit, else 500) is not an integer from 1 to 500 or a given maxPages is not a positive safe integer, sending nothing; otherwise it sends nothing until iterated, and then requests one page at a time with the query's text at `limit <page size>` and the running offset (starting at the query's offset, and without an offset clause while the query has none and the offset is 0), carrying the caller's other request options, yields each non-empty page, and stops after an empty page (which it does not yield), after a page shorter than the page size, after maxPages pages, when the next offset would pass Number.MAX_SAFE_INTEGER, or when the consumer stops; a failed page ends the walk with that page's error.",
        authority:
            'JSDoc of paginate in src/query.ts ("Stops when IGDB returns fewer records than pageSize, an empty page, or maxPages is reached"; "@throws {RangeError} When pageSize is outside 1–500 or maxPages is not a positive safe integer") and PaginateOptions ("Defaults to the query\'s .limit() or 500"); tests/query.test.ts "iterates across multiple pages with paginate() and respects maxPages and initial offset", "validates paginate() synchronously, forwards retry options, and rejects search().count()".',
        limits: 'Stopping before the offset passes Number.MAX_SAFE_INTEGER is the current design. Non-number and null pageSize or maxPages are not generated. Requests are compared by their text, options and plan: the records come from a stand-in transport.',
    },
    histories: {
        arbitrary: fc.record({
            endpoint,
            steps: fc.array(paginateStep, { maxLength: 4 }),
            options: paginateOptions,
            pages: fc.array(pageAnswer, { maxLength: 6 }),
            consume: fc.integer({ min: 1, max: 8 }),
        }),
        runs: 150,
        fixedSeeds: SEEDS,
        states: PAGINATE_STATES,
        constructed: [
            {
                name: 'several pages',
                enters: ['several pages', 'short page ends the walk'],
                build: (base: PaginateHistory): PaginateHistory => ({
                    ...base,
                    endpoint: 'games',
                    steps: [],
                    options: { kind: 'object', pageSize: 2, maxPages: 'absent', extra: 'signal' },
                    pages: [
                        { kind: 'records', count: 2 },
                        { kind: 'records', count: 2 },
                        { kind: 'records', count: 1 },
                    ],
                    consume: 8,
                }),
            },
            {
                name: 'empty page ends the walk',
                enters: ['empty page ends the walk', 'page size from the query limit'],
                build: (base: PaginateHistory): PaginateHistory => ({
                    ...base,
                    steps: [{ kind: 'limit', count: 3 }],
                    options: { kind: 'none' },
                    pages: [{ kind: 'records', count: 3 }],
                    consume: 8,
                }),
            },
            {
                name: 'maxPages reached',
                enters: ['maxPages reached', 'starts at the query offset'],
                build: (base: PaginateHistory): PaginateHistory => ({
                    ...base,
                    steps: [{ kind: 'offset', count: 1 }],
                    options: { kind: 'object', pageSize: 2, maxPages: 1, extra: 'timeout' },
                    pages: [
                        { kind: 'records', count: 2 },
                        { kind: 'records', count: 2 },
                    ],
                    consume: 8,
                }),
            },
            {
                name: 'consumer stops',
                enters: ['consumer stops'],
                build: (base: PaginateHistory): PaginateHistory => ({
                    ...base,
                    steps: [],
                    options: { kind: 'object', pageSize: 1, maxPages: 'undefined', extra: 'none' },
                    pages: [
                        { kind: 'records', count: 1 },
                        { kind: 'records', count: 1 },
                        { kind: 'records', count: 1 },
                    ],
                    consume: 2,
                }),
            },
            {
                name: 'offset at the end of the range',
                enters: ['offset at the end of the range', 'starts at the query offset'],
                build: (base: PaginateHistory): PaginateHistory => ({
                    ...base,
                    steps: [{ kind: 'offset', count: NEAR_END }],
                    options: { kind: 'object', pageSize: 2, maxPages: 'absent', extra: 'none' },
                    pages: [
                        { kind: 'records', count: 2 },
                        { kind: 'records', count: 2 },
                        { kind: 'records', count: 2 },
                    ],
                    consume: 8,
                }),
            },
            {
                name: 'failed page',
                enters: ['failed page'],
                build: (base: PaginateHistory): PaginateHistory => ({
                    ...base,
                    options: { kind: 'object', pageSize: 1, maxPages: 'absent', extra: 'none' },
                    pages: [{ kind: 'records', count: 1 }, { kind: 'invalid' }],
                    consume: 8,
                }),
            },
            {
                name: 'options rejected',
                enters: ['options rejected'],
                build: (base: PaginateHistory): PaginateHistory => ({
                    ...base,
                    options: { kind: 'object', pageSize: 0, maxPages: 'absent', extra: 'none' },
                }),
            },
        ],
    },
    reached: (plan) => {
        const expected = paginateModel(plan)
        const outcome = expected[0]?.[1]
        if (outcome !== 'generator') return ['options rejected']
        const settings = finalSettings(plan.steps, plan.endpoint)
        const pageEntries = expected.filter(([checkpoint]) => checkpoint.startsWith('page '))
        const requests = expected.filter(([checkpoint]) => checkpoint.startsWith('request '))
        const end = expected.find(([checkpoint]) => checkpoint === 'end')?.[1]
        const options = plan.options.kind === 'object' ? plan.options : undefined
        const pageSize = options && typeof options.pageSize === 'number' ? options.pageSize : (settings.limit ?? 500)
        const maxPages = options && typeof options.maxPages === 'number' ? options.maxPages : undefined
        const lastAnswer = plan.pages[requests.length - 1] ?? { kind: 'records', count: 0 }
        return [
            ...(pageEntries.length >= 2 ? ['several pages'] : []),
            ...(end === 'done' && lastAnswer.kind === 'records' && lastAnswer.count > 0 && lastAnswer.count < pageSize
                ? ['short page ends the walk']
                : []),
            ...(end === 'done' && lastAnswer.kind === 'records' && lastAnswer.count === 0 && requests.length > 0
                ? ['empty page ends the walk']
                : []),
            ...(maxPages !== undefined &&
            requests.length === maxPages &&
            end === 'done' &&
            lastAnswer.kind === 'records' &&
            lastAnswer.count === pageSize
                ? ['maxPages reached']
                : []),
            ...(end === 'stopped by the consumer' ? ['consumer stops'] : []),
            ...(settings.offset !== undefined && settings.offset > 0 && requests.length > 0
                ? ['starts at the query offset']
                : []),
            ...((options === undefined || typeof options.pageSize !== 'number') &&
            settings.limit !== undefined &&
            requests.length > 0
                ? ['page size from the query limit']
                : []),
            ...(settings.offset === NEAR_END && pageEntries.length >= 2 ? ['offset at the end of the range'] : []),
            ...(typeof end === 'object' ? ['failed page'] : []),
        ]
    },
    model: paginateModel,
    driver: runPaginate,
    check: (_plan, observations, expected) => compareTrace('query/paginate', observations, expected),
    calibrations: [
        {
            // A walk that yields the empty page too.
            name: 'empty page yielded',
            law: 'query/paginate',
            history: { constructed: 'empty page ends the walk' },
            corrupt: (trace) => [
                ...trace.filter((entry) => entry.checkpoint !== 'end' && entry.checkpoint !== 'requests'),
                { checkpoint: 'page 1', value: [] },
                ...trace.filter((entry) => entry.checkpoint === 'end' || entry.checkpoint === 'requests'),
            ],
        },
        {
            name: 'maxPages ignored',
            law: 'query/paginate',
            history: { constructed: 'maxPages reached' },
            corrupt: (trace) => replaceAt(trace, 'requests', () => 2),
        },
        {
            name: 'offset passes the safe range',
            law: 'query/paginate',
            history: { constructed: 'offset at the end of the range' },
            corrupt: (trace) => replaceAt(trace, 'requests', () => 3),
        },
    ],
})
