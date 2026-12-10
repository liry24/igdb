/*
This oracle owns HTTP retries, rate limiting, `getIgdbAccessToken()`, and `requestHttp` text/emulator handling.
It owns `src/transport.ts`, `src/errors.ts`, and `src/client.ts`.
*/
import { getEventListeners } from 'node:events'
import { isDeepStrictEqual } from 'node:util'

import { oracleProperty, violation } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbClient } from '../../src/client.ts'
import { IgdbError } from '../../src/errors.ts'
import {
    createRateLimiter,
    createTransport,
    getIgdbAccessToken,
    type IgdbRetryContext,
    type RequestOptions,
} from '../../src/transport.ts'
import { fakeResponse, withAbortSignal } from './client-support.ts'
import {
    createTimerTracker,
    drainMicrotasks,
    errorClass,
    replaceAt,
    SEEDS,
    stepTimersUntil,
    traceCheck,
    weighted,
    withOracleClock,
    type Entry,
    type Observe,
} from './support.ts'
import {
    asCallable,
    CLIENT_ID,
    DEFAULT_TIMEOUT,
    describeError,
    described,
    EPOCH,
    jsonResponse,
    SECRET,
    STATIC_TOKEN,
    TOKEN_FORM,
    TOKEN_URL,
    type Failure,
    type Settled,
} from './transport-support.ts'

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

const noop = (): void => {}

async function runRetries(history: RetryHistory, observe: Observe): Promise<void> {
    await withOracleClock({ maxTimers: 5000, epoch: EPOCH, stubPerformance: true }, async () => {
        const timers = createTimerTracker()
        const calls: number[] = []
        const contexts: RetryContext[] = []
        const replies = [...history.replies]
        const fetch = ((url: string, init: RequestInit) => {
            if (url === TOKEN_URL) {
                return Promise.resolve(jsonResponse({ access_token: 'tok-retry', expires_in: 3600 }))
            }
            calls.push(Date.now() - EPOCH)
            const reply = replies.shift() ?? RETRY_OK
            return withAbortSignal<Response>(init.signal, (resolve, reject, cleanupSignal) => {
                const answer = () => {
                    cleanupSignal()
                    if (reply.status === 'network error') {
                        reject(new TypeError('fetch failed'))
                        return
                    }
                    const header = reply.retryAfter === 'none' ? undefined : reply.retryAfter
                    resolve(
                        fakeResponse({
                            status: reply.status,
                            ok: reply.status === 200,
                            headers: header === undefined ? {} : { 'retry-after': header },
                            json: () => Promise.resolve([{ id: 1 }]),
                        }),
                    )
                }
                if (reply.delay === 0) {
                    answer()
                    return noop
                }
                const timer = timers.later(answer, reply.delay)
                return () => timers.cancel(timer)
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
        const abortTimer =
            controller && history.abort !== null ? timers.later(() => controller.abort(), history.abort) : undefined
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
            await drainMicrotasks(() => box.settled !== undefined)
            if (calls.length > 1 && box.settled !== undefined && (box.settled as { at: number }).at === 0) {
                noTimerWait = true
            }
        }
        await stepTimersUntil(() => box.settled !== undefined)
        timers.cancel(abortTimer)
        observe('outcome', box.settled ?? 'pending')
        observe('calls', calls)
        observe('contexts', contexts)
        if (noTimerWait) observe('noTimerWait', true)
        observe('timers', vi.getTimerCount() - timers.own.size)
        if (controller) observe('listeners', getEventListeners(controller.signal, 'abort').length)
    })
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
const retryHistory: fc.Arbitrary<RetryHistory> = weighted(
    [
        60,
        fc.record(
            {
                credential: fc.constantFrom('accessToken' as const, 'accessToken' as const, 'clientSecret' as const),
                client: retrySettings(true),
                request: weighted([2, fc.constant(ABSENT_SETTINGS)], [3, retrySettings(false)]),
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
    ],
    [1, fc.constant(WAIT_EQUALS_REMAINING_HISTORY)],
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
    check: traceCheck('transport/retries'),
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
    if (history.invalidLimiter) return traceCheck('transport/rate-limit')(history, observations, expected)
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
    return traceCheck('transport/rate-limit', (checkpoint) => !['attempts', 'outcomes'].includes(checkpoint))(
        history,
        observations,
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
    await withOracleClock({ maxTimers: 5000, epoch: EPOCH }, async () => {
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
        const timers = createTimerTracker()
        const attempts: { request: number; start: number; end: number | undefined }[] = []
        const fetch = ((_url: string, init: RequestInit) => {
            // The query's limit names the request: limit n is request n - 1.
            const index = Number(/limit (\d+);/u.exec(init.body as string)![1]) - 1
            const request = history.requests[index]!
            const attempt = { request: index, start: Date.now() - EPOCH, end: undefined as number | undefined }
            const first = !attempts.some((each) => each.request === index)
            attempts.push(attempt)
            return withAbortSignal<Response>(init.signal, (resolve, _reject, cleanupSignal) => {
                const timer = timers.later(() => {
                    cleanupSignal()
                    attempt.end = Date.now() - EPOCH
                    const failed = request.failsOnce && first
                    resolve(
                        fakeResponse({
                            status: failed ? 503 : 200,
                            ok: !failed,
                            headers: {},
                            json: () => Promise.resolve([{ id: 1 }]),
                        }),
                    )
                }, request.duration)
                return () => {
                    timers.cancel(timer)
                    attempt.end = Date.now() - EPOCH
                }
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
            if (controller) timers.later(() => controller.abort(), request.start + request.abort!)
        }
        for (const index of order) {
            const request = history.requests[index]!
            const controller = controllers[index]
            timers.later(() => {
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
        await stepTimersUntil(() => !outcomes.includes(undefined), 400)
        timers.clearAll()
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
    })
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
        arbitrary: weighted(
            [
                60,
                fc
                    .record(
                        {
                            invalidLimiter: weighted(
                                [8, fc.constant(null)],
                                [
                                    2,
                                    fc.constantFrom<InvalidLimiter>(
                                        'null',
                                        'array',
                                        'string',
                                        'maxPerSecond 0',
                                        'maxConcurrent 0',
                                        'float',
                                    ),
                                ],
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
            ],
            [1, fc.constant(NO_PERF_LIMIT_HISTORY)],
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
    await withOracleClock({ maxTimers: 5000, epoch: EPOCH, stubPerformance: true }, async () => {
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
            return withAbortSignal<Response>(init.signal, (resolve, reject, cleanupSignal) => {
                if (history.reply === 'hang') return noop
                cleanupSignal()
                if (history.reply === 'network') {
                    reject(new TypeError('network down'))
                    return noop
                }
                if (history.reply === 'redirect' || history.reply === 'http 503') {
                    resolve(
                        fakeResponse({
                            type: history.reply === 'redirect' ? 'opaqueredirect' : 'basic',
                            status: history.reply === 'redirect' ? 302 : 503,
                            headers: history.reply === 'http 503' ? { 'retry-after': '10' } : {},
                            body: {
                                cancel: () => {
                                    bodyCancelled = true
                                    return Promise.resolve()
                                },
                            },
                        }),
                    )
                    return noop
                }
                const payload =
                    history.reply === 'overflow'
                        ? { access_token: 'tok-over', expires_in: 1e308 }
                        : history.reply === 'bad body'
                          ? { access_token: 'tok\nbad', expires_in: 3600 }
                          : { access_token: 'tok-direct', expires_in: 3600 }
                resolve(jsonResponse(payload))
                return noop
            })
        }) as typeof globalThis.fetch
        if (history.fetchOpt === 'global') vi.stubGlobal('fetch', fetchImpl)
        const controller = history.abort === null ? undefined : new AbortController()
        if (controller && history.abort === 'before') controller.abort()
        const abortTimer =
            controller && typeof history.abort === 'number'
                ? setTimeout(() => controller.abort(), history.abort)
                : undefined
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
    })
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
    check: traceCheck('transport/access-token'),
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
    await withOracleClock({ maxTimers: 5000, epoch: EPOCH, stubPerformance: true }, async () => {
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
                    return new Promise<string>(noop)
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
    })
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
    check: traceCheck('transport/request-http'),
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
