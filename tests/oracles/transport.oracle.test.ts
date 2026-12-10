/*
This oracle owns the network client's promises: which options createIgdbClient accepts, the request it sends, how each
upstream reply becomes rows or an IgdbError, how it gets, reuses, shares and refreshes a Twitch token, and how a
deadline or an abort ends a request. It checks what a client built by createIgdbClient does with a scripted fetch on a
controlled clock, and owns `src/transport.ts`, `src/errors.ts` and `src/client.ts`.

```ts
const igdb = createIgdbClient({ clientId, clientSecret, fetch, timeout: 50 })
await igdb.query('games').fields('id') // POST id.twitch.tv/oauth2/token, then POST api.igdb.com/v4/games 'fields id;'
// 429 with Retry-After: 120 -> IgdbError { code: 'HTTP_ERROR', phase: 'request', status: 429, retryAfter: 120 }
```

The laws. Options: createIgdbClient throws a TypeError exactly when an option breaks its documented rule (IgdbClientOptions
and its TypeError messages; an option set to undefined is one not given), and client.query accepts exactly the
endpoints of src/schema.ts EndpointMap; the transport itself sends nothing for an endpoint that is not a lowercase
identifier. Outcomes: a request is one POST to https://api.igdb.com/v4/<endpoint> with Client-ID, Bearer token and
text/plain headers, the query text as body and manual redirects; a 2xx JSON list of objects is the answer, and every
other reply is an IgdbError whose code, phase, status and retryAfter follow src/errors.ts (Retry-After in
seconds, an HTTP date counted from now); the body of a reply that is not read is cancelled. Tokens: with a client
secret, a token comes from one POST to https://id.twitch.tv/oauth2/token, is valid until issue + lifetime - min(60 s,
lifetime / 10), is reused while valid (from the client, or from the token cache under the key
igdb:token:v1:<SHA-256 of the clientId length, ':', clientId, ':', clientSecret>, derived once), is shared by concurrent requests when dedupeAuth
(default: on without a token cache), and after a 401 is dropped and fetched again once, never more. Deadlines: a
request ends at its timeout (default the client's, default 10 s) or its signal's abort with TIMEOUT or ABORTED in the
phase it was in, even when fetch ignores the signal, a caller's abort or deadline does not cancel a token fetch it shares
with others, and an ended request leaves no listener on its signal and no timer but a shared fetch's. Workers: on
Cloudflare Workers, clients with a client secret and no token cache share one memory token cache per fetch function. The
memory token cache returns a copy of a token until its expiry and holds at most 64 keys, dropping the oldest.

How the oracle knows. The fetch double answers from a script per URL, after a delay on the oracle clock or never, and
records every call and what became of its body. A store double holds one token under any key, answering at once, as a
promise, or after 5 ms. Aborts come at a time, or at a moment the doubles mark: a body read, a cache deletion. The driver
runs each request to its end on the clock, then waits until the next start time. The model walks the same script with
the rules above, keeping the client's token, its cache, its key and any shared token fetch.

Limits. Times never tie. Decimal Retry-After values are read as seconds (current
design). Requests of one client run one after another (a shared token fetch may outlive its caller); the races of
requests that overlap are the concurrency law's, which starts them together.
*/
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import { oracleProperty, useOracleClock, violation } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbClient } from '../../src/client.ts'
import { endpoints as ALL_ENDPOINTS } from '../../src/endpoints.ts'
import { IgdbError, type IgdbErrorCode } from '../../src/errors.ts'
import {
    createMemoryTokenCache,
    createRateLimiter,
    createTransport,
    getIgdbAccessToken,
    type IgdbClientOptions,
    type IgdbRetryContext,
    type IgdbToken,
    type RequestOptions,
    type IgdbTokenCache,
} from '../../src/transport.ts'
import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

type Observe = (checkpoint: string, value: unknown) => void
const EPOCH = Date.UTC(2026, 0, 1)
const DEFAULT_TIMEOUT = 10_000
const CLIENT_ID = 'cid'
const SECRET = 'sec-ret'
const STATIC_TOKEN = 'static-token'
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token'
const API_URL = 'https://api.igdb.com/v4/games'
const QUERY_TEXT = 'fields id;'

// ---------------------------------------------------------------------------------------------------------------
// Replies the fetch double gives, and what each one means.

const RETRY_AFTER = {
    none: { header: undefined, seconds: undefined },
    '120': { header: '120', seconds: 120 },
    ' 7 ': { header: ' 7 ', seconds: 7 },
    '1.5': { header: '1.5', seconds: 1.5 },
    '-1': { header: '-1', seconds: undefined },
    '1e3': { header: '1e3', seconds: undefined },
    empty: { header: '', seconds: undefined },
    // HTTP dates, counted from the moment the reply arrives.
    'date +100 s': { header: 'Thu, 01 Jan 2026 00:01:40 GMT', date: Date.UTC(2026, 0, 1, 0, 1, 40) },
    'past date': { header: 'Wed, 31 Dec 2025 23:59:00 GMT', date: Date.UTC(2025, 11, 31, 23, 59) },
    garbage: { header: 'soon', seconds: undefined },
} as const
type RetryKey = keyof typeof RETRY_AFTER
const TOKEN_BODIES = {
    'token A, 1 h': { access_token: 'tok-A', expires_in: 3600 },
    'token B, 1 s': { access_token: 'tok-B', expires_in: 1 },
    'token C, 100 s': { access_token: 'tok-C', expires_in: 100 },
    'empty token': { access_token: ' ', expires_in: 3600 },
    'token with a line break': { access_token: 'a\nb', expires_in: 3600 },
    'zero lifetime': { access_token: 'tok-Z', expires_in: 0 },
    'text lifetime': { access_token: 'tok-Z', expires_in: '3600' },
    'endless lifetime': { access_token: 'tok-Z', expires_in: 1e308 },
    'no token': { expires_in: 3600 },
    null: null,
} as const
type TokenBody = keyof typeof TOKEN_BODIES
const API_BODIES = {
    'one row': [{ id: 1 }],
    'no rows': [],
    'not a list': { id: 1 },
    'a number row': [1],
    'a null row': [null],
} as const
type ApiBody = keyof typeof API_BODIES

type Reply =
    | { readonly kind: 'json'; readonly body: string; readonly delay: 0 | 30 }
    | { readonly kind: 'status'; readonly status: number; readonly retryAfter: RetryKey; readonly delay: 0 | 30 }
    // Status 0 is an opaque redirect, which has no body.
    | { readonly kind: 'redirect'; readonly status: 300 | 302 | 0; readonly delay: 0 | 30 }
    | { readonly kind: 'invalid json'; readonly delay: 0 | 30 }
    | { readonly kind: 'network error'; readonly delay: 0 | 30 }
    // A 401 that comes as another client stores a fresh token under the same key.
    | { readonly kind: 'rival refresh'; readonly delay: 0 | 30 }
    | { readonly kind: 'hang'; readonly honorsAbort: boolean }
const DELAY = fc.constantFrom(0 as const, 30 as const)
const statusReply = (statuses: readonly number[]) =>
    fc.record({
        kind: fc.constant('status' as const),
        status: fc.constantFrom(...statuses),
        retryAfter: fc.constantFrom(...(Object.keys(RETRY_AFTER) as RetryKey[])),
        delay: DELAY,
    })
const failureReply = fc.oneof(
    statusReply([400, 401, 404, 429, 500, 503]),
    fc.record({
        kind: fc.constant('redirect' as const),
        status: fc.constantFrom(300 as const, 302 as const, 0 as const),
        delay: DELAY,
    }),
    fc.record({ kind: fc.constant('invalid json' as const), delay: DELAY }),
    fc.record({ kind: fc.constant('network error' as const), delay: DELAY }),
)
const hang = fc.record({ kind: fc.constant('hang' as const), honorsAbort: fc.boolean() })
const jsonReply = <K extends string>(bodies: readonly K[]) =>
    fc.record({ kind: fc.constant('json' as const), body: fc.constantFrom(...bodies), delay: DELAY })
const tokenReply = (weights: { fail: number; hang: number }) =>
    fc.oneof(
        { weight: 6, arbitrary: jsonReply(Object.keys(TOKEN_BODIES)) },
        { weight: weights.fail, arbitrary: failureReply },
        { weight: weights.hang, arbitrary: hang },
    )
const apiReply = (weights: { ok: number; unauthorized: number; fail: number; hang: number }) =>
    fc.oneof(
        { weight: weights.ok, arbitrary: jsonReply(Object.keys(API_BODIES)) },
        { weight: weights.unauthorized, arbitrary: statusReply([401]) },
        {
            weight: weights.unauthorized,
            arbitrary: fc.record({ kind: fc.constant('rival refresh' as const), delay: DELAY }),
        },
        { weight: weights.fail, arbitrary: failureReply },
        { weight: weights.hang, arbitrary: hang },
    )
// When a script runs out: a fresh token for an hour, and one row.
const SPARE_TOKEN: Reply = { kind: 'json', body: 'spare', delay: 0 }
const SPARE_ROWS: Reply = { kind: 'json', body: 'one row', delay: 0 }
const replyBody = (reply: Reply, url: string): unknown =>
    reply.kind !== 'json'
        ? undefined
        : reply.body === 'spare'
          ? { access_token: 'tok-spare', expires_in: 3600 }
          : url === TOKEN_URL
            ? TOKEN_BODIES[reply.body as TokenBody]
            : API_BODIES[reply.body as ApiBody]

// ---------------------------------------------------------------------------------------------------------------
// One client and its requests.

type CacheKind = 'none' | 'memory' | 'sync' | 'async' | 'slow'
type Seed = 'empty' | 'valid' | 'expired' | 'blank token' | 'token with a line break' | 'not a token'
// Moments the doubles mark, at which a request can be aborted.
const ABORT_EVENTS = ['when a body is read', 'when the cache reads', 'when the cache deletes'] as const
type AbortEvent = (typeof ABORT_EVENTS)[number]
type Request = {
    // Start time from the beginning of the history; a request starts no earlier than the previous one ends.
    readonly start: number
    readonly timeout: 20 | 50 | null
    readonly abort: 'before' | 7 | 43 | AbortEvent | null
}
const isAbortEvent = (abort: Request['abort']): abort is AbortEvent => typeof abort === 'string' && abort !== 'before'
type TransportHistory = {
    readonly credential: 'access token' | 'client secret'
    readonly cache: CacheKind
    readonly seed: Seed
    readonly dedupeAuth: boolean | null
    // Whether the runtime has Web Crypto, which the token cache key needs: always, never, or from the second request on.
    readonly crypto: 'present' | 'missing' | 'installed later'
    readonly timeout: 50 | 110 | null
    readonly failDelete?: true
    readonly requests: readonly Request[]
    readonly tokenReplies: readonly Reply[]
    readonly apiReplies: readonly Reply[]
}

const SEEDED: Record<Seed, unknown> = {
    empty: undefined,
    valid: { accessToken: 'tok-seed', expiresAt: EPOCH + 3_600_000 },
    expired: { accessToken: 'tok-old', expiresAt: EPOCH },
    'blank token': { accessToken: ' ', expiresAt: EPOCH + 3_600_000 },
    'token with a line break': { accessToken: 'tok\nseed', expiresAt: EPOCH + 3_600_000 },
    'not a token': 'tok-seed',
}
// The stores the double holds, whose content the oracle reads; the memory cache is the library's own.
const STORES: ReadonlySet<CacheKind> = new Set<CacheKind>(['sync', 'async', 'slow'])
// How long a slow store takes for each operation.
const SLOW = 5
// The token another client stores when the API refuses with 'rival refresh'.
const RIVAL = { accessToken: 'tok-rival', expiresAt: EPOCH + 7_200_000 }
// The token cache key for CLIENT_ID and SECRET (src/vitehub/types.ts: `igdb:token:v1:<SHA-256 of the client ID and secret>`).
const KEY = `igdb:token:v1:${createHash('sha256').update(`${CLIENT_ID.length}:${CLIENT_ID}:${SECRET}`).digest('hex')}`

// ---------------------------------------------------------------------------------------------------------------
// The model.

type Token = { readonly accessToken: string; readonly expiresAt: number; readonly serial: number }
type Failure = {
    readonly code: string
    readonly phase: 'auth' | 'request'
    readonly status?: number
    readonly retryAfter?: number
}
type Outcome = { readonly rows: unknown } | { readonly error: Failure }
// What became of a reply's body: read, cancelled, or never there (no reply, an opaque redirect, a failed fetch).
type Body = 'read' | 'cancelled' | 'none'
type Call = { readonly url: string; readonly at: number; readonly sent: unknown; body: Body }
// What each call sends: POST, manual redirects, a signal; the credentials form to Twitch, the query text with headers to IGDB.
const TOKEN_FORM = `client_id=${CLIENT_ID}&client_secret=${SECRET}&grant_type=client_credentials`
const sent = (url: string, authorization?: string): unknown => ({
    method: 'POST',
    redirect: 'manual',
    signal: true,
    ...(url === TOKEN_URL
        ? { body: TOKEN_FORM }
        : {
              body: QUERY_TEXT,
              headers: { 'Client-ID': CLIENT_ID, Authorization: authorization, 'Content-Type': 'text/plain' },
          }),
})
// A reply the client uses is read; one it refuses is cancelled, so the connection is freed.
const READ: ReadonlySet<Reply['kind']> = new Set<Reply['kind']>(['json', 'invalid json'])
const bodyOf = (reply: Reply): Body =>
    READ.has(reply.kind)
        ? 'read'
        : reply.kind === 'status' || reply.kind === 'rival refresh' || (reply.kind === 'redirect' && reply.status !== 0)
          ? 'cancelled'
          : 'none'

// A failure as an IgdbError shows it; its message wording is outside the laws (maintainer decision D10).
function described(failure: Failure): Record<string, unknown> {
    return {
        name: 'IgdbError',
        igdb: failure.code,
        phase: failure.phase,
        status: failure.status,
        retryAfter: failure.retryAfter,
    }
}
const isList = (value: unknown): boolean =>
    Array.isArray(value) && value.every((row) => typeof row === 'object' && row !== null && !Array.isArray(row))
// A token reply's meaning: a token valid for its lifetime less a margin of a tenth, at most a minute.
function tokenFrom(body: unknown, now: number, serial: number): Token | undefined {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
    const record = body as { access_token?: unknown; expires_in?: unknown }
    const token = record.access_token
    const seconds = record.expires_in
    if (typeof token !== 'string' || token.trim() === '' || /[\r\n]/u.test(token)) return undefined
    if (typeof seconds !== 'number' || !Number.isFinite(seconds * 1000) || seconds <= 0) return undefined
    const lifetime = seconds * 1000
    return { accessToken: token, expiresAt: now + lifetime - Math.min(60_000, lifetime / 10), serial }
}
const usable = (value: unknown, now: number): value is { accessToken: string; expiresAt: number } => {
    if (typeof value !== 'object' || value === null) return false
    const { accessToken, expiresAt } = value as { accessToken?: unknown; expiresAt?: unknown }
    return (
        typeof accessToken === 'string' &&
        accessToken.trim() !== '' &&
        !/[\r\n]/u.test(accessToken) &&
        typeof expiresAt === 'number' &&
        Number.isFinite(expiresAt) &&
        expiresAt > now
    )
}

type Deadline = { readonly at: number; readonly code: string }
type Moment = { readonly event: AbortEvent; readonly at: number }
// Token work runs under a request's own deadline, or inside a shared fetch, whose moments the requests waiting see.
type Context = { readonly deadline: Deadline; readonly moments?: Moment[] }
// A token fetch shared by the requests that need a token meanwhile; what it leaves behind takes effect when it ends.
type Shared = {
    readonly startedBy: number
    readonly startedAt: number
    readonly completesAt: number
    readonly result: Token | Failure
    readonly moments: readonly Moment[]
    readonly apply: () => void
}
const KEY_UNAVAILABLE: Failure = { code: 'NETWORK_ERROR', phase: 'auth' }
const ABORTED_AUTH: Failure = { code: 'ABORTED', phase: 'auth' }
class TransportModel {
    now = EPOCH
    readonly calls: Call[] = []
    readonly tokens: Reply[]
    readonly answers: Reply[]
    cached: Token | undefined
    store: unknown
    // What happens later than the model's clock (a shared fetch is worked out at its start): calls are made, store writes
    // land when their operation completes, a reply's body is read or cancelled when the reply comes.
    readonly effects: { readonly at: number; readonly apply: () => void }[] = []
    pending: Shared | undefined
    serial = 0
    // The request being run, and the event that aborts it until it comes.
    index = 0
    event: AbortEvent | undefined
    readonly fired: AbortEvent[] = []
    // Whether an abort came as a token refused twice left the cache.
    abortedAtFinalEviction = false
    // Whether an abort came as a store that answers at once handed over a token: the request sees it before the API call.
    abortSeen = false
    keyed = false
    digests = 0
    // Whether something ended at the very moment of a deadline: the order is then the clock's, which no law decides.
    tied = false
    constructor(readonly history: TransportHistory) {
        this.tokens = [...history.tokenReplies]
        this.answers = [...history.apiReplies]
        this.store = STORES.has(history.cache) ? SEEDED[history.seed] : undefined
    }
    get secret() {
        return this.history.credential === 'client secret'
    }
    get dedupe() {
        return this.history.dedupeAuth ?? this.history.cache === 'none'
    }
    get clientTimeout() {
        return this.history.timeout ?? DEFAULT_TIMEOUT
    }
    get storeTime() {
        return this.history.cache === 'slow' ? SLOW : 0
    }
    // A store that answers at once has answered by the time an abort that came as it worked is seen.
    get answersAtOnce() {
        return this.history.cache === 'sync' || this.history.cache === 'memory'
    }
    later(at: number, apply: () => void): void {
        const after = this.effects.findIndex((effect) => effect.at > at)
        this.effects.splice(after === -1 ? this.effects.length : after, 0, { at, apply })
    }
    write(value: unknown, at = this.now + this.storeTime): void {
        this.later(at, () => {
            this.store = value
        })
    }
    settle(): void {
        while (this.effects.length > 0 && this.effects[0]!.at <= this.now) this.effects.shift()!.apply()
        if (this.pending && this.pending.completesAt <= this.now) {
            this.pending.apply()
            this.pending = undefined
        }
    }
    read(): unknown {
        this.settle()
        return this.store
    }
    // Waits for an operation that takes ms; false when the deadline comes first, and the clock is then at the deadline.
    wait(ms: number, deadline: Deadline): boolean {
        if (this.now + ms === deadline.at) this.tied = true
        if (this.now + ms > deadline.at) {
            this.now = deadline.at
            return false
        }
        this.now += ms
        return true
    }
    // Whether an event aborts the running request now; inside a shared fetch it is kept for the requests that wait.
    fires(event: AbortEvent, context: Context): boolean {
        if (context.moments) {
            context.moments.push({ event, at: this.now })
            return false
        }
        if (this.event !== event) return false
        this.event = undefined
        this.fired.push(event)
        return true
    }
    // The cache key is derived once, the first time it is needed with Web Crypto there.
    key(): boolean {
        const crypto =
            this.history.crypto === 'present' || (this.history.crypto === 'installed later' && this.index > 0)
        if (!this.keyed && crypto) {
            this.keyed = true
            this.digests += 1
        }
        return this.keyed
    }
    fetchAt(url: string, authorization?: string): { reply: Reply; endsAt: number; call: Call } {
        const queue = url === TOKEN_URL ? this.tokens : this.answers
        const reply = queue.shift() ?? (url === TOKEN_URL ? SPARE_TOKEN : SPARE_ROWS)
        const call: Call = { url, at: this.now - EPOCH, sent: sent(url, authorization), body: 'none' }
        this.later(this.now, () => this.calls.push(call))
        return { reply, endsAt: reply.kind === 'hang' ? Number.POSITIVE_INFINITY : this.now + reply.delay, call }
    }
    // A reply that came in time: its body's fate, and whether reading it aborts the request.
    arrive(call: Call, reply: Reply, context: Context): boolean {
        this.later(this.now, () => {
            call.body = bodyOf(reply)
        })
        return READ.has(reply.kind) && this.fires('when a body is read', context)
    }
    meaning(reply: Reply, url: string, phase: 'auth' | 'request'): { body: unknown } | { error: Failure } {
        if (reply.kind === 'json') return { body: replyBody(reply, url) }
        if (reply.kind === 'invalid json') return { error: { code: 'INVALID_RESPONSE', phase } }
        if (reply.kind === 'rival refresh') return { error: { code: 'HTTP_ERROR', phase, status: 401 } }
        if (reply.kind === 'status') {
            const retry: { readonly seconds?: number | undefined; readonly date?: number | undefined } =
                RETRY_AFTER[reply.retryAfter]
            const seconds = retry.date === undefined ? retry.seconds : Math.max(0, (retry.date - this.now) / 1000)
            return {
                error: {
                    code: 'HTTP_ERROR',
                    phase,
                    status: reply.status,
                    ...(seconds === undefined ? {} : { retryAfter: seconds }),
                },
            }
        }
        return { error: { code: 'NETWORK_ERROR', phase } }
    }
    acquire(context: Context): Token | Failure {
        const { reply, endsAt, call } = this.fetchAt(TOKEN_URL)
        if (!this.wait(endsAt - this.now, context.deadline)) return { code: context.deadline.code, phase: 'auth' }
        if (this.arrive(call, reply, context)) return ABORTED_AUTH
        const meaning = this.meaning(reply, TOKEN_URL, 'auth')
        if ('error' in meaning) return meaning.error
        this.serial += 1
        return tokenFrom(meaning.body, this.now, this.serial) ?? { code: 'INVALID_RESPONSE', phase: 'auth' }
    }
    // A token from the cache unless it is the one just refused; otherwise a new one, which is stored.
    readOrAcquire(context: Context, stale: string | undefined): Token | Failure {
        if (!this.key()) return KEY_UNAVAILABLE
        const cut = (): Failure => ({ code: context.deadline.code, phase: 'auth' })
        const existing = this.read()
        if (this.fires('when the cache reads', context)) {
            // From a store that answers at once, the token it handed over goes to the request, which sees the abort before
            // the API call; otherwise the request ends before any token fetch, a refused token still evicted.
            if (!this.answersAtOnce) return ABORTED_AUTH
            if (usable(existing, this.now) && existing.accessToken !== stale) {
                this.abortSeen = true
                return { ...existing, serial: -1 }
            }
            if (stale !== undefined) this.write(undefined)
            return ABORTED_AUTH
        }
        if (!this.wait(this.storeTime, context.deadline)) return cut()
        if (usable(existing, this.now) && existing.accessToken !== stale) return { ...existing, serial: -1 }
        if (stale !== undefined) {
            this.write(undefined)
            if (this.fires('when the cache deletes', context)) return ABORTED_AUTH
            if (!this.wait(this.storeTime, context.deadline)) return cut()
        }
        const result = this.acquire(context)
        if (!('accessToken' in result)) return result
        this.write({ accessToken: result.accessToken, expiresAt: result.expiresAt })
        return this.wait(this.storeTime, context.deadline) ? result : cut()
    }
    startShared(stale: string | undefined): Shared {
        const startedAt = this.now
        const moments: Moment[] = []
        const context = { deadline: { at: startedAt + this.clientTimeout, code: 'TIMEOUT' }, moments }
        const result = this.history.cache === 'none' ? this.acquire(context) : this.readOrAcquire(context, stale)
        const completesAt = this.now
        this.now = startedAt
        return {
            startedBy: this.index,
            startedAt,
            completesAt,
            result,
            moments,
            apply: () => {
                if (this.history.cache === 'none' && 'accessToken' in result) this.cached = result
            },
        }
    }
    token(deadline: Deadline, stale: string | undefined): Token | Failure {
        if (!this.secret) return { accessToken: STATIC_TOKEN, expiresAt: Number.POSITIVE_INFINITY, serial: 0 }
        if (this.history.cache === 'none' && this.cached && this.cached.expiresAt > this.now) return this.cached
        if (!this.dedupe) {
            if (this.history.cache !== 'none') return this.readOrAcquire({ deadline }, stale)
            const result = this.acquire({ deadline })
            if ('accessToken' in result) this.cached = result
            return result
        }
        if (this.history.cache !== 'none' && this.pending) {
            const joined = this.await(this.pending, deadline)
            if (!('accessToken' in joined) || joined.accessToken !== stale) return joined
        }
        this.pending ??= this.startShared(stale)
        return this.await(this.pending, deadline)
    }
    // A request waiting for a shared fetch: it ends at its deadline, or at its abort event inside the fetch.
    await(shared: Shared, deadline: Deadline): Token | Failure {
        const joinedAt = this.now
        // What happens at the very moment a request starts has happened before it.
        const hit = shared.moments.find(
            (moment) =>
                moment.event === this.event &&
                (shared.startedBy === this.index ? moment.at >= joinedAt : moment.at > joinedAt),
        )
        if (shared.completesAt === deadline.at || hit?.at === deadline.at) this.tied = true
        if (hit && hit.at < deadline.at) {
            this.fired.push(hit.event)
            this.event = undefined
            this.now = hit.at
            this.settle()
            return ABORTED_AUTH
        }
        if (shared.completesAt > deadline.at) {
            this.now = deadline.at
            return { code: deadline.code, phase: 'auth' }
        }
        this.now = shared.completesAt
        this.settle()
        return shared.result
    }
    request(request: Request): { at: number; outcome: Outcome } {
        this.settle()
        const started = this.now
        const timeout = request.timeout ?? this.clientTimeout
        const abortAt =
            typeof request.abort === 'number'
                ? request.abort
                : request.abort === 'before'
                  ? 0
                  : Number.POSITIVE_INFINITY
        const deadline: Deadline =
            abortAt < timeout ? { at: started + abortAt, code: 'ABORTED' } : { at: started + timeout, code: 'TIMEOUT' }
        this.event = isAbortEvent(request.abort) ? request.abort : undefined
        const end = (outcome: Outcome) => {
            this.event = undefined
            this.abortSeen = false
            return { at: this.now - started, outcome }
        }
        const cut = (phase: 'auth' | 'request') => end({ error: { code: deadline.code, phase } })
        if (request.abort === 'before')
            return end({ error: { code: 'ABORTED', phase: this.secret ? 'auth' : 'request' } })
        const own: Context = { deadline }
        let stale: string | undefined
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const token = this.token(deadline, stale)
            if (!('accessToken' in token)) return end({ error: token })
            if (this.abortSeen) return end({ error: { code: 'ABORTED', phase: 'request' } })
            const { reply, endsAt, call } = this.fetchAt(API_URL, `Bearer ${token.accessToken}`)
            if (!this.wait(endsAt - this.now, deadline)) return cut('request')
            if (reply.kind === 'rival refresh' && this.history.cache !== 'none') this.write(RIVAL, this.now)
            this.settle()
            if (this.arrive(call, reply, own)) return end({ error: { code: 'ABORTED', phase: 'request' } })
            const meaning = this.meaning(reply, API_URL, 'request')
            if ('body' in meaning) {
                return end(
                    isList(meaning.body)
                        ? { rows: meaning.body }
                        : { error: { code: 'INVALID_RESPONSE', phase: 'request' } },
                )
            }
            const refused = this.secret && meaning.error.status === 401
            if (refused && this.history.cache !== 'none') {
                if (attempt === 0) {
                    stale = token.accessToken
                    continue
                }
                // A token refused twice leaves the cache, unless a shared fetch is under way or the cache moved on.
                if (!(this.dedupe && this.pending !== undefined)) {
                    const current = this.read()
                    if (this.fires('when the cache reads', own) && !this.answersAtOnce)
                        return end({ error: ABORTED_AUTH })
                    if (!this.wait(this.storeTime, deadline)) return cut('auth')
                    if (!usable(current, this.now) || current.accessToken === token.accessToken) {
                        if (!this.history.failDelete) {
                            this.write(undefined)
                            // Evicting from a store that answers at once ends the request with the refusal first.
                            if (this.fires('when the cache deletes', own)) {
                                this.abortedAtFinalEviction = true
                                if (!this.answersAtOnce) return end({ error: ABORTED_AUTH })
                            }
                            if (!this.wait(this.storeTime, deadline)) return cut('auth')
                        }
                    }
                }
            } else if (refused) {
                if (this.cached?.serial === token.serial) this.cached = undefined
                if (attempt === 0) continue
            }
            return end({ error: meaning.error })
        }
        throw new Error('unreachable: the second attempt always ends the request')
    }
}
// Whether a history makes something end at the very moment of a deadline (see the file's limits).
function ties(history: TransportHistory): boolean {
    const model = new TransportModel(history)
    for (const [index, request] of history.requests.entries()) {
        model.index = index
        model.now = Math.max(model.now, EPOCH + request.start)
        model.request(request)
        model.settle()
    }
    return model.tied
}
function transportModel(history: TransportHistory): readonly Entry[] {
    const model = new TransportModel(history)
    return history.requests.flatMap((request, index): Entry[] => {
        model.index = index
        model.now = Math.max(model.now, EPOCH + request.start)
        const { at, outcome } = model.request(request)
        model.settle()
        return [
            [`request ${index}`, { at, outcome: 'error' in outcome ? described(outcome.error) : outcome }],
            [`calls after ${index}`, structuredClone(model.calls)],
            ...(STORES.has(history.cache)
                ? ([[`cache after ${index}`, model.store === undefined ? 'empty' : model.store]] as Entry[])
                : []),
            ...(history.cache === 'none'
                ? []
                : ([[`key after ${index}`, { keys: model.keyed ? [KEY] : [], digests: model.digests }]] as Entry[])),
            ...(request.abort === null ? [] : ([[`listeners after ${index}`, 0]] as Entry[])),
            // A shared token fetch still under way keeps its own deadline's timer; nothing else stays.
            [`timers after ${index}`, model.pending !== undefined && model.pending.completesAt > model.now ? 1 : 0],
        ]
    })
}

// ---------------------------------------------------------------------------------------------------------------
// The driver.

type Settled = { at: number; outcome: unknown } | undefined
const sha256 = async (_algorithm: unknown, data: Uint8Array): Promise<ArrayBuffer> => {
    const digest = createHash('sha256').update(data).digest()
    return digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength)
}
const describeError = (error: unknown): Record<string, unknown> =>
    error instanceof IgdbError
        ? {
              name: error.name,
              igdb: error.code,
              phase: error.phase,
              status: error.status,
              retryAfter: error.retryAfter,
          }
        : { threw: errorClass(error) }

// The doubles' own timers, kept apart from the client's, and the moments at which they may abort the running request.
type Timer = ReturnType<typeof setTimeout>
type Hooks = {
    readonly later: (run: () => void, ms: number) => Timer
    readonly cancel: (timer: Timer | undefined) => void
    readonly event: (event: AbortEvent) => void
}

// A fetch double that answers from scripts and records each call and its body's fate. Like fetch, it rejects at once on
// an aborted signal and when its signal aborts, unless it hangs ignoring the signal.
function fetchDouble(
    history: TransportHistory,
    calls: Call[],
    hooks: Hooks & { readonly rival: () => void },
): typeof globalThis.fetch {
    const scripts: Record<string, Reply[]> = {
        [TOKEN_URL]: [...history.tokenReplies],
        [API_URL]: [...history.apiReplies],
    }
    return ((url: string, init: RequestInit) => {
        const call: Call = {
            url,
            at: Date.now() - EPOCH,
            sent: {
                method: init.method,
                redirect: init.redirect,
                signal: init.signal instanceof AbortSignal,
                body: init.body instanceof URLSearchParams ? init.body.toString() : init.body,
                ...(init.headers === undefined ? {} : { headers: { ...(init.headers as Record<string, string>) } }),
            },
            body: 'none',
        }
        calls.push(call)
        const reply = scripts[url]?.shift() ?? (url === TOKEN_URL ? SPARE_TOKEN : SPARE_ROWS)
        return new Promise((resolve, reject) => {
            const signal = init.signal
            if (reply.kind === 'hang' && !reply.honorsAbort) return
            let timer: Timer | undefined
            const abort = () => {
                hooks.cancel(timer)
                reject(new DOMException('aborted', 'AbortError'))
            }
            if (signal?.aborted) {
                abort()
                return
            }
            signal?.addEventListener('abort', abort)
            if (reply.kind === 'hang') return
            const answer = () => {
                if (reply.kind === 'network error') {
                    reject(new TypeError('fetch failed'))
                    return
                }
                if (reply.kind === 'rival refresh') hooks.rival()
                const status =
                    reply.kind === 'status' || reply.kind === 'redirect'
                        ? reply.status
                        : reply.kind === 'rival refresh'
                          ? 401
                          : 200
                const retry = reply.kind === 'status' ? RETRY_AFTER[reply.retryAfter].header : undefined
                const opaque = reply.kind === 'redirect' && reply.status === 0
                resolve({
                    type: opaque ? 'opaqueredirect' : 'basic',
                    status,
                    ok: status >= 200 && status < 300,
                    headers: new Headers(retry === undefined ? {} : { 'retry-after': retry }),
                    body: opaque
                        ? null
                        : {
                              // Like a stream that json() has locked, a body already read cannot be cancelled.
                              cancel: () => {
                                  if (call.body === 'read') return Promise.reject(new TypeError('locked'))
                                  call.body = 'cancelled'
                                  return Promise.resolve()
                              },
                          },
                    json: () => {
                        call.body = 'read'
                        hooks.event('when a body is read')
                        return reply.kind === 'invalid json'
                            ? Promise.reject(new SyntaxError('bad json'))
                            : Promise.resolve(structuredClone(replyBody(reply, url)))
                    },
                } as unknown as Response)
            }
            // A reply without delay comes at once; a timer of 0 ms would fire a millisecond late on the fake clock.
            if (reply.delay === 0) answer()
            else timer = hooks.later(answer, reply.delay)
        })
    }) as typeof globalThis.fetch
}

type CacheDouble = {
    readonly cache: IgdbTokenCache | undefined
    // What the store holds, and the keys the client used with it.
    readonly read: () => unknown
    readonly keys: Set<string>
}
function cacheDouble(history: TransportHistory, hooks: Hooks): CacheDouble & { readonly rival: () => void } {
    const keys = new Set<string>()
    if (history.cache === 'none') return { cache: undefined, read: () => undefined, keys, rival: () => {} }
    if (history.cache === 'memory') {
        const memory = createMemoryTokenCache()
        return {
            cache: {
                get: (key) => {
                    keys.add(key)
                    const token = memory.get(key)
                    hooks.event('when the cache reads')
                    return token
                },
                set: (key, token) => {
                    keys.add(key)
                    return memory.set(key, token)
                },
                delete: (key) => {
                    keys.add(key)
                    const done = memory.delete(key)
                    hooks.event('when the cache deletes')
                    return done
                },
            },
            read: () => undefined,
            keys,
            rival: () => void memory.set(KEY, RIVAL),
        }
    }
    // One stored value under whatever key the client uses: a store that already held it for these credentials.
    let stored: unknown = structuredClone(SEEDED[history.seed])
    // A slow store answers after SLOW ms and its writes land then; the others at once, as a value or a promise.
    const complete = <T>(value: T, effect?: () => void): T | Promise<T> => {
        if (history.cache === 'slow') {
            return new Promise((resolve) => {
                hooks.later(() => {
                    effect?.()
                    resolve(value)
                }, SLOW)
            })
        }
        effect?.()
        return history.cache === 'async' ? Promise.resolve(value) : value
    }
    const cache: IgdbTokenCache = {
        get: (key) => {
            keys.add(key)
            const answer = complete(structuredClone(stored) as IgdbToken | undefined)
            hooks.event('when the cache reads')
            return answer
        },
        set: (key, token) => {
            keys.add(key)
            return complete(undefined, () => {
                stored = { accessToken: token.accessToken, expiresAt: token.expiresAt }
            })
        },
        delete: (key) => {
            keys.add(key)
            if (history.failDelete) {
                return Promise.reject(new Error('delete failed'))
            }
            const done = complete(undefined, () => {
                stored = undefined
            })
            hooks.event('when the cache deletes')
            return done
        },
    }
    return {
        cache,
        read: () => stored ?? 'empty',
        keys,
        rival: () => {
            stored = { ...RIVAL }
        },
    }
}

async function runTransport(history: TransportHistory, observe: Observe): Promise<void> {
    const clock = useOracleClock({ maxTimers: 5000 })
    try {
        vi.setSystemTime(EPOCH)
        const own = new Set<Timer>()
        // The running request's abort event, until it comes.
        let running: { event: AbortEvent; controller: AbortController } | undefined
        const hooks: Hooks = {
            later: (run, ms) => {
                const timer = setTimeout(() => {
                    own.delete(timer)
                    run()
                }, ms)
                own.add(timer)
                return timer
            },
            cancel: (timer) => {
                if (timer === undefined) return
                own.delete(timer)
                clearTimeout(timer)
            },
            event: (event) => {
                if (running?.event !== event) return
                const { controller } = running
                running = undefined
                controller.abort()
            },
        }
        const calls: Call[] = []
        const store = cacheDouble(history, hooks)
        let digests = 0
        const digest = (algorithm: unknown, data: Uint8Array) => {
            digests += 1
            return sha256(algorithm, data)
        }
        const client = createIgdbClient({
            clientId: CLIENT_ID,
            ...(history.credential === 'access token'
                ? { accessToken: STATIC_TOKEN }
                : {
                      clientSecret: SECRET,
                      ...(store.cache === undefined ? {} : { tokenCache: store.cache }),
                      ...(history.dedupeAuth === null ? {} : { dedupeAuth: history.dedupeAuth }),
                  }),
            fetch: fetchDouble(history, calls, { ...hooks, rival: store.rival }),
            ...(history.timeout === null ? {} : { timeout: history.timeout }),
        })
        for (const [index, request] of history.requests.entries()) {
            const wait = EPOCH + request.start - Date.now()
            // Everything due by the start has happened before the request starts, even a timer due at that very moment.
            await vi.advanceTimersByTimeAsync(Math.max(0, wait))
            // Web Crypto answers at once on the oracle clock (its digest is the same SHA-256), or is missing.
            const crypto = history.crypto === 'present' || (history.crypto === 'installed later' && index > 0)
            vi.stubGlobal('crypto', crypto ? { subtle: { digest } } : undefined)
            const controller = request.abort === null ? undefined : new AbortController()
            if (request.abort === 'before') controller!.abort()
            const abortTimer =
                typeof request.abort === 'number' ? hooks.later(() => controller!.abort(), request.abort) : undefined
            running = isAbortEvent(request.abort) ? { event: request.abort, controller: controller! } : undefined
            const started = Date.now()
            const box: { settled: Settled } = { settled: undefined }
            const finish = (outcome: unknown) => {
                box.settled = { at: Date.now() - started, outcome }
                hooks.cancel(abortTimer)
                running = undefined
            }
            // A query that throws at once is recorded as its outcome.
            void (async () =>
                client
                    .query('games')
                    .fields('id')
                    .execute({
                        ...(request.timeout === null ? {} : { timeout: request.timeout }),
                        ...(controller ? { signal: controller.signal } : {}),
                    }))().then(
                (rows) => finish({ rows }),
                (error: unknown) => finish(describeError(error)),
            )
            // Settle what needs no time first, then move the clock one timer at a time.
            for (let step = 0; step < 200; step += 1) {
                await vi.advanceTimersByTimeAsync(0)
                if (box.settled !== undefined) break
                await vi.advanceTimersToNextTimerAsync()
            }
            observe(`request ${index}`, box.settled ?? 'pending')
            observe(`calls after ${index}`, structuredClone(calls))
            if (STORES.has(history.cache)) observe(`cache after ${index}`, store.read())
            if (history.cache !== 'none') observe(`key after ${index}`, { keys: [...store.keys], digests })
            if (controller) observe(`listeners after ${index}`, getEventListeners(controller.signal, 'abort').length)
            observe(`timers after ${index}`, vi.getTimerCount() - own.size)
        }
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}

const keptBy = (checkpoints: readonly string[]) => (checkpoint: string) =>
    checkpoints.some((prefix) => checkpoint.startsWith(prefix))
const check =
    (law: string, checkpoints: readonly string[]) =>
    (
        _history: TransportHistory,
        observations: ReadonlyArray<{ checkpoint: string; value: unknown }>,
        expected: readonly Entry[],
    ) => {
        const kept = keptBy(checkpoints)
        return compareTrace(
            law,
            observations.filter((entry) => kept(entry.checkpoint)),
            expected.filter(([checkpoint]) => kept(checkpoint)),
        )
    }

// ---------------------------------------------------------------------------------------------------------------
// The history grammars.

const START = fc.constantFrom(0, 899, 900, 929, 930, 1000, 3_600_000)
const requestArbitrary = (timing: boolean) =>
    fc.record({
        start: START,
        timeout: timing ? fc.constantFrom(null, 20 as const, 50 as const) : fc.constant(null),
        abort: timing ? fc.constantFrom<Request['abort']>(null, 'before', 7, 43, ...ABORT_EVENTS) : fc.constant(null),
    })
const historyArbitrary = (parts: {
    credential: fc.Arbitrary<TransportHistory['credential']>
    cache: fc.Arbitrary<CacheKind>
    timing: boolean
    token: { fail: number; hang: number }
    api: { ok: number; unauthorized: number; fail: number; hang: number }
}): fc.Arbitrary<TransportHistory> =>
    fc
        .record({
            credential: parts.credential,
            cache: parts.cache,
            seed: fc.constantFrom<Seed>(
                'empty',
                'valid',
                'expired',
                'blank token',
                'token with a line break',
                'not a token',
            ),
            dedupeAuth: fc.constantFrom(null, true, false),
            crypto: fc.oneof(
                { weight: 8, arbitrary: fc.constant('present' as const) },
                { weight: 1, arbitrary: fc.constant('missing' as const) },
                { weight: 1, arbitrary: fc.constant('installed later' as const) },
            ),
            timeout: parts.timing ? fc.constantFrom(null, 50 as const, 110 as const) : fc.constant(null),
            requests: fc.array(requestArbitrary(parts.timing), { minLength: 1, maxLength: 4 }),
            tokenReplies: fc.array(tokenReply(parts.token), { maxLength: 4 }),
            apiReplies: fc.array(apiReply(parts.api), { maxLength: 5 }),
        })
        .filter((history) => !ties(history))

const BASE: TransportHistory = {
    credential: 'client secret',
    cache: 'none',
    seed: 'empty',
    dedupeAuth: null,
    crypto: 'present',
    timeout: null,
    requests: [{ start: 0, timeout: null, abort: null }],
    tokenReplies: [],
    apiReplies: [],
}
const ok = (body: string, delay: 0 | 30 = 0): Reply => ({ kind: 'json', body, delay })
const at = (start: number, extra: Partial<Request> = {}): Request => ({ start, timeout: null, abort: null, ...extra })

// ---------------------------------------------------------------------------------------------------------------
// Outcomes: the request sent, and what each reply means.

const OUTCOME_STATES = ['rows', 'HTTP error with Retry-After', 'redirect', 'invalid body', 'network error'] as const
oracleProperty<TransportHistory, readonly Entry[]>({
    id: 'transport/outcomes',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            "For every client and script of replies, each request is one POST to https://api.igdb.com/v4/<endpoint> carrying the client id, 'Bearer <token>', text/plain and the query text, and ends with the rows of a 2xx JSON list of objects, or an IgdbError: HTTP_ERROR with the status and the Retry-After in seconds (an HTTP date counted from now, never below 0; anything else none) for a non-2xx reply, NETWORK_ERROR for a redirect (any 3xx, or an opaque redirect) or a failed fetch, INVALID_RESPONSE for a body that is not JSON or not a list of objects; its message names the subject (IGDB request or Twitch authentication) and the failure, and nothing else; the body of a redirect or a non-2xx reply is cancelled, not read.",
        authority:
            'src/errors.ts (IgdbError fields and messages; "An upstream failure without response bodies, credentials or unsafe causes"; retryAfter "in seconds, including when the server sent an HTTP date"); tests/transport.test.ts; tests/query.test.ts (INVALID_RESPONSE for non-list bodies); the comment in json() ("Discard it instead of exposing or parsing it").',
        limits: 'Decimal Retry-After values are read as seconds (current design).',
    },
    histories: {
        arbitrary: historyArbitrary({
            credential: fc.constant('access token' as const),
            cache: fc.constant('none' as const),
            timing: false,
            token: { fail: 0, hang: 0 },
            api: { ok: 3, unauthorized: 1, fail: 6, hang: 0 },
        }),
        runs: 80,
        fixedSeeds: SEEDS,
        states: OUTCOME_STATES,
        constructed: [
            {
                name: 'rows',
                enters: ['rows'],
                build: () => ({ ...BASE, credential: 'access token', apiReplies: [ok('one row')] }),
            },
            {
                name: 'HTTP error with Retry-After',
                enters: ['HTTP error with Retry-After'],
                build: () => ({
                    ...BASE,
                    credential: 'access token',
                    requests: [at(0), at(0)],
                    apiReplies: [
                        { kind: 'status', status: 429, retryAfter: 'date +100 s', delay: 0 },
                        { kind: 'status', status: 503, retryAfter: '120', delay: 30 },
                    ],
                }),
            },
            {
                name: 'redirect',
                enters: ['redirect'],
                build: () => ({
                    ...BASE,
                    credential: 'access token',
                    requests: [at(0), at(0), at(0)],
                    apiReplies: [
                        { kind: 'redirect', status: 302, delay: 0 },
                        { kind: 'redirect', status: 0, delay: 0 },
                        { kind: 'redirect', status: 300, delay: 30 },
                    ],
                }),
            },
            {
                name: 'invalid body',
                enters: ['invalid body'],
                build: () => ({
                    ...BASE,
                    credential: 'access token',
                    requests: [at(0), at(0)],
                    apiReplies: [{ kind: 'invalid json', delay: 0 }, ok('a null row')],
                }),
            },
            {
                name: 'network error',
                enters: ['network error'],
                build: () => ({
                    ...BASE,
                    credential: 'access token',
                    apiReplies: [{ kind: 'network error', delay: 30 }],
                }),
            },
        ],
    },
    reached: (history) => {
        const replies = history.apiReplies.slice(0, history.requests.length)
        return [
            ...(replies.some((reply) => reply.kind === 'json') || replies.length < history.requests.length
                ? ['rows']
                : []),
            ...(replies.some((reply) => reply.kind === 'status' && reply.retryAfter !== 'none')
                ? ['HTTP error with Retry-After']
                : []),
            ...(replies.some((reply) => reply.kind === 'redirect') ? ['redirect'] : []),
            ...(replies.some(
                (reply) =>
                    reply.kind === 'invalid json' ||
                    (reply.kind === 'json' && reply.body !== 'one row' && reply.body !== 'no rows'),
            )
                ? ['invalid body']
                : []),
            ...(replies.some((reply) => reply.kind === 'network error') ? ['network error'] : []),
        ]
    },
    model: transportModel,
    driver: runTransport,
    check: check('transport/outcomes', ['request', 'calls']),
    calibrations: [
        {
            name: 'an HTTP date read as no Retry-After',
            law: 'transport/outcomes',
            history: { constructed: 'HTTP error with Retry-After' },
            corrupt: (trace) =>
                replaceAt(trace, 'request 0', (value) => {
                    const settled = value as { at: number; outcome: Record<string, unknown> }
                    return { ...settled, outcome: { ...settled.outcome, retryAfter: undefined } }
                }),
        },
        {
            name: 'a followed redirect',
            law: 'transport/outcomes',
            history: { constructed: 'redirect' },
            corrupt: (trace) => replaceAt(trace, 'request 0', () => ({ at: 0, outcome: { rows: [] } })),
        },
        {
            name: 'a redirect body read',
            law: 'transport/outcomes',
            history: { constructed: 'redirect' },
            corrupt: (trace) =>
                replaceAt(trace, 'calls after 0', (calls) =>
                    (calls as Call[]).map((call) => ({ ...call, body: 'read' })),
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Tokens: getting, reusing, caching and refreshing.

const TOKEN_STATES = [
    'token reused',
    'token expired',
    'invalid token reply',
    'refused token refreshed',
    'refused twice',
    'cached token',
    'rival refresh',
    'Web Crypto installed later',
    'slow store',
] as const
const FAILING_DELETE_EVICTION_HISTORY: TransportHistory = {
    ...BASE,
    cache: 'sync',
    seed: 'valid',
    failDelete: true,
    requests: [at(0)],
    apiReplies: [
        { kind: 'rival refresh', delay: 0 },
        { kind: 'status', status: 401, retryAfter: 'none', delay: 0 },
    ],
}
oracleProperty<TransportHistory, readonly Entry[]>({
    id: 'transport/tokens',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            'For every client with a client secret, token cache (none, the memory cache, or a store holding any value that answers at once, with a promise, or after a delay) and script, a request without a valid token first POSTs the credentials to https://id.twitch.tv/oauth2/token and uses its access_token until issue + lifetime - min(60 s, lifetime / 10); a reply without a non-blank single-line access_token and a positive finite expires_in is INVALID_RESPONSE (phase auth); a valid token (a non-blank single-line accessToken, a finite future expiresAt) is reused, from the client or from the cache, where it is stored after each fetch under the key igdb:token:v1:<SHA-256 hex of clientId NUL clientSecret>, derived once per client (a request without Web Crypto fails with NETWORK_ERROR, phase auth, and a later one derives it); a 401 drops the token and gets another once (from the cache when it holds a different valid token, else a new fetch), and a second 401 ends the request with it, leaving the cache empty unless it moved on to a different valid token.',
        authority:
            'README (token caching, tokenCache, dedupeAuth); JSDoc of IgdbClientOptions and IgdbToken.expiresAt ("after which the token must not be reused"); src/vitehub/types.ts ("igdb:token:v1:<SHA-256 of the client ID and secret>"); tests/transport.test.ts (401 retry, token cache, expiry margin, cache key format); the comment on the final 401 ("evict only if ... cache still holds this token"); the phase plan items on the safety margin and the 401 retry.',
        limits: 'Store writes land when the store says they are done.',
    },
    histories: {
        arbitrary: fc.oneof(
            {
                weight: 120,
                arbitrary: historyArbitrary({
                    credential: fc.constant('client secret' as const),
                    cache: fc.constantFrom<CacheKind>('none', 'memory', 'sync', 'async', 'slow'),
                    timing: false,
                    token: { fail: 2, hang: 0 },
                    api: { ok: 4, unauthorized: 3, fail: 1, hang: 0 },
                }),
            },
            { weight: 1, arbitrary: fc.constant(FAILING_DELETE_EVICTION_HISTORY) },
        ),
        runs: 120,
        fixedSeeds: SEEDS,
        states: TOKEN_STATES,
        constructed: [
            {
                name: 'token reused',
                enters: ['token reused'],
                build: () => ({ ...BASE, requests: [at(0), at(899)], tokenReplies: [ok('token B, 1 s')] }),
            },
            {
                name: 'token expired',
                enters: ['token expired'],
                build: () => ({
                    ...BASE,
                    requests: [at(0), at(900)],
                    tokenReplies: [ok('token B, 1 s'), ok('token A, 1 h')],
                }),
            },
            {
                name: 'invalid token reply',
                enters: ['invalid token reply'],
                build: () => ({
                    ...BASE,
                    requests: [at(0), at(0)],
                    tokenReplies: [ok('endless lifetime'), ok('token with a line break')],
                }),
            },
            {
                name: 'refused token refreshed',
                enters: ['refused token refreshed', 'cached token'],
                build: () => ({
                    ...BASE,
                    cache: 'sync',
                    seed: 'valid',
                    tokenReplies: [ok('token A, 1 h')],
                    apiReplies: [{ kind: 'status', status: 401, retryAfter: 'none', delay: 0 }],
                }),
            },
            {
                name: 'refused twice',
                enters: ['refused twice'],
                build: () => ({
                    ...BASE,
                    requests: [at(0), at(1000)],
                    tokenReplies: [ok('token A, 1 h'), ok('token C, 100 s')],
                    apiReplies: [
                        { kind: 'status', status: 401, retryAfter: 'none', delay: 0 },
                        { kind: 'status', status: 401, retryAfter: 'none', delay: 0 },
                    ],
                }),
            },
            {
                name: 'cached token',
                enters: ['cached token'],
                build: () => ({ ...BASE, cache: 'async', seed: 'valid', dedupeAuth: true, requests: [at(0), at(0)] }),
            },
            {
                // A rival's token serves the retry; later, a token refused twice leaves a rival's newer token in the cache.
                name: 'rival refresh',
                enters: ['rival refresh', 'refused token refreshed', 'refused twice', 'cached token'],
                build: () => ({
                    ...BASE,
                    cache: 'sync',
                    seed: 'valid',
                    requests: [at(0), at(1000)],
                    tokenReplies: [ok('token A, 1 h')],
                    apiReplies: [
                        { kind: 'rival refresh', delay: 0 },
                        ok('one row'),
                        { kind: 'status', status: 401, retryAfter: 'none', delay: 0 },
                        { kind: 'rival refresh', delay: 30 },
                    ],
                }),
            },
            {
                name: 'Web Crypto installed later',
                enters: ['Web Crypto installed later'],
                build: () => ({ ...BASE, cache: 'memory', crypto: 'installed later', requests: [at(0), at(0)] }),
            },
            {
                name: 'slow store',
                enters: ['slow store', 'refused token refreshed', 'refused twice'],
                build: () => ({
                    ...BASE,
                    cache: 'slow',
                    seed: 'expired',
                    dedupeAuth: false,
                    requests: [at(0), at(1000)],
                    tokenReplies: [ok('token A, 1 h', 30), ok('token C, 100 s')],
                    apiReplies: [
                        { kind: 'status', status: 401, retryAfter: 'none', delay: 0 },
                        { kind: 'status', status: 401, retryAfter: 'none', delay: 30 },
                    ],
                }),
            },
            {
                name: 'failing delete keeps 401',
                enters: ['rival refresh', 'refused token refreshed', 'refused twice', 'cached token'],
                build: () => FAILING_DELETE_EVICTION_HISTORY,
            },
        ],
    },
    reached: (history) => {
        const states = new Set<string>()
        const model = new TransportModel(history)
        let fetchedBefore = 0
        for (const [index, request] of history.requests.entries()) {
            model.index = index
            model.now = Math.max(model.now, EPOCH + request.start)
            model.request(request)
            model.settle()
            const fetched = model.calls.filter((call) => call.url === TOKEN_URL).length
            if (index > 0 && fetched === fetchedBefore) states.add('token reused')
            if (index > 0 && fetched > fetchedBefore && request.start >= 900) states.add('token expired')
            fetchedBefore = fetched
        }
        const usedTokens = history.tokenReplies.slice(0, model.calls.filter((call) => call.url === TOKEN_URL).length)
        if (usedTokens.some((reply) => reply.kind === 'json' && !reply.body.startsWith('token '))) {
            states.add('invalid token reply')
        }
        const usedAnswers = history.apiReplies.slice(0, model.calls.filter((call) => call.url === API_URL).length)
        const refusals = usedAnswers.filter(
            (reply) => (reply.kind === 'status' && reply.status === 401) || reply.kind === 'rival refresh',
        ).length
        if (refusals > 0) states.add('refused token refreshed')
        if (refusals > 1) states.add('refused twice')
        if (history.cache !== 'none' && history.seed === 'valid') states.add('cached token')
        if (history.cache !== 'none' && usedAnswers.some((reply) => reply.kind === 'rival refresh'))
            states.add('rival refresh')
        if (history.cache !== 'none' && history.crypto === 'installed later' && history.requests.length > 1)
            states.add('Web Crypto installed later')
        if (history.cache === 'slow' && model.calls.length > 0) states.add('slow store')
        return [...states]
    },
    model: transportModel,
    driver: runTransport,
    check: check('transport/tokens', ['request', 'calls', 'cache', 'key']),
    calibrations: [
        {
            name: 'a token reused past its margin',
            law: 'transport/tokens',
            history: { constructed: 'token expired' },
            corrupt: (trace) =>
                replaceAt(trace, 'calls after 1', (value) => (value as Call[]).filter((_call, index) => index !== 2)),
        },
        {
            name: 'a refused token kept in the cache',
            law: 'transport/tokens',
            history: { constructed: 'refused token refreshed' },
            corrupt: (trace) =>
                replaceAt(trace, 'cache after 0', () => ({ accessToken: 'tok-seed', expiresAt: EPOCH + 3_600_000 })),
        },
        {
            name: 'a cache key derived again',
            law: 'transport/tokens',
            history: { constructed: 'Web Crypto installed later' },
            corrupt: (trace) => replaceAt(trace, 'key after 1', () => ({ keys: [KEY], digests: 2 })),
        },
        {
            name: 'a cache key that shows the secret',
            law: 'transport/tokens',
            history: { constructed: 'Web Crypto installed later' },
            corrupt: (trace) =>
                replaceAt(trace, 'key after 1', () => ({ keys: [`igdb:token:v1:${CLIENT_ID}:${SECRET}`], digests: 1 })),
        },
        {
            name: "a twice-refused token evicted over a rival's",
            law: 'transport/tokens',
            history: { constructed: 'rival refresh' },
            corrupt: (trace) => replaceAt(trace, 'cache after 1', () => 'empty'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Deadlines and aborts.

const DEADLINE_STATES = [
    'timeout in auth',
    'timeout in request',
    'abort',
    'aborted before',
    'fetch ignores the signal',
    'abort when a body is read',
    'abort when the cache reads',
    'abort when the cache deletes',
    'abort at the final eviction',
    'shared fetch outlives its caller',
] as const
oracleProperty<TransportHistory, readonly Entry[]>({
    id: 'transport/deadlines',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            "For every client, request deadline (the request's timeout, else the client's, else 10 s), abort time and script, a request that has not ended when its deadline or its signal's abort comes ends at that moment with IgdbError TIMEOUT or ABORTED in the phase it was in (auth while getting a token, request while waiting for the API; an already aborted signal ends it at once), whether or not fetch honors the signal; an abort that comes as a reply's body is read discards that body, one that comes as the cache is read ends the request at once in the auth phase (from a store that answers at once, at its next step and before any fetch: in the request phase when the store handed over a token, and after the final 401 with the refusal itself), and one that comes as the cache deletes a refused token ends the request before any token fetch (after the final 401, evicting from a store that answers at once ends the request with the refusal itself); a token fetch shared with other requests runs on under the client's own deadline and its token is kept; once a request has ended, its signal has no listener of the client's left, and the client holds no timer but the deadline of a token fetch still shared.",
        authority:
            'JSDoc of IgdbClientOptions.timeout ("Total time for one request, including authentication and the optional 401 retry") and of within ("Also bounds custom fetch implementations that do not honor AbortSignal"); tests/transport.test.ts ("does not let one caller abort shared authentication needed by another", aborted requests make no network calls); the listener and timer cleanup of deadline().dispose (a maintainer decision to confirm).',
        limits: 'Times never tie.',
    },
    histories: {
        arbitrary: historyArbitrary({
            credential: fc.constantFrom('access token' as const, 'client secret' as const),
            cache: fc.constantFrom<CacheKind>('none', 'memory', 'sync', 'async', 'slow'),
            timing: true,
            token: { fail: 1, hang: 2 },
            api: { ok: 4, unauthorized: 2, fail: 1, hang: 2 },
        }),
        runs: 120,
        fixedSeeds: SEEDS,
        states: DEADLINE_STATES,
        constructed: [
            {
                name: 'timeout in auth',
                enters: ['timeout in auth', 'shared fetch outlives its caller'],
                build: () => ({
                    ...BASE,
                    requests: [at(0, { timeout: 20 }), at(0)],
                    tokenReplies: [ok('token A, 1 h', 30)],
                }),
            },
            {
                name: 'timeout in request',
                enters: ['timeout in request', 'fetch ignores the signal'],
                build: () => ({
                    ...BASE,
                    credential: 'access token',
                    timeout: 50,
                    apiReplies: [{ kind: 'hang', honorsAbort: false }],
                }),
            },
            {
                name: 'abort',
                enters: ['abort'],
                build: () => ({
                    ...BASE,
                    cache: 'sync',
                    dedupeAuth: false,
                    requests: [at(0, { abort: 7 }), at(0)],
                    tokenReplies: [{ kind: 'hang', honorsAbort: true }],
                }),
            },
            {
                name: 'aborted before',
                enters: ['aborted before'],
                build: () => ({ ...BASE, requests: [at(0, { abort: 'before' })] }),
            },
            {
                name: 'fetch ignores the signal',
                enters: ['fetch ignores the signal', 'timeout in auth'],
                build: () => ({
                    ...BASE,
                    dedupeAuth: false,
                    timeout: 110,
                    tokenReplies: [{ kind: 'hang', honorsAbort: false }],
                }),
            },
            {
                // The token's body, then the answer's, each read as the signal aborts.
                name: 'abort when a body is read',
                enters: ['abort when a body is read'],
                build: () => ({
                    ...BASE,
                    dedupeAuth: false,
                    requests: [at(0, { abort: 'when a body is read' }), at(0), at(0, { abort: 'when a body is read' })],
                    tokenReplies: [ok('token A, 1 h'), ok('token C, 100 s', 30)],
                }),
            },
            {
                // The store hands over its token as the signal aborts; then a request with a store that has none.
                name: 'abort when the cache reads',
                enters: ['abort when the cache reads'],
                build: () => ({
                    ...BASE,
                    cache: 'sync',
                    seed: 'valid',
                    dedupeAuth: false,
                    requests: [at(0, { abort: 'when the cache reads' })],
                }),
            },
            {
                name: 'abort when the cache deletes',
                enters: ['abort when the cache deletes'],
                build: () => ({
                    ...BASE,
                    cache: 'sync',
                    seed: 'valid',
                    dedupeAuth: false,
                    requests: [at(0, { abort: 'when the cache deletes' }), at(0)],
                    apiReplies: [{ kind: 'status', status: 401, retryAfter: 'none', delay: 0 }],
                }),
            },
            {
                // Another client stores a token as the API refuses the first; the API refuses that one too.
                name: 'abort at the final eviction',
                enters: ['abort at the final eviction', 'abort when the cache deletes'],
                build: () => ({
                    ...BASE,
                    cache: 'sync',
                    seed: 'valid',
                    dedupeAuth: false,
                    requests: [at(0, { abort: 'when the cache deletes' })],
                    apiReplies: [
                        { kind: 'rival refresh', delay: 0 },
                        { kind: 'status', status: 401, retryAfter: 'none', delay: 0 },
                    ],
                }),
            },
            {
                name: 'abort during slow final eviction',
                enters: ['abort'],
                build: () => ({
                    ...BASE,
                    cache: 'slow',
                    seed: 'valid',
                    dedupeAuth: false,
                    requests: [at(0, { abort: 43 })],
                    apiReplies: [
                        { kind: 'rival refresh', delay: 30 },
                        { kind: 'status', status: 401, retryAfter: 'none', delay: 0 },
                    ],
                }),
            },
        ],
    },
    reached: (history) => {
        const states = new Set<string>()
        const model = new TransportModel(history)
        for (const [index, request] of history.requests.entries()) {
            model.index = index
            model.now = Math.max(model.now, EPOCH + request.start)
            const { outcome } = model.request(request)
            model.settle()
            if (model.pending !== undefined && model.pending.completesAt > model.now)
                states.add('shared fetch outlives its caller')
            if ('error' in outcome && outcome.error.code === 'TIMEOUT') states.add(`timeout in ${outcome.error.phase}`)
            if ('error' in outcome && outcome.error.code === 'ABORTED')
                states.add(request.abort === 'before' ? 'aborted before' : 'abort')
        }
        if (
            [...history.tokenReplies, ...history.apiReplies].some(
                (reply) => reply.kind === 'hang' && !reply.honorsAbort,
            )
        ) {
            states.add('fetch ignores the signal')
        }
        for (const event of model.fired) states.add(`abort ${event}`)
        if (model.abortedAtFinalEviction) states.add('abort at the final eviction')
        return [...states]
    },
    model: transportModel,
    driver: runTransport,
    check: check('transport/deadlines', ['request', 'calls', 'cache', 'key', 'listeners', 'timers']),
    calibrations: [
        {
            name: 'a timeout reported in the request phase during auth',
            law: 'transport/deadlines',
            history: { constructed: 'timeout in auth' },
            corrupt: (trace) =>
                replaceAt(trace, 'request 0', () => ({
                    at: 20,
                    outcome: described({ code: 'TIMEOUT', phase: 'request' }),
                })),
        },
        {
            name: 'a fetch that ignores the signal holds the request',
            law: 'transport/deadlines',
            history: { constructed: 'timeout in request' },
            corrupt: (trace) => replaceAt(trace, 'request 0', () => 'pending'),
        },
        {
            name: "a listener left on the caller's signal",
            law: 'transport/deadlines',
            history: { constructed: 'abort' },
            corrupt: (trace) => replaceAt(trace, 'listeners after 0', () => 1),
        },
        {
            name: 'a deadline timer left by an ended request',
            law: 'transport/deadlines',
            history: { constructed: 'abort when a body is read' },
            corrupt: (trace) => replaceAt(trace, 'timers after 0', () => 1),
        },
        {
            name: 'an answer read as the signal aborts used',
            law: 'transport/deadlines',
            history: { constructed: 'abort when a body is read' },
            corrupt: (trace) => replaceAt(trace, 'request 2', () => ({ at: 0, outcome: { rows: [{ id: 1 }] } })),
        },
        {
            name: 'a token fetched after the abort at the deletion',
            law: 'transport/deadlines',
            history: { constructed: 'abort when the cache deletes' },
            corrupt: (trace) =>
                replaceAt(trace, 'calls after 0', (calls) => [
                    ...(calls as Call[]),
                    { url: TOKEN_URL, at: 0, sent: sent(TOKEN_URL), body: 'read' },
                ]),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Concurrent requests share a token fetch when dedupeAuth.

type Concurrent = {
    readonly cache: 'none' | 'memory' | 'sync'
    readonly dedupeAuth: boolean | null
    readonly count: 2 | 3
    readonly abortFirst: boolean
    readonly tokenFails: boolean
    readonly cacheSetFails: boolean
}
function concurrentModel(history: Concurrent): readonly Entry[] {
    const dedupe = history.dedupeAuth ?? history.cache === 'none'
    const setFails = history.cache === 'sync' && history.cacheSetFails && !history.tokenFails
    const tokenFetches = dedupe ? 1 : history.count
    const outcomes = Array.from({ length: history.count }, (_, index) =>
        index === 0 && history.abortFirst
            ? { at: 7, outcome: described({ code: 'ABORTED', phase: 'auth' }) }
            : history.tokenFails
              ? { at: 30, outcome: described({ code: 'HTTP_ERROR', phase: 'auth', status: 500 }) }
              : setFails
                ? { at: 30, outcome: { threw: 'Error' } }
                : { at: 30, outcome: { rows: [{ id: 1 }] } },
    )
    const digests = history.cache === 'none' ? 0 : 1
    const gets = history.cache === 'none' ? 0 : dedupe ? 1 : history.count
    const sets =
        history.cache === 'none' || history.tokenFails ? 0 : dedupe ? 1 : history.count - (history.abortFirst ? 1 : 0)
    return [
        ['outcomes', outcomes],
        ['token fetches', tokenFetches],
        ['api fetches', history.tokenFails || setFails ? 0 : history.count - (history.abortFirst ? 1 : 0)],
        ['cache stats', { digests, gets, sets }],
        ...(setFails ? ([['recovery', { rows: [{ id: 1 }] }]] as const) : []),
    ]
}
async function runConcurrent(history: Concurrent, observe: Observe): Promise<void> {
    const clock = useOracleClock()
    try {
        vi.setSystemTime(EPOCH)
        let digests = 0
        vi.stubGlobal('crypto', {
            subtle: {
                digest: (algorithm: unknown, data: Uint8Array) => {
                    digests += 1
                    return sha256(algorithm, data)
                },
            },
        })
        let tokenFetches = 0
        let apiFetches = 0
        const fetch = ((url: string, init: RequestInit) =>
            new Promise((resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
                    once: true,
                })
                if (url === TOKEN_URL) {
                    tokenFetches += 1
                    setTimeout(
                        () =>
                            resolve(
                                history.tokenFails
                                    ? new Response(null, { status: 500 })
                                    : Response.json({ access_token: 'tok-A', expires_in: 3600 }),
                            ),
                        30,
                    )
                } else {
                    apiFetches += 1
                    resolve(Response.json([{ id: 1 }]))
                }
            })) as typeof globalThis.fetch
        const store = new Map<string, IgdbToken>()
        let gets = 0
        let sets = 0
        let shouldFailSet = history.cache === 'sync' && history.cacheSetFails && !history.tokenFails
        const rawMemory = history.cache === 'memory' ? createMemoryTokenCache() : undefined
        const tokenCache: IgdbTokenCache | undefined =
            rawMemory !== undefined
                ? {
                      get: (key) => {
                          gets += 1
                          return rawMemory.get(key)
                      },
                      set: (key, token) => {
                          sets += 1
                          return rawMemory.set(key, token)
                      },
                      delete: (key) => rawMemory.delete(key),
                  }
                : history.cache === 'sync'
                  ? {
                        get: (key) => {
                            gets += 1
                            return store.get(key)
                        },
                        set: (key, token) => {
                            sets += 1
                            if (shouldFailSet) {
                                throw new Error('store down')
                            }
                            store.set(key, token)
                        },
                        delete: (key) => void store.delete(key),
                    }
                  : undefined
        const client = createIgdbClient({
            clientId: CLIENT_ID,
            clientSecret: SECRET,
            fetch,
            ...(tokenCache === undefined ? {} : { tokenCache }),
            ...(history.dedupeAuth === null ? {} : { dedupeAuth: history.dedupeAuth }),
        })
        const outcomes: Settled[] = Array.from({ length: history.count }, () => undefined)
        const controller = new AbortController()
        const started = Date.now()
        for (let index = 0; index < history.count; index += 1) {
            // A query that throws at once is recorded as its outcome.
            void (async () =>
                client
                    .query('games')
                    .fields('id')
                    .execute(index === 0 && history.abortFirst ? { signal: controller.signal } : undefined))().then(
                (rows) => {
                    outcomes[index] = { at: Date.now() - started, outcome: { rows } }
                },
                (error: unknown) => {
                    outcomes[index] = { at: Date.now() - started, outcome: describeError(error) }
                },
            )
        }
        if (history.abortFirst) setTimeout(() => controller.abort(), 7)
        await vi.advanceTimersByTimeAsync(100)
        observe(
            'outcomes',
            outcomes.map((settled) => settled ?? 'pending'),
        )
        observe('token fetches', tokenFetches)
        observe('api fetches', apiFetches)
        observe('cache stats', { digests, gets, sets })
        if (history.cache === 'sync' && history.cacheSetFails && !history.tokenFails) {
            shouldFailSet = false
            let recovery: unknown
            const pendingRecovery = client
                .query('games')
                .fields('id')
                .execute()
                .then(
                    (rows) => {
                        recovery = { rows }
                    },
                    (error: unknown) => {
                        recovery = describeError(error)
                    },
                )
            await vi.advanceTimersByTimeAsync(100)
            await pendingRecovery
            observe('recovery', recovery)
        }
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}
const CONCURRENT_STATES = ['shared fetch', 'separate fetches', 'one caller aborts', 'set fails recovers'] as const
oracleProperty<Concurrent, readonly Entry[]>({
    id: 'transport/concurrency',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            'For every client with a client secret and every set of requests started together, the token is fetched once and shared (along with key derivation and cache get/set) when dedupeAuth (by default: on without a token cache, off with one), and once per request otherwise; a failing cache write rejects waiting callers while clearing the in-flight operation so later requests recover; a caller that aborts while waiting ends at once with ABORTED (phase auth) and the others still get the shared token or its error.',
        authority:
            'JSDoc of IgdbClientOptions.dedupeAuth ("Share in-flight authentication within this client"); tests/transport.test.ts "does not let one caller abort shared authentication needed by another", "deduplicates key derivation, cache reads, OAuth, and cache saves across 16 concurrent dedupeAuth calls"; the phase plan item on single-flight with dedupeAuth on and off.',
        limits: 'Every request of a history starts at the same moment.',
    },
    histories: {
        arbitrary: fc.record({
            cache: fc.constantFrom('none' as const, 'memory' as const, 'sync' as const),
            dedupeAuth: fc.constantFrom(null, true, false),
            count: fc.constantFrom(2 as const, 3 as const),
            abortFirst: fc.boolean(),
            tokenFails: fc.boolean(),
            cacheSetFails: fc.boolean(),
        }),
        runs: 40,
        fixedSeeds: SEEDS,
        states: CONCURRENT_STATES,
        constructed: [
            {
                name: 'shared fetch',
                enters: ['shared fetch', 'one caller aborts'],
                build: () => ({
                    cache: 'none',
                    dedupeAuth: null,
                    count: 3,
                    abortFirst: true,
                    tokenFails: false,
                    cacheSetFails: false,
                }),
            },
            {
                name: 'separate fetches',
                enters: ['separate fetches'],
                build: () => ({
                    cache: 'memory',
                    dedupeAuth: null,
                    count: 2,
                    abortFirst: false,
                    tokenFails: false,
                    cacheSetFails: false,
                }),
            },
            {
                name: 'one caller aborts',
                enters: ['one caller aborts', 'shared fetch'],
                build: () => ({
                    cache: 'sync',
                    dedupeAuth: true,
                    count: 2,
                    abortFirst: true,
                    tokenFails: true,
                    cacheSetFails: false,
                }),
            },
            {
                name: 'set fails recovers',
                enters: ['set fails recovers', 'shared fetch'],
                build: () => ({
                    cache: 'sync',
                    dedupeAuth: true,
                    count: 2,
                    abortFirst: false,
                    tokenFails: false,
                    cacheSetFails: true,
                }),
            },
        ],
    },
    reached: (history) => [
        ...((history.dedupeAuth ?? history.cache === 'none') ? ['shared fetch'] : ['separate fetches']),
        ...(history.abortFirst ? ['one caller aborts'] : []),
        ...(history.cache === 'sync' && history.cacheSetFails && !history.tokenFails ? ['set fails recovers'] : []),
    ],
    model: concurrentModel,
    driver: runConcurrent,
    check: (_history, observations, expected) => compareTrace('transport/concurrency', observations, expected),
    calibrations: [
        {
            name: 'an abort that cancels the shared fetch',
            law: 'transport/concurrency',
            history: { constructed: 'shared fetch' },
            corrupt: (trace) =>
                replaceAt(trace, 'outcomes', (value) =>
                    (value as { at: number }[]).map((settled, index) =>
                        index === 0 ? settled : { at: 7, outcome: described({ code: 'ABORTED', phase: 'auth' }) },
                    ),
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Requests that overlap: which token each one sends, and what the client fetches, shares and evicts, when the API
// refuses some tokens.

const RACE_STARTS = [0, 2, 7, 13, 24, 41] as const
const RACE_API_DELAYS = [1, 3, 6, 11, 20, 50, 90] as const
const RACE_TOKEN_DELAYS = [4, 9, 30, 60] as const
// A token fetch past the scripted ones answers after this long.
const RACE_SPARE_DELAY = 10
type RaceRequest = { readonly start: number; readonly delays: readonly [number, number] }
type Race = {
    readonly cache: 'none' | 'sync' | 'slow'
    readonly dedupeAuth: boolean | null
    // Whether the store starts with a valid token, tok-0.
    readonly seeded: boolean
    // Which tokens the API refuses, by number: tok-0 the seed, then tok-1, tok-2 … in the order they are fetched.
    readonly refused: readonly boolean[]
    readonly tokenDelays: readonly number[]
    readonly requests: readonly RaceRequest[]
}
// A request or shared fetch on the model's clock: it waits some time, or for a shared fetch, which hands it a token.
type RaceStep = { readonly wait: number } | { readonly join: RaceShared }
type RaceShared = { done: boolean; token: string; readonly joiners: RaceProcess[] }
type RaceProcess = Generator<RaceStep, void, string>
type RaceWork = Generator<RaceStep, string, string>
const REFUSED = described({ code: 'HTTP_ERROR', phase: 'request', status: 401 })
const RACE_STATES = [
    'late refusal keeps a newer token',
    'refused token read again',
    'retry joins a refresh',
    'final refusal during a shared read',
    'final refusal evicts',
    'overlapping token fetches',
] as const

// Runs the requests on one clock. Whatever happens at one moment happens in the order the rules give: requests that
// wait for the same shared fetch go on in the order they joined it. Also says which states the run reached, and whether
// two things were due at the same moment (the order is then the clock's, which no law decides).
function raceRun(history: Race): { trace: Entry[]; states: Set<string>; tied: boolean } {
    const states = new Set<string>()
    const dedupe = history.dedupeAuth ?? history.cache === 'none'
    const storeTime = history.cache === 'slow' ? SLOW : 0
    const due: { at: number; run: () => void }[] = []
    let now = 0
    let tied = false
    const later = (time: number, run: () => void) => {
        if (due.some((event) => event.at === time)) tied = true
        due.push({ at: time, run })
    }
    const go = (process: RaceProcess, token = '') => {
        const next = process.next(token)
        if (next.done) return
        const step = next.value
        if ('wait' in step) later(now + step.wait, () => go(process))
        else if (step.join.done) go(process, step.join.token)
        else step.join.joiners.push(process)
    }

    // The store: a read answers what it held when asked, a write lands when the operation ends.
    let store: string | undefined = history.seeded ? 'tok-0' : undefined
    function* storeOperation(write?: () => void): Generator<RaceStep, void, string> {
        if (storeTime > 0) yield { wait: storeTime }
        write?.()
    }
    const tokenFetches: number[] = []
    let fetching = 0
    function* fetchToken(): RaceWork {
        const number = tokenFetches.push(now)
        fetching += 1
        if (fetching > 1) states.add('overlapping token fetches')
        yield { wait: history.tokenDelays[number - 1] ?? RACE_SPARE_DELAY }
        fetching -= 1
        return `tok-${number}`
    }
    // The cached token unless it is the one refused; otherwise a fresh one, stored after the refused one is evicted.
    function* readOrFetch(refused: string | undefined): RaceWork {
        const existing = store
        yield* storeOperation()
        if (existing !== undefined && existing !== refused) return existing
        if (refused !== undefined) {
            yield* storeOperation(() => {
                store = undefined
            })
        }
        const token = yield* fetchToken()
        yield* storeOperation(() => {
            store = token
        })
        return token
    }
    // The client's token (without a cache), and the token fetch or cache read its requests share (with dedupeAuth).
    let held: string | undefined
    let shared: RaceShared | undefined
    const share = (work: RaceWork, settle: (token: string) => void): RaceShared => {
        const started: RaceShared = { done: false, token: '', joiners: [] }
        shared = started
        go(
            (function* (): RaceProcess {
                const token = yield* work
                shared = undefined
                settle(token)
                started.done = true
                started.token = token
                for (const joiner of started.joiners.splice(0)) go(joiner, token)
            })(),
        )
        return started
    }
    function* tokenFor(refused: string | undefined): RaceWork {
        if (history.cache === 'none') {
            if (held !== undefined) return held
            if (!dedupe) {
                held = yield* fetchToken()
                return held
            }
            return yield {
                join:
                    shared ??
                    share(fetchToken(), (token) => {
                        held = token
                    }),
            }
        }
        if (!dedupe) return yield* readOrFetch(refused)
        if (shared) {
            const token = yield { join: shared }
            if (token !== refused) {
                if (refused !== undefined) states.add('retry joins a refresh')
                return token
            }
            states.add('refused token read again')
        }
        return yield { join: shared ?? share(readOrFetch(refused), () => {}) }
    }

    const outcomes: unknown[] = history.requests.map(() => 'pending')
    const calls = history.requests.map((): { at: number; token: string }[] => [])
    function* request(index: number): RaceProcess {
        const { delays } = history.requests[index]!
        let refused: string | undefined
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const token = yield* tokenFor(refused)
            calls[index]!.push({ at: now, token })
            yield { wait: delays[attempt]! }
            if (history.refused[Number(token.slice('tok-'.length))] !== true) {
                outcomes[index] = { at: now, outcome: { rows: [{ id: 1 }] } }
                return
            }
            // A refused token is dropped, unless the client has since got a newer one.
            if (history.cache === 'none') {
                if (held === token) held = undefined
                else if (held !== undefined) states.add('late refusal keeps a newer token')
            }
            refused = token
        }
        // Refused twice: the cache drops the token while it holds it or nothing, unless a shared read is under way.
        if (history.cache !== 'none') {
            if (shared) states.add('final refusal during a shared read')
            else {
                const current = store
                yield* storeOperation()
                if (current === undefined || current === refused) {
                    states.add('final refusal evicts')
                    yield* storeOperation(() => {
                        store = undefined
                    })
                }
            }
        }
        outcomes[index] = { at: now, outcome: REFUSED }
    }

    for (const [index, { start }] of history.requests.entries()) later(start, () => go(request(index)))
    while (due.length > 0) {
        due.sort((first, second) => first.at - second.at)
        const event = due.shift()!
        now = event.at
        event.run()
    }
    const trace: Entry[] = [
        ...history.requests.flatMap((_, index): Entry[] => [
            [`request ${index}`, outcomes[index]],
            [`api calls ${index}`, calls[index]],
        ]),
        ['token fetches', tokenFetches],
        ...(history.cache === 'none' ? [] : [['store', store ?? 'empty'] as const]),
    ]
    return { trace, states, tied }
}
const raceModel = (history: Race): readonly Entry[] => raceRun(history).trace

// What make gives, after ms on the oracle clock.
const delayed = <T>(ms: number, make: () => T): Promise<T> =>
    new Promise((resolve) => {
        setTimeout(() => resolve(make()), ms)
    })
// The driver: request i sends `limit i + 1`, which tells the fetch double whose call it is.
async function runRace(history: Race, observe: Observe): Promise<void> {
    const clock = useOracleClock()
    try {
        vi.setSystemTime(EPOCH)
        vi.stubGlobal('crypto', { subtle: { digest: sha256 } })
        const moment = () => Date.now() - EPOCH
        const tokenFetches: number[] = []
        const calls = history.requests.map((): { at: number; token: string }[] => [])
        const fetch = ((url: string, init: RequestInit) => {
            if (url === TOKEN_URL) {
                const number = tokenFetches.push(moment())
                return delayed(history.tokenDelays[number - 1] ?? RACE_SPARE_DELAY, () =>
                    Response.json({ access_token: `tok-${number}`, expires_in: 3600 }),
                )
            }
            const index = Number(/limit (\d+);/u.exec(init.body as string)?.[1]) - 1
            const token = new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') ?? ''
            const made = calls[index]!
            made.push({ at: moment(), token })
            const refused = history.refused[Number(token.slice('tok-'.length))] === true
            return delayed(history.requests[index]!.delays[made.length - 1] ?? 0, () =>
                refused ? new Response(null, { status: 401 }) : Response.json([{ id: 1 }]),
            )
        }) as typeof globalThis.fetch
        // A store that answers at once, or after SLOW ms with what it held when asked; its writes land as it answers.
        let stored: IgdbToken | undefined = history.seeded
            ? { accessToken: 'tok-0', expiresAt: EPOCH + 3_600_000 }
            : undefined
        const answer = <T>(value: T, write?: () => void): T | Promise<T> => {
            if (history.cache === 'slow') {
                return delayed(SLOW, () => {
                    write?.()
                    return value
                })
            }
            write?.()
            return value
        }
        const tokenCache: IgdbTokenCache | undefined =
            history.cache === 'none'
                ? undefined
                : {
                      get: () => answer(stored && { ...stored }),
                      set: (_key, token) =>
                          answer(undefined, () => {
                              stored = { accessToken: token.accessToken, expiresAt: token.expiresAt }
                          }),
                      delete: () =>
                          answer(undefined, () => {
                              stored = undefined
                          }),
                  }
        const client = createIgdbClient({
            clientId: CLIENT_ID,
            clientSecret: SECRET,
            fetch,
            ...(tokenCache === undefined ? {} : { tokenCache }),
            ...(history.dedupeAuth === null ? {} : { dedupeAuth: history.dedupeAuth }),
        })
        const outcomes: Settled[] = history.requests.map(() => undefined)
        const start = (index: number) => {
            // A query that throws at once is recorded as its outcome.
            void (async () =>
                client
                    .query('games')
                    .fields('id')
                    .limit(index + 1)
                    .execute())().then(
                (rows) => {
                    outcomes[index] = { at: moment(), outcome: { rows } }
                },
                (error: unknown) => {
                    outcomes[index] = { at: moment(), outcome: describeError(error) }
                },
            )
        }
        for (const [index, request] of history.requests.entries()) {
            // A request due at once starts at once; a timer of 0 ms would fire a millisecond late on the fake clock.
            if (request.start === 0) start(index)
            else setTimeout(() => start(index), request.start)
        }
        for (let step = 0; step < 200; step += 1) {
            await vi.advanceTimersByTimeAsync(0)
            if (!outcomes.includes(undefined)) break
            await vi.advanceTimersToNextTimerAsync()
        }
        for (const [index, settled] of outcomes.entries()) {
            observe(`request ${index}`, settled ?? 'pending')
            observe(`api calls ${index}`, calls[index])
        }
        observe('token fetches', tokenFetches)
        if (history.cache !== 'none') observe('store', stored?.accessToken ?? 'empty')
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}
const raceRequest = fc.record({
    start: fc.constantFrom(...RACE_STARTS),
    delays: fc.tuple(fc.constantFrom(...RACE_API_DELAYS), fc.constantFrom(...RACE_API_DELAYS)),
})
oracleProperty<Race, readonly Entry[]>({
    id: 'transport/refresh-races',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            'For every client with a client secret and every set of requests that overlap, on an API that refuses some tokens: a request that needs a token takes the valid token the client holds (without a token cache), or else joins the token fetch or cache read under way when dedupeAuth and makes its own otherwise; a refused request tries once more and never with the token refused, taking the token the client or its cache holds when that is another one and a fresh one otherwise, which the cache stores after giving up the refused one; a refusal drops the client token only while it is the one refused, never a newer one; after a second refusal the cache gives up the token when it still holds it or holds no valid one, unless a shared read or refresh is under way; and no step takes longer than its fetch or store operation.',
        authority:
            'tests/transport.test.ts ("does not evict a refreshed token when an older concurrent request returns a late 401", "does not evict a refreshed cached token when a late 401 arrives under dedupeAuth", "deduplicates key derivation, cache reads, OAuth, and cache saves across 16 concurrent dedupeAuth calls", "keeps auth isolated when dedupeAuth defaults to false with tokenCache"); the comments in src/transport.ts on the final 401 ("evict only if no shared refresh is in flight ... and the cache still holds this token") and on an older in-flight request ("must not evict a more recently acquired token"); JSDoc of IgdbClientOptions.dedupeAuth.',
        limits: 'Times never tie. Every token lasts the whole run and every fetch answers (expiry is the tokens law, failures the outcomes and deadlines laws). The store answers what it held when asked and its writes land as it answers; IgdbTokenCache has no compare-and-delete, so an eviction can remove a token another request stored between its read and its delete (an open question).',
    },
    histories: {
        arbitrary: fc
            .record({
                cache: fc.constantFrom('none' as const, 'sync' as const, 'slow' as const),
                dedupeAuth: fc.constantFrom(null, true, false),
                seeded: fc.boolean(),
                refused: fc.array(fc.boolean(), { maxLength: 4 }),
                tokenDelays: fc.array(fc.constantFrom(...RACE_TOKEN_DELAYS), { maxLength: 4 }),
                requests: fc.array(raceRequest, { minLength: 2, maxLength: 3 }),
            })
            .filter((history) => !raceRun(history).tied),
        runs: 150,
        fixedSeeds: SEEDS,
        states: RACE_STATES,
        constructed: [
            {
                // The slow request's refusal comes after the other has refreshed the token.
                name: 'late refusal keeps a newer token',
                enters: ['late refusal keeps a newer token'],
                build: () => ({
                    cache: 'none',
                    dedupeAuth: null,
                    seeded: false,
                    refused: [false, true, false],
                    tokenDelays: [9, 30],
                    requests: [
                        { start: 0, delays: [90, 6] },
                        { start: 2, delays: [3, 11] },
                    ],
                }),
            },
            {
                // The first request, refused, joins the second's read, which returns the refused token.
                name: 'refused token read again',
                enters: ['refused token read again'],
                build: () => ({
                    cache: 'slow',
                    dedupeAuth: true,
                    seeded: true,
                    refused: [true],
                    tokenDelays: [4],
                    requests: [
                        { start: 0, delays: [6, 3] },
                        { start: 7, delays: [20, 1] },
                    ],
                }),
            },
            {
                name: 'retry joins a refresh',
                enters: ['retry joins a refresh'],
                build: () => ({
                    cache: 'slow',
                    dedupeAuth: true,
                    seeded: true,
                    refused: [true],
                    tokenDelays: [4],
                    requests: [
                        { start: 0, delays: [3, 3] },
                        { start: 2, delays: [1, 1] },
                    ],
                }),
            },
            {
                name: 'final refusal during a shared read',
                enters: ['final refusal during a shared read'],
                build: () => ({
                    cache: 'slow',
                    dedupeAuth: true,
                    seeded: true,
                    refused: [true, true],
                    tokenDelays: [4],
                    requests: [
                        { start: 0, delays: [1, 20] },
                        { start: 41, delays: [3, 1] },
                    ],
                }),
            },
            {
                name: 'final refusal evicts',
                enters: ['final refusal evicts', 'overlapping token fetches'],
                build: () => ({
                    cache: 'sync',
                    dedupeAuth: false,
                    seeded: false,
                    refused: [false, true, false, true],
                    tokenDelays: [9, 30],
                    requests: [
                        { start: 0, delays: [3, 1] },
                        { start: 2, delays: [6, 1] },
                    ],
                }),
            },
        ],
    },
    reached: (history) => [...raceRun(history).states],
    model: raceModel,
    driver: runRace,
    check: (_history, observations, expected) => compareTrace('transport/refresh-races', observations, expected),
    calibrations: [
        {
            name: 'a late refusal that drops the newer token',
            law: 'transport/refresh-races',
            history: { constructed: 'late refusal keeps a newer token' },
            corrupt: (trace) => replaceAt(trace, 'token fetches', () => [0, 12, 99]),
        },
        {
            name: 'a retry with the refused token',
            law: 'transport/refresh-races',
            history: { constructed: 'refused token read again' },
            corrupt: (trace) =>
                replaceAt(trace, 'api calls 0', () => [
                    { at: 5, token: 'tok-0' },
                    { at: 12, token: 'tok-0' },
                ]),
        },
        {
            name: 'a joined refresh read again',
            law: 'transport/refresh-races',
            history: { constructed: 'retry joins a refresh' },
            corrupt: (trace) =>
                replaceAt(trace, 'api calls 0', () => [
                    { at: 5, token: 'tok-0' },
                    { at: 30, token: 'tok-1' },
                ]),
        },
        {
            name: 'an eviction while a shared read is under way',
            law: 'transport/refresh-races',
            history: { constructed: 'final refusal during a shared read' },
            corrupt: (trace) => replaceAt(trace, 'request 0', () => ({ at: 55, outcome: REFUSED })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The memory token cache.

type CacheStep =
    | { readonly op: 'set'; readonly key: number; readonly token: 'a' | 'b'; readonly lifetime: 0 | 1 | 1000 }
    | { readonly op: 'get'; readonly key: number }
    | { readonly op: 'delete'; readonly key: number }
    | { readonly op: 'wait'; readonly ms: 1 | 999 | 1000 }
    // Sets count keys, the first numbered from, with tokens that last a second.
    | { readonly op: 'fill'; readonly from: number; readonly count: 62 | 63 | 64 }
const keyName = (key: number) => `k${key}`
// The cache's keys from oldest to newest: a key set again becomes the newest, a new key past 64 drops the oldest, and a
// read of an expired token drops it. Also says which states the steps reached.
function memoryRun(steps: readonly CacheStep[]): { trace: Entry[]; states: Set<string> } {
    let now = EPOCH
    const states = new Set<string>()
    const entries = new Map<string, { accessToken: string; expiresAt: number }>()
    const refreshed = new Set<string>()
    const put = (key: string, token: { accessToken: string; expiresAt: number }) => {
        if (entries.has(key)) {
            if (entries.size >= 64) states.add('refreshed when full')
            refreshed.add(key)
        }
        entries.delete(key)
        if (entries.size >= 64) {
            entries.delete(entries.keys().next().value!)
            states.add('evicted when full')
            if ([...refreshed].some((held) => entries.has(held))) states.add('refreshed before eviction')
        }
        entries.set(key, token)
    }
    const trace = steps.flatMap((step, index): Entry[] => {
        if (step.op === 'wait') now += step.ms
        else if (step.op === 'set') put(keyName(step.key), { accessToken: step.token, expiresAt: now + step.lifetime })
        else if (step.op === 'delete') entries.delete(keyName(step.key))
        else if (step.op === 'fill') {
            for (let key = step.from; key < step.from + step.count; key += 1)
                put(keyName(key), { accessToken: 'fill', expiresAt: now + 1000 })
        } else {
            const found = entries.get(keyName(step.key))
            if (found && found.expiresAt <= now) {
                if (entries.size >= 64) states.add('expired read frees room')
                if (found.expiresAt === now) states.add('expired at the boundary')
                entries.delete(keyName(step.key))
            }
            return [[`get ${index}`, found && found.expiresAt > now ? { ...found } : 'none']]
        }
        return []
    })
    return { trace, states }
}
const memoryModel = (steps: readonly CacheStep[]): readonly Entry[] => memoryRun(steps).trace
async function runMemory(steps: readonly CacheStep[], observe: Observe): Promise<void> {
    const clock = useOracleClock()
    try {
        vi.setSystemTime(EPOCH)
        const cache = createMemoryTokenCache()
        let lastGot: unknown
        for (const [index, step] of steps.entries()) {
            if (step.op === 'wait') vi.setSystemTime(Date.now() + step.ms)
            else if (step.op === 'set')
                void cache.set(keyName(step.key), { accessToken: step.token, expiresAt: Date.now() + step.lifetime })
            else if (step.op === 'delete') void cache.delete(keyName(step.key))
            else if (step.op === 'fill') {
                for (let key = step.from; key < step.from + step.count; key += 1) {
                    void cache.set(keyName(key), { accessToken: 'fill', expiresAt: Date.now() + 1000 })
                }
            } else {
                const got = await cache.get(keyName(step.key))
                // A returned token is a copy: changing it changes nothing the cache holds.
                if (got && lastGot === got) observe(`get ${index}`, 'the same object again')
                else observe(`get ${index}`, got === undefined ? 'none' : { ...got })
                if (got) (got as { accessToken: string }).accessToken = 'changed by the caller'
                lastGot = got
            }
        }
    } finally {
        clock.release()
    }
}
const cacheStep: fc.Arbitrary<CacheStep> = fc.oneof(
    fc.record({
        op: fc.constant('set' as const),
        key: fc.integer({ min: 0, max: 3 }),
        token: fc.constantFrom('a' as const, 'b' as const),
        lifetime: fc.constantFrom(0 as const, 1 as const, 1000 as const),
    }),
    fc.record({ op: fc.constant('get' as const), key: fc.integer({ min: 0, max: 3 }) }),
    fc.record({ op: fc.constant('delete' as const), key: fc.integer({ min: 0, max: 3 }) }),
    fc.record({ op: fc.constant('wait' as const), ms: fc.constantFrom(1 as const, 999 as const, 1000 as const) }),
    fc.record({
        op: fc.constant('fill' as const),
        from: fc.constantFrom(1, 4, 100),
        count: fc.constantFrom(62 as const, 63 as const, 64 as const),
    }),
)
const MEMORY_STATES = [
    'expired at the boundary',
    'evicted when full',
    'refreshed before eviction',
    'refreshed when full',
    'expired read frees room',
] as const
oracleProperty<readonly CacheStep[], readonly Entry[]>({
    id: 'transport/memory-cache',
    owns: ['src/transport.ts'],
    law: {
        statement:
            'For every sequence of set, get, delete and clock steps on createMemoryTokenCache(), get(key) returns a copy of the last token set for key while now < expiresAt, and nothing once expiresAt <= now (a read then drops it), or after delete(key), or once it was dropped as the oldest key: the cache holds at most 64 keys, a new key set when it holds 64 drops the key set longest ago, and setting a key again makes it the newest.',
        authority:
            'JSDoc of createMemoryTokenCache ("lightweight synchronous in-memory token cache") and IgdbToken.expiresAt ("Epoch milliseconds after which the token must not be reused"); the phase plan item "createMemoryTokenCache expiry (expiresAt <= now)"; MAX_MEMORY_CACHE_ENTRIES = 64.',
        limits: 'The bound of 64 keys is the current design; no document states it.',
    },
    histories: {
        arbitrary: fc.array(cacheStep, { minLength: 1, maxLength: 10 }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: MEMORY_STATES,
        constructed: [
            {
                name: 'expired at the boundary',
                enters: ['expired at the boundary'],
                build: () => [
                    { op: 'set', key: 0, token: 'a', lifetime: 1000 },
                    { op: 'wait', ms: 999 },
                    { op: 'get', key: 0 },
                    { op: 'wait', ms: 1 },
                    { op: 'get', key: 0 },
                ],
            },
            {
                name: 'evicted when full',
                enters: ['evicted when full'],
                build: () => [
                    { op: 'set', key: 0, token: 'a', lifetime: 1000 },
                    { op: 'fill', from: 1, count: 64 },
                    { op: 'get', key: 0 },
                    { op: 'get', key: 1 },
                ],
            },
            {
                name: 'refreshed before eviction',
                enters: ['refreshed before eviction', 'evicted when full'],
                build: () => [
                    { op: 'set', key: 0, token: 'a', lifetime: 1000 },
                    { op: 'set', key: 1, token: 'b', lifetime: 1000 },
                    { op: 'set', key: 0, token: 'b', lifetime: 1000 },
                    { op: 'fill', from: 4, count: 63 },
                    { op: 'get', key: 0 },
                    { op: 'get', key: 1 },
                ],
            },
            {
                name: 'refreshed when full',
                enters: ['refreshed when full'],
                build: () => [
                    { op: 'set', key: 1, token: 'a', lifetime: 1000 },
                    { op: 'set', key: 0, token: 'a', lifetime: 1000 },
                    { op: 'fill', from: 100, count: 62 },
                    { op: 'set', key: 0, token: 'b', lifetime: 1000 },
                    { op: 'get', key: 1 },
                    { op: 'get', key: 0 },
                ],
            },
            {
                // An expired token read when the cache is full leaves room, so the next new key drops nothing.
                name: 'expired read frees room',
                enters: ['expired read frees room', 'expired at the boundary'],
                build: () => [
                    { op: 'set', key: 1, token: 'a', lifetime: 1000 },
                    { op: 'set', key: 0, token: 'b', lifetime: 0 },
                    { op: 'fill', from: 100, count: 62 },
                    { op: 'get', key: 0 },
                    { op: 'set', key: 2, token: 'a', lifetime: 1000 },
                    { op: 'get', key: 1 },
                ],
            },
        ],
    },
    reached: (steps) => [...memoryRun(steps).states],
    model: memoryModel,
    driver: runMemory,
    check: (_steps, observations, expected) => compareTrace('transport/memory-cache', observations, expected),
    calibrations: [
        {
            name: 'a token served at its expiry',
            law: 'transport/memory-cache',
            history: { constructed: 'expired at the boundary' },
            corrupt: (trace) => replaceAt(trace, 'get 4', () => ({ accessToken: 'a', expiresAt: EPOCH + 1000 })),
        },
    ],
})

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
const SCHEMA_ENDPOINTS = new Set(
    [
        ...(
            /export interface EndpointMap \{\n([\s\S]*?)\n\}/u.exec(
                readFileSync(new URL('../../src/schema.ts', import.meta.url), 'utf8'),
            )?.[1] ?? ''
        ).matchAll(/^\s+(\w+):/gmu),
    ].map((match) => match[1]!),
)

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
const asCallable = (fields: object): unknown => Object.assign(() => undefined, fields)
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
            fc.oneof(
                { weight: 4, arbitrary: fc.constant('absent') },
                { weight: 3, arbitrary: fc.constantFrom(...Object.keys(OPTION_VALUES[name])) },
            ),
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
                fc.oneof(
                    { weight: 9, arbitrary: fc.constant(base[name]) },
                    { weight: 1, arbitrary: fc.constantFrom(...Object.keys(OPTION_VALUES[name])) },
                ),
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
            'The IgdbClientOptions union and its JSDoc (every option optional, so undefined where not given); the TypeError messages of createTransport, validateURL, normalizeRetry, validateRetryDelay, normalizeRetryStatusCodes, resolveRateLimiter and createIgdbClient; tests/emulator.test.ts "rejects forged emulator adapters and mixed credential/emulator options"; tests/transport.test.ts option validation; the maintainer decisions D1 (credentials with U+0000 are refused) and C12 (a non-object emulator is a TypeError).',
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
    check: (_history, observations, expected) => compareTrace('transport/options', observations, expected),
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

// A reply as fetch gives it, with a JSON body.
const jsonResponse = (body: unknown): Response =>
    ({
        type: 'basic',
        status: 200,
        ok: true,
        headers: new Headers(),
        body: { cancel: () => Promise.resolve() },
        json: () => Promise.resolve(structuredClone(body)),
    }) as unknown as Response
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
            'tests/transport.test.ts "rejects ambiguous authentication and unsafe endpoint paths before sending credentials"; JSDoc of IgdbClientOptions.baseURL ("Base URL for IGDB v4 requests (for example a CORS proxy)"); the TypeError messages of request and requestHttp.',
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
    check: (_history, observations, expected) => compareTrace('transport/endpoint-paths', observations, expected),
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
// Cloudflare Workers: tokens shared within the isolate, one memory token cache per fetch function.

type WorkersClient = {
    // The global fetch (not given, or given explicitly), or one of two fetch functions of the client's own.
    readonly fetch: 'global' | 'global given' | 'first' | 'second'
    readonly credentials: 'same' | 'rotated secret' | 'other id' | 'access token'
    // A tokenCache of the history's own, shared by the clients that are given it.
    readonly cache: 'none' | 'explicit'
    // How many requests the client starts together.
    readonly requests: 1 | 2
}
type WorkersHistory = {
    readonly runtime: 'workers' | 'node' | 'no navigator'
    readonly clients: readonly WorkersClient[]
}
const CREDENTIALS = {
    same: { clientId: CLIENT_ID, clientSecret: SECRET },
    'rotated secret': { clientId: CLIENT_ID, clientSecret: 'rotated' },
    'other id': { clientId: 'other', clientSecret: SECRET },
    'access token': { clientId: CLIENT_ID, accessToken: STATIC_TOKEN },
} as const
function workersRun(history: WorkersHistory): { trace: Entry[]; states: Set<string> } {
    const states = new Set<string>()
    let fetched = 0
    const next = () => {
        fetched += 1
        return `tok-${fetched}`
    }
    // On Workers, one cache per fetch function; the explicit cache; each maps credentials to a token.
    const implicit = new Map<string, Map<string, string>>()
    const explicit = new Map<string, string>()
    const trace = history.clients.map((client, index): Entry => {
        const before = fetched
        const requests = Array.from({ length: client.requests })
        let tokens: string[]
        if (client.credentials === 'access token') tokens = requests.map(() => STATIC_TOKEN)
        else {
            const identity = client.fetch === 'global given' ? 'global' : client.fetch
            if (client.cache === 'none' && history.runtime === 'workers' && !implicit.has(identity))
                implicit.set(identity, new Map())
            const cache =
                client.cache === 'explicit'
                    ? explicit
                    : history.runtime === 'workers'
                      ? implicit.get(identity)
                      : undefined
            const held = cache?.get(client.credentials)
            if (held !== undefined) {
                tokens = requests.map(() => held)
                if (client.cache === 'none') states.add('shared across clients')
            } else if (cache === undefined) {
                // No cache: dedupeAuth is on, so requests started together share one token fetch.
                const token = next()
                tokens = requests.map(() => token)
            } else {
                // A cache turns dedupeAuth off: requests started together fetch a token each, and the later one stays.
                tokens = requests.map(next)
                cache.set(client.credentials, tokens.at(-1)!)
                if (client.requests === 2 && client.cache === 'none') states.add('requests together on Workers')
            }
            if (client.cache === 'explicit' && history.runtime === 'workers') states.add('explicit cache on Workers')
            if (history.runtime !== 'workers' && index > 0) states.add('outside Workers')
        }
        return [`client ${index}`, { auth: tokens.map((token) => `Bearer ${token}`), tokenFetches: fetched - before }]
    })
    if (implicit.size > 1) states.add('separate fetch functions')
    return { trace, states }
}
async function runWorkers(history: WorkersHistory, observe: Observe): Promise<void> {
    const clock = useOracleClock()
    try {
        vi.stubGlobal(
            'navigator',
            history.runtime === 'workers'
                ? { userAgent: 'Cloudflare-Workers' }
                : history.runtime === 'node'
                  ? { userAgent: 'Node.js/22' }
                  : undefined,
        )
        vi.stubGlobal('crypto', { subtle: { digest: sha256 } })
        let fetched = 0
        // Each fetch function answers a token request with the next token, and an API request with its Authorization.
        const fetchFunction = () =>
            ((url: string, init: RequestInit) => {
                if (url !== TOKEN_URL) {
                    return Promise.resolve(
                        jsonResponse([{ auth: (init.headers as Record<string, string>).Authorization }]),
                    )
                }
                fetched += 1
                return Promise.resolve(jsonResponse({ access_token: `tok-${fetched}`, expires_in: 3600 }))
            }) as typeof globalThis.fetch
        const fetches = { global: fetchFunction(), first: fetchFunction(), second: fetchFunction() }
        vi.stubGlobal('fetch', fetches.global)
        const explicit = createMemoryTokenCache()
        for (const [index, client] of history.clients.entries()) {
            const before = fetched
            const options = {
                ...CREDENTIALS[client.credentials],
                ...(client.fetch === 'global'
                    ? {}
                    : { fetch: client.fetch === 'global given' ? fetches.global : fetches[client.fetch] }),
                ...(client.cache === 'explicit' && client.credentials !== 'access token'
                    ? { tokenCache: explicit }
                    : {}),
            } as IgdbClientOptions
            let answers: unknown[]
            try {
                const igdb = createIgdbClient(options)
                answers = await Promise.all(
                    Array.from({ length: client.requests }, async () => {
                        try {
                            const rows = (await igdb.query('games').fields('id')) as unknown as { auth: string }[]
                            return rows[0]!.auth
                        } catch (error) {
                            return describeError(error)
                        }
                    }),
                )
            } catch (error) {
                answers = [describeError(error)]
            }
            observe(`client ${index}`, { auth: answers, tokenFetches: fetched - before })
        }
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}
const workersClient: fc.Arbitrary<WorkersClient> = fc.record({
    fetch: fc.constantFrom('global' as const, 'global given' as const, 'first' as const, 'second' as const),
    credentials: fc.oneof(
        { weight: 4, arbitrary: fc.constant('same' as const) },
        {
            weight: 2,
            arbitrary: fc.constantFrom('rotated secret' as const, 'other id' as const, 'access token' as const),
        },
    ),
    cache: fc.oneof(
        { weight: 3, arbitrary: fc.constant('none' as const) },
        { weight: 1, arbitrary: fc.constant('explicit' as const) },
    ),
    requests: fc.constantFrom(1 as const, 2 as const),
})
const ON_WORKERS = (fetch: WorkersClient['fetch'], credentials: WorkersClient['credentials']): WorkersClient => ({
    fetch,
    credentials,
    cache: 'none',
    requests: 1,
})
const WORKERS_STATES = [
    'shared across clients',
    'separate fetch functions',
    'explicit cache on Workers',
    'requests together on Workers',
    'outside Workers',
] as const
oracleProperty<WorkersHistory, readonly Entry[]>({
    id: 'transport/workers-cache',
    owns: ['src/transport.ts'],
    law: {
        statement:
            "For every runtime and sequence of clients, on Cloudflare Workers (navigator.userAgent 'Cloudflare-Workers') a client with a client secret and no tokenCache keeps its tokens, by credentials, in a memory token cache shared by every such client with the same fetch function (the global fetch when none is given), and its requests started together fetch a token each (dedupeAuth off); a tokenCache given is used instead; on any other runtime, with or without navigator, clients share no token.",
        authority:
            'README ("On Cloudflare Workers, tokens are shared within the isolate automatically without sharing in-flight I/O across requests"); JSDoc of dedupeAuth ("On Workers, opt in only for a request-scoped client"); tests/transport.test.ts "automatic workerd token cache".',
        limits: 'Requests started together get their tokens in the order they started.',
    },
    histories: {
        arbitrary: fc.record({
            runtime: fc.oneof(
                { weight: 3, arbitrary: fc.constant('workers' as const) },
                { weight: 1, arbitrary: fc.constantFrom('node' as const, 'no navigator' as const) },
            ),
            clients: fc.array(workersClient, { minLength: 1, maxLength: 6 }),
        }),
        runs: 60,
        fixedSeeds: SEEDS,
        states: WORKERS_STATES,
        constructed: [
            {
                name: 'shared across clients',
                enters: ['shared across clients'],
                build: () => ({
                    runtime: 'workers',
                    clients: [
                        ON_WORKERS('global', 'same'),
                        ON_WORKERS('global', 'same'),
                        ON_WORKERS('global given', 'same'),
                        ON_WORKERS('global', 'rotated secret'),
                        ON_WORKERS('global', 'other id'),
                        ON_WORKERS('global', 'same'),
                    ],
                }),
            },
            {
                name: 'separate fetch functions',
                enters: ['separate fetch functions', 'explicit cache on Workers', 'shared across clients'],
                build: () => ({
                    runtime: 'workers',
                    clients: [
                        ON_WORKERS('first', 'same'),
                        ON_WORKERS('second', 'same'),
                        { ...ON_WORKERS('first', 'same'), cache: 'explicit' },
                        { ...ON_WORKERS('second', 'same'), cache: 'explicit' },
                        ON_WORKERS('first', 'same'),
                    ],
                }),
            },
            {
                name: 'requests together on Workers',
                enters: ['requests together on Workers', 'shared across clients'],
                build: () => ({
                    runtime: 'workers',
                    clients: [{ ...ON_WORKERS('first', 'same'), requests: 2 }, ON_WORKERS('first', 'same')],
                }),
            },
            {
                name: 'outside Workers',
                enters: ['outside Workers'],
                build: () => ({
                    runtime: 'no navigator',
                    clients: [{ ...ON_WORKERS('first', 'same'), requests: 2 }, ON_WORKERS('first', 'same')],
                }),
            },
        ],
    },
    reached: (history) => [...workersRun(history).states],
    model: (history) => workersRun(history).trace,
    driver: runWorkers,
    check: (_history, observations, expected) => compareTrace('transport/workers-cache', observations, expected),
    calibrations: [
        {
            name: 'a token shared across fetch functions',
            law: 'transport/workers-cache',
            history: { constructed: 'separate fetch functions' },
            corrupt: (trace) => replaceAt(trace, 'client 1', () => ({ auth: ['Bearer tok-1'], tokenFetches: 0 })),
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
            'README ("inject IgdbError failures" from an emulator\'s onQuery; "Failures throw IgdbError with code, phase, status, and retryAfter"); JSDoc of IgdbError ("An upstream failure without response bodies, credentials or unsafe causes") and of retryAfter; tests/query.test.ts (name IgdbError); tests/emulator.test.ts and tests/testing.test.ts (onQuery throws new IgdbError(\'HTTP_ERROR\', \'request\', { status: 429, retryAfter })).',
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
    check: (_value, observations, expected) => compareTrace('transport/error-values', observations, expected),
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

// ---------------------------------------------------------------------------------------------------------------
// Retries: an HTTP error with a transient status is tried again, within the request's deadline.

const RETRY_REPLY_STATUSES = [200, 401, 404, 408, 429, 500, 503, 'network error'] as const
// Retry-After values and what they mean in seconds.
const RETRY_AFTER_SECONDS = { none: undefined, '0.2': 0.2, '1': 1, '3000': 3000 } as const
type RetryReply = {
    readonly status: (typeof RETRY_REPLY_STATUSES)[number]
    readonly retryAfter: keyof typeof RETRY_AFTER_SECONDS
    readonly delay: 0 | 30
}
const RETRY_COUNTS = { absent: undefined, false: false, '0': 0, '1': 1, '3': 3, '-1': -1 } as const
// A delay function answers 50 ms times the attempt ('growing'), or -1 ('negative'), and records what it was given.
const RETRY_DELAYS = {
    absent: undefined,
    '0': 0,
    '100': 100,
    '975': 975,
    growing: 'growing',
    negative: 'negative',
    infinity: 'infinity',
    nan: 'nan',
    tooLarge: 'tooLarge',
    '-1': -1,
} as const
const RETRY_CODES = {
    absent: undefined,
    '429': [429],
    '404 and 500': [404, 500],
    '401 and 500': [401, 500],
    none: [],
    '99': [99],
} as const
const DEFAULT_RETRY_CODES: readonly number[] = [408, 409, 425, 429, 500, 502, 503, 504]
type RetrySettings = {
    readonly retry: keyof typeof RETRY_COUNTS
    readonly retryDelay: keyof typeof RETRY_DELAYS
    readonly retryStatusCodes: keyof typeof RETRY_CODES
}
type RetryHistory = {
    readonly credential?: 'accessToken' | 'clientSecret'
    // The client's settings are valid (the options law covers the others); a request's may not be.
    readonly client: RetrySettings
    readonly request: RetrySettings
    readonly timeout: 1005 | 5005 | null
    // Times end in 5 while replies and waits end in 0, so nothing ties with a deadline or an abort.
    readonly abort: 15 | 115 | 515 | 1115 | null
    readonly replies: readonly RetryReply[]
}
const RETRY_OK: RetryReply = { status: 200, retryAfter: 'none', delay: 0 }
type RetryContext = {
    readonly attempt: number
    readonly status: unknown
    readonly retryAfter: unknown
    readonly error: unknown
}

function retriesModel(history: RetryHistory): readonly Entry[] {
    const setting = <K extends keyof RetrySettings>(name: K): RetrySettings[K] =>
        history.request[name] === 'absent' ? history.client[name] : history.request[name]
    const done = (when: number, outcome: unknown, calls: number[], contexts: RetryContext[]): Entry[] => [
        ['outcome', { at: when, outcome }],
        ['calls', calls],
        ['contexts', contexts],
        ...(history.abort === null && when === 0 && calls.length > 1 ? ([['noTimerWait', true]] as const) : []),
        ['timers', 0],
        ...(history.abort === null ? [] : ([['listeners', 0]] as Entry[])),
    ]
    // A request's own setting out of its documented domain is refused before anything is sent.
    if (
        history.request.retry === '-1' ||
        history.request.retryDelay === '-1' ||
        history.request.retryStatusCodes === '99'
    ) {
        return done(0, { threw: 'TypeError' }, [], [])
    }
    const count = RETRY_COUNTS[setting('retry')]
    const most = typeof count === 'number' ? count : 0
    const listed = RETRY_CODES[setting('retryStatusCodes')]
    const codes: readonly number[] = listed ?? DEFAULT_RETRY_CODES
    const delay = RETRY_DELAYS[setting('retryDelay')]
    const deadline = history.timeout ?? DEFAULT_TIMEOUT
    const abortAt = history.abort ?? Number.POSITIVE_INFINITY
    const cut = (calls: number[], contexts: RetryContext[]) =>
        abortAt < deadline
            ? done(abortAt, described({ code: 'ABORTED', phase: 'request' }), calls, contexts)
            : done(deadline, described({ code: 'TIMEOUT', phase: 'request' }), calls, contexts)
    const calls: number[] = []
    const contexts: RetryContext[] = []
    let now = 0
    let authRetries = 0
    let retries = 0
    for (let index = 0; ; index += 1) {
        const reply = history.replies[index] ?? RETRY_OK
        calls.push(now)
        if (now + reply.delay > Math.min(deadline, abortAt)) return cut(calls, contexts)
        now += reply.delay
        if (reply.status === 200) return done(now, { rows: [{ id: 1 }] }, calls, contexts)
        if (reply.status === 'network error')
            return done(now, described({ code: 'NETWORK_ERROR', phase: 'request' }), calls, contexts)
        const seconds = RETRY_AFTER_SECONDS[reply.retryAfter]
        const failure: Failure = {
            code: 'HTTP_ERROR',
            phase: 'request',
            status: reply.status,
            ...(seconds === undefined ? {} : { retryAfter: seconds }),
        }
        if (history.credential === 'clientSecret' && reply.status === 401) {
            if (authRetries === 0) {
                authRetries += 1
                continue
            }
            return done(now, described(failure), calls, contexts)
        }
        if (retries >= most || !codes.includes(reply.status)) return done(now, described(failure), calls, contexts)
        retries += 1
        let wanted: number
        if (typeof delay === 'string') {
            contexts.push({ attempt: retries, status: reply.status, retryAfter: seconds, error: described(failure) })
            wanted =
                delay === 'growing'
                    ? 50 * retries
                    : delay === 'infinity'
                      ? Number.POSITIVE_INFINITY
                      : delay === 'nan'
                        ? Number.NaN
                        : delay === 'tooLarge'
                          ? 2_147_483_648
                          : -1
        } else wanted = delay ?? 0
        // The wait is the longer of the delay and Retry-After; a wait the deadline would cut short is not started.
        const wait = Math.max(wanted, seconds === undefined ? 0 : Math.ceil(seconds * 1000))
        if (
            !Number.isFinite(wanted) ||
            wanted < 0 ||
            wanted > 2_147_483_647 ||
            !Number.isFinite(wait) ||
            wait >= deadline - now
        ) {
            return done(now, described(failure), calls, contexts)
        }
        if (now + wait > abortAt) return cut(calls, contexts)
        now += wait
    }
}

async function runRetries(history: RetryHistory, observe: Observe): Promise<void> {
    const clock = useOracleClock({ maxTimers: 5000 })
    try {
        vi.setSystemTime(EPOCH)
        // The transport measures what is left of a deadline on the monotonic clock: here, the oracle clock.
        vi.stubGlobal('performance', { now: () => Date.now() })
        const own = new Set<Timer>()
        const calls: number[] = []
        const contexts: RetryContext[] = []
        const replies = [...history.replies]
        const fetch = ((url: string, init: RequestInit) => {
            if (url === TOKEN_URL) {
                return Promise.resolve(jsonResponse({ access_token: 'tok-retry', expires_in: 3600 }))
            }
            calls.push(Date.now() - EPOCH)
            const reply = replies.shift() ?? RETRY_OK
            return new Promise((resolve, reject) => {
                const { signal } = init
                let timer: Timer | undefined
                const abort = () => {
                    if (timer !== undefined) {
                        own.delete(timer)
                        clearTimeout(timer)
                    }
                    reject(new DOMException('aborted', 'AbortError'))
                }
                if (signal?.aborted) {
                    abort()
                    return
                }
                signal?.addEventListener('abort', abort, { once: true })
                const answer = () => {
                    signal?.removeEventListener('abort', abort)
                    if (reply.status === 'network error') {
                        reject(new TypeError('fetch failed'))
                        return
                    }
                    const header = reply.retryAfter === 'none' ? undefined : reply.retryAfter
                    resolve({
                        type: 'basic',
                        status: reply.status,
                        ok: reply.status === 200,
                        headers: new Headers(header === undefined ? {} : { 'retry-after': header }),
                        body: { cancel: () => Promise.resolve() },
                        json: () => Promise.resolve([{ id: 1 }]),
                    } as unknown as Response)
                }
                if (reply.delay === 0) answer()
                else {
                    timer = setTimeout(() => {
                        own.delete(timer!)
                        answer()
                    }, reply.delay)
                    own.add(timer)
                }
            })
        }) as typeof globalThis.fetch
        const settings = (chosen: RetrySettings) => {
            const count = RETRY_COUNTS[chosen.retry]
            const delay = RETRY_DELAYS[chosen.retryDelay]
            const codes = RETRY_CODES[chosen.retryStatusCodes]
            return {
                ...(chosen.retry === 'absent' ? {} : { retry: count }),
                ...(chosen.retryDelay === 'absent'
                    ? {}
                    : {
                          retryDelay:
                              typeof delay === 'string'
                                  ? (context: IgdbRetryContext) => {
                                        contexts.push({
                                            attempt: context.attempt,
                                            status: context.status,
                                            retryAfter: context.retryAfter,
                                            error: describeError(context.error),
                                        })
                                        return delay === 'growing'
                                            ? 50 * context.attempt
                                            : delay === 'infinity'
                                              ? Number.POSITIVE_INFINITY
                                              : delay === 'nan'
                                                ? Number.NaN
                                                : delay === 'tooLarge'
                                                  ? 2_147_483_648
                                                  : -1
                                    }
                                  : delay,
                      }),
                ...(chosen.retryStatusCodes === 'absent'
                    ? {}
                    : { retryStatusCodes: codes === undefined ? codes : [...codes] }),
            } as RequestOptions
        }
        const client = createIgdbClient({
            clientId: CLIENT_ID,
            ...(history.credential === 'clientSecret' ? { clientSecret: SECRET } : { accessToken: STATIC_TOKEN }),
            fetch,
            ...(history.timeout === null ? {} : { timeout: history.timeout }),
            ...settings(history.client),
        })
        const controller = history.abort === null ? undefined : new AbortController()
        const abortTimer = history.abort === null ? undefined : setTimeout(() => controller!.abort(), history.abort)
        if (abortTimer !== undefined) own.add(abortTimer)
        const box: { settled: Settled } = { settled: undefined }
        void (async () =>
            client
                .query('games')
                .fields('id')
                .execute({
                    ...settings(history.request),
                    ...(controller ? { signal: controller.signal } : {}),
                }))().then(
            (rows) => {
                box.settled = { at: Date.now() - EPOCH, outcome: { rows } }
            },
            (error: unknown) => {
                box.settled = { at: Date.now() - EPOCH, outcome: describeError(error) }
            },
        )
        let noTimerWait = false
        if (history.abort === null) {
            for (let turn = 0; turn < 200 && box.settled === undefined; turn += 1) {
                await Promise.resolve()
            }
            if (calls.length > 1 && box.settled !== undefined && (box.settled as { at: number }).at === 0) {
                noTimerWait = true
            }
        }
        for (let step = 0; step < 200 && box.settled === undefined; step += 1) {
            await vi.advanceTimersByTimeAsync(0)
            if (box.settled !== undefined) break
            await vi.advanceTimersToNextTimerAsync()
        }
        if (abortTimer !== undefined) {
            own.delete(abortTimer)
            clearTimeout(abortTimer)
        }
        observe('outcome', box.settled ?? 'pending')
        observe('calls', calls)
        observe('contexts', contexts)
        if (noTimerWait) observe('noTimerWait', true)
        observe('timers', vi.getTimerCount() - own.size)
        if (controller) observe('listeners', getEventListeners(controller.signal, 'abort').length)
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}

const retrySettings = (valid: boolean): fc.Arbitrary<RetrySettings> =>
    fc.record({
        retry: valid
            ? fc.constantFrom('absent', 'false', '0', '1', '3')
            : fc.constantFrom(...(Object.keys(RETRY_COUNTS) as RetrySettings['retry'][])),
        retryDelay: valid
            ? fc.constantFrom('absent', '0', '100', 'growing', 'negative', 'infinity', 'nan', 'tooLarge')
            : fc.constantFrom('absent', '0', '100', 'growing', 'negative', 'infinity', 'nan', 'tooLarge', '-1'),
        retryStatusCodes: valid
            ? fc.constantFrom('absent', '429', '404 and 500', '401 and 500', 'none')
            : fc.constantFrom(...(Object.keys(RETRY_CODES) as RetrySettings['retryStatusCodes'][])),
    })
const ABSENT_SETTINGS: RetrySettings = { retry: 'absent', retryDelay: 'absent', retryStatusCodes: 'absent' }
const WAIT_EQUALS_REMAINING_HISTORY: RetryHistory = {
    client: { retry: '3', retryDelay: 'absent', retryStatusCodes: 'absent' },
    request: { retry: 'absent', retryDelay: '975', retryStatusCodes: 'absent' },
    timeout: 1005,
    abort: null,
    replies: [{ status: 503, retryAfter: 'none', delay: 30 }],
}
const retryHistory: fc.Arbitrary<RetryHistory> = fc.oneof(
    {
        weight: 60,
        arbitrary: fc.record(
            {
                credential: fc.constantFrom('accessToken' as const, 'accessToken' as const, 'clientSecret' as const),
                client: retrySettings(true),
                request: fc.oneof(
                    { weight: 2, arbitrary: fc.constant(ABSENT_SETTINGS) },
                    { weight: 3, arbitrary: retrySettings(false) },
                ),
                timeout: fc.constantFrom(null, 1005 as const, 5005 as const),
                abort: fc.constantFrom(null, null, 15 as const, 115 as const, 515 as const, 1115 as const),
                replies: fc.array(
                    fc.record({
                        status: fc.constantFrom(...RETRY_REPLY_STATUSES),
                        retryAfter: fc.constantFrom(
                            ...(Object.keys(RETRY_AFTER_SECONDS) as RetryReply['retryAfter'][]),
                        ),
                        delay: fc.constantFrom(0 as const, 30 as const),
                    }),
                    { maxLength: 5 },
                ),
            },
            { requiredKeys: ['client', 'request', 'timeout', 'abort', 'replies'] },
        ),
    },
    { weight: 1, arbitrary: fc.constant(WAIT_EQUALS_REMAINING_HISTORY) },
)
const RETRIED = (status: RetryReply['status'], retryAfter: RetryReply['retryAfter'] = 'none'): RetryReply => ({
    status,
    retryAfter,
    delay: 30,
})
const RETRY_STATES = [
    'retried until rows',
    'retries used up',
    'delay function',
    'Retry-After waited',
    'wait past the deadline',
    'request setting replaces the client one',
    'invalid request setting',
    'abort during a wait',
    'status not listed',
    'delay out of range',
    '401 secret skips transient retry',
] as const
const retryStates = (history: RetryHistory): string[] => {
    const trace = retriesModel(history)
    const calls = trace.find(([checkpoint]) => checkpoint === 'calls')![1] as number[]
    const outcome = (trace[0]![1] as { at: number; outcome: { rows?: unknown; igdb?: string; threw?: string } }).outcome
    const contexts = trace.find(([checkpoint]) => checkpoint === 'contexts')![1] as unknown[]
    const statuses = history.replies.slice(0, calls.length).map((reply) => reply.status)
    const states: string[] = []
    if (calls.length > 1 && 'rows' in outcome) states.push('retried until rows')
    if (outcome.threw === 'TypeError') states.push('invalid request setting')
    if (contexts.length > 0) states.push('delay function')
    if (history.replies.slice(0, calls.length - 1).some((reply) => reply.retryAfter !== 'none'))
        states.push('Retry-After waited')
    if (
        (Object.keys(ABSENT_SETTINGS) as (keyof RetrySettings)[]).some(
            (name) =>
                history.request[name] !== 'absent' &&
                history.client[name] !== 'absent' &&
                history.request[name] !== history.client[name],
        ) &&
        outcome.threw === undefined
    )
        states.push('request setting replaces the client one')
    if (outcome.igdb === 'ABORTED' && calls.length > 1) states.push('abort during a wait')
    if (outcome.igdb === 'HTTP_ERROR' && calls.length > 1 && statuses.at(-1) === statuses.at(-2))
        states.push('retries used up')
    if (
        outcome.igdb === 'HTTP_ERROR' &&
        (history.replies[calls.length - 1]?.retryAfter === '3000' ||
            (history.request.retryDelay === '975' && history.timeout === 1005))
    )
        states.push('wait past the deadline')
    const listed =
        RETRY_CODES[
            history.request.retryStatusCodes === 'absent'
                ? history.client.retryStatusCodes
                : history.request.retryStatusCodes
        ]
    const count = RETRY_COUNTS[history.request.retry === 'absent' ? history.client.retry : history.request.retry]
    if (
        outcome.igdb === 'HTTP_ERROR' &&
        calls.length === 1 &&
        typeof count === 'number' &&
        count > 0 &&
        !(listed ?? DEFAULT_RETRY_CODES).includes(statuses[0] as number) &&
        !(history.credential === 'clientSecret' && statuses[0] === 401)
    )
        states.push('status not listed')
    if (
        history.credential !== 'clientSecret' &&
        ['negative', 'infinity', 'nan', 'tooLarge'].includes(
            history.request.retryDelay === 'absent' ? history.client.retryDelay : history.request.retryDelay,
        ) &&
        contexts.length > 0
    ) {
        states.push('delay out of range')
    }
    if (
        history.credential === 'clientSecret' &&
        (listed ?? DEFAULT_RETRY_CODES).includes(401) &&
        statuses[0] === 401 &&
        statuses[1] === 401 &&
        calls.length === 2
    ) {
        states.push('401 secret skips transient retry')
    }
    return states
}
oracleProperty<RetryHistory, readonly Entry[]>({
    id: 'transport/retries',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            "For every client and request retry settings (a request's retry, retryDelay or retryStatusCodes replaces the client's), deadline, abort and replies, a request whose reply is an HTTP error with a status in retryStatusCodes (default 408, 409, 425, 429, 500, 502, 503, 504) is sent again, at most retry times (default none), after the longer of retryDelay (a number, default 0, or a function given { attempt, status, retryAfter, error }) and Retry-After; it ends with that error instead when the wait is not shorter than what is left of the deadline or the function answers a delay out of 0..2147483647, and the deadline or abort during a wait ends it with TIMEOUT or ABORTED (phase request); any other failure is not retried; a request setting out of its domain rejects with a TypeError before anything is sent; and an ended request leaves no timer and no listener on its signal.",
        authority:
            'README "Client Configuration & Auth" (timeout "including auth and retries"; retry "Retry attempts for transient HTTP errors"; retryDelay "Delay in ms or (context) => number callback"; retryStatusCodes default list) and "Queries ... .execute(options) to pass per-request overrides (signal, timeout, retry)"; JSDoc of IgdbRetryContext and RequestOptions; the give-up conditions of executeHttp in src/transport.ts.',
        limits: "Retry-After dates are the outcomes law's; 401 with a client secret is the tokens law's (it refreshes the token instead). Times never tie.",
    },
    histories: {
        arbitrary: retryHistory,
        runs: 80,
        fixedSeeds: SEEDS,
        states: RETRY_STATES,
        constructed: [
            {
                name: 'retried until rows',
                enters: ['retried until rows'],
                build: () => ({
                    client: { retry: '3', retryDelay: '100', retryStatusCodes: 'absent' },
                    request: ABSENT_SETTINGS,
                    timeout: null,
                    abort: null,
                    replies: [RETRIED(503), RETRIED(503), RETRY_OK],
                }),
            },
            {
                name: 'retries used up',
                enters: ['retries used up', 'delay function'],
                build: () => ({
                    client: { retry: '1', retryDelay: 'growing', retryStatusCodes: 'absent' },
                    request: ABSENT_SETTINGS,
                    timeout: null,
                    abort: null,
                    replies: [RETRIED(500), RETRIED(500)],
                }),
            },
            {
                name: 'Retry-After waited',
                enters: ['Retry-After waited', 'retried until rows'],
                build: () => ({
                    client: { retry: '3', retryDelay: '100', retryStatusCodes: 'absent' },
                    request: ABSENT_SETTINGS,
                    timeout: null,
                    abort: null,
                    replies: [RETRIED(429, '1')],
                }),
            },
            {
                name: 'wait past the deadline',
                enters: ['wait past the deadline'],
                build: () => ({
                    client: { retry: '3', retryDelay: 'absent', retryStatusCodes: 'absent' },
                    request: ABSENT_SETTINGS,
                    timeout: 5005,
                    abort: null,
                    replies: [RETRIED(429, '3000')],
                }),
            },
            {
                name: 'request setting replaces the client one',
                enters: ['request setting replaces the client one', 'status not listed'],
                build: () => ({
                    client: { retry: '3', retryDelay: 'absent', retryStatusCodes: '429' },
                    request: { retry: 'absent', retryDelay: 'absent', retryStatusCodes: '404 and 500' },
                    timeout: null,
                    abort: null,
                    replies: [RETRIED(429)],
                }),
            },
            {
                name: 'invalid request setting',
                enters: ['invalid request setting'],
                build: () => ({
                    client: ABSENT_SETTINGS,
                    request: { retry: 'absent', retryDelay: '-1', retryStatusCodes: 'absent' },
                    timeout: null,
                    abort: null,
                    replies: [],
                }),
            },
            {
                name: 'abort during a wait',
                enters: ['abort during a wait', 'delay function'],
                build: () => ({
                    client: { retry: '3', retryDelay: 'absent', retryStatusCodes: 'absent' },
                    request: { retry: 'absent', retryDelay: 'growing', retryStatusCodes: 'absent' },
                    timeout: null,
                    abort: 115,
                    replies: [RETRIED(503), RETRIED(503)],
                }),
            },
            {
                name: 'delay out of range',
                enters: ['delay out of range', 'delay function'],
                build: () => ({
                    credential: 'accessToken',
                    client: { retry: '3', retryDelay: 'infinity', retryStatusCodes: 'absent' },
                    request: ABSENT_SETTINGS,
                    timeout: null,
                    abort: null,
                    replies: [RETRIED(503)],
                }),
            },
            {
                name: '401 secret skips transient retry',
                enters: ['401 secret skips transient retry'],
                build: () => ({
                    credential: 'clientSecret',
                    client: { retry: '3', retryDelay: '100', retryStatusCodes: '401 and 500' },
                    request: ABSENT_SETTINGS,
                    timeout: null,
                    abort: null,
                    replies: [RETRIED(401), RETRIED(401)],
                }),
            },
            {
                name: 'wait equals remaining deadline',
                enters: ['wait past the deadline'],
                build: () => WAIT_EQUALS_REMAINING_HISTORY,
            },
            {
                name: 'immediate retry without timer',
                enters: ['retried until rows'],
                build: () => ({
                    client: { retry: '1', retryDelay: '0', retryStatusCodes: 'absent' },
                    request: ABSENT_SETTINGS,
                    timeout: null,
                    abort: null,
                    replies: [{ status: 503, retryAfter: 'none', delay: 0 }, RETRY_OK],
                }),
            },
        ],
    },
    reached: retryStates,
    model: retriesModel,
    driver: runRetries,
    check: (_history, observations, expected) => compareTrace('transport/retries', observations, expected),
    calibrations: [
        {
            name: 'a listed status not retried',
            law: 'transport/retries',
            history: { constructed: 'retried until rows' },
            corrupt: (trace) => replaceAt(trace, 'calls', () => [0]),
        },
        {
            name: 'Retry-After ignored',
            law: 'transport/retries',
            history: { constructed: 'Retry-After waited' },
            corrupt: (trace) => replaceAt(trace, 'calls', () => [0, 130]),
        },
        {
            name: 'a wait past the deadline started',
            law: 'transport/retries',
            history: { constructed: 'wait past the deadline' },
            corrupt: (trace) =>
                replaceAt(trace, 'outcome', () => ({
                    at: 5005,
                    outcome: described({ code: 'TIMEOUT', phase: 'request' }),
                })),
        },
        {
            name: 'the client setting kept over the request one',
            law: 'transport/retries',
            history: { constructed: 'request setting replaces the client one' },
            corrupt: (trace) => replaceAt(trace, 'calls', () => [0, 30]),
        },
        {
            name: 'attempts counted from zero',
            law: 'transport/retries',
            history: { constructed: 'retries used up' },
            corrupt: (trace) =>
                replaceAt(trace, 'contexts', (seen) =>
                    (seen as RetryContext[]).map((context) => ({ ...context, attempt: 0 })),
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The rate limiter: attempts through clients that share one limiter keep its limits and wait for nothing else.

type LimitRequest = {
    readonly start: 0 | 10 | 250 | 600 | 1000 | 1300
    // How long each attempt's reply takes; a request that fails once waits history.retryDelay before retry.
    readonly duration: 30 | 400 | 1500 | 2500
    readonly client: 0 | 1
    readonly failsOnce: boolean
    // Deadlines and aborts end in 5, every other moment in 0, so nothing ties.
    readonly timeout: 705 | 4005 | 6005
    readonly abort: 105 | 355 | null
}
type InvalidLimiter = 'null' | 'array' | 'string' | 'maxPerSecond 0' | 'maxConcurrent 0' | 'float'
type LimitHistory = {
    readonly missingPerf?: boolean
    readonly invalidLimiter?: InvalidLimiter | null
    readonly retryDelay?: 0 | 200
    readonly maxPerSecond: 1 | 2 | 3 | 4 | null
    readonly maxConcurrent: 1 | 2 | null
    readonly requests: readonly LimitRequest[]
}
type Attempt = { readonly request: number; readonly start: number; readonly end: number }
type LimitOutcome = { readonly at: number; readonly outcome: unknown }
const limitsOf = (history: LimitHistory) => ({
    perSecond: history.maxPerSecond ?? 4,
    concurrent: history.maxConcurrent ?? 8,
})
// What the law owes, besides the limits the check enforces: each request's end and how it ends.
function limitModel(history: LimitHistory): readonly Entry[] {
    if (history.invalidLimiter) return [['created', { threw: 'TypeError' }]]
    return [
        ['created', 'limiter'],
        ['limits', limitsOf(history)],
        ['timers', 0],
        ['listeners', history.requests.map(() => 0)],
    ]
}
// The limits at a moment: attempts in flight (started, not yet ended) and attempts started in the last 1000 ms.
const inFlight = (attempts: readonly Attempt[], moment: number) =>
    attempts.filter((attempt) => attempt.start <= moment && attempt.end > moment).length
const startedWithin = (attempts: readonly Attempt[], moment: number) =>
    attempts.filter((attempt) => attempt.start <= moment && moment - attempt.start < 1000).length
function limitCheck(
    history: LimitHistory,
    observations: ReadonlyArray<{ checkpoint: string; value: unknown }>,
    expected: readonly Entry[],
) {
    if (history.invalidLimiter) return compareTrace('transport/rate-limit', observations, expected)
    const seen = (checkpoint: string) => observations.find((entry) => entry.checkpoint === checkpoint)?.value
    const attempts = (seen('attempts') ?? []) as Attempt[]
    const outcomes = (seen('outcomes') ?? []) as LimitOutcome[]
    const { perSecond, concurrent } = limitsOf(history)
    const fail = (message: string, detail: unknown) =>
        violation('attempts', message, 'transport/rate-limit', { actual: detail, expected: { perSecond, concurrent } })
    for (const attempt of attempts) {
        if (inFlight(attempts, attempt.start) > concurrent)
            return fail('more attempts in flight than maxConcurrent', attempt)
        if (startedWithin(attempts, attempt.start) > perSecond)
            return fail('more attempts started within 1000 ms than maxPerSecond', attempt)
    }
    // A blocked moment: a slot is taken by every attempt in flight, or the last 1000 ms hold maxPerSecond starts.
    const blocked = (moment: number) =>
        inFlight(attempts, moment) >= concurrent || startedWithin(attempts, moment) >= perSecond
    const retryDelay = history.retryDelay ?? 0
    const moments = attempts.flatMap((attempt) => [attempt.end, attempt.end + retryDelay, attempt.start + 1000])
    for (const [index, request] of history.requests.entries()) {
        const mine = attempts.filter((attempt) => attempt.request === index)
        mine.sort((a, b) => a.start - b.start)
        const deadline = request.start + request.timeout
        const cut = Math.min(deadline, request.start + (request.abort ?? Number.POSITIVE_INFINITY))
        const cutBy = request.abort !== null && request.abort < request.timeout ? 'ABORTED' : 'TIMEOUT'
        // Each attempt is ready when the request starts or its previous attempt ends + retryDelay, and waits only while blocked.
        let ready: number = request.start
        const wanted = request.failsOnce ? 2 : 1
        let owed: LimitOutcome | undefined
        let expectedAttempts = wanted
        for (let number = 0; number < wanted; number += 1) {
            const attempt = mine[number]
            const began = attempt?.start ?? cut
            if (attempt !== undefined && began >= cut) return fail('an attempt after its request ended', attempt)
            const waited = [ready, ...moments.filter((moment) => moment > ready)].filter((moment) => moment < began)
            const idle = waited.find((moment) => !blocked(moment))
            if (idle !== undefined) return fail(`request ${index} waited at ${idle} although no limit held it`, mine)
            if (attempt === undefined) {
                owed = { at: cut, outcome: described({ code: cutBy, phase: 'request' }) }
                expectedAttempts = number
                break
            }
            const end = Math.min(attempt.start + request.duration, cut)
            if (attempt.end !== end)
                return fail(`attempt of request ${index} ended at ${attempt.end}, not ${end}`, attempt)
            if (end === cut) {
                owed = { at: cut, outcome: described({ code: cutBy, phase: 'request' }) }
                expectedAttempts = number + 1
                break
            }
            if (number + 1 < wanted && retryDelay >= deadline - end) {
                owed = { at: end, outcome: described({ code: 'HTTP_ERROR', phase: 'request', status: 503 }) }
                expectedAttempts = number + 1
                break
            }
            ready = number + 1 < wanted ? end + retryDelay : end
        }
        if (mine.length > expectedAttempts) return fail(`request ${index} sent more attempts than it needs`, mine)
        owed ??= { at: ready, outcome: { rows: [{ id: 1 }] } }
        const outcome = outcomes[index]
        if (!isDeepStrictEqual(outcome, owed))
            return violation('outcomes', `request ${index} ended otherwise`, 'transport/rate-limit', {
                actual: outcome,
                expected: owed,
            })
    }
    return compareTrace(
        'transport/rate-limit',
        observations.filter((entry) => !['attempts', 'outcomes'].includes(entry.checkpoint)),
        expected,
    )
}

const INVALID_LIMITER_INPUTS: Record<InvalidLimiter, unknown> = {
    null: null,
    array: [],
    string: 'invalid',
    'maxPerSecond 0': { maxPerSecond: 0 },
    'maxConcurrent 0': { maxConcurrent: 0 },
    float: { maxPerSecond: 1.5 },
}

async function runLimit(history: LimitHistory, observe: Observe): Promise<void> {
    const clock = useOracleClock({ maxTimers: 5000 })
    try {
        vi.setSystemTime(EPOCH)
        vi.stubGlobal('performance', history.missingPerf ? undefined : { now: () => Date.now() })
        let limiter: ReturnType<typeof createRateLimiter>
        try {
            const rawOptions = history.invalidLimiter
                ? INVALID_LIMITER_INPUTS[history.invalidLimiter]
                : {
                      ...(history.maxPerSecond === null ? {} : { maxPerSecond: history.maxPerSecond }),
                      ...(history.maxConcurrent === null ? {} : { maxConcurrent: history.maxConcurrent }),
                  }
            limiter = createRateLimiter(rawOptions as Parameters<typeof createRateLimiter>[0])
        } catch (error) {
            observe('created', { threw: errorClass(error) })
            return
        }
        observe('created', 'limiter')
        const own = new Set<Timer>()
        const later = (run: () => void, ms: number): Timer => {
            const timer = setTimeout(() => {
                own.delete(timer)
                run()
            }, ms)
            own.add(timer)
            return timer
        }
        const attempts: { request: number; start: number; end: number | undefined }[] = []
        const fetch = ((_url: string, init: RequestInit) => {
            // The query's limit names the request: limit n is request n - 1.
            const index = Number(/limit (\d+);/u.exec(init.body as string)![1]) - 1
            const request = history.requests[index]!
            const attempt = { request: index, start: Date.now() - EPOCH, end: undefined as number | undefined }
            const first = !attempts.some((each) => each.request === index)
            attempts.push(attempt)
            return new Promise((resolve, reject) => {
                const { signal } = init
                const timer = later(() => {
                    signal?.removeEventListener('abort', abort)
                    attempt.end = Date.now() - EPOCH
                    const failed = request.failsOnce && first
                    resolve({
                        type: 'basic',
                        status: failed ? 503 : 200,
                        ok: !failed,
                        headers: new Headers(),
                        body: { cancel: () => Promise.resolve() },
                        json: () => Promise.resolve([{ id: 1 }]),
                    } as unknown as Response)
                }, request.duration)
                const abort = () => {
                    own.delete(timer)
                    clearTimeout(timer)
                    attempt.end = Date.now() - EPOCH
                    reject(new DOMException('aborted', 'AbortError'))
                }
                signal?.addEventListener('abort', abort, { once: true })
            })
        }) as typeof globalThis.fetch
        const clients = [0, 1].map(() =>
            createIgdbClient({
                clientId: CLIENT_ID,
                accessToken: STATIC_TOKEN,
                fetch,
                rateLimit: limiter,
                retry: 1,
                retryDelay: history.retryDelay ?? 0,
            }),
        )
        const outcomes: (LimitOutcome | undefined)[] = history.requests.map(() => undefined)
        const controllers = history.requests.map((request) =>
            request.abort === null ? undefined : new AbortController(),
        )
        const order = [...history.requests.keys()]
        order.sort((a, b) => history.requests[a]!.start - history.requests[b]!.start)
        for (const index of order) {
            const request = history.requests[index]!
            const controller = controllers[index]
            if (controller) later(() => controller.abort(), request.start + request.abort!)
        }
        for (const index of order) {
            const request = history.requests[index]!
            const controller = controllers[index]
            later(() => {
                void clients[request.client]!.query('games')
                    .fields('id')
                    .limit(index + 1)
                    .execute({
                        timeout: request.timeout,
                        ...(controller ? { signal: controller.signal } : {}),
                    })
                    .then(
                        (rows) => {
                            outcomes[index] = { at: Date.now() - EPOCH, outcome: { rows } }
                        },
                        (error: unknown) => {
                            outcomes[index] = { at: Date.now() - EPOCH, outcome: describeError(error) }
                        },
                    )
            }, request.start)
        }
        // Requests that start at 0 start at once; then the clock moves one timer at a time.
        await vi.advanceTimersByTimeAsync(0)
        for (let step = 0; step < 400 && outcomes.includes(undefined); step += 1) {
            await vi.advanceTimersToNextTimerAsync()
        }
        for (const timer of own) clearTimeout(timer)
        observe('limits', limitsOf(history))
        observe(
            'attempts',
            attempts.map((attempt) => ({ ...attempt, end: attempt.end ?? Number.POSITIVE_INFINITY })),
        )
        observe('outcomes', outcomes)
        observe('timers', vi.getTimerCount())
        observe(
            'listeners',
            controllers.map((controller) => (controller ? getEventListeners(controller.signal, 'abort').length : 0)),
        )
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}

const limitRequest: fc.Arbitrary<LimitRequest> = fc.record({
    start: fc.constantFrom(0 as const, 10 as const, 250 as const, 600 as const, 1000 as const, 1300 as const),
    duration: fc.constantFrom(30 as const, 400 as const, 1500 as const, 2500 as const),
    client: fc.constantFrom(0 as const, 1 as const),
    failsOnce: fc.boolean(),
    timeout: fc.constantFrom(4005 as const, 4005 as const, 705 as const, 6005 as const),
    abort: fc.constantFrom(null, null, null, 105 as const, 355 as const),
})
const LIMIT_PLAIN: LimitRequest = { start: 0, duration: 30, client: 0, failsOnce: false, timeout: 4005, abort: null }
const NO_PERF_LIMIT_HISTORY: LimitHistory = {
    missingPerf: true,
    maxPerSecond: 1,
    maxConcurrent: null,
    requests: [LIMIT_PLAIN, { ...LIMIT_PLAIN, start: 250 }],
}
const LIMIT_STATES = [
    'invalid limiter options',
    'waits for a slot',
    'waiter deadline due on wake',
    'waits for the window',
    'timeout while waiting',
    'abort while waiting',
    'retry limited',
    'retry releases slot',
    'two clients share it',
    'default limits',
    'default maxConcurrent',
] as const
const limitStates = (history: LimitHistory): string[] => {
    if (history.invalidLimiter) return ['invalid limiter options']
    const { perSecond, concurrent } = limitsOf(history)
    const states = new Set<string>()
    const startsAt = history.requests.map((request) => request.start)
    // Requests that start within one window or while others run may have to wait.
    if (history.requests.filter((request) => request.start < 1000).length > perSecond)
        states.add('waits for the window')
    if (history.requests.filter((request) => request.start === 0 && request.duration >= 400).length > concurrent)
        states.add('waits for a slot')
    const cuts = history.requests.map((r) =>
        Math.min(r.start + r.timeout, r.start + (r.abort ?? Number.POSITIVE_INFINITY)),
    )
    if (concurrent === 1 && new Set(cuts).size < cuts.length) states.add('waiter deadline due on wake')
    if (states.size > 0 && history.requests.some((request) => request.timeout === 705 && request.start > 0))
        states.add('timeout while waiting')
    if (states.size > 0 && history.requests.some((request) => request.abort !== null && request.start > 0))
        states.add('abort while waiting')
    if (history.requests.some((request) => request.failsOnce) && startsAt.length > 1) states.add('retry limited')
    if ((history.retryDelay ?? 0) > 0 && concurrent === 1 && history.requests.some((request) => request.failsOnce))
        states.add('retry releases slot')
    if (new Set(history.requests.map((request) => request.client)).size === 2 && states.has('waits for the window'))
        states.add('two clients share it')
    if (history.maxPerSecond === null && history.maxConcurrent === null && history.requests.length > 4)
        states.add('default limits')
    if (
        history.maxPerSecond === null &&
        history.maxConcurrent === null &&
        history.requests.length > 8 &&
        history.requests.every((r) => r.duration >= 2500)
    )
        states.add('default maxConcurrent')
    return [...states]
}
oracleProperty<LimitHistory, readonly Entry[]>({
    id: 'transport/rate-limit',
    owns: ['src/transport.ts'],
    law: {
        statement:
            'For every createRateLimiter(options) (which throws TypeError on non-objects, arrays, or non-positive/non-safe-integer maxPerSecond/maxConcurrent), given valid options { maxPerSecond (default 4), maxConcurrent (default 8) } and every set of requests through clients that share it, each attempt (a retry included) starts only while fewer than maxConcurrent attempts are in flight and fewer than maxPerSecond attempts started in the last 1000 ms, releases its concurrency slot before retryDelay backoff sleeps, and waits for nothing else; a request whose deadline or abort comes first ends then with TIMEOUT or ABORTED (phase request) and holds no place; and no timer or listener is left.',
        authority:
            'JSDoc of createRateLimiter ("matching IGDB\'s API limits (default: 4 requests/second and 8 concurrent in-flight requests)") and IgdbRateLimitOptions ("Maximum requests started per second", "Maximum concurrent in-flight requests"); README rateLimit; the IGDB rate limits (4 requests per second, 8 open requests).',
        limits: 'Which waiting request goes first is not decided: the check accepts any order that keeps the limits and wastes no free slot.',
    },
    histories: {
        arbitrary: fc.oneof(
            {
                weight: 60,
                arbitrary: fc
                    .record(
                        {
                            invalidLimiter: fc.oneof(
                                { weight: 8, arbitrary: fc.constant(null) },
                                {
                                    weight: 2,
                                    arbitrary: fc.constantFrom<InvalidLimiter>(
                                        'null',
                                        'array',
                                        'string',
                                        'maxPerSecond 0',
                                        'maxConcurrent 0',
                                        'float',
                                    ),
                                },
                            ),
                            retryDelay: fc.constantFrom(0 as const, 200 as const),
                            maxPerSecond: fc.constantFrom(null, 1 as const, 2 as const, 3 as const, 4 as const),
                            maxConcurrent: fc.constantFrom(null, 1 as const, 2 as const),
                            requests: fc.array(limitRequest, { minLength: 1, maxLength: 9 }),
                        },
                        { requiredKeys: ['maxPerSecond', 'maxConcurrent', 'requests'] },
                    )
                    .filter((history) => {
                        const abortAts = history.requests.flatMap((r) => (r.abort === null ? [] : [r.start + r.abort]))
                        return new Set(abortAts).size === abortAts.length
                    }),
            },
            { weight: 1, arbitrary: fc.constant(NO_PERF_LIMIT_HISTORY) },
        ),
        runs: 60,
        fixedSeeds: SEEDS,
        states: LIMIT_STATES,
        constructed: [
            {
                name: 'invalid limiter options',
                enters: ['invalid limiter options'],
                build: () => ({
                    invalidLimiter: 'maxConcurrent 0',
                    maxPerSecond: null,
                    maxConcurrent: null,
                    requests: [LIMIT_PLAIN],
                }),
            },
            {
                name: 'waits for a slot',
                enters: ['waits for a slot', 'abort while waiting'],
                build: () => ({
                    maxPerSecond: 3,
                    maxConcurrent: 1,
                    requests: [
                        { ...LIMIT_PLAIN, duration: 400 },
                        { ...LIMIT_PLAIN, duration: 400 },
                        { ...LIMIT_PLAIN, start: 10, abort: 355 },
                    ],
                }),
            },
            {
                name: 'waiter deadline due on wake',
                enters: ['waiter deadline due on wake'],
                build: () => ({
                    maxPerSecond: 2,
                    maxConcurrent: 1,
                    requests: [
                        { ...LIMIT_PLAIN, duration: 1500, timeout: 705 },
                        { ...LIMIT_PLAIN, duration: 30, timeout: 705 },
                        { ...LIMIT_PLAIN, duration: 30, timeout: 4005 },
                    ],
                }),
            },
            {
                name: 'waiter aborts after wake',
                enters: ['waits for the window', 'abort while waiting', 'two clients share it'],
                build: () => ({
                    maxPerSecond: 1,
                    maxConcurrent: 1,
                    requests: [
                        { ...LIMIT_PLAIN, duration: 400 },
                        { ...LIMIT_PLAIN, start: 250, abort: 355, client: 1 },
                        { ...LIMIT_PLAIN, start: 250 },
                    ],
                }),
            },
            {
                name: 'missing performance',
                enters: [],
                build: () => NO_PERF_LIMIT_HISTORY,
            },
            {
                name: 'waits for the window',
                enters: ['waits for the window', 'timeout while waiting', 'two clients share it'],
                build: () => ({
                    maxPerSecond: 1,
                    maxConcurrent: null,
                    requests: [
                        LIMIT_PLAIN,
                        { ...LIMIT_PLAIN, start: 250, client: 1 },
                        { ...LIMIT_PLAIN, start: 600, timeout: 705 },
                    ],
                }),
            },
            {
                name: 'abort during window sleep',
                enters: ['waits for the window', 'abort while waiting', 'two clients share it'],
                build: () => ({
                    maxPerSecond: 1,
                    maxConcurrent: null,
                    requests: [LIMIT_PLAIN, { ...LIMIT_PLAIN, start: 250, client: 1, abort: 105 }],
                }),
            },
            {
                name: 'retry limited',
                enters: ['retry limited', 'waits for the window'],
                build: () => ({
                    maxPerSecond: 1,
                    maxConcurrent: null,
                    requests: [
                        { ...LIMIT_PLAIN, failsOnce: true },
                        { ...LIMIT_PLAIN, start: 10 },
                    ],
                }),
            },
            {
                name: 'retry releases slot',
                enters: ['retry releases slot'],
                build: () => ({
                    retryDelay: 200,
                    maxPerSecond: 4,
                    maxConcurrent: 1,
                    requests: [
                        { ...LIMIT_PLAIN, failsOnce: true },
                        { ...LIMIT_PLAIN, start: 10 },
                    ],
                }),
            },
            {
                name: 'default limits',
                enters: ['default limits', 'waits for the window'],
                build: () => ({
                    maxPerSecond: null,
                    maxConcurrent: null,
                    requests: [LIMIT_PLAIN, LIMIT_PLAIN, LIMIT_PLAIN, LIMIT_PLAIN, { ...LIMIT_PLAIN, start: 10 }],
                }),
            },
            {
                name: 'default maxConcurrent',
                enters: ['default maxConcurrent', 'default limits', 'waits for the window'],
                build: () => ({
                    maxPerSecond: null,
                    maxConcurrent: null,
                    requests: Array.from({ length: 9 }, () => ({
                        ...LIMIT_PLAIN,
                        duration: 2500 as const,
                        timeout: 6005 as const,
                    })),
                }),
            },
        ],
    },
    reached: limitStates,
    model: limitModel,
    driver: runLimit,
    check: limitCheck,
    calibrations: [
        {
            name: 'two attempts in flight on one slot',
            law: 'transport/rate-limit',
            history: { constructed: 'waits for a slot' },
            corrupt: (trace) =>
                replaceAt(trace, 'attempts', (seenAttempts) =>
                    (seenAttempts as Attempt[]).map((attempt, index) =>
                        index === 1 ? { ...attempt, start: 0, end: 400 } : attempt,
                    ),
                ),
        },
        {
            name: 'a second start within the window',
            law: 'transport/rate-limit',
            history: { constructed: 'waits for the window' },
            corrupt: (trace) =>
                replaceAt(trace, 'attempts', (seenAttempts) =>
                    (seenAttempts as Attempt[]).map((attempt) =>
                        attempt.request === 1 ? { ...attempt, start: 250, end: 280 } : attempt,
                    ),
                ),
        },
        {
            name: 'a free slot left idle',
            law: 'transport/rate-limit',
            history: { constructed: 'default limits' },
            corrupt: (trace) =>
                replaceAt(trace, 'attempts', (seenAttempts) =>
                    (seenAttempts as Attempt[]).map((attempt) =>
                        attempt.request === 0 ? { ...attempt, start: 20, end: 50 } : attempt,
                    ),
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// getIgdbAccessToken(): direct OAuth client_credentials token helper.

type TokenUrlChoice =
    | 'default'
    | 'custom trailing'
    | 'loopback 127'
    | 'loopback v6'
    | 'remote http'
    | 'bare query'
    | 'bare hash'
    | 'credentials'
type AccessTokenOutcome = 'valid' | 'overflow' | 'http 503' | 'redirect' | 'network' | 'bad body' | 'hang'
type AccessTokenHistory = {
    readonly shape: 'object' | 'null' | 'string' | 'function'
    readonly clientId: 'valid' | 'blank' | 'number'
    readonly clientSecret: 'valid' | 'newline'
    readonly fetchOpt: 'given' | 'global' | 'invalid'
    readonly tokenURL: TokenUrlChoice
    readonly timeout: 50 | 0 | null
    readonly abort: 'before' | 15 | null
    readonly reply: AccessTokenOutcome
}

const TOKEN_URL_INPUTS: Record<
    TokenUrlChoice,
    { readonly option: string | undefined; readonly url: string; readonly valid: boolean }
> = {
    default: { option: undefined, url: TOKEN_URL, valid: true },
    'custom trailing': {
        option: 'https://auth.example/oauth2/token/',
        url: 'https://auth.example/oauth2/token/',
        valid: true,
    },
    'loopback 127': { option: 'http://127.0.0.1:8787/token/', url: 'http://127.0.0.1:8787/token/', valid: true },
    'loopback v6': { option: 'http://[::1]:8787/token', url: 'http://[::1]:8787/token', valid: true },
    'remote http': { option: 'http://auth.example/token', url: '', valid: false },
    'bare query': { option: 'https://auth.example/token?', url: '', valid: false },
    'bare hash': { option: 'https://auth.example/token#', url: '', valid: false },
    credentials: { option: 'https://u:p@auth.example/token', url: '', valid: false },
}

function accessTokenInvalid(history: AccessTokenHistory): boolean {
    return (
        history.shape !== 'object' ||
        history.clientId !== 'valid' ||
        history.clientSecret !== 'valid' ||
        history.fetchOpt === 'invalid' ||
        !TOKEN_URL_INPUTS[history.tokenURL].valid ||
        history.timeout === 0
    )
}

function accessTokenModel(history: AccessTokenHistory): readonly Entry[] {
    if (accessTokenInvalid(history)) {
        return [
            ['outcome', { threw: 'TypeError' }],
            ['calls', 0],
            ['timers', 0],
        ]
    }
    const deadlineMs = history.timeout ?? DEFAULT_TIMEOUT
    const abortAt = history.abort === null ? Number.POSITIVE_INFINITY : history.abort === 'before' ? 0 : history.abort
    const url = TOKEN_URL_INPUTS[history.tokenURL].url
    if (history.abort === 'before') {
        return [
            ['outcome', { ...described({ code: 'ABORTED', phase: 'auth' }), hasCause: false, leaksSecret: false }],
            ['calls', 0],
            ['timers', 0],
            ['listeners', 0],
        ]
    }
    const cut = abortAt < deadlineMs ? 'ABORTED' : 'TIMEOUT'
    let outcome: unknown
    if (history.reply === 'hang') {
        outcome = { ...described({ code: cut, phase: 'auth' }), hasCause: false, leaksSecret: false }
    } else if (history.reply === 'http 503') {
        outcome = {
            ...described({ code: 'HTTP_ERROR', phase: 'auth', status: 503, retryAfter: 10 }),
            hasCause: false,
            leaksSecret: false,
        }
    } else if (history.reply === 'redirect' || history.reply === 'network') {
        outcome = { ...described({ code: 'NETWORK_ERROR', phase: 'auth' }), hasCause: false, leaksSecret: false }
    } else if (history.reply === 'overflow' || history.reply === 'bad body') {
        outcome = { ...described({ code: 'INVALID_RESPONSE', phase: 'auth' }), hasCause: false, leaksSecret: false }
    } else {
        outcome = { token: { accessToken: 'tok-direct', expiresAt: EPOCH + 3_540_000 } }
    }
    return [
        ['outcome', outcome],
        ['calls', 1],
        ['sent', { url, method: 'POST', redirect: 'manual', body: TOKEN_FORM }],
        ...(history.reply === 'http 503' || history.reply === 'redirect' ? ([['bodyCancelled', true]] as const) : []),
        ['timers', 0],
        ...(history.abort === null ? [] : ([['listeners', 0]] as const)),
    ]
}

async function runAccessToken(history: AccessTokenHistory, observe: Observe): Promise<void> {
    const clock = useOracleClock({ maxTimers: 5000 })
    try {
        vi.setSystemTime(EPOCH)
        vi.stubGlobal('performance', { now: () => Date.now() })
        let calls = 0
        let lastSent: unknown
        let bodyCancelled = false
        const fetchImpl = ((url: string, init: RequestInit) => {
            calls += 1
            lastSent = {
                url,
                method: init.method,
                redirect: init.redirect,
                body: init.body instanceof URLSearchParams ? init.body.toString() : init.body,
            }
            return new Promise((resolve, reject) => {
                const abort = () => reject(new DOMException('aborted', 'AbortError'))
                if (init.signal?.aborted) {
                    abort()
                    return
                }
                init.signal?.addEventListener('abort', abort, { once: true })
                if (history.reply === 'hang') return
                init.signal?.removeEventListener('abort', abort)
                if (history.reply === 'network') {
                    reject(new TypeError('network down'))
                    return
                }
                if (history.reply === 'redirect') {
                    resolve({
                        type: 'opaqueredirect',
                        status: 302,
                        ok: false,
                        headers: new Headers(),
                        body: {
                            cancel: () => {
                                bodyCancelled = true
                                return Promise.resolve()
                            },
                        },
                    } as unknown as Response)
                    return
                }
                if (history.reply === 'http 503') {
                    resolve({
                        type: 'basic',
                        status: 503,
                        ok: false,
                        headers: new Headers({ 'retry-after': '10' }),
                        body: {
                            cancel: () => {
                                bodyCancelled = true
                                return Promise.resolve()
                            },
                        },
                    } as unknown as Response)
                    return
                }
                const payload =
                    history.reply === 'overflow'
                        ? { access_token: 'tok-over', expires_in: 1e308 }
                        : history.reply === 'bad body'
                          ? { access_token: 'tok\nbad', expires_in: 3600 }
                          : { access_token: 'tok-direct', expires_in: 3600 }
                resolve(jsonResponse(payload))
            })
        }) as typeof globalThis.fetch
        if (history.fetchOpt === 'global') vi.stubGlobal('fetch', fetchImpl)
        const controller = history.abort === null ? undefined : new AbortController()
        if (history.abort === 'before') controller!.abort()
        const abortTimer =
            typeof history.abort === 'number' ? setTimeout(() => controller!.abort(), history.abort) : undefined
        const rawInput =
            history.shape === 'null'
                ? null
                : history.shape === 'string'
                  ? 'bad'
                  : (() => {
                        const input = {
                            clientId:
                                history.clientId === 'valid' ? CLIENT_ID : history.clientId === 'blank' ? ' ' : 42,
                            clientSecret: history.clientSecret === 'valid' ? SECRET : 'sec\nret',
                            ...(history.fetchOpt === 'given'
                                ? { fetch: fetchImpl }
                                : history.fetchOpt === 'invalid'
                                  ? { fetch: 123 }
                                  : {}),
                            ...(TOKEN_URL_INPUTS[history.tokenURL].option === undefined
                                ? {}
                                : { tokenURL: TOKEN_URL_INPUTS[history.tokenURL].option }),
                            ...(history.timeout === null ? {} : { timeout: history.timeout }),
                            ...(controller ? { signal: controller.signal } : {}),
                        }
                        return history.shape === 'function' ? asCallable(input) : input
                    })()
        let outcome: unknown
        const pending = getIgdbAccessToken(rawInput as Parameters<typeof getIgdbAccessToken>[0]).then(
            (token) => {
                outcome = { token }
            },
            (error: unknown) => {
                outcome =
                    error instanceof IgdbError
                        ? {
                              ...describeError(error),
                              hasCause: 'cause' in error,
                              leaksSecret: error.message.includes(CLIENT_ID) || error.message.includes(SECRET),
                          }
                        : describeError(error)
            },
        )
        if (history.reply !== 'hang' && history.abort === null) {
            await pending
        } else {
            await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT + 100)
            if (abortTimer !== undefined) clearTimeout(abortTimer)
            await pending
        }
        observe('outcome', outcome)
        observe('calls', calls)
        if (calls > 0) observe('sent', lastSent)
        if (calls > 0 && (history.reply === 'http 503' || history.reply === 'redirect')) {
            observe('bodyCancelled', bodyCancelled)
        }
        observe('timers', vi.getTimerCount())
        if (controller && !accessTokenInvalid(history)) {
            observe('listeners', getEventListeners(controller.signal, 'abort').length)
        }
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}

const ACCESS_TOKEN_BASE: AccessTokenHistory = {
    shape: 'object',
    clientId: 'valid',
    clientSecret: 'valid',
    fetchOpt: 'given',
    tokenURL: 'default',
    timeout: null,
    abort: null,
    reply: 'valid',
}
oracleProperty<AccessTokenHistory, readonly Entry[]>({
    id: 'transport/access-token',
    owns: ['src/transport.ts', 'src/errors.ts'],
    law: {
        statement:
            "For every options argument, getIgdbAccessToken(options) throws TypeError when options is not an object, clientId/clientSecret are not printable non-empty ASCII, fetch is given and not a function, tokenURL is not https (or http loopback) without query, hash or credentials, or timeout is outside 1..2147483647; otherwise it posts client_credentials form data to tokenURL (preserving trailing slashes) and returns { accessToken, expiresAt } with the 10%-capped-at-60s safety margin, or throws IgdbError (phase 'auth', without cause or secret text) while cancelling unread bodies and cleaning up timers and listeners.",
        authority:
            'JSDoc of getIgdbAccessToken and GetIgdbAccessTokenOptions in src/transport.ts; validateURL(stripTrailingSlash = false) and requestTwitchToken.',
        limits: 'Custom tokenURL paths preserve trailing slashes because tokenURL passes stripTrailingSlash = false.',
    },
    histories: {
        arbitrary: fc.record({
            shape: fc.constantFrom<'object' | 'null' | 'string' | 'function'>(
                'object',
                'object',
                'object',
                'null',
                'string',
                'function',
            ),
            clientId: fc.constantFrom<'valid' | 'blank' | 'number'>('valid', 'valid', 'blank', 'number'),
            clientSecret: fc.constantFrom<'valid' | 'newline'>('valid', 'valid', 'newline'),
            fetchOpt: fc.constantFrom<'given' | 'global' | 'invalid'>('given', 'global', 'invalid'),
            tokenURL: fc.constantFrom<TokenUrlChoice>(...(Object.keys(TOKEN_URL_INPUTS) as TokenUrlChoice[])),
            timeout: fc.constantFrom<50 | 0 | null>(50, 0, null),
            abort: fc.constantFrom<'before' | 15 | null>('before', 15, null),
            reply: fc.constantFrom<AccessTokenOutcome>(
                'valid',
                'overflow',
                'http 503',
                'redirect',
                'network',
                'bad body',
                'hang',
            ),
        }),
        runs: 60,
        fixedSeeds: SEEDS,
        states: ['valid token', 'trailing slash kept', 'overflow expires_in', 'abort before', 'invalid options'],
        constructed: [
            { name: 'valid token', enters: ['valid token'], build: () => ACCESS_TOKEN_BASE },
            {
                name: 'trailing slash kept',
                enters: ['trailing slash kept'],
                build: () => ({ ...ACCESS_TOKEN_BASE, tokenURL: 'custom trailing', fetchOpt: 'global' }),
            },
            {
                name: 'overflow expires_in',
                enters: ['overflow expires_in'],
                build: () => ({ ...ACCESS_TOKEN_BASE, reply: 'overflow' }),
            },
            {
                name: 'abort before',
                enters: ['abort before'],
                build: () => ({ ...ACCESS_TOKEN_BASE, abort: 'before' }),
            },
            {
                name: 'invalid options',
                enters: ['invalid options'],
                build: () => ({ ...ACCESS_TOKEN_BASE, tokenURL: 'bare hash' }),
            },
            {
                name: 'function options',
                enters: ['invalid options'],
                build: () => ({ ...ACCESS_TOKEN_BASE, shape: 'function' }),
            },
        ],
    },
    reached: (history) => [
        ...(accessTokenInvalid(history) ? ['invalid options'] : []),
        ...(!accessTokenInvalid(history) && history.reply === 'valid' && history.abort === null ? ['valid token'] : []),
        ...(history.tokenURL === 'custom trailing' && !accessTokenInvalid(history) ? ['trailing slash kept'] : []),
        ...(history.reply === 'overflow' && !accessTokenInvalid(history) && history.abort === null
            ? ['overflow expires_in']
            : []),
        ...(history.abort === 'before' && !accessTokenInvalid(history) ? ['abort before'] : []),
    ],
    model: accessTokenModel,
    driver: runAccessToken,
    check: (_history, observations, expected) => compareTrace('transport/access-token', observations, expected),
    calibrations: [
        {
            name: 'trailing slash stripped from tokenURL',
            law: 'transport/access-token',
            history: { constructed: 'trailing slash kept' },
            corrupt: (trace) =>
                replaceAt(trace, 'sent', (s) => ({ ...(s as object), url: 'https://auth.example/oauth2/token' })),
        },
        {
            name: 'invalid options accepted',
            law: 'transport/access-token',
            history: { constructed: 'invalid options' },
            corrupt: (trace) =>
                replaceAt(trace, 'outcome', () => ({ token: { accessToken: 'tok-direct', expiresAt: 0 } })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// requestHttp with allowText and emulator rejection.

type HttpTextKind =
    | 'json text'
    | 'plain text'
    | 'blank text'
    | 'text rejects'
    | 'text rejects no body'
    | 'json error'
    | 'json error no body'
    | 'text hangs'
    | 'emulator'
type HttpTextHistory = {
    readonly kind: HttpTextKind
    readonly abort: boolean
}

function httpTextModel(history: HttpTextHistory): readonly Entry[] {
    if (history.kind === 'emulator') {
        return [['outcome', { threw: 'TypeError' }]]
    }
    if (history.kind === 'json text') {
        return [
            ['outcome', { value: { id: 1 } }],
            ['timers', 0],
        ]
    }
    if (history.kind === 'plain text') {
        return [
            ['outcome', { value: '1,games\n' }],
            ['timers', 0],
        ]
    }
    if (history.kind === 'blank text') {
        return [
            ['outcome', { value: '' }],
            ['timers', 0],
        ]
    }
    if (history.kind === 'text rejects') {
        return [
            ['outcome', described({ code: 'INVALID_RESPONSE', phase: 'request' })],
            ['bodyCancelled', true],
            ['timers', 0],
        ]
    }
    if (history.kind === 'text rejects no body' || history.kind === 'json error no body') {
        return [
            ['outcome', described({ code: 'INVALID_RESPONSE', phase: 'request' })],
            ['timers', 0],
        ]
    }
    if (history.kind === 'json error') {
        return [
            ['outcome', described({ code: 'INVALID_RESPONSE', phase: 'request' })],
            ['bodyCancelled', true],
            ['timers', 0],
        ]
    }
    return [
        ['outcome', described({ code: history.abort ? 'ABORTED' : 'TIMEOUT', phase: 'request' })],
        ['bodyCancelled', true],
        ['timers', 0],
        ...(history.abort ? ([['listeners', 0]] as const) : []),
    ]
}

async function runHttpText(history: HttpTextHistory, observe: Observe): Promise<void> {
    const clock = useOracleClock({ maxTimers: 5000 })
    try {
        vi.setSystemTime(EPOCH)
        vi.stubGlobal('performance', { now: () => Date.now() })
        let bodyCancelled = false
        const hasBody = history.kind !== 'text rejects no body' && history.kind !== 'json error no body'
        const fetchImpl = (() =>
            Promise.resolve({
                type: 'basic',
                status: 200,
                ok: true,
                headers: new Headers(),
                body: hasBody
                    ? {
                          cancel: () => {
                              bodyCancelled = true
                              return Promise.resolve()
                          },
                      }
                    : undefined,
                text: () => {
                    if (history.kind === 'json text') return Promise.resolve('{"id":1}')
                    if (history.kind === 'plain text') return Promise.resolve('1,games\n')
                    if (history.kind === 'blank text') return Promise.resolve('  \n\t')
                    if (history.kind === 'text rejects' || history.kind === 'text rejects no body') {
                        return Promise.reject(new Error('stream broken'))
                    }
                    return new Promise<string>(() => {})
                },
                json: () => Promise.reject(new SyntaxError('bad json')),
            } as unknown as Response)) as typeof globalThis.fetch
        const { createIgdbEmulator } = await import('../../src/emulator.ts')
        const transport = createTransport(
            history.kind === 'emulator'
                ? { emulator: createIgdbEmulator({ mode: 'replace' }) }
                : { clientId: CLIENT_ID, accessToken: STATIC_TOKEN, fetch: fetchImpl, timeout: 50 },
        )
        const controller = history.abort ? new AbortController() : undefined
        if (controller) setTimeout(() => controller.abort(), 15)
        let outcome: unknown
        const pending = Promise.resolve()
            .then(() =>
                transport.requestHttp(
                    'GET',
                    'dumps/games',
                    history.kind === 'json error' || history.kind === 'json error no body' ? {} : { allowText: true },
                    controller ? { signal: controller.signal } : undefined,
                ),
            )
            .then(
                (body) => {
                    outcome = { value: body }
                },
                (error: unknown) => {
                    outcome = describeError(error)
                },
            )
        await vi.advanceTimersByTimeAsync(100)
        await pending
        observe('outcome', outcome)
        if (history.kind === 'text rejects' || history.kind === 'text hangs' || history.kind === 'json error')
            observe('bodyCancelled', bodyCancelled)
        if (history.kind !== 'emulator') observe('timers', vi.getTimerCount())
        if (controller && history.kind === 'text hangs') {
            observe('listeners', getEventListeners(controller.signal, 'abort').length)
        }
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}

oracleProperty<HttpTextHistory, readonly Entry[]>({
    id: 'transport/request-http',
    owns: ['src/transport.ts', 'src/errors.ts'],
    law: {
        statement:
            "For every requestHttp call with allowText: true, a JSON response body parses as JSON, non-JSON plain text resolves as its string, whitespace-only text resolves as '', a failing text() cancels the body and rejects with INVALID_RESPONSE (or TIMEOUT/ABORTED if the deadline or abort fired), and emulator-mode requestHttp rejects with TypeError.",
        authority: 'fetchJsonWithBudget(allowText) and createTransport().requestHttp in src/transport.ts.',
        limits: 'Validates only 200 OK text branches and emulator refusal; HTTP status errors are covered by transport/outcomes.',
    },
    histories: {
        arbitrary: fc.record({
            kind: fc.constantFrom<HttpTextKind>(
                'json text',
                'plain text',
                'blank text',
                'text rejects',
                'text rejects no body',
                'json error',
                'json error no body',
                'text hangs',
                'emulator',
            ),
            abort: fc.boolean(),
        }),
        runs: 24,
        fixedSeeds: SEEDS,
        states: ['json text', 'plain text', 'blank text', 'text rejects', 'text hangs', 'emulator'],
        constructed: [
            ...(['json text', 'plain text', 'blank text', 'text rejects', 'text hangs', 'emulator'] as const).map(
                (kind) => ({
                    name: kind,
                    enters: [kind],
                    build: () => ({ kind, abort: kind === 'text hangs' }),
                }),
            ),
            { name: 'text rejects no body', enters: [], build: () => ({ kind: 'text rejects no body', abort: false }) },
            { name: 'json error', enters: [], build: () => ({ kind: 'json error', abort: false }) },
            { name: 'json error no body', enters: [], build: () => ({ kind: 'json error no body', abort: false }) },
        ],
    },
    reached: (history) =>
        history.kind === 'text rejects no body' ||
        history.kind === 'json error' ||
        history.kind === 'json error no body'
            ? []
            : [history.kind],
    model: httpTextModel,
    driver: runHttpText,
    check: (_history, observations, expected) => compareTrace('transport/request-http', observations, expected),
    calibrations: [
        {
            name: 'blank text kept with spaces',
            law: 'transport/request-http',
            history: { constructed: 'blank text' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => ({ value: '  \n\t' })),
        },
        {
            name: 'emulator allowed requestHttp',
            law: 'transport/request-http',
            history: { constructed: 'emulator' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => ({ value: '' })),
        },
    ],
})
