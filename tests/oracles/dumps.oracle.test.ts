/*
This oracle owns the Data Dumps client of `@liry24/igdb/dumps`: `createIgdbDumps(client)` with `list()` and
`get(endpoint)`. It owns `src/dumps.ts`.

```ts
const dumps = createIgdbDumps(createIgdbClient({ clientId, accessToken }))
await dumps.list() // GET /v4/dumps -> [{ endpoint, file_name, updated_at }]
await dumps.get('games') // GET /v4/dumps/games -> { endpoint, file_name, updated_at, s3_url, size_bytes?, schema_version, schema }
```

The law. createIgdbDumps() takes a client made by createIgdbClient() and throws a TypeError for anything else. list()
sends GET dumps and get(endpoint) sends GET dumps/{endpoint} through the client, so with its base URL and credentials,
and each answers with the body when every record in it has its fields, as own properties, by the field rules: an
endpoint and a schema version that are non-blank strings, a file name that is a non-blank string with no "/", "\" or
"..", an update time and a size that are non-negative safe integers (the size may be left out or undefined), an S3 URL
that is an https URL without credentials, and a schema that is an object of strings. A body that breaks a rule is an
IgdbError INVALID_RESPONSE, a status other than 2xx is the client's IgdbError HTTP_ERROR with that status (403 for an
account that is no Data Partner), and a signal aborted before the call is an IgdbError ABORTED. get() rejects with a
TypeError for search or a name that is no IGDB endpoint, and both reject with a TypeError on an emulator client; none of
these send a request (IGDB API docs "Data Dumps"; JSDoc of createIgdbDumps, list and get; README "Data Dumps";
tests/dumps.test.ts; maintainer decision C6: inherited properties are not read).

How the oracle knows. Every field value is named in the histories with the verdict of its rule, so the model reads
verdicts and never parses. A fetch stand-in answers each call with the status and body of the history, either over the
wire (Response.json) or handed over by json() as built, which can carry inherited fields and undefined values.

Limits. Which error a call rejects with when several are owed, and the messages, are outside the law (maintainer
decision B6). The field rules beyond the docs (a file name with ".." anywhere, a blank string) are read from the current
design. How the client joins its base URL, retries and times out is the transport's law (transport.oracle.test.ts).
createIgdbClient() attaches its internals under a global symbol, so that copies of the package bundled apart share
clients; a value that carries an object under that symbol, forged or not, is outside the law.
*/
import { oracleProperty, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { createIgdbDumps } from '../../src/dumps.ts'
import { createIgdbEmulator } from '../../src/emulator.ts'
import { endpoints } from '../../src/endpoints.ts'
import { createIgdbClient, IgdbError, type IgdbClient } from '../../src/index.ts'
import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

// ---------------------------------------------------------------------------------------------------------------
// Field values, named, with the verdict of their field's rule.

type FieldName = 'endpoint' | 'file_name' | 'updated_at' | 's3_url' | 'size_bytes' | 'schema_version' | 'schema'
const SUMMARY_FIELDS: readonly FieldName[] = ['endpoint', 'file_name', 'updated_at']
const DETAIL_FIELDS: readonly FieldName[] = [...SUMMARY_FIELDS, 's3_url', 'size_bytes', 'schema_version', 'schema']
const OPTIONAL: ReadonlySet<FieldName> = new Set(['size_bytes'])

const VALUES: Readonly<Record<FieldName, Readonly<Record<string, readonly [value: unknown, valid: boolean]>>>> = {
    endpoint: {
        games: ['games', true],
        short: ['x', true],
        blank: ['  ', false],
        empty: ['', false],
        number: [5, false],
        null: [null, false],
    },
    file_name: {
        csv: ['1700000000_games.csv', true],
        dotted: ['games.v2.csv', true],
        slash: ['a/b.csv', false],
        backslash: ['a\\b.csv', false],
        'two dots': ['games..csv', false],
        parent: ['../etc/passwd', false],
        blank: [' ', false],
        number: [7, false],
    },
    updated_at: {
        recent: [1_700_000_000, true],
        zero: [0, true],
        largest: [Number.MAX_SAFE_INTEGER, true],
        negative: [-1, false],
        fraction: [1.5, false],
        'beyond safe': [2 ** 53, false],
        text: ['1700000000', false],
    },
    s3_url: {
        signed: ['https://s3.amazonaws.com/igdb-dumps/games.csv?sig=abc', true],
        'upper case': ['HTTPS://S3.EXAMPLE/GAMES.CSV', true],
        http: ['http://insecure.example.com/dump.csv', false],
        user: ['https://user@s3.example/g.csv', false],
        password: ['https://:secret@s3.example/g.csv', false],
        relative: ['/games.csv', false],
        blank: [' ', false],
        number: [1, false],
        // No string, though new URL() would read it as one.
        'URL in an array': [['https://s3.example/g.csv'], false],
    },
    size_bytes: {
        size: [123_456, true],
        zero: [0, true],
        undefined: [undefined, true],
        negative: [-1, false],
        fraction: [0.5, false],
        text: ['5', false],
        null: [null, false],
    },
    schema_version: { date: ['2026-10-01', true], one: ['1', true], blank: [' ', false], number: [1, false] },
    schema: {
        columns: [{ id: 'bigint', name: 'string' }, true],
        none: [{}, true],
        'number column': [{ id: 1 }, false],
        array: [['bigint'], false],
        null: [null, false],
        text: ['id', false],
    },
}
const labelsOf = (name: FieldName, valid?: boolean): string[] =>
    Object.keys(VALUES[name]).filter((label) => valid === undefined || VALUES[name][label]![1] === valid)
const valueOf = (name: FieldName, label: string): unknown => structuredClone(VALUES[name][label]![0])
const isValid = (name: FieldName, label: string): boolean => VALUES[name][label]![1]

// A field of a record: an own property, a property of its prototype, or none.
type Field = { readonly own: string } | { readonly inherited: string } | 'missing'
type Item = Readonly<Partial<Record<FieldName, Field>>>
function fieldOf(name: FieldName): fc.Arbitrary<Field> {
    const optional = OPTIONAL.has(name)
    return fc.oneof(
        { weight: optional ? 6 : 24, arbitrary: fc.record({ own: fc.constantFrom(...labelsOf(name, true)) }) },
        { weight: 1, arbitrary: fc.record({ own: fc.constantFrom(...labelsOf(name, false)) }) },
        { weight: optional ? 6 : 1, arbitrary: fc.constant<Field>('missing') },
        { weight: optional ? 3 : 1, arbitrary: fc.record({ inherited: fc.constantFrom(...labelsOf(name)) }) },
    )
}
const itemOf = (names: readonly FieldName[]): fc.Arbitrary<Item> =>
    fc.record(Object.fromEntries(names.map((name) => [name, fieldOf(name)])) as Record<FieldName, fc.Arbitrary<Field>>)

// ---------------------------------------------------------------------------------------------------------------
// Histories.

type Odd = 'null' | 'text' | 'number' | 'array of null' | 'array of an array' | 'array of text'
const ODD: Readonly<Record<Odd, () => unknown>> = {
    null: () => null,
    text: () => 'OK',
    number: () => 5,
    'array of null': () => [null],
    'array of an array': () => [[]],
    'array of text': () => ['games'],
}
type Body = { readonly records: readonly Item[] } | { readonly record: Item } | { readonly odd: Odd }
const bodyOf = (call: 'list' | 'get'): fc.Arbitrary<Body> => {
    const names = call === 'list' ? SUMMARY_FIELDS : DETAIL_FIELDS
    const records = fc.record({ records: fc.array(itemOf(names), { maxLength: 3 }) })
    const record = fc.record({ record: itemOf(names) })
    return fc.oneof(
        { weight: 16, arbitrary: call === 'list' ? records : record },
        { weight: 1, arbitrary: call === 'list' ? record : records },
        { weight: 2, arbitrary: fc.record({ odd: fc.constantFrom(...(Object.keys(ODD) as Odd[])) }) },
    )
}

type ClientKind =
    | 'api'
    | 'proxy'
    | 'emulator'
    | 'null'
    | 'plain object'
    | 'forged internals'
    | 'forged null internals'
    | 'a function'
type Delivery = 'wire' | 'handed'
type Signal = 'none' | 'live' | 'aborted'
type Status = 200 | 403 | 404
type Call = {
    readonly call: 'list' | 'get'
    readonly endpoint: string | number | null
    readonly signal: Signal
    readonly status: Status
    readonly delivery: Delivery
    readonly body: Body
}
type DumpsHistory = { readonly client: ClientKind; readonly calls: readonly Call[] }

const DUMP_ENDPOINTS = endpoints.filter((endpoint) => endpoint !== 'search')
const endpointArbitrary: fc.Arbitrary<string | number | null> = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom<string | number | null>('games', 'platforms', 'covers') },
    { weight: 4, arbitrary: fc.constantFrom<string | number | null>(...DUMP_ENDPOINTS) },
    {
        weight: 2,
        arbitrary: fc.constantFrom<string | number | null>(
            'search',
            'not_an_endpoint',
            'Games',
            'games/count',
            '__proto__',
            'toString',
            5,
            null,
        ),
    },
)
const callOf = (call: 'list' | 'get'): fc.Arbitrary<Call> =>
    fc.record({
        call: fc.constant(call),
        endpoint: call === 'get' ? endpointArbitrary : fc.constant(null),
        signal: fc.oneof(
            { weight: 8, arbitrary: fc.constant<Signal>('none') },
            { weight: 1, arbitrary: fc.constantFrom<Signal>('live', 'aborted') },
        ),
        status: fc.oneof(
            { weight: 8, arbitrary: fc.constant<Status>(200) },
            { weight: 1, arbitrary: fc.constantFrom<Status>(403, 404) },
        ),
        delivery: fc.constantFrom<Delivery>('handed', 'wire'),
        body: bodyOf(call),
    })
const dumpsHistory: fc.Arbitrary<DumpsHistory> = fc.record({
    client: fc.oneof(
        { weight: 12, arbitrary: fc.constant<ClientKind>('api') },
        { weight: 3, arbitrary: fc.constant<ClientKind>('proxy') },
        {
            weight: 1,
            arbitrary: fc.constantFrom<ClientKind>(
                'emulator',
                'null',
                'plain object',
                'forged internals',
                'forged null internals',
                'a function',
            ),
        },
    ),
    calls: fc.array(fc.oneof(callOf('get'), callOf('list')), { minLength: 1, maxLength: 2 }),
})

// ---------------------------------------------------------------------------------------------------------------
// The model.

const BASE = { api: 'https://api.igdb.com/v4/', proxy: 'https://proxy.example/igdb/v4/' } as const
const AUTH = { authorization: 'Bearer token', clientId: 'id' }
const failure = (code: string, status?: number) => ({ class: 'IgdbError', code, phase: 'request', status })

// The value the code receives: a field over the wire is its own JSON value; an inherited field does not cross it,
// and neither does an undefined one.
type Received = { readonly own: ReadonlyMap<FieldName, string> }
function received(item: Item, delivery: Delivery): Received {
    const own = new Map<FieldName, string>()
    for (const [name, field] of Object.entries(item) as [FieldName, Field][]) {
        if (field === 'missing' || 'inherited' in field) continue
        if (delivery === 'handed' || valueOf(name, field.own) !== undefined) own.set(name, field.own)
    }
    return { own }
}
// A record passes when each field of its call is own and valid, or optional and not own (inherited counts as absent).
function passes(record: Received, names: readonly FieldName[]): boolean {
    return names.every((name) => {
        const label = record.own.get(name)
        return label === undefined ? OPTIONAL.has(name) : isValid(name, label)
    })
}
const ownData = (record: Received): Record<string, unknown> =>
    Object.fromEntries([...record.own].map(([name, label]) => [name, valueOf(name, label)]))

function answerOf(call: Call): unknown {
    const names = call.call === 'list' ? SUMMARY_FIELDS : DETAIL_FIELDS
    const body = call.body
    if ('odd' in body) return { rejected: failure('INVALID_RESPONSE') }
    if (call.call === 'list' && 'records' in body) {
        const records = body.records.map((item) => received(item, call.delivery))
        return records.every((record) => passes(record, names))
            ? { resolved: records.map(ownData) }
            : { rejected: failure('INVALID_RESPONSE') }
    }
    if (call.call === 'get' && 'record' in body) {
        const record = received(body.record, call.delivery)
        return passes(record, names) ? { resolved: ownData(record) } : { rejected: failure('INVALID_RESPONSE') }
    }
    return { rejected: failure('INVALID_RESPONSE') }
}

const isDumpEndpoint = (endpoint: unknown): boolean =>
    typeof endpoint === 'string' && endpoint !== 'search' && (endpoints as readonly string[]).includes(endpoint)

function dumpsModel(history: DumpsHistory): readonly Entry[] {
    if (history.client !== 'api' && history.client !== 'proxy' && history.client !== 'emulator')
        return [['created', { threw: 'TypeError' }]]
    const base = history.client === 'proxy' ? BASE.proxy : BASE.api
    return [
        ['created', { returned: ['get', 'list'] }],
        ...history.calls.flatMap((call, index): Entry[] => {
            const faults: unknown[] = []
            if (call.call === 'get' && !isDumpEndpoint(call.endpoint)) faults.push({ class: 'TypeError' })
            if (history.client === 'emulator') faults.push({ class: 'TypeError' })
            if (call.signal === 'aborted') faults.push(failure('ABORTED'))
            const unique = [...new Map(faults.map((fault) => [JSON.stringify(fault), fault])).values()]
            if (unique.length > 0)
                return [
                    [`requests ${index}`, []],
                    [
                        `answer ${index}`,
                        unique.length === 1
                            ? { rejected: unique[0] }
                            : { oneOf: unique.map((rejected) => ({ rejected })) },
                    ],
                ]
            const path = call.call === 'list' ? 'dumps' : `dumps/${String(call.endpoint)}`
            return [
                [`requests ${index}`, [{ method: 'GET', url: `${base}${path}`, ...AUTH }]],
                [
                    `answer ${index}`,
                    call.status === 200 ? answerOf(call) : { rejected: failure('HTTP_ERROR', call.status) },
                ],
            ]
        }),
    ]
}

// ---------------------------------------------------------------------------------------------------------------
// The driver.

// A Response whose json() hands the built value over as it is, as a custom fetch may.
class Handed extends Response {
    readonly #value: unknown
    constructor(value: unknown) {
        super('{}', { headers: { 'content-type': 'application/json' } })
        this.#value = value
    }
    override json(): Promise<unknown> {
        return Promise.resolve(this.#value)
    }
}
function build(item: Item): object {
    const inherited: Record<string, unknown> = {}
    const own: Record<string, unknown> = {}
    for (const [name, field] of Object.entries(item) as [FieldName, Field][]) {
        if (field === 'missing') continue
        if ('inherited' in field) inherited[name] = valueOf(name, field.inherited)
        else own[name] = valueOf(name, field.own)
    }
    return Object.assign(Object.create(inherited) as object, own)
}
const bodyValue = (body: Body): unknown =>
    'odd' in body ? ODD[body.odd]() : 'records' in body ? body.records.map(build) : build(body.record)

// The own data of a value, deep, so that a prototype never decides an equality.
function ownCopy(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(ownCopy)
    if (typeof value !== 'object' || value === null) return value
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, ownCopy(entry)]))
}
const describeError = (error: unknown): unknown =>
    error instanceof IgdbError
        ? { class: errorClass(error), code: error.code, phase: error.phase, status: error.status }
        : { class: errorClass(error) }

type Sent = {
    readonly method: string
    readonly url: string
    readonly authorization: string | null
    readonly clientId: string | null
}
function clientOf(kind: ClientKind, fetch: typeof globalThis.fetch): unknown {
    if (kind === 'api') return createIgdbClient({ clientId: 'id', accessToken: 'token', fetch })
    if (kind === 'proxy')
        return createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            baseURL: 'https://proxy.example/igdb/v4',
            fetch,
        })
    if (kind === 'emulator') return createIgdbClient({ emulator: createIgdbEmulator() })
    if (kind === 'null') return null
    if (kind === 'plain object') return { query: () => undefined }
    if (kind === 'forged internals') return { [Symbol.for('@liry24/igdb/client-internals')]: 1 }
    if (kind === 'forged null internals') return { [Symbol.for('@liry24/igdb/client-internals')]: null }
    return () => undefined
}
const urlOf = (input: string | URL | Request): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
const signalOf = (signal: Signal): AbortSignal | undefined =>
    signal === 'aborted' ? AbortSignal.abort() : signal === 'live' ? new AbortController().signal : undefined

async function runDumps(history: DumpsHistory, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
    let current: Call | undefined
    let requests: Sent[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
        const headers = new Headers(init?.headers)
        requests.push({
            method: init?.method ?? 'GET',
            url: urlOf(input),
            authorization: headers.get('authorization'),
            clientId: headers.get('client-id'),
        })
        const call = current!
        if (call.status !== 200) return Response.json({ message: 'refused' }, { status: call.status })
        const value = bodyValue(call.body)
        return call.delivery === 'wire' ? Response.json(value) : new Handed(value)
    }
    let dumps: ReturnType<typeof createIgdbDumps>
    try {
        dumps = createIgdbDumps(clientOf(history.client, fetch) as IgdbClient)
    } catch (error) {
        observe('created', { threw: errorClass(error) })
        return
    }
    const methods = Object.keys(Object(dumps) as object)
    methods.sort()
    observe('created', { returned: methods })
    for (const [index, call] of history.calls.entries()) {
        current = call
        requests = []
        const options = call.signal === 'none' ? undefined : { signal: signalOf(call.signal) }
        let answer: unknown
        try {
            const value = await (call.call === 'list'
                ? dumps.list(options)
                : dumps.get(call.endpoint as never, options))
            answer = { resolved: ownCopy(value) }
        } catch (error) {
            answer = { rejected: describeError(error) }
        }
        observe(
            `requests ${index}`,
            requests.map((request) => ({ ...request })),
        )
        observe(`answer ${index}`, answer)
    }
}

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

// ---------------------------------------------------------------------------------------------------------------
// The law.

const own = (label: string): Field => ({ own: label })
const SUMMARY: Item = { endpoint: own('games'), file_name: own('csv'), updated_at: own('recent') }
const DETAIL: Item = {
    ...SUMMARY,
    s3_url: own('signed'),
    size_bytes: own('size'),
    schema_version: own('date'),
    schema: own('columns'),
}
const LIST_CALL: Call = {
    call: 'list',
    endpoint: null,
    signal: 'none',
    status: 200,
    delivery: 'wire',
    body: { records: [SUMMARY] },
}
const GET_CALL: Call = {
    call: 'get',
    endpoint: 'games',
    signal: 'none',
    status: 200,
    delivery: 'wire',
    body: { record: DETAIL },
}
const getWith = (fields: Item, delivery: Delivery = 'handed'): DumpsHistory => ({
    client: 'api',
    calls: [{ ...GET_CALL, delivery, body: { record: { ...DETAIL, ...fields } } }],
})

const DUMPS_STATES = [
    'listed',
    'listed none',
    'detailed',
    'size left out',
    'field broken',
    'field missing',
    'field inherited',
    'size inherited and broken',
    'not a record',
    'refused',
    'aborted',
    'endpoint unknown',
    'search',
    'emulator client',
    'no client',
    'through a proxy',
    'several errors',
    'two calls',
] as const

function reachedOf(history: DumpsHistory): string[] {
    const states = new Set<string>()
    if (history.client === 'proxy') states.add('through a proxy')
    if (history.client === 'emulator') states.add('emulator client')
    if (!['api', 'proxy', 'emulator'].includes(history.client)) return ['no client']
    if (history.calls.length > 1) states.add('two calls')
    for (const call of history.calls) {
        const faults =
            Number(call.call === 'get' && !isDumpEndpoint(call.endpoint)) +
            Number(history.client === 'emulator') +
            Number(call.signal === 'aborted')
        if (faults > 1) states.add('several errors')
        if (call.call === 'get' && call.endpoint === 'search') states.add('search')
        else if (call.call === 'get' && !isDumpEndpoint(call.endpoint)) states.add('endpoint unknown')
        if (call.signal === 'aborted') states.add('aborted')
        if (faults > 0) continue
        if (call.status !== 200) {
            states.add('refused')
            continue
        }
        const body = call.body
        if ('odd' in body || (call.call === 'list') !== 'records' in body) {
            states.add('not a record')
            continue
        }
        const items = 'records' in body ? body.records : [body.record]
        const names = call.call === 'list' ? SUMMARY_FIELDS : DETAIL_FIELDS
        for (const item of items)
            for (const name of names) {
                const field = item[name] ?? 'missing'
                if (field === 'missing') states.add(OPTIONAL.has(name) ? 'size left out' : 'field missing')
                else if ('inherited' in field) {
                    states.add('field inherited')
                    if (name === 'size_bytes' && !isValid(name, field.inherited))
                        states.add('size inherited and broken')
                } else if (!isValid(name, field.own)) states.add('field broken')
            }
        const answer = answerOf(call) as { resolved?: unknown }
        if (answer.resolved !== undefined)
            states.add(call.call === 'get' ? 'detailed' : items.length === 0 ? 'listed none' : 'listed')
    }
    return [...states]
}

oracleProperty<DumpsHistory, readonly Entry[]>({
    id: 'dumps/requests',
    owns: ['src/dumps.ts', 'src/client.ts'],
    law: {
        statement:
            'For every client (one made by createIgdbClient() with an access token, through its default or another base URL, an emulator client, or something else) and every list() or get(endpoint) call with any status and body: createIgdbDumps() throws a TypeError for anything but a client made by createIgdbClient(); list() sends GET {base}dumps and get(endpoint) GET {base}dumps/{endpoint}, with the client credentials, once per call; each resolves to the body when it is an array of summaries (list) or one detail (get) whose fields are own properties that keep the field rules (endpoint and schema_version non-blank strings, file_name a non-blank string with no "/", "\\" or "..", updated_at and size_bytes non-negative safe integers, size_bytes optional or undefined, s3_url an https URL without credentials, schema an object of strings), an inherited field counting as absent; it rejects with IgdbError INVALID_RESPONSE for any other body, with IgdbError HTTP_ERROR and the status for a status other than 2xx, and with no request sent, with IgdbError ABORTED for a signal aborted before the call, and with a TypeError for get() of search or a name that is no IGDB endpoint, or on an emulator client; any of these when several apply.',
        authority:
            'IGDB API docs "Data Dumps" (https://api-docs.igdb.com/#data-dumps: GET /v4/dumps and /v4/dumps/{endpoint}, Data Partners only); JSDoc of createIgdbDumps (@throws TypeError when client was not created by createIgdbClient()), IgdbDumpsClient.list and get (@throws TypeError for an unknown or unsupported endpoint, IgdbError on HTTP status including 403 or response validation) and of IgdbDataDumpDetail (a "pre-signed HTTPS S3 URL", size_bytes "when provided"); README "Data Dumps"; tests/dumps.test.ts "fetches available dumps …", "rejects search endpoint and validates dump payload fields strictly"; maintainer decision C6 (inherited properties are not read).',
        limits: 'Which error a call rejects with when several are owed, and the messages, are outside the law (maintainer decision B6). The field rules beyond the docs (a file name with ".." anywhere, a blank string) are read from the current design. How the client joins its base URL, retries and times out is the transport law. createIgdbClient() attaches its internals under the global symbol Symbol.for("@liry24/igdb/client-internals"), so that copies of the package bundled apart share clients: a value that carries an object there, the client\'s own or forged, is outside the law.',
    },
    histories: {
        arbitrary: dumpsHistory,
        runs: 300,
        fixedSeeds: SEEDS,
        states: DUMPS_STATES,
        constructed: [
            { name: 'list', enters: ['listed'], build: () => ({ client: 'api', calls: [LIST_CALL] }) },
            {
                name: 'list none',
                enters: ['listed none'],
                build: () => ({ client: 'api', calls: [{ ...LIST_CALL, body: { records: [] } }] }),
            },
            { name: 'get', enters: ['detailed'], build: () => ({ client: 'api', calls: [GET_CALL] }) },
            {
                name: 'size left out',
                enters: ['detailed', 'size left out'],
                build: () => getWith({ size_bytes: 'missing' }, 'wire'),
            },
            {
                name: 'size undefined',
                enters: ['detailed'],
                build: () => getWith({ size_bytes: own('undefined') }),
            },
            { name: 'http S3 URL', enters: ['field broken'], build: () => getWith({ s3_url: own('http') }, 'wire') },
            {
                name: 'S3 URL in an array',
                enters: ['field broken'],
                build: () => getWith({ s3_url: own('URL in an array') }, 'wire'),
            },
            {
                name: 'path in a file name',
                enters: ['field broken'],
                build: () => ({
                    client: 'api',
                    calls: [{ ...LIST_CALL, body: { records: [SUMMARY, { ...SUMMARY, file_name: own('parent') }] } }],
                }),
            },
            {
                name: 'schema version missing',
                enters: ['field missing'],
                build: () => getWith({ schema_version: 'missing' }),
            },
            {
                name: 'S3 URL inherited',
                enters: ['field inherited'],
                build: () => getWith({ s3_url: { inherited: 'signed' } }),
            },
            {
                name: 'size inherited and broken',
                enters: ['detailed', 'field inherited', 'size inherited and broken'],
                build: () => getWith({ size_bytes: { inherited: 'negative' } }),
            },
            {
                name: 'an array for a detail',
                enters: ['not a record'],
                build: () => ({ client: 'api', calls: [{ ...GET_CALL, body: { records: [DETAIL] } }] }),
            },
            {
                name: 'not a Data Partner',
                enters: ['refused'],
                build: () => ({ client: 'api', calls: [{ ...LIST_CALL, status: 403 }] }),
            },
            {
                name: 'aborted',
                enters: ['aborted'],
                build: () => ({ client: 'api', calls: [{ ...LIST_CALL, signal: 'aborted' }] }),
            },
            {
                name: 'search',
                enters: ['search'],
                build: () => ({ client: 'api', calls: [{ ...GET_CALL, endpoint: 'search' }] }),
            },
            {
                name: 'inherited endpoint name',
                enters: ['endpoint unknown'],
                build: () => ({ client: 'api', calls: [{ ...GET_CALL, endpoint: 'toString' }] }),
            },
            {
                name: 'emulator',
                enters: ['emulator client'],
                build: () => ({ client: 'emulator', calls: [LIST_CALL] }),
            },
            {
                name: 'forged null client',
                enters: ['no client'],
                build: () => ({ client: 'forged null internals', calls: [LIST_CALL] }),
            },
            {
                name: 'through a proxy',
                enters: ['through a proxy', 'listed', 'detailed', 'two calls'],
                build: () => ({ client: 'proxy', calls: [LIST_CALL, GET_CALL] }),
            },
            {
                name: 'search aborted on an emulator',
                enters: ['several errors', 'search', 'aborted', 'emulator client'],
                build: () => ({ client: 'emulator', calls: [{ ...GET_CALL, endpoint: 'search', signal: 'aborted' }] }),
            },
        ],
    },
    reached: reachedOf,
    model: dumpsModel,
    driver: runDumps,
    check: (_history, observations, expected) =>
        compareTrace('dumps/requests', observations, settleChoices(observations, expected)),
    calibrations: [
        {
            name: 'an http S3 URL accepted',
            law: 'dumps/requests',
            history: { constructed: 'http S3 URL' },
            corrupt: (trace) =>
                replaceAt(trace, 'answer 0', () => ({
                    resolved: ownCopy(build({ ...DETAIL, s3_url: own('http') })),
                })),
        },
        {
            name: 'an inherited size read',
            law: 'dumps/requests',
            history: { constructed: 'size inherited and broken' },
            corrupt: (trace) => replaceAt(trace, 'answer 0', () => ({ rejected: failure('INVALID_RESPONSE') })),
        },
        {
            name: 'search requested',
            law: 'dumps/requests',
            history: { constructed: 'search' },
            corrupt: (trace) =>
                replaceAt(trace, 'requests 0', () => [{ method: 'GET', url: `${BASE.api}dumps/search`, ...AUTH }]),
        },
        {
            name: 'the base URL ignored',
            law: 'dumps/requests',
            history: { constructed: 'through a proxy' },
            corrupt: (trace) =>
                replaceAt(trace, 'requests 0', () => [{ method: 'GET', url: `${BASE.api}dumps`, ...AUTH }]),
        },
    ],
})
