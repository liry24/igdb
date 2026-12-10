/*
This oracle owns the webhooks of `@liry24/igdb/webhooks`: `verifyWebhookSecret(received, expected)`,
`verifyWebhookRequest(request, options)` and the management client `createIgdbWebhooks(client)` with `register`,
`list`, `get`, `delete` and `test`. It owns `src/webhooks.ts` and `src/webhooks-client.ts`.

```ts
verifyWebhookSecret('my-secret', 'my-secret') // true
await verifyWebhookRequest(request, { secret }) // { ok: true, event: { endpoint, operation, payload } } or { ok: false, reason }
await createIgdbWebhooks(igdb).register('games', { url, method: 'update', secret }) // POST /v4/games/webhooks/
```

The laws. A secret matches when both are strings, the expected one is not blank and they are equal. A delivery is
verified when it is a POST (or names no method) whose X-Secret matches, whose User-Agent is IGDB-Webhook-Bot unless that
check is off, whose X-Endpoint and X-Operation name an endpoint (allowed, when a list is given) and create, update or
delete after trimming and lower-casing, and whose body is a JSON object no longer than maxBodyBytes (1 MiB by default)
with, for delete, an own positive integer id (a number, or decimal digits without a leading zero). The body is read only
after every header check passes, a content-length header over the cap rejects before any read, and a stream is cancelled
at the first chunk over the cap. The management client sends each call through the client with its credentials, checks
its arguments first and sends nothing when they are wrong, and answers with the webhook (or list) when every field it
reads is an own property of the right type (IGDB API docs "Webhooks"; JSDoc and README "Webhooks";
tests/webhooks.test.ts; maintainer decisions B6 and C6).

How the oracle knows. Header values, bodies, URLs, secrets and replies are named in the histories with what the rule
makes of them, written out by hand (normalised URLs, form encodings, UTF-8 sizes), so the model reads tables and never
parses or encodes. Requests are made as Web Standard Requests and as plain objects whose body, text() and json() record
how they are read.

Limits. Which reason or error a call answers with when several are owed, and the messages, are outside the laws (B6).
The comparison takes constant time, which is not measured. A request with neither a body stream nor text() is bounded by
its content-length header only, since json() gives no size: a design question for the maintainer. A webhook URL whose
fragment is empty (a bare "#") passes the fragment check and is sent with its "#": a design question, outside the law.
*/
import { oracleProperty, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { createIgdbEmulator } from '../../src/emulator.ts'
import { createIgdbClient, IgdbError, type IgdbClient } from '../../src/index.ts'
import { createIgdbWebhooks, verifyWebhookRequest, verifyWebhookSecret } from '../../src/webhooks.ts'
import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

// When several answers are owed, any one of them is the law's answer (B6): settle a choice on the observed one.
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
// The own data of a value, deep, so that a prototype never decides an equality.
function ownCopy(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(ownCopy)
    if (typeof value !== 'object' || value === null) return value
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, ownCopy(entry)]))
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets.

type SecretValue = string | null | undefined | number
type SecretHistory = { readonly received: SecretValue; readonly expected: SecretValue }
const secretValue: fc.Arbitrary<SecretValue> = fc.oneof(
    {
        weight: 4,
        arbitrary: fc.constantFrom<SecretValue>('my-secret', 'my-secrex', 'my-secre', 'my-secret-2', 'MY-SECRET'),
    },
    { weight: 2, arbitrary: fc.string({ maxLength: 4 }) },
    { weight: 1, arbitrary: fc.constantFrom<SecretValue>('', ' ', '   ', 'ゼルダ', null, undefined, 5) },
)
const secretHistory: fc.Arbitrary<SecretHistory> = fc.oneof(
    fc.record({ received: secretValue, expected: secretValue }),
    secretValue.map((value) => ({ received: value, expected: value })),
)
oracleProperty<SecretHistory, readonly Entry[]>({
    id: 'webhooks/secret',
    owns: ['src/webhooks.ts'],
    work: { ratio: 1.05 },
    law: {
        statement:
            'For every received and expected value (strings, blank strings, null, undefined, numbers), verifyWebhookSecret(received, expected) is true exactly when both are strings, the expected one has a character that is not white space, and they are equal.',
        authority:
            'JSDoc of verifyWebhookSecret ("true if both secrets match identically"; expected is a "non-empty secret string"); README "Webhooks"; tests/webhooks.test.ts "verifies incoming webhook requests with constant-time secret comparison" and "enforces POST method, …" (verifyWebhookSecret("   ", "   ") is false).',
        limits: 'That the comparison takes the same time for every received value of a length is not measured.',
    },
    histories: {
        arbitrary: secretHistory,
        runs: 400,
        fixedSeeds: SEEDS,
        states: ['equal', 'different', 'blank expected', 'no string'],
        constructed: [
            { name: 'equal', enters: ['equal'], build: () => ({ received: 'my-secret', expected: 'my-secret' }) },
            {
                name: 'last character',
                enters: ['different'],
                build: () => ({ received: 'my-secrex', expected: 'my-secret' }),
            },
            { name: 'a prefix', enters: ['different'], build: () => ({ received: 'my-secre', expected: 'my-secret' }) },
            {
                name: 'longer',
                enters: ['different'],
                build: () => ({ received: 'my-secret-2', expected: 'my-secret' }),
            },
            { name: 'empty received', enters: ['different'], build: () => ({ received: '', expected: 'my-secret' }) },
            { name: 'blank both', enters: ['blank expected'], build: () => ({ received: '   ', expected: '   ' }) },
            { name: 'null received', enters: ['no string'], build: () => ({ received: null, expected: 'my-secret' }) },
        ],
    },
    reached: ({ received, expected }) => {
        if (typeof received !== 'string' || typeof expected !== 'string') return ['no string']
        if (expected.trim() === '') return ['blank expected']
        return [received === expected ? 'equal' : 'different']
    },
    model: ({ received, expected }) => [
        [
            'match',
            typeof received === 'string' &&
                typeof expected === 'string' &&
                expected.trim() !== '' &&
                received === expected,
        ],
    ],
    driver: ({ received, expected }, observe) => {
        try {
            observe('match', verifyWebhookSecret(received as never, expected as never))
        } catch (error) {
            observe('match', { threw: errorClass(error) })
        }
    },
    check: (_history, observations, expected) => compareTrace('webhooks/secret', observations, expected),
    calibrations: [
        {
            name: 'a prefix accepted',
            law: 'webhooks/secret',
            history: { constructed: 'a prefix' },
            corrupt: (trace) => replaceAt(trace, 'match', () => true),
        },
        {
            name: 'blank secrets accepted',
            law: 'webhooks/secret',
            history: { constructed: 'blank both' },
            corrupt: (trace) => replaceAt(trace, 'match', () => true),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Deliveries: the tables.

const SECRET = 'my-secret'
// X-Secret values, against an expected secret of SECRET.
const SECRET_HEADERS = {
    match: SECRET,
    near: 'my-secrex',
    prefix: 'my-secre',
    longer: 'my-secret-2',
    upper: 'MY-SECRET',
    empty: '',
    missing: undefined,
} as const
type SecretHeader = keyof typeof SECRET_HEADERS
const OPTION_SECRETS = { 'my-secret': SECRET, empty: '', blank: '  ', number: 5 } as const
type OptionSecret = keyof typeof OPTION_SECRETS
const USER_AGENTS = {
    bot: 'IGDB-Webhook-Bot',
    lower: 'igdb-webhook-bot',
    other: 'OtherBot',
    missing: undefined,
} as const
type UserAgent = keyof typeof USER_AGENTS
// X-Endpoint values and the endpoint they name, trimmed and lower-cased.
const ENDPOINT_HEADERS: Readonly<Record<string, readonly [sent: string | undefined, name: string | undefined]>> = {
    games: ['games', 'games'],
    'padded Games': [' Games ', 'games'],
    GAME_ENGINES: ['GAME_ENGINES', 'game_engines'],
    platforms: ['platforms', 'platforms'],
    x1_y: ['x1_y', 'x1_y'],
    a: ['a', 'a'],
    'digit first': ['1games', undefined],
    hyphen: ['game-s', undefined],
    slash: ['games/count', undefined],
    empty: ['', undefined],
    missing: [undefined, undefined],
}
const OPERATION_HEADERS: Readonly<Record<string, readonly [sent: string | undefined, name: string | undefined]>> = {
    create: ['create', 'create'],
    update: ['update', 'update'],
    delete: ['delete', 'delete'],
    'padded DELETE': [' DELETE ', 'delete'],
    Update: ['Update', 'update'],
    remove: ['remove', undefined],
    empty: ['', undefined],
    missing: [undefined, undefined],
}
// Bodies: the text sent, its UTF-8 size, the object it parses to (or none), and the id a delete takes from it.
type BodyRow = { readonly text: string; readonly bytes: number; readonly object?: object; readonly id?: number }
const BODIES: Readonly<Record<string, BodyRow>> = {
    record: { text: '{"id":100,"name":"Elden Ring"}', bytes: 30, object: { id: 100, name: 'Elden Ring' }, id: 100 },
    small: { text: '{"id":1}', bytes: 8, object: { id: 1 }, id: 1 },
    unicode: { text: '{"name":"ゼルダの伝説"}', bytes: 29, object: { name: 'ゼルダの伝説' } },
    big: { text: `{"data":"${'x'.repeat(200)}"}`, bytes: 211, object: { data: 'x'.repeat(200) } },
    'empty object': { text: '{}', bytes: 2, object: {} },
    'id 5 text': { text: '{"id":"5"}', bytes: 10, object: { id: '5' }, id: 5 },
    'id text': { text: '{"id":"42"}', bytes: 11, object: { id: '42' }, id: 42 },
    'id zero padded': { text: '{"id":"007"}', bytes: 12, object: { id: '007' } },
    'id zero': { text: '{"id":0}', bytes: 8, object: { id: 0 } },
    'id negative': { text: '{"id":-1}', bytes: 9, object: { id: -1 } },
    'id fraction': { text: '{"id":1.5}', bytes: 10, object: { id: 1.5 } },
    'id exponent': { text: '{"id":"1e3"}', bytes: 12, object: { id: '1e3' } },
    'id largest': {
        text: '{"id":9007199254740991}',
        bytes: 23,
        object: { id: 9_007_199_254_740_991 },
        id: 9_007_199_254_740_991,
    },
    'id largest text': {
        text: '{"id":"9007199254740991"}',
        bytes: 25,
        object: { id: '9007199254740991' },
        id: 9_007_199_254_740_991,
    },
    'id beyond safe text': { text: '{"id":"9007199254740993"}', bytes: 25, object: { id: '9007199254740993' } },
    'id beyond safe': { text: '{"id":9007199254740992}', bytes: 23, object: { id: 2 ** 53 } },
    'id null': { text: '{"id":null}', bytes: 11, object: { id: null } },
    // Over the wire it is an empty object; handed over by json() alone, the id sits on the prototype.
    'id inherited': { text: '{}', bytes: 2, object: {} },
    array: { text: '[1]', bytes: 3 },
    null: { text: 'null', bytes: 4 },
    text: { text: '"hello"', bytes: 7 },
    number: { text: '5', bytes: 1 },
    'not JSON': { text: 'not json', bytes: 8 },
    empty: { text: '', bytes: 0 },
}
type CapChoice = 'absent' | 'undefined' | 1 | 8 | 24 | 64 | 0 | -1 | 1.5 | '64' | 'NaN' | 'Infinity' | 'beyond safe'
const CAPS: Readonly<Record<string, unknown>> = {
    0: 0,
    '-1': -1,
    1.5: 1.5,
    '64': '64',
    NaN: Number.NaN,
    Infinity: Number.POSITIVE_INFINITY,
    'beyond safe': 2 ** 53,
}
const capValue = (cap: CapChoice): unknown =>
    typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0
        ? cap
        : cap === 'undefined'
          ? undefined
          : CAPS[String(cap)]
const capOf = (cap: CapChoice): number | undefined =>
    cap === 'absent' || cap === 'undefined'
        ? 1_048_576
        : typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0
          ? cap
          : undefined
type LengthChoice = 'absent' | 'true' | 'padded' | 'huge' | 'low' | 'exponent' | 'not a number' | 'Infinity'
const lengthHeader = (length: LengthChoice, bytes: number): string | undefined =>
    ({
        absent: undefined,
        true: String(bytes),
        padded: ` ${bytes} `,
        huge: '10485760',
        low: '1',
        exponent: '1e9',
        'not a number': 'abc',
        Infinity: 'Infinity',
    })[length]
const lengthNumber = (length: LengthChoice, bytes: number): number | undefined =>
    ({
        absent: undefined,
        true: bytes,
        padded: bytes,
        huge: 10_485_760,
        low: 1,
        exponent: 1e9,
        'not a number': undefined,
        Infinity: undefined,
    })[length]

type Delivery = 'Request' | 'stream' | 'text' | 'object body' | 'json'
type Method = 'absent' | 'POST' | 'post' | 'GET' | 'PUT'
type Allowed = 'absent' | 'undefined' | 'games' | 'games and platforms' | 'none' | 'Games'
const ALLOWED: Readonly<Record<Allowed, readonly string[] | undefined>> = {
    absent: undefined,
    undefined,
    games: ['games'],
    'games and platforms': ['games', 'platforms'],
    none: [],
    Games: ['Games'],
}
type VerifyOptions =
    | { readonly odd: 'null' | 'undefined' | 'text' }
    | {
          readonly secret: OptionSecret
          readonly checkUserAgent: 'absent' | 'undefined' | 'true' | 'false'
          readonly maxBodyBytes: CapChoice
          readonly allowedEndpoints: Allowed
      }
type DeliveryRequest =
    | { readonly odd: 'null' | 'no headers' | 'headers null' | 'headers without get' }
    | {
          readonly delivery: Delivery
          readonly method: Method
          readonly secret: SecretHeader
          readonly userAgent: UserAgent
          readonly endpoint: string
          readonly operation: string
          readonly body: string
          readonly contentLength: LengthChoice
          readonly chunks: 1 | 2 | 3
      }
type VerifyHistory = { readonly options: VerifyOptions; readonly request: DeliveryRequest }

const weighted = <T>(common: readonly T[], rare: readonly T[], ratio = 6): fc.Arbitrary<T> =>
    fc.oneof(
        { weight: ratio, arbitrary: fc.constantFrom(...common) },
        { weight: 1, arbitrary: fc.constantFrom(...rare) },
    )
const verifyHistory: fc.Arbitrary<VerifyHistory> = fc.record({
    options: fc.oneof(
        {
            weight: 20,
            arbitrary: fc.record({
                secret: weighted<OptionSecret>(['my-secret'], ['empty', 'blank', 'number'], 12),
                checkUserAgent: weighted<Checked['checkUserAgent']>(['absent'], ['undefined', 'true', 'false'], 3),
                maxBodyBytes: weighted<CapChoice>(
                    ['absent', 'undefined', 1, 8, 24, 64],
                    [0, -1, 1.5, '64', 'NaN', 'Infinity', 'beyond safe'],
                    8,
                ),
                allowedEndpoints: weighted<Allowed>(
                    ['absent'],
                    ['undefined', 'games', 'games and platforms', 'none', 'Games'],
                    3,
                ),
            }),
        },
        {
            weight: 1,
            arbitrary: fc.record({ odd: fc.constantFrom('null' as const, 'undefined' as const, 'text' as const) }),
        },
    ),
    request: fc.oneof(
        {
            weight: 20,
            arbitrary: fc.record({
                delivery: fc.constantFrom<Delivery>('Request', 'stream', 'text', 'object body', 'json'),
                method: weighted<Method>(['POST', 'absent'], ['post', 'GET', 'PUT'], 10),
                secret: weighted<SecretHeader>(
                    ['match'],
                    ['near', 'prefix', 'longer', 'upper', 'empty', 'missing'],
                    16,
                ),
                userAgent: weighted<UserAgent>(['bot'], ['lower', 'other', 'missing'], 16),
                endpoint: weighted(
                    ['games', 'padded Games', 'GAME_ENGINES', 'platforms', 'x1_y', 'a'],
                    ['digit first', 'hyphen', 'slash', 'empty', 'missing'],
                    12,
                ),
                operation: weighted(
                    ['create', 'update', 'delete', 'padded DELETE', 'Update'],
                    ['remove', 'empty', 'missing'],
                    12,
                ),
                body: fc.constantFrom(...Object.keys(BODIES)),
                contentLength: weighted<LengthChoice>(
                    ['absent', 'true'],
                    ['padded', 'huge', 'low', 'exponent', 'not a number', 'Infinity'],
                    3,
                ),
                chunks: fc.constantFrom<1 | 2 | 3>(1, 2, 3),
            }),
        },
        {
            weight: 1,
            arbitrary: fc.record({
                odd: fc.constantFrom(
                    'null' as const,
                    'no headers' as const,
                    'headers null' as const,
                    'headers without get' as const,
                ),
            }),
        },
    ),
})

// ---------------------------------------------------------------------------------------------------------------
// Deliveries: the model.

type Reading = {
    readonly text: number
    readonly json: number
    readonly reader: number
    readonly reads: number
    readonly releaseLocks: number
    readonly cancelled: string | false
}
const UNREAD: Reading = { text: 0, json: 0, reader: 0, reads: 0, releaseLocks: 0, cancelled: false }
const INVALID = (reason: string) => ({ resolved: { ok: false, reason } })

// The size of the chunks a stream of `bytes` bytes comes in.
function chunkSizes(bytes: number, chunks: number): number[] {
    const size = Math.ceil(bytes / chunks)
    const sizes: number[] = []
    for (let start = 0; start < bytes; start += size) sizes.push(Math.min(size, bytes - start))
    return sizes
}

function verifyModel(history: VerifyHistory): readonly Entry[] {
    const { options, request } = history
    const reading = (value: Reading): Entry => [
        'body',
        'odd' in request || request.delivery === 'Request' ? 'not observed' : value,
    ]
    if ('odd' in options) return [['result', { rejected: 'TypeError' }], reading(UNREAD)]
    const cap = capOf(options.maxBodyBytes)
    if (cap === undefined) return [['result', { rejected: 'TypeError' }], reading(UNREAD)]
    if ('odd' in request) return [['result', INVALID('INVALID_HEADERS')], reading(UNREAD)]

    const method = request.delivery === 'Request' && request.method === 'absent' ? 'GET' : request.method
    const expected = OPTION_SECRETS[options.secret]
    const sentSecret = SECRET_HEADERS[request.secret]
    const endpoint = ENDPOINT_HEADERS[request.endpoint]![1]
    const operation = OPERATION_HEADERS[request.operation]![1]
    const allowed = ALLOWED[options.allowedEndpoints]
    const reasons: string[] = []
    if (method !== 'absent' && method.toUpperCase() !== 'POST') reasons.push('INVALID_HEADERS')
    if (typeof expected !== 'string' || expected.trim() === '' || sentSecret !== expected)
        reasons.push('INVALID_SECRET')
    if (options.checkUserAgent !== 'false' && USER_AGENTS[request.userAgent] !== 'IGDB-Webhook-Bot')
        reasons.push('INVALID_USER_AGENT')
    if (endpoint === undefined || (allowed !== undefined && !allowed.includes(endpoint)) || operation === undefined)
        reasons.push('INVALID_HEADERS')
    if (reasons.length > 0) return [['result', choice(reasons.map((reason) => INVALID(reason)))], reading(UNREAD)]

    const body = BODIES[request.body]!
    const declared = lengthNumber(request.contentLength, body.bytes)
    if (declared !== undefined && declared > cap)
        return [
            ['result', INVALID('INVALID_BODY')],
            reading({ ...UNREAD, cancelled: request.delivery === 'stream' ? 'body' : false }),
        ]

    let read: Reading
    let over = false
    if (request.delivery === 'json') read = { ...UNREAD, json: 1 }
    else if (request.delivery === 'text' || request.delivery === 'object body') {
        read = { ...UNREAD, text: 1 }
        over = body.bytes > cap
    } else {
        // A stream is read chunk by chunk and cancelled at the first chunk that takes it over the cap.
        let total = 0
        let reads = 0
        for (const size of chunkSizes(body.bytes, request.chunks)) {
            reads += 1
            total += size
            if (total > cap) break
        }
        over = total > cap
        read = {
            ...UNREAD,
            reader: 1,
            reads: over ? reads : reads + 1,
            releaseLocks: 1,
            cancelled: over ? 'reader' : false,
        }
    }
    const object = request.body === 'id inherited' && request.delivery === 'json' ? {} : body.object
    if (over || object === undefined) return [['result', INVALID('INVALID_BODY')], reading(read)]
    if (operation === 'delete') {
        if (body.id === undefined) return [['result', INVALID('INVALID_BODY')], reading(read)]
        return [
            ['result', { resolved: { ok: true, event: { endpoint, operation, payload: { id: body.id } } } }],
            reading(read),
        ]
    }
    return [['result', { resolved: { ok: true, event: { endpoint, operation, payload: object } } }], reading(read)]
}

// ---------------------------------------------------------------------------------------------------------------
// Deliveries: the driver.

type Recorder = {
    text: number
    json: number
    reader: number
    reads: number
    releaseLocks: number
    cancelled: string | false
}
function streamOf(bytes: Uint8Array, chunks: number, recorder: Recorder, rejectCancel: boolean): object {
    const sizes = chunkSizes(bytes.byteLength, chunks)
    let offset = 0
    let index = 0
    return {
        cancel: () => {
            recorder.cancelled = 'body'
            return rejectCancel ? Promise.reject(new Error('cancel failed')) : Promise.resolve()
        },
        getReader: () => {
            recorder.reader += 1
            return {
                read: () => {
                    recorder.reads += 1
                    const size = sizes[index]
                    if (size === undefined) return Promise.resolve({ done: true, value: undefined })
                    index += 1
                    const value = bytes.slice(offset, offset + size)
                    offset += size
                    return Promise.resolve({ done: false, value })
                },
                cancel: () => {
                    recorder.cancelled = 'reader'
                    return rejectCancel ? Promise.reject(new Error('cancel failed')) : Promise.resolve()
                },
                releaseLock: () => {
                    recorder.releaseLocks += 1
                },
            }
        },
    }
}
function headersOf(request: Extract<DeliveryRequest, { delivery: Delivery }>, bytes: number): Record<string, string> {
    const entries: [string, string | undefined][] = [
        ['x-secret', SECRET_HEADERS[request.secret]],
        ['user-agent', USER_AGENTS[request.userAgent]],
        ['x-endpoint', ENDPOINT_HEADERS[request.endpoint]![0]],
        ['x-operation', OPERATION_HEADERS[request.operation]![0]],
        ['content-length', lengthHeader(request.contentLength, bytes)],
    ]
    return Object.fromEntries(entries.filter((entry): entry is [string, string] => entry[1] !== undefined))
}
function requestOf(request: DeliveryRequest, recorder: Recorder): unknown {
    if ('odd' in request) {
        if (request.odd === 'null') return null
        if (request.odd === 'no headers') return { method: 'POST', json: () => Promise.resolve({}) }
        if (request.odd === 'headers null') return { method: 'POST', headers: null, json: () => Promise.resolve({}) }
        return { method: 'POST', headers: { 'x-secret': SECRET }, json: () => Promise.resolve({}) }
    }
    const body = BODIES[request.body]!
    const headers = headersOf(request, body.bytes)
    if (request.delivery === 'Request') {
        const method = request.method === 'absent' ? undefined : request.method
        const bodied = method !== undefined && method.toUpperCase() !== 'GET'
        return new Request('https://hooks.example/igdb', {
            ...(method === undefined ? {} : { method }),
            headers,
            ...(bodied ? { body: body.text } : {}),
        })
    }
    const map = new Map(Object.entries(headers))
    const json = () => {
        recorder.json += 1
        if (request.body === 'id inherited') return Promise.resolve(Object.create({ id: 5 }) as unknown)
        return Promise.resolve().then(() => JSON.parse(body.text) as unknown)
    }
    const text = () => {
        recorder.text += 1
        return Promise.resolve(body.text)
    }
    return {
        ...(request.method === 'absent' ? {} : { method: request.method }),
        headers: { get: (name: string) => map.get(name) ?? null },
        ...(request.delivery === 'stream'
            ? {
                  body: streamOf(new TextEncoder().encode(body.text), request.chunks, recorder, request.body === 'big'),
                  text,
              }
            : request.delivery === 'text'
              ? { body: null, text }
              : request.delivery === 'object body'
                ? { body: {}, text }
                : {}),
        json,
    }
}
function optionsOf(options: VerifyOptions): unknown {
    if ('odd' in options) return options.odd === 'null' ? null : options.odd === 'text' ? SECRET : undefined
    return {
        secret: OPTION_SECRETS[options.secret],
        ...(options.checkUserAgent === 'absent'
            ? {}
            : {
                  checkUserAgent:
                      options.checkUserAgent === 'undefined' ? undefined : options.checkUserAgent === 'true',
              }),
        ...(options.maxBodyBytes === 'absent' ? {} : { maxBodyBytes: capValue(options.maxBodyBytes) }),
        ...(options.allowedEndpoints === 'absent' ? {} : { allowedEndpoints: ALLOWED[options.allowedEndpoints] }),
    }
}

type Delivered = Extract<DeliveryRequest, { delivery: Delivery }>
type Checked = Exclude<VerifyOptions, { odd: unknown }>
const DELIVERED: Delivered = {
    delivery: 'Request',
    method: 'POST',
    secret: 'match',
    userAgent: 'bot',
    endpoint: 'games',
    operation: 'update',
    body: 'record',
    contentLength: 'absent',
    chunks: 1,
}
const CHECKED: Checked = {
    secret: 'my-secret',
    checkUserAgent: 'absent',
    maxBodyBytes: 'absent',
    allowedEndpoints: 'absent',
}
const delivering = (request: Partial<Delivered>, options: Partial<Checked> = {}): VerifyHistory => ({
    options: { ...CHECKED, ...options },
    request: { ...DELIVERED, ...request },
})

const VERIFY_STATES = [
    'verified',
    'verified a delete',
    'header failed',
    'several headers failed',
    'body over the cap',
    'content-length over the cap',
    'body no JSON object',
    'delete id refused',
    'measured in bytes',
    'stream in chunks',
    'json only',
    'options wrong',
    'no request',
] as const
oracleProperty<VerifyHistory, readonly Entry[]>({
    id: 'webhooks/verify',
    owns: ['src/webhooks.ts'],
    work: { ratio: 1.02 },
    law: {
        statement:
            'For every request (a Web Standard Request, or an object with a body stream, with text(), or with json() only) and options: verifyWebhookRequest(request, options) rejects with a TypeError when options is no object or maxBodyBytes is neither undefined nor a positive safe integer; it resolves { ok: false, reason: "INVALID_HEADERS" } for a request with no headers.get(), a method other than POST (in any case), an X-Endpoint that trimmed and lower-cased is no endpoint name (a lower-case letter, then lower-case letters, digits and "_") or not in allowedEndpoints, or an X-Operation that trimmed and lower-cased is not create, update or delete; "INVALID_SECRET" when X-Secret does not match options.secret by verifyWebhookSecret; "INVALID_USER_AGENT" when User-Agent is not IGDB-Webhook-Bot and checkUserAgent is not false; any of them when several apply; and it reads the body only when none apply. Then it resolves "INVALID_BODY" without reading when a content-length header, trimmed, is a finite number over the cap (maxBodyBytes, 1048576 by default), and when the body read from the stream or text() is over the cap in UTF-8 bytes (a stream is cancelled at the first chunk that takes it over), or the body is no JSON object, or for delete has no own id that is a positive safe integer or decimal digits without a leading zero naming one; otherwise it resolves { ok: true, event: { endpoint, operation, payload } } with the trimmed lower-cased names and the parsed object, or { id } for delete.',
        authority:
            'IGDB API docs "Webhooks" (X-Secret, IGDB-Webhook-Bot, X-Endpoint, X-Operation, the { id } body of a delete); JSDoc of verifyWebhookRequest ("Validates HTTP method (POST), X-Secret (constant-time), User-Agent: IGDB-Webhook-Bot, X-Endpoint, X-Operation, and parses the bounded JSON body") and of VerifyWebhookOptions (checkUserAgent "Default: true", maxBodyBytes "before rejecting with INVALID_BODY. Default: 1_048_576", allowedEndpoints "lowercase"); README "Webhooks"; tests/webhooks.test.ts "verifies incoming webhook requests …" and "enforces POST method, body byte cap, string delete IDs, and header normalization …"; maintainer decision C6 (inherited properties are not read).',
        limits: "Which reason is answered when several apply, and the messages, are outside the law (B6). A request with neither a body stream nor text() is measured by its content-length header only, as json() gives no size: a design question. How a Web Standard Request reads its own body is the platform's, so only its result is observed.",
    },
    histories: {
        arbitrary: verifyHistory,
        runs: 400,
        fixedSeeds: SEEDS,
        states: VERIFY_STATES,
        constructed: [
            { name: 'update', enters: ['verified'], build: () => delivering({}) },
            {
                name: 'delete with a text id',
                enters: ['verified a delete', 'stream in chunks'],
                build: () =>
                    delivering(
                        {
                            delivery: 'stream',
                            endpoint: 'padded Games',
                            operation: 'padded DELETE',
                            body: 'id text',
                            chunks: 2,
                        },
                        { allowedEndpoints: 'games' },
                    ),
            },
            { name: 'wrong secret', enters: ['header failed'], build: () => delivering({ secret: 'near' }) },
            { name: 'other bot', enters: ['header failed'], build: () => delivering({ userAgent: 'other' }) },
            {
                name: 'other bot, check off',
                enters: ['verified'],
                build: () => delivering({ userAgent: 'other' }, { checkUserAgent: 'false' }),
            },
            {
                name: 'a GET',
                enters: ['header failed'],
                build: () => delivering({ delivery: 'stream', method: 'GET' }),
            },
            {
                name: 'a GET with a wrong secret',
                enters: ['header failed', 'several headers failed'],
                build: () => delivering({ delivery: 'stream', method: 'GET', secret: 'near' }),
            },
            {
                name: 'endpoint not allowed',
                enters: ['header failed'],
                build: () => delivering({ endpoint: 'platforms' }, { allowedEndpoints: 'games' }),
            },
            {
                name: 'over the cap',
                enters: ['body over the cap', 'stream in chunks'],
                build: () => delivering({ delivery: 'stream', body: 'big', chunks: 3 }, { maxBodyBytes: 64 }),
            },
            {
                name: 'content-length over the cap',
                enters: ['content-length over the cap'],
                build: () => delivering({ delivery: 'stream', contentLength: 'huge' }, { maxBodyBytes: 64 }),
            },
            {
                name: 'content-length over the cap without stream',
                enters: ['content-length over the cap'],
                build: () => delivering({ delivery: 'text', contentLength: 'huge' }, { maxBodyBytes: 64 }),
            },
            {
                name: 'cap of 1',
                enters: ['body over the cap'],
                build: () => delivering({ delivery: 'text', body: 'empty object' }, { maxBodyBytes: 1 }),
            },
            {
                name: 'unicode over the cap in bytes',
                enters: ['body over the cap', 'measured in bytes'],
                build: () => delivering({ delivery: 'text', body: 'unicode' }, { maxBodyBytes: 24 }),
            },
            {
                name: 'exactly the cap',
                enters: ['verified'],
                build: () => delivering({ delivery: 'stream', body: 'small' }, { maxBodyBytes: 8 }),
            },
            {
                name: 'text exactly the cap',
                enters: ['verified'],
                build: () => delivering({ delivery: 'text', body: 'small' }, { maxBodyBytes: 8 }),
            },
            {
                name: 'content-length exactly the cap',
                enters: ['verified'],
                build: () =>
                    delivering({ delivery: 'stream', body: 'small', contentLength: 'true' }, { maxBodyBytes: 8 }),
            },
            { name: 'an array body', enters: ['body no JSON object'], build: () => delivering({ body: 'array' }) },
            {
                name: 'zero-padded delete id',
                enters: ['delete id refused'],
                build: () => delivering({ operation: 'delete', body: 'id zero padded' }),
            },
            {
                name: 'inherited delete id',
                enters: ['delete id refused', 'json only'],
                build: () => delivering({ delivery: 'json', operation: 'delete', body: 'id inherited' }),
            },
            {
                name: 'delete with a single-digit text id and 1-char endpoint',
                enters: ['verified a delete', 'stream in chunks'],
                build: () =>
                    delivering(
                        {
                            delivery: 'stream',
                            endpoint: 'a',
                            operation: 'delete',
                            body: 'id 5 text',
                            chunks: 2,
                        },
                        { allowedEndpoints: 'absent' },
                    ),
            },
            {
                name: 'object body without getReader falls back to text()',
                enters: ['body over the cap'],
                build: () => delivering({ delivery: 'object body', body: 'big' }, { maxBodyBytes: 64 }),
            },
            { name: 'no positive cap', enters: ['options wrong'], build: () => delivering({}, { maxBodyBytes: 0 }) },
            {
                name: 'no options',
                enters: ['options wrong'],
                build: () => ({ ...delivering({}), options: { odd: 'undefined' } }),
            },
            {
                name: 'no request',
                enters: ['no request'],
                build: () => ({ ...delivering({}), request: { odd: 'null' } }),
            },
        ],
    },
    reached: (history) => {
        const states = new Set<string>()
        const { options, request } = history
        if ('odd' in options || capOf(options.maxBodyBytes) === undefined) return ['options wrong']
        if ('odd' in request) return ['no request']
        if (request.delivery === 'stream' && request.chunks > 1) states.add('stream in chunks')
        if (request.delivery === 'json') states.add('json only')
        const result = verifyModel(history)[0]![1]
        const answer = result as {
            resolved?: { ok: boolean; reason?: string; event?: { operation: string } }
            oneOf?: unknown[]
        }
        if (answer.oneOf !== undefined) states.add('several headers failed').add('header failed')
        const resolved = answer.resolved
        if (resolved?.ok === true) states.add(resolved.event?.operation === 'delete' ? 'verified a delete' : 'verified')
        if (
            resolved?.reason === 'INVALID_HEADERS' ||
            resolved?.reason === 'INVALID_SECRET' ||
            resolved?.reason === 'INVALID_USER_AGENT'
        )
            states.add('header failed')
        if (resolved?.reason === 'INVALID_BODY') {
            const body = BODIES[request.body]!
            const cap = capOf(options.maxBodyBytes)!
            const declared = lengthNumber(request.contentLength, body.bytes)
            if (declared !== undefined && declared > cap) states.add('content-length over the cap')
            else if (body.bytes > cap && request.delivery !== 'json') {
                states.add('body over the cap')
                if (body.text.length <= cap) states.add('measured in bytes')
            } else if (body.object === undefined) states.add('body no JSON object')
            else states.add('delete id refused')
        }
        return [...states]
    },
    model: verifyModel,
    driver: async (history, observe) => {
        const recorder: Recorder = { text: 0, json: 0, reader: 0, reads: 0, releaseLocks: 0, cancelled: false }
        const request = requestOf(history.request, recorder)
        let result: unknown
        try {
            result = {
                resolved: ownCopy(await verifyWebhookRequest(request as never, optionsOf(history.options) as never)),
            }
        } catch (error) {
            result = { rejected: errorClass(error) }
        }
        observe('result', result)
        observe(
            'body',
            'odd' in history.request || history.request.delivery === 'Request' ? 'not observed' : { ...recorder },
        )
    },
    check: (_history, observations, expected) =>
        compareTrace('webhooks/verify', observations, settleChoices(observations, expected)),
    calibrations: [
        {
            name: 'a GET verified',
            law: 'webhooks/verify',
            history: { constructed: 'a GET' },
            corrupt: (trace) =>
                replaceAt(trace, 'result', () => ({
                    resolved: {
                        ok: true,
                        event: { endpoint: 'games', operation: 'update', payload: BODIES.record!.object },
                    },
                })),
        },
        {
            name: 'the body read before the headers fail',
            law: 'webhooks/verify',
            history: { constructed: 'a GET with a wrong secret' },
            corrupt: (trace) => replaceAt(trace, 'body', () => ({ ...UNREAD, reader: 1, reads: 2, releaseLocks: 1 })),
        },
        {
            name: 'the cap counted in characters',
            law: 'webhooks/verify',
            history: { constructed: 'unicode over the cap in bytes' },
            corrupt: (trace) =>
                replaceAt(trace, 'result', () => ({
                    resolved: {
                        ok: true,
                        event: { endpoint: 'games', operation: 'update', payload: BODIES.unicode!.object },
                    },
                })),
        },
        {
            name: 'a stream read to its end',
            law: 'webhooks/verify',
            history: { constructed: 'over the cap' },
            corrupt: (trace) => replaceAt(trace, 'body', () => ({ ...UNREAD, reader: 1, reads: 4, releaseLocks: 1 })),
        },
        {
            name: 'a zero-padded id taken',
            law: 'webhooks/verify',
            history: { constructed: 'zero-padded delete id' },
            corrupt: (trace) =>
                replaceAt(trace, 'result', () => ({
                    resolved: { ok: true, event: { endpoint: 'games', operation: 'delete', payload: { id: 7 } } },
                })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The management client: the tables.

type ClientKind =
    | 'api'
    | 'proxy'
    | 'emulator'
    | 'null'
    | 'plain object'
    | 'forged internals'
    | 'forged primitive internals'
const BASE = { api: 'https://api.igdb.com/v4/', proxy: 'https://proxy.example/igdb/v4/' } as const
const AUTH = { authorization: 'Bearer token', clientId: 'id' }
const failure = (code: string, status?: number) => ({ class: 'IgdbError', code, phase: 'request', status })

// Webhook URLs: the value given and, when the rule accepts it, its form-encoded normalised URL.
const URLS: Readonly<Record<string, readonly [given: unknown, encoded: string | undefined]>> = {
    hook: ['https://example.com/hook', 'https%3A%2F%2Fexample.com%2Fhook'],
    normalised: ['https://EXAMPLE.com:443/a b?x=1', 'https%3A%2F%2Fexample.com%2Fa%2520b%3Fx%3D1'],
    query: ['https://example.com/hook?token=a&b=c', 'https%3A%2F%2Fexample.com%2Fhook%3Ftoken%3Da%26b%3Dc'],
    http: ['http://example.com/hook', undefined],
    ftp: ['ftp://example.com/hook', undefined],
    credentials: ['https://user:pass@example.com/hook', undefined],
    'user only': ['https://user@example.com/hook', undefined],
    'password only': ['https://:pass@example.com/hook', undefined],
    hash: ['https://example.com/hook#frag', undefined],
    'not a URL': ['not a url', undefined],
    blank: ['   ', undefined],
    'control character': ['https://example.com/\u0000hook', undefined],
    'unit sep': ['https://example.com/\u001fhook', undefined],
    tab: ['https://example.com/ho\tok', undefined],
    number: [5, undefined],
}
const METHODS: Readonly<Record<string, readonly [given: unknown, valid: boolean]>> = {
    create: ['create', true],
    update: ['update', true],
    delete: ['delete', true],
    Create: ['Create', false],
    remove: ['remove', false],
    empty: ['', false],
    number: [1, false],
}
// Webhook secrets: the value given and, when the rule accepts it, its form encoding.
const SECRETS: Readonly<Record<string, readonly [given: unknown, encoded: string | undefined]>> = {
    'top-secret': ['top-secret', 'top-secret'],
    'form characters': ['a b&=t', 'a+b%26%3Dt'],
    accented: ['ünï', '%C3%BCn%C3%AF'],
    empty: ['', undefined],
    blank: ['  ', undefined],
    'NUL inside': ['bad\u0000secret', undefined],
    'unit sep inside': ['bad\u001fsecret', undefined],
    'tab inside': ['tab\tsecret', undefined],
    DEL: ['del\u007f', undefined],
    number: [5, undefined],
}
const ENDPOINTS: Readonly<Record<string, readonly [given: unknown, valid: boolean]>> = {
    games: ['games', true],
    platforms: ['platforms', true],
    search: ['search', false],
    unknown: ['not_an_endpoint', false],
    'inherited name': ['toString', false],
    number: [5, false],
}
const IDS: Readonly<Record<string, readonly [given: unknown, valid: boolean]>> = {
    42: [42, true],
    1: [1, true],
    largest: [Number.MAX_SAFE_INTEGER, true],
    0: [0, false],
    '-1': [-1, false],
    1.5: [1.5, false],
    text: ['42', false],
    'beyond safe': [2 ** 53, false],
    NaN: [Number.NaN, false],
}
// Webhook records a reply may carry: their fields, which of them sit on the prototype, and the verdict.
const WEBHOOKS: Readonly<
    Record<string, { readonly own: object; readonly inherited?: object; readonly valid: boolean }>
> = {
    hook: { own: { id: 42, url: 'https://example.com/hook', category: 1, sub_category: 1, active: true }, valid: true },
    minimal: { own: { id: 1, url: '', active: false }, valid: true },
    'id zero': { own: { id: 0, url: 'u', active: true }, valid: false },
    'id negative': { own: { id: -1, url: 'u', active: true }, valid: false },
    'id beyond safe': { own: { id: 2 ** 53, url: 'u', active: true }, valid: false },
    'id text': { own: { id: '42', url: 'u', active: true }, valid: false },
    'id fraction': { own: { id: 1.5, url: 'u', active: true }, valid: false },
    'url number': { own: { id: 2, url: 5, active: true }, valid: false },
    'active text': { own: { id: 2, url: 'u', active: 'true' }, valid: false },
    'active missing': { own: { id: 2, url: 'u' }, valid: false },
    'id inherited': { own: { url: 'u', active: true }, inherited: { id: 42 }, valid: false },
}
type Reply =
    | { readonly webhooks: readonly string[] }
    | { readonly webhook: string }
    | { readonly text: 'OK' | 'blank' | 'not JSON' }
    | { readonly odd: 'null' | 'number' }
const TEXTS = { OK: 'OK', blank: '  ', 'not JSON': 'not json {' } as const

type Operation = 'register' | 'list' | 'get' | 'delete' | 'test'
type Params =
    | { readonly odd: 'null' | 'text' }
    | { readonly url: string; readonly method: string; readonly secret: string }
type ManageCall = {
    readonly op: Operation
    readonly endpoint: string
    readonly params: Params
    readonly id: string
    readonly entity: string
    readonly signal: 'none' | 'aborted'
    readonly status: 200 | 403 | 404
    readonly delivery: 'wire' | 'handed'
    readonly reply: Reply
}
type ManageHistory = { readonly client: ClientKind; readonly calls: readonly ManageCall[] }

const pick = (table: Readonly<Record<string, readonly [unknown, unknown]>>, ratio = 8): fc.Arbitrary<string> => {
    const labels = Object.keys(table)
    const valid = labels.filter((label) => table[label]![1] !== undefined && table[label]![1] !== false)
    const invalid = labels.filter((label) => !valid.includes(label))
    return weighted(valid, invalid, ratio)
}
const webhookLabel = weighted(
    ['hook', 'minimal'],
    Object.keys(WEBHOOKS).filter((label) => !WEBHOOKS[label]!.valid),
    10,
)
const manageCall: fc.Arbitrary<ManageCall> = fc.record({
    op: fc.constantFrom<Operation>('register', 'list', 'get', 'delete', 'test'),
    endpoint: pick(ENDPOINTS),
    params: fc.oneof(
        {
            weight: 20,
            arbitrary: fc.record({ url: pick(URLS, 16), method: pick(METHODS, 16), secret: pick(SECRETS, 16) }),
        },
        { weight: 1, arbitrary: fc.record({ odd: fc.constantFrom('null' as const, 'text' as const) }) },
    ),
    id: pick(IDS),
    entity: pick(IDS, 12),
    signal: weighted(['none' as const], ['aborted' as const], 12),
    status: weighted<200 | 403 | 404>([200], [403, 404], 10),
    delivery: fc.constantFrom('wire' as const, 'handed' as const),
    reply: fc.oneof(
        { weight: 8, arbitrary: fc.record({ webhook: webhookLabel }) },
        { weight: 8, arbitrary: fc.record({ webhooks: fc.array(webhookLabel, { maxLength: 3 }) }) },
        {
            weight: 2,
            arbitrary: fc.record({ text: fc.constantFrom('OK' as const, 'blank' as const, 'not JSON' as const) }),
        },
        { weight: 1, arbitrary: fc.record({ odd: fc.constantFrom('null' as const, 'number' as const) }) },
    ),
})
const manageHistory: fc.Arbitrary<ManageHistory> = fc.record({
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
                'forged primitive internals',
            ),
        },
    ),
    calls: fc.array(manageCall, { minLength: 1, maxLength: 3 }),
})

// ---------------------------------------------------------------------------------------------------------------
// The management client: the model.

// What a webhook record is once received: over the wire its inherited fields do not cross.
const ownFields = (label: string): object => ({ ...WEBHOOKS[label]!.own })
function replyValue(reply: Reply): { json?: unknown; text: string } {
    if ('text' in reply) return { text: TEXTS[reply.text] }
    if ('odd' in reply) return reply.odd === 'null' ? { json: null, text: 'null' } : { json: 5, text: '5' }
    const json = 'webhook' in reply ? ownFields(reply.webhook) : reply.webhooks.map(ownFields)
    return { json, text: JSON.stringify(json) }
}
function single(reply: Reply): unknown {
    if ('webhook' in reply)
        return WEBHOOKS[reply.webhook]!.valid
            ? { resolved: ownFields(reply.webhook) }
            : { rejected: failure('INVALID_RESPONSE') }
    if ('webhooks' in reply && reply.webhooks.length === 1 && WEBHOOKS[reply.webhooks[0]!]!.valid)
        return { resolved: ownFields(reply.webhooks[0]!) }
    return { rejected: failure('INVALID_RESPONSE') }
}
function answerOf(call: ManageCall): unknown {
    const reply = call.reply
    if (call.op === 'test') {
        // The test call answers with the JSON value of the reply, or its text when it is no JSON ('' when blank).
        const value = replyValue(reply)
        if ('text' in reply) return { resolved: reply.text === 'blank' ? '' : value.text }
        return { resolved: value.json }
    }
    if (call.op === 'list')
        return 'webhooks' in reply && reply.webhooks.every((label) => WEBHOOKS[label]!.valid)
            ? { resolved: reply.webhooks.map(ownFields) }
            : { rejected: failure('INVALID_RESPONSE') }
    return single(reply)
}
type Sent = {
    readonly method: string
    readonly path: string
    readonly contentType: string | null
    readonly body: string | null
}
function sentOf(call: ManageCall): Sent | undefined {
    const endpoint = ENDPOINTS[call.endpoint]!
    const id = IDS[call.id]!
    const entity = IDS[call.entity]!
    if (call.op === 'list') return { method: 'GET', path: 'webhooks/', contentType: null, body: null }
    if (call.op === 'get' || call.op === 'delete')
        return id[1]
            ? {
                  method: call.op === 'get' ? 'GET' : 'DELETE',
                  path: `webhooks/${String(id[0])}`,
                  contentType: null,
                  body: null,
              }
            : undefined
    if (call.op === 'test')
        return endpoint[1] && id[1] && entity[1]
            ? {
                  method: 'POST',
                  path: `${String(endpoint[0])}/webhooks/test/${String(id[0])}?entityId=${String(entity[0])}`,
                  contentType: null,
                  body: null,
              }
            : undefined
    const params = call.params
    if (!endpoint[1] || 'odd' in params) return undefined
    const url = URLS[params.url]![1]
    const method = METHODS[params.method]!
    const secret = SECRETS[params.secret]![1]
    if (url === undefined || !method[1] || secret === undefined) return undefined
    return {
        method: 'POST',
        path: `${String(endpoint[0])}/webhooks/`,
        contentType: 'application/x-www-form-urlencoded',
        body: `url=${url}&method=${String(method[0])}&secret=${secret}`,
    }
}
function manageModel(history: ManageHistory): readonly Entry[] {
    if (history.client !== 'api' && history.client !== 'proxy' && history.client !== 'emulator')
        return [['created', { threw: 'TypeError' }]]
    const base = history.client === 'proxy' ? BASE.proxy : BASE.api
    return [
        ['created', { returned: ['delete', 'get', 'list', 'register', 'test'] }],
        ...history.calls.flatMap((call, index): Entry[] => {
            const sent = sentOf(call)
            const faults: unknown[] = []
            if (sent === undefined) faults.push({ class: 'TypeError' })
            if (history.client === 'emulator') faults.push({ class: 'TypeError' })
            if (call.signal === 'aborted') faults.push(failure('ABORTED'))
            if (faults.length > 0 || sent === undefined)
                return [
                    [`requests ${index}`, []],
                    [`answer ${index}`, choice(faults.map((rejected) => ({ rejected })))],
                ]
            const { path, ...rest } = sent
            return [
                [`requests ${index}`, [{ ...rest, url: `${base}${path}`, ...AUTH }]],
                [
                    `answer ${index}`,
                    call.status === 200 ? answerOf(call) : { rejected: failure('HTTP_ERROR', call.status) },
                ],
            ]
        }),
    ]
}

// ---------------------------------------------------------------------------------------------------------------
// The management client: the driver.

// A Response whose json() hands the built value over as it is, as a custom fetch may.
class Handed extends Response {
    readonly #value: unknown
    constructor(value: unknown, text: string) {
        super(text, { headers: { 'content-type': 'application/json' } })
        this.#value = value
    }
    override json(): Promise<unknown> {
        return Promise.resolve(this.#value)
    }
}
const buildWebhook = (label: string): object =>
    Object.assign(
        Object.create(WEBHOOKS[label]!.inherited ?? Object.prototype) as object,
        structuredClone(WEBHOOKS[label]!.own),
    )
function responseOf(call: ManageCall): Response {
    if (call.status !== 200) return Response.json({ message: 'refused' }, { status: call.status })
    const reply = call.reply
    if ('text' in reply) return new Response(TEXTS[reply.text], { headers: { 'content-type': 'text/plain' } })
    if ('odd' in reply) return Response.json(reply.odd === 'null' ? null : 5)
    const value = 'webhook' in reply ? buildWebhook(reply.webhook) : reply.webhooks.map(buildWebhook)
    return call.delivery === 'handed' ? new Handed(value, JSON.stringify(value)) : Response.json(value)
}
function manageClientOf(kind: ClientKind, fetch: typeof globalThis.fetch): unknown {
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
    if (kind === 'forged primitive internals') return { [Symbol.for('@liry24/igdb/client-internals')]: 1 }
    return { [Symbol.for('@liry24/igdb/client-internals')]: null }
}
const urlOf = (input: string | URL | Request): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
const describeError = (error: unknown): unknown =>
    error instanceof IgdbError
        ? { class: errorClass(error), code: error.code, phase: error.phase, status: error.status }
        : { class: errorClass(error) }
function paramsOf(params: Params): unknown {
    if ('odd' in params) return params.odd === 'null' ? null : 'https://example.com/hook'
    return { url: URLS[params.url]![0], method: METHODS[params.method]![0], secret: SECRETS[params.secret]![0] }
}

async function runManage(history: ManageHistory, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
    let current: ManageCall | undefined
    let requests: unknown[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
        const headers = new Headers(init?.headers)
        requests.push({
            method: init?.method ?? 'GET',
            contentType: headers.get('content-type'),
            body: typeof init?.body === 'string' ? init.body : null,
            url: urlOf(input),
            authorization: headers.get('authorization'),
            clientId: headers.get('client-id'),
        })
        return responseOf(current!)
    }
    let webhooks: ReturnType<typeof createIgdbWebhooks>
    let methods: string[]
    try {
        webhooks = createIgdbWebhooks(manageClientOf(history.client, fetch) as IgdbClient)
        methods = Object.keys(webhooks)
    } catch (error) {
        observe('created', { threw: errorClass(error) })
        return
    }
    methods.sort()
    observe('created', { returned: methods })
    for (const [index, call] of history.calls.entries()) {
        current = call
        requests = []
        const options = call.signal === 'aborted' ? { signal: AbortSignal.abort() } : undefined
        const endpoint = ENDPOINTS[call.endpoint]![0] as never
        const id = IDS[call.id]![0] as never
        const runs: Record<Operation, () => Promise<unknown>> = {
            register: () => webhooks.register(endpoint, paramsOf(call.params) as never, options),
            list: () => webhooks.list(options),
            get: () => webhooks.get(id, options),
            delete: () => webhooks.delete(id, options),
            test: () => webhooks.test(endpoint, id, IDS[call.entity]![0] as never, options),
        }
        let answer: unknown
        try {
            answer = { resolved: ownCopy(await runs[call.op]()) }
        } catch (error) {
            answer = { rejected: describeError(error) }
        }
        observe(`requests ${index}`, requests)
        observe(`answer ${index}`, answer)
    }
}

const HOOK_PARAMS: Params = { url: 'hook', method: 'update', secret: 'top-secret' }
const CALL: ManageCall = {
    op: 'register',
    endpoint: 'games',
    params: HOOK_PARAMS,
    id: '42',
    entity: '1',
    signal: 'none',
    status: 200,
    delivery: 'wire',
    reply: { webhooks: ['hook'] },
}
const calling = (...calls: Partial<ManageCall>[]): ManageHistory => ({
    client: 'api',
    calls: calls.map((call) => ({ ...CALL, ...call })),
})

const MANAGE_STATES = [
    'registered',
    'listed',
    'got',
    'deleted',
    'tested with JSON',
    'tested with text',
    'argument refused',
    'URL refused',
    'secret refused',
    'reply refused',
    'refused by IGDB',
    'aborted',
    'emulator client',
    'no client',
    'through a proxy',
] as const
function manageReached(history: ManageHistory): string[] {
    const states = new Set<string>()
    if (!['api', 'proxy', 'emulator'].includes(history.client)) return ['no client']
    if (history.client === 'proxy') states.add('through a proxy')
    if (history.client === 'emulator') states.add('emulator client')
    for (const call of history.calls) {
        const sent = sentOf(call)
        if (call.signal === 'aborted') states.add('aborted')
        if (sent === undefined) {
            states.add('argument refused')
            if (call.op === 'register' && !('odd' in call.params) && ENDPOINTS[call.endpoint]![1]) {
                if (URLS[call.params.url]![1] === undefined) states.add('URL refused')
                if (SECRETS[call.params.secret]![1] === undefined) states.add('secret refused')
            }
        }
        if (sent === undefined || call.signal === 'aborted' || history.client === 'emulator') continue
        if (call.status !== 200) {
            states.add('refused by IGDB')
            continue
        }
        const answer = answerOf(call) as { resolved?: unknown }
        if (!('resolved' in answer)) {
            states.add('reply refused')
            continue
        }
        if (call.op === 'test') states.add('text' in call.reply ? 'tested with text' : 'tested with JSON')
        else states.add({ register: 'registered', list: 'listed', get: 'got', delete: 'deleted' }[call.op])
    }
    return [...states]
}

oracleProperty<ManageHistory, readonly Entry[]>({
    id: 'webhooks/manage',
    owns: ['src/webhooks-client.ts', 'src/client.ts'],
    law: {
        statement:
            'For every client (one made by createIgdbClient() through its default or another base URL, an emulator client, or something else) and every register, list, get, delete or test call with any arguments, status and reply: createIgdbWebhooks() throws a TypeError for anything but a client made by createIgdbClient(); a call whose endpoint is search or no IGDB endpoint, whose webhook or entity ID is no positive safe integer, or (register) whose url is no https URL without credentials, hash or control characters, whose method is not create, update or delete, or whose secret is no non-blank string without control characters, rejects with a TypeError and sends nothing, and so does any call on an emulator client; a signal aborted before the call rejects with IgdbError ABORTED and sends nothing. Otherwise it sends, with the client credentials: register POST {base}{endpoint}/webhooks/ with the form body url (normalised), method and secret; list GET {base}webhooks/; get GET and delete DELETE {base}webhooks/{id}; test POST {base}{endpoint}/webhooks/test/{id}?entityId={entityId}. A status other than 2xx rejects with IgdbError HTTP_ERROR and the status. register, get and delete resolve to the webhook when the reply is one webhook or an array of exactly one, list to the array when every item is a webhook (an own id that is a positive safe integer, an own string url and an own boolean active), and otherwise reject with IgdbError INVALID_RESPONSE; test resolves to the JSON value of the reply, its text when it is no JSON, or "" when it is blank.',
        authority:
            'IGDB API docs "Webhooks" (POST /v4/{endpoint}/webhooks/ with url, method and secret as form fields; GET /v4/webhooks/; GET and DELETE /v4/webhooks/{id}; POST /v4/{endpoint}/webhooks/test/{id}?entityId=); JSDoc of createIgdbWebhooks and IgdbWebhooksClient (@throws TypeError for an invalid endpoint, url, method or secret; IDs are positive integers); README "Webhooks"; tests/webhooks.test.ts "supports register, list, get, delete, and test via client.webhooks" and "hardens webhook registration URL/secret/endpoint validation and allows plain-text test responses"; maintainer decision C6 (inherited properties are not read).',
        limits: 'Which error a call rejects with when several are owed, and the messages, are outside the law (B6). A URL whose fragment is empty (a bare "#") passes the fragment check and is sent with its "#": a design question left out of the histories. How the client joins its base URL, retries and times out is the transport law.',
    },
    histories: {
        arbitrary: manageHistory,
        runs: 300,
        fixedSeeds: SEEDS,
        states: MANAGE_STATES,
        constructed: [
            { name: 'register', enters: ['registered'], build: () => calling({}) },
            {
                name: 'register normalised',
                enters: ['registered'],
                build: () =>
                    calling({
                        params: { url: 'normalised', method: 'create', secret: 'form characters' },
                        reply: { webhook: 'hook' },
                    }),
            },
            {
                name: 'manage',
                enters: ['listed', 'got', 'deleted'],
                build: () =>
                    calling(
                        { op: 'list', reply: { webhooks: ['hook', 'minimal'] } },
                        { op: 'get', reply: { webhook: 'hook' } },
                        { op: 'delete', reply: { webhooks: ['hook'] } },
                    ),
            },
            {
                name: 'test',
                enters: ['tested with text', 'tested with JSON'],
                build: () => calling({ op: 'test', reply: { text: 'OK' } }, { op: 'test', reply: { webhook: 'hook' } }),
            },
            {
                name: 'http URL',
                enters: ['argument refused', 'URL refused'],
                build: () => calling({ params: { ...HOOK_PARAMS, url: 'http' } }),
            },
            {
                name: 'URL with username',
                enters: ['argument refused', 'URL refused'],
                build: () => calling({ params: { ...HOOK_PARAMS, url: 'user only' } }),
            },
            {
                name: 'URL with password',
                enters: ['argument refused', 'URL refused'],
                build: () => calling({ params: { ...HOOK_PARAMS, url: 'password only' } }),
            },
            {
                name: 'URL with hash',
                enters: ['argument refused', 'URL refused'],
                build: () => calling({ params: { ...HOOK_PARAMS, url: 'hash' } }),
            },
            {
                name: 'tab in a URL',
                enters: ['argument refused', 'URL refused'],
                build: () => calling({ params: { ...HOOK_PARAMS, url: 'tab' } }),
            },
            {
                name: 'NUL in a secret',
                enters: ['argument refused', 'secret refused'],
                build: () => calling({ params: { ...HOOK_PARAMS, secret: 'NUL inside' } }),
            },
            { name: 'webhook ID zero', enters: ['argument refused'], build: () => calling({ op: 'get', id: '0' }) },
            {
                name: 'two webhooks for one',
                enters: ['reply refused'],
                build: () => calling({ op: 'get', reply: { webhooks: ['hook', 'minimal'] } }),
            },
            {
                name: 'inherited id',
                enters: ['reply refused'],
                build: () => calling({ op: 'get', delivery: 'handed', reply: { webhook: 'id inherited' } }),
            },
            { name: 'not found', enters: ['refused by IGDB'], build: () => calling({ op: 'list', status: 404 }) },
            { name: 'aborted', enters: ['aborted'], build: () => calling({ op: 'list', signal: 'aborted' }) },
            {
                name: 'emulator',
                enters: ['emulator client'],
                build: () => ({ ...calling({ op: 'list' }), client: 'emulator' }),
            },
            {
                name: 'forged client',
                enters: ['no client'],
                build: () => ({ ...calling({}), client: 'forged internals' }),
            },
            {
                name: 'forged primitive client',
                enters: ['no client'],
                build: () => ({ ...calling({}), client: 'forged primitive internals' }),
            },
            {
                name: 'through a proxy',
                enters: ['through a proxy', 'registered', 'tested with JSON'],
                build: () => ({ ...calling({}, { op: 'test', reply: { odd: 'null' } }), client: 'proxy' }),
            },
        ],
    },
    reached: manageReached,
    model: manageModel,
    driver: runManage,
    check: (_history, observations, expected) =>
        compareTrace('webhooks/manage', observations, settleChoices(observations, expected)),
    calibrations: [
        {
            name: 'an http URL registered',
            law: 'webhooks/manage',
            history: { constructed: 'http URL' },
            corrupt: (trace) => replaceAt(trace, 'answer 0', () => ({ resolved: ownFields('hook') })),
        },
        {
            name: 'the URL sent as given',
            law: 'webhooks/manage',
            history: { constructed: 'register normalised' },
            corrupt: (trace) =>
                replaceAt(trace, 'requests 0', (value) =>
                    (value as { body: string }[]).map((request) => ({
                        ...request,
                        body: 'url=https%3A%2F%2FEXAMPLE.com%3A443%2Fa+b%3Fx%3D1&method=create&secret=a+b%26%3Dt',
                    })),
                ),
        },
        {
            name: 'an inherited id read',
            law: 'webhooks/manage',
            history: { constructed: 'inherited id' },
            corrupt: (trace) => replaceAt(trace, 'answer 0', () => ({ resolved: { url: 'u', active: true } })),
        },
        {
            name: 'a plain-text test refused',
            law: 'webhooks/manage',
            history: { constructed: 'test' },
            corrupt: (trace) => replaceAt(trace, 'answer 0', () => ({ rejected: failure('INVALID_RESPONSE') })),
        },
    ],
})
