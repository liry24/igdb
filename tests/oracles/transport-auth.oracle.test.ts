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
import { getEventListeners } from 'node:events'

import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbClient } from '../../src/client.ts'
import {
    createMemoryTokenCache,
    type IgdbClientOptions,
    type IgdbToken,
    type IgdbTokenCache,
} from '../../src/transport.ts'
import {
    createTimerTracker,
    keepCheckpoints,
    replaceAt,
    SEEDS,
    sha256Digest,
    stepTimersUntil,
    traceCheck,
    weighted,
    withOracleClock,
    type Entry,
    type Observe,
} from './support.ts'
import {
    API_URL,
    CLIENT_ID,
    DEFAULT_TIMEOUT,
    describeError,
    described,
    EPOCH,
    jsonResponse,
    KEY,
    QUERY_TEXT,
    SECRET,
    STATIC_TOKEN,
    TOKEN_FORM,
    TOKEN_URL,
    type Failure,
    type Settled,
} from './transport-support.ts'

const sha256 = sha256Digest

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
const tokenReply = (weights: { fail: number; hang: number }): fc.Arbitrary<Reply> =>
    weighted([6, jsonReply(Object.keys(TOKEN_BODIES))], [weights.fail, failureReply], [weights.hang, hang])
const apiReply = (weights: { ok: number; unauthorized: number; fail: number; hang: number }): fc.Arbitrary<Reply> =>
    weighted(
        [weights.ok, jsonReply(Object.keys(API_BODIES))],
        [weights.unauthorized, statusReply([401])],
        [weights.unauthorized, fc.record({ kind: fc.constant('rival refresh' as const), delay: DELAY })],
        [weights.fail, failureReply],
        [weights.hang, hang],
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

type Token = { readonly accessToken: string; readonly expiresAt: number; readonly serial: number }
type Outcome = { readonly rows: unknown } | { readonly error: Failure }
// What became of a reply's body: read, cancelled, or never there (no reply, an opaque redirect, a failed fetch).
type Body = 'read' | 'cancelled' | 'none'
type Call = { readonly url: string; readonly at: number; readonly sent: unknown; body: Body }
// What each call sends: POST, manual redirects, a signal; the credentials form to Twitch, the query text with headers to IGDB.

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
    await withOracleClock({ maxTimers: 5000, epoch: EPOCH }, async () => {
        const timers = createTimerTracker()
        // The running request's abort event, until it comes.
        let running: { event: AbortEvent; controller: AbortController } | undefined
        const hooks: Hooks = {
            later: timers.later,
            cancel: timers.cancel,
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
            if (controller && request.abort === 'before') controller.abort()
            const abortTimer =
                controller && typeof request.abort === 'number'
                    ? hooks.later(() => controller.abort(), request.abort)
                    : undefined
            running = controller && isAbortEvent(request.abort) ? { event: request.abort, controller } : undefined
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
            await stepTimersUntil(() => box.settled !== undefined)
            observe(`request ${index}`, box.settled ?? 'pending')
            observe(`calls after ${index}`, structuredClone(calls))
            if (STORES.has(history.cache)) observe(`cache after ${index}`, store.read())
            if (history.cache !== 'none') observe(`key after ${index}`, { keys: [...store.keys], digests })
            if (controller) observe(`listeners after ${index}`, getEventListeners(controller.signal, 'abort').length)
            observe(`timers after ${index}`, vi.getTimerCount() - timers.own.size)
        }
    })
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
            crypto: weighted(
                [8, fc.constant('present' as const)],
                [1, fc.constant('missing' as const)],
                [1, fc.constant('installed later' as const)],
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
            'src/errors.ts (IgdbError fields and messages; "An upstream failure without response bodies, credentials or unsafe causes"; retryAfter "in seconds, including when the server sent an HTTP date"); the comment in json() ("Discard it instead of exposing or parsing it").',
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
    check: keepCheckpoints('transport/outcomes', ['request', 'calls'], true),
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
            'For every client with a client secret, token cache (none, the memory cache, or a store holding any value that answers at once, with a promise, or after a delay) and script, a request without a valid token first POSTs the credentials to https://id.twitch.tv/oauth2/token and uses its access_token until issue + lifetime - min(60 s, lifetime / 10); a reply without a non-blank single-line access_token and a positive finite expires_in is INVALID_RESPONSE (phase auth); a valid token (a non-blank single-line accessToken, a finite future expiresAt) is reused, from the client or from the cache, where it is stored after each fetch under the key igdb:token:v1:<SHA-256 hex of "<clientId length>:<clientId>:<clientSecret>">, derived once per client (a request without Web Crypto fails with NETWORK_ERROR, phase auth, and a later one derives it); a 401 drops the token and gets another once (from the cache when it holds a different valid token, else a new fetch), and a second 401 ends the request with it, leaving the cache empty unless it moved on to a different valid token.',
        authority:
            'README (token caching, tokenCache, dedupeAuth); JSDoc of IgdbClientOptions and IgdbToken.expiresAt ("after which the token must not be reused"); src/vitehub/types.ts ("igdb:token:v1:<SHA-256 of the client ID and secret>"); the comment on the final 401 ("evict only if ... cache still holds this token").',
        limits: 'Store writes land when the store says they are done.',
    },
    histories: {
        arbitrary: weighted(
            [
                120,
                historyArbitrary({
                    credential: fc.constant('client secret' as const),
                    cache: fc.constantFrom<CacheKind>('none', 'memory', 'sync', 'async', 'slow'),
                    timing: false,
                    token: { fail: 2, hang: 0 },
                    api: { ok: 4, unauthorized: 3, fail: 1, hang: 0 },
                }),
            ],
            [1, fc.constant(FAILING_DELETE_EVICTION_HISTORY)],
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
    check: keepCheckpoints('transport/tokens', ['request', 'calls', 'cache', 'key'], true),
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
            'JSDoc of IgdbClientOptions.timeout ("Total time for one request, including authentication and the optional 401 retry") and of within ("Also bounds custom fetch implementations that do not honor AbortSignal"); shared authentication isolation and cancellation behavior; the listener and timer cleanup of deadline().dispose.',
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
    check: keepCheckpoints('transport/deadlines', ['request', 'calls', 'cache', 'key', 'listeners', 'timers'], true),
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
    await withOracleClock({ epoch: EPOCH }, async () => {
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
    })
}
const CONCURRENT_STATES = ['shared fetch', 'separate fetches', 'one caller aborts', 'set fails recovers'] as const
oracleProperty<Concurrent, readonly Entry[]>({
    id: 'transport/concurrency',
    owns: ['src/transport.ts', 'src/errors.ts', 'src/client.ts'],
    law: {
        statement:
            'For every client with a client secret and every set of requests started together, the token is fetched once and shared (along with key derivation and cache get/set) when dedupeAuth (by default: on without a token cache, off with one), and once per request otherwise; a failing cache write rejects waiting callers while clearing the in-flight operation so later requests recover; a caller that aborts while waiting ends at once with ABORTED (phase auth) and the others still get the shared token or its error.',
        authority:
            'JSDoc of IgdbClientOptions.dedupeAuth ("Share in-flight authentication within this client"); caller abort isolation and deduplicated key derivation, cache lookups, OAuth fetches, and cache saves across concurrent callers.',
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
    check: traceCheck('transport/concurrency'),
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
const moment = () => Date.now() - EPOCH

// The driver: request i sends `limit i + 1`, which tells the fetch double whose call it is.
async function runRace(history: Race, observe: Observe): Promise<void> {
    await withOracleClock({ epoch: EPOCH }, async () => {
        vi.stubGlobal('crypto', { subtle: { digest: sha256 } })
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
        await stepTimersUntil(() => !outcomes.includes(undefined))
        for (const [index, settled] of outcomes.entries()) {
            observe(`request ${index}`, settled ?? 'pending')
            observe(`api calls ${index}`, calls[index])
        }
        observe('token fetches', tokenFetches)
        if (history.cache !== 'none') observe('store', stored?.accessToken ?? 'empty')
    })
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
            'The comments in src/transport.ts on the final 401 ("evict only if no shared refresh is in flight ... and the cache still holds this token") and on an older in-flight request ("must not evict a more recently acquired token"); JSDoc of IgdbClientOptions.dedupeAuth ("Share in-flight authentication within this client"; default false when tokenCache is provided).',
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
    check: traceCheck('transport/refresh-races'),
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
    await withOracleClock({ epoch: EPOCH }, async () => {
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
    })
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
            'JSDoc of createMemoryTokenCache ("lightweight synchronous in-memory token cache") and IgdbToken.expiresAt ("Epoch milliseconds after which the token must not be reused"); MAX_MEMORY_CACHE_ENTRIES = 64 in src/transport.ts.',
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
    check: traceCheck('transport/memory-cache'),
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
    await withOracleClock({}, async () => {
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
    })
}
const workersClient: fc.Arbitrary<WorkersClient> = fc.record({
    fetch: fc.constantFrom('global' as const, 'global given' as const, 'first' as const, 'second' as const),
    credentials: weighted(
        [4, fc.constant('same' as const)],
        [2, fc.constantFrom('rotated secret' as const, 'other id' as const, 'access token' as const)],
    ),
    cache: weighted([3, fc.constant('none' as const)], [1, fc.constant('explicit' as const)]),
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
            'README ("On Cloudflare Workers, tokens are shared within the isolate automatically without sharing in-flight I/O across requests"); JSDoc of dedupeAuth ("On Workers, opt in only for a request-scoped client").',
        limits: 'Requests started together get their tokens in the order they started.',
    },
    histories: {
        arbitrary: fc.record({
            runtime: weighted(
                [3, fc.constant('workers' as const)],
                [1, fc.constantFrom('node' as const, 'no navigator' as const)],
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
    check: traceCheck('transport/workers-cache'),
    calibrations: [
        {
            name: 'a token shared across fetch functions',
            law: 'transport/workers-cache',
            history: { constructed: 'separate fetch functions' },
            corrupt: (trace) => replaceAt(trace, 'client 1', () => ({ auth: ['Bearer tok-1'], tokenFetches: 0 })),
        },
    ],
})
