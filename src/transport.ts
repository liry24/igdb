import type { EmulatorExecutor, IgdbEmulator, QueryPlan } from './emulator-bridge.js'
import { IgdbError, type IgdbErrorPhase } from './errors.js'

const EMULATOR_TRANSPORT: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/emulator-transport')
const MAX_MEMORY_CACHE_ENTRIES = 64

export interface IgdbToken {
    readonly accessToken: string
    /** Epoch milliseconds after which the token must not be reused. */
    readonly expiresAt: number
}

export interface IgdbTokenCache {
    get(key: string): IgdbToken | undefined | Promise<IgdbToken | undefined>
    set(key: string, token: IgdbToken): void | Promise<void>
    delete(key: string): void | Promise<void>
}

const workerdCachesByFetch = /* @__PURE__ */ new WeakMap<typeof globalThis.fetch, IgdbTokenCache>()

const DEFAULT_TOKEN_URL = 'https://id.twitch.tv/oauth2/token'
const DEFAULT_BASE_URL = 'https://api.igdb.com/v4'
const DEFAULT_RETRY_STATUS_CODES: readonly number[] = [408, 409, 425, 429, 500, 502, 503, 504]

/** Context passed to a functional `retryDelay` callback. */
export interface IgdbRetryContext {
    /** 1-based retry attempt number. */
    readonly attempt: number
    /** HTTP status code when the failure was an HTTP error. */
    readonly status: number | undefined
    /** `Retry-After` duration in seconds when provided by the upstream response. */
    readonly retryAfter: number | undefined
    /** The error that triggered the retry. */
    readonly error: IgdbError
}

/** Rate-limiter configuration matching IGDB's API limits (4 req/s, 8 concurrent open requests). */
export interface IgdbRateLimitOptions {
    /** Maximum requests started per second. Default: `4`. */
    readonly maxPerSecond?: number | undefined
    /** Maximum concurrent in-flight requests. Default: `8`. */
    readonly maxConcurrent?: number | undefined
}

export type IgdbClientOptions = {
    /** Total request timeout in milliseconds, including authentication and retries. Default: `10_000`. */
    timeout?: number
} & (
    | {
          clientId: string
          accessToken: string
          clientSecret?: never
          tokenCache?: never
          dedupeAuth?: never
          /** Base URL for IGDB v4 requests (for example a CORS proxy). Default: `'https://api.igdb.com/v4'`. */
          baseURL?: string
          /** Maximum retry attempts for transient failures. Default: `false`. */
          retry?: number | false
          /** Delay between retries in milliseconds, or a function computing it. Default: `0`. */
          retryDelay?: number | ((context: IgdbRetryContext) => number)
          /** HTTP status codes eligible for retry. Default: `[408, 409, 425, 429, 500, 502, 503, 504]`. */
          retryStatusCodes?: readonly number[]
          /** Opt-in client-side rate limiter (`true` uses IGDB's 4 req/s & 8 concurrent limits). Default: `false`. */
          rateLimit?: boolean | IgdbRateLimitOptions
          fetch?: typeof globalThis.fetch
          emulator?: never
      }
    | {
          clientId: string
          clientSecret: string
          accessToken?: never
          tokenCache?: IgdbTokenCache
          /** Share in-flight authentication within this client. On Workers, opt in only for a request-scoped client. */
          dedupeAuth?: boolean
          /** Base URL for IGDB v4 requests (for example a CORS proxy). Default: `'https://api.igdb.com/v4'`. */
          baseURL?: string
          /** Maximum retry attempts for transient failures. Default: `false`. */
          retry?: number | false
          /** Delay between retries in milliseconds, or a function computing it. Default: `0`. */
          retryDelay?: number | ((context: IgdbRetryContext) => number)
          /** HTTP status codes eligible for retry. Default: `[408, 409, 425, 429, 500, 502, 503, 504]`. */
          retryStatusCodes?: readonly number[]
          /** Opt-in client-side rate limiter (`true` uses IGDB's 4 req/s & 8 concurrent limits). Default: `false`. */
          rateLimit?: boolean | IgdbRateLimitOptions
          fetch?: typeof globalThis.fetch
          emulator?: never
      }
    | {
          /**
           * In-memory IGDB emulator adapter from `@liry24/igdb/emulator`.
           * Skips Twitch OAuth and all network requests.
           */
          emulator: IgdbEmulator
          clientId?: never
          clientSecret?: never
          accessToken?: never
          tokenCache?: never
          dedupeAuth?: never
          baseURL?: never
          retry?: never
          retryDelay?: never
          retryStatusCodes?: never
          rateLimit?: never
          fetch?: never
      }
)

export interface RequestOptions {
    /** AbortSignal to cancel the request. */
    signal?: AbortSignal
    /** Per-request timeout in milliseconds. */
    timeout?: number
    /** Per-request retry count override. */
    retry?: number | false
    /** Per-request retry delay override in milliseconds. */
    retryDelay?: number | ((context: IgdbRetryContext) => number)
    /** Per-request retry status code list override. */
    retryStatusCodes?: readonly number[]
}

/** @internal */
export interface HttpRequestInit {
    readonly headers?: Record<string, string> | undefined
    readonly body?: string | undefined
    readonly allowText?: boolean | undefined
}

export interface Transport {
    request(endpoint: string, body: string, options?: RequestOptions, plan?: QueryPlan): Promise<unknown>
    requestHttp(
        method: 'GET' | 'POST' | 'DELETE',
        path: string,
        init: HttpRequestInit,
        options?: RequestOptions,
    ): Promise<unknown>
}

type Deadline = {
    signal: AbortSignal
    error(phase: IgdbErrorPhase): IgdbError
    remainingMs(): number
    dispose(): void
}

const MAX_TIMEOUT_MS = 2_147_483_647

function monotonicNow(): number {
    return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()
}

/** Create a lightweight synchronous in-memory token cache safe to share across requests in workerd. */
export function createMemoryTokenCache(): IgdbTokenCache {
    const entries = new Map<string, IgdbToken>()
    return {
        get(key: string): IgdbToken | undefined {
            const token = entries.get(key)
            if (!token) return undefined
            if (token.expiresAt <= Date.now()) {
                entries.delete(key)
                return undefined
            }
            return { accessToken: token.accessToken, expiresAt: token.expiresAt }
        },
        set(key: string, token: IgdbToken): void {
            if (entries.has(key)) {
                entries.delete(key)
            } else if (entries.size >= MAX_MEMORY_CACHE_ENTRIES) {
                const oldestKey = entries.keys().next().value
                if (oldestKey !== undefined) entries.delete(oldestKey)
            }
            entries.set(key, { accessToken: token.accessToken, expiresAt: token.expiresAt })
        },
        delete(key: string): void {
            entries.delete(key)
        },
    }
}

function getWorkerdTokenCache(fetchImpl: typeof globalThis.fetch): IgdbTokenCache {
    let cache = workerdCachesByFetch.get(fetchImpl)
    if (!cache) {
        cache = createMemoryTokenCache()
        workerdCachesByFetch.set(fetchImpl, cache)
    }
    return cache
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
    return (
        (typeof value === 'object' || typeof value === 'function') &&
        value !== null &&
        typeof Reflect.get(value, 'then') === 'function'
    )
}

function validateTimeout(value: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
        throw new TypeError('timeout must be a positive number no greater than 2147483647.')
    }
    return value
}

const LOOPBACK_HOSTS: ReadonlySet<string> = /* @__PURE__ */ new Set(['localhost', '127.0.0.1', '[::1]'])
const CREDENTIAL_PATTERN = /^[\x21-\x7e]+$/

function assertCredentialString(value: unknown, label: string): asserts value is string {
    if (typeof value !== 'string' || value.length === 0 || !CREDENTIAL_PATTERN.test(value)) {
        throw new TypeError(
            `${label} must be a non-empty printable ASCII string without whitespace or control characters.`,
        )
    }
}

/** @internal */
export function validateURL(
    value: string | undefined,
    fallback: string,
    label: 'baseURL' | 'tokenURL',
    stripTrailingSlash: boolean,
): string {
    if (value === undefined) return fallback
    if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError(`${label} must be a non-empty HTTPS URL string.`)
    }
    if (value.includes('?') || value.includes('#')) {
        throw new TypeError(`${label} must not include query parameters or a hash fragment.`)
    }
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        throw new TypeError(`${label} must be a valid HTTPS URL.`)
    }
    if (parsed.username || parsed.password) {
        throw new TypeError(`${label} must not include embedded credentials.`)
    }
    const isHttpLoopback = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    if (parsed.protocol !== 'https:' && !isHttpLoopback) {
        throw new TypeError(`${label} must use https: (http: is only allowed for loopback hosts).`)
    }
    if (parsed.search || parsed.hash) {
        throw new TypeError(`${label} must not include query parameters or a hash fragment.`)
    }
    const normalized = `${parsed.origin}${parsed.pathname}`
    return stripTrailingSlash ? normalized.replace(/\/+$/, '') : normalized
}

function validateBaseURL(value: string | undefined): string {
    return validateURL(value, DEFAULT_BASE_URL, 'baseURL', true)
}

/** @internal */
export function normalizeRetry(value: number | false | undefined): number {
    if (value === undefined || value === false) return 0
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('retry must be false or a non-negative safe integer.')
    }
    return value
}

/** @internal */
export function validateRetryDelay(
    value: number | ((context: IgdbRetryContext) => number) | undefined,
): number | ((context: IgdbRetryContext) => number) {
    if (value === undefined) return 0
    if (typeof value === 'function') return value
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2_147_483_647) {
        throw new TypeError('retryDelay must be a non-negative finite number or function.')
    }
    return value
}

/** @internal */
export function normalizeRetryStatusCodes(codes: readonly number[] | undefined): ReadonlySet<number> {
    if (codes === undefined) return new Set(DEFAULT_RETRY_STATUS_CODES)
    if (
        !Array.isArray(codes) ||
        codes.some((code) => typeof code !== 'number' || !Number.isInteger(code) || code < 100 || code > 599)
    ) {
        throw new TypeError('retryStatusCodes must be an array of HTTP status codes (100-599).')
    }
    return new Set(codes)
}

function sleepWithBudget(ms: number, budget: Deadline): Promise<void> {
    if (budget.signal.aborted) return Promise.reject(budget.error('request'))
    if (ms <= 0) return Promise.resolve()
    const delay = Math.min(ms, MAX_TIMEOUT_MS)
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer)
            reject(budget.error('request'))
        }
        const timer = setTimeout(() => {
            budget.signal.removeEventListener('abort', onAbort)
            resolve()
        }, delay)
        budget.signal.addEventListener('abort', onAbort, { once: true })
    })
}

interface RateLimiter {
    acquire(budget: Deadline): Promise<() => void>
}

/** @internal */
export function createRateLimiter(option: boolean | IgdbRateLimitOptions | undefined): RateLimiter | undefined {
    if (option === undefined || option === false) return undefined
    if (option !== true && (typeof option !== 'object' || option === null || Array.isArray(option))) {
        throw new TypeError('rateLimit must be a boolean or an options object.')
    }
    const maxPerSecond = option === true ? 4 : (option.maxPerSecond ?? 4)
    const maxConcurrent = option === true ? 8 : (option.maxConcurrent ?? 8)
    if (typeof maxPerSecond !== 'number' || !Number.isSafeInteger(maxPerSecond) || maxPerSecond < 1) {
        throw new TypeError('rateLimit.maxPerSecond must be a positive safe integer.')
    }
    if (typeof maxConcurrent !== 'number' || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
        throw new TypeError('rateLimit.maxConcurrent must be a positive safe integer.')
    }

    const windowMs = 1000
    const timestamps: number[] = []
    let active = 0
    const waiters: (() => void)[] = []

    const wake = (): void => {
        if (active < maxConcurrent) {
            const next = waiters.shift()
            next?.()
        }
    }

    return {
        async acquire(budget: Deadline): Promise<() => void> {
            let acquired = false
            try {
                for (;;) {
                    if (budget.signal.aborted) throw budget.error('request')
                    if (active >= maxConcurrent) {
                        // oxlint-disable-next-line no-await-in-loop -- Rate limiter waits sequentially for a free concurrency slot.
                        await new Promise<void>((resolve, reject) => {
                            const onAbort = (): void => {
                                const idx = waiters.indexOf(onWake)
                                if (idx !== -1) waiters.splice(idx, 1)
                                reject(budget.error('request'))
                            }
                            const onWake = (): void => {
                                budget.signal.removeEventListener('abort', onAbort)
                                resolve()
                            }
                            waiters.push(onWake)
                            budget.signal.addEventListener('abort', onAbort, { once: true })
                        })
                        continue
                    }
                    const now = monotonicNow()
                    while (timestamps.length > 0 && now - timestamps[0]! >= windowMs) {
                        timestamps.shift()
                    }
                    if (timestamps.length >= maxPerSecond) {
                        const waitMs = Math.max(1, Math.ceil(windowMs - (now - timestamps[0]!)))
                        // oxlint-disable-next-line no-await-in-loop -- Rate limiter waits for the sliding window to advance.
                        await sleepWithBudget(waitMs, budget)
                        continue
                    }
                    timestamps.push(now)
                    active += 1
                    acquired = true
                    let released = false
                    return () => {
                        if (released) return
                        released = true
                        active -= 1
                        wake()
                    }
                }
            } finally {
                if (!acquired) wake()
            }
        },
    }
}

function isTokenCache(value: unknown): value is IgdbTokenCache {
    if (typeof value !== 'object' || value === null) return false
    return (
        typeof Reflect.get(value, 'get') === 'function' &&
        typeof Reflect.get(value, 'set') === 'function' &&
        typeof Reflect.get(value, 'delete') === 'function'
    )
}

function isValidToken(value: unknown): value is IgdbToken {
    if (typeof value !== 'object' || value === null) return false
    const accessToken: unknown = Reflect.get(value, 'accessToken')
    const expiresAt: unknown = Reflect.get(value, 'expiresAt')
    return (
        typeof accessToken === 'string' &&
        accessToken.trim().length > 0 &&
        !/[\r\n]/.test(accessToken) &&
        typeof expiresAt === 'number' &&
        Number.isFinite(expiresAt) &&
        expiresAt > Date.now()
    )
}

function resolveEmulatorExecutor(value: unknown): EmulatorExecutor {
    if (typeof value !== 'object' || value === null) {
        throw new TypeError('emulator must be created with createIgdbEmulator().')
    }
    const executor: unknown = Reflect.get(value, EMULATOR_TRANSPORT)
    if (typeof executor !== 'function') {
        throw new TypeError('emulator must be created with createIgdbEmulator().')
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only createIgdbEmulator() attaches this symbol-keyed executor.
    return executor as EmulatorExecutor
}

async function deriveTokenCacheKey(clientId: string, clientSecret: string): Promise<string> {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) {
        throw new IgdbError('NETWORK_ERROR', 'auth')
    }
    const bytes = new TextEncoder().encode(`${clientId.length}:${clientId}:${clientSecret}`)
    const digest = await subtle.digest('SHA-256', bytes)
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `igdb:token:v1:${hex}`
}

function deadline(timeoutMs: number, external?: AbortSignal): Deadline {
    const controller = new AbortController()
    const expiresAt = monotonicNow() + timeoutMs
    let timedOut = false
    const abort = () => controller.abort()
    if (external?.aborted) abort()
    else external?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => {
        if (!controller.signal.aborted) {
            timedOut = true
            controller.abort()
        }
    }, timeoutMs)
    return {
        signal: controller.signal,
        error: (phase) => new IgdbError(timedOut ? 'TIMEOUT' : 'ABORTED', phase),
        remainingMs: () => Math.max(0, expiresAt - monotonicNow()),
        dispose() {
            clearTimeout(timer)
            external?.removeEventListener('abort', abort)
        },
    }
}

/** Also bounds custom fetch implementations that do not honor AbortSignal. */
function within<T>(promise: Promise<T>, budget: Deadline, phase: IgdbErrorPhase): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => {
            budget.signal.removeEventListener('abort', abort)
            reject(budget.error(phase))
        }
        budget.signal.addEventListener('abort', abort, { once: true })
        if (budget.signal.aborted) abort()
        promise.then(
            (value) => {
                budget.signal.removeEventListener('abort', abort)
                resolve(value)
            },
            (error: unknown) => {
                budget.signal.removeEventListener('abort', abort)
                reject(error)
            },
        )
    })
}

function retryAfter(response: Response): number | undefined {
    const value = response.headers.get('retry-after')?.trim()
    if (!value) return undefined
    if (/^\d+(?:\.\d+)?$/.test(value)) {
        const seconds = Number(value)
        return Number.isFinite(seconds) ? seconds : undefined
    }
    // Date.parse also accepts inputs such as "-1" that are not HTTP dates.
    if (!/[A-Za-z]/.test(value)) return undefined
    const date = Date.parse(value)
    return Number.isFinite(date) ? Math.max(0, (date - Date.now()) / 1000) : undefined
}

/** Options for `getIgdbAccessToken()`. */
export interface GetIgdbAccessTokenOptions {
    /** Twitch application Client ID. */
    readonly clientId: string
    /** Twitch application Client Secret. */
    readonly clientSecret: string
    /** Request timeout in milliseconds. Default: `10_000`. */
    readonly timeout?: number | undefined
    /** Optional `AbortSignal` to cancel the token request. */
    readonly signal?: AbortSignal | undefined
    /** Custom OAuth token endpoint URL (for example a proxy or mock server). Default: `'https://id.twitch.tv/oauth2/token'`. */
    readonly tokenURL?: string | undefined
    /** Custom `fetch` implementation. */
    readonly fetch?: typeof globalThis.fetch | undefined
}

async function fetchJsonWithBudget(
    fetchImpl: typeof globalThis.fetch,
    url: string,
    init: RequestInit,
    phase: IgdbErrorPhase,
    budget: Deadline,
    allowText = false,
): Promise<unknown> {
    if (budget.signal.aborted) throw budget.error(phase)
    let response: Response
    try {
        response = await within(
            fetchImpl(url, {
                ...init,
                redirect: 'manual',
                signal: budget.signal,
            }),
            budget,
            phase,
        )
    } catch {
        if (budget.signal.aborted) throw budget.error(phase)
        throw new IgdbError('NETWORK_ERROR', phase)
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {})
        throw new IgdbError('NETWORK_ERROR', phase)
    }
    if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        const seconds = retryAfter(response)
        throw new IgdbError('HTTP_ERROR', phase, {
            status: response.status,
            ...(seconds === undefined ? {} : { retryAfter: seconds }),
        })
    }
    if (allowText) {
        let text: string
        try {
            text = await within(response.text(), budget, phase)
        } catch {
            void response.body?.cancel().catch(() => {})
            if (budget.signal.aborted) throw budget.error(phase)
            throw new IgdbError('INVALID_RESPONSE', phase)
        }
        if (!text.trim()) return ''
        try {
            return JSON.parse(text)
        } catch {
            return text
        }
    }
    try {
        return await within(response.json(), budget, phase)
    } catch {
        void response.body?.cancel().catch(() => {})
        if (budget.signal.aborted) throw budget.error(phase)
        throw new IgdbError('INVALID_RESPONSE', phase)
    }
}

async function requestTwitchToken(
    fetchImpl: typeof globalThis.fetch,
    tokenURL: string,
    clientId: string,
    clientSecret: string,
    budget: Deadline,
): Promise<IgdbToken> {
    const data = await fetchJsonWithBudget(
        fetchImpl,
        tokenURL,
        {
            method: 'POST',
            body: new URLSearchParams({
                client_id: clientId,
                client_secret: clientSecret,
                grant_type: 'client_credentials',
            }),
        },
        'auth',
        budget,
    )
    if (
        typeof data !== 'object' ||
        data === null ||
        !('access_token' in data) ||
        typeof data.access_token !== 'string' ||
        !data.access_token.trim() ||
        /[\r\n]/.test(data.access_token) ||
        !('expires_in' in data) ||
        typeof data.expires_in !== 'number' ||
        !Number.isFinite(data.expires_in * 1000) ||
        data.expires_in <= 0
    ) {
        throw new IgdbError('INVALID_RESPONSE', 'auth')
    }
    const now = Date.now()
    const lifetime = data.expires_in * 1000
    const expiresAt = now + lifetime - Math.min(60_000, lifetime / 10)
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        throw new IgdbError('INVALID_RESPONSE', 'auth')
    }
    return {
        accessToken: data.access_token,
        expiresAt,
    }
}

/**
 * Request an IGDB / Twitch OAuth2 app access token using the `client_credentials` grant.
 *
 * Prefer passing `clientSecret` directly to `createIgdbClient()` when you want automatic caching and
 * `401` refresh. Use `getIgdbAccessToken()` when token acquisition is managed outside the client
 * (for example in a CLI, CI job, or dedicated auth service that distributes `accessToken` to workers).
 *
 * @param options - Twitch `clientId`, `clientSecret`, and optional `timeout`, `signal`, `tokenURL`, and `fetch`.
 * @returns An `IgdbToken` (`{ accessToken, expiresAt }`) ready to pass to `createIgdbClient({ clientId, accessToken })`.
 * @throws {TypeError} When `clientId`, `clientSecret`, `timeout`, `tokenURL`, or `fetch` is invalid.
 * @throws {IgdbError} When the Twitch OAuth request fails or returns a malformed response.
 * @example
 * ```ts
 * const { accessToken, expiresAt } = await getIgdbAccessToken({ clientId, clientSecret })
 * const igdb = createIgdbClient({ clientId, accessToken })
 * ```
 * @see https://api-docs.igdb.com/#authentication
 */
export async function getIgdbAccessToken(options: GetIgdbAccessTokenOptions): Promise<IgdbToken> {
    if (typeof options !== 'object' || options === null) {
        throw new TypeError('getIgdbAccessToken() requires an options object.')
    }
    const { clientId, clientSecret } = options
    assertCredentialString(clientId, 'clientId')
    assertCredentialString(clientSecret, 'clientSecret')
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
        throw new TypeError('fetch must be a function.')
    }
    const tokenURL = validateURL(options.tokenURL, DEFAULT_TOKEN_URL, 'tokenURL', false)
    const budget = deadline(validateTimeout(options.timeout ?? 10_000), options.signal)
    try {
        return await requestTwitchToken(options.fetch ?? globalThis.fetch, tokenURL, clientId, clientSecret, budget)
    } finally {
        budget.dispose()
    }
}

/** @internal */
export function createTransport(options: IgdbClientOptions): Transport {
    if (typeof options !== 'object' || options === null) {
        throw new TypeError('createIgdbClient() requires an options object.')
    }
    const defaultTimeout = validateTimeout(options.timeout ?? 10_000)

    if ('emulator' in options && options.emulator !== undefined) {
        if (
            options.clientId !== undefined ||
            options.accessToken !== undefined ||
            options.clientSecret !== undefined ||
            options.tokenCache !== undefined ||
            options.dedupeAuth !== undefined ||
            options.baseURL !== undefined ||
            options.retry !== undefined ||
            options.retryDelay !== undefined ||
            options.retryStatusCodes !== undefined ||
            options.rateLimit !== undefined ||
            options.fetch !== undefined
        ) {
            throw new TypeError('emulator cannot be combined with authentication, transport, or fetch options.')
        }
        const executor = resolveEmulatorExecutor(options.emulator)
        return {
            async request(endpoint, body, requestOptions, plan) {
                if (!/^[a-z][a-z0-9_]*(?:\/count)?$/.test(endpoint)) throw new TypeError('Invalid IGDB endpoint.')
                if (typeof body !== 'string') throw new TypeError('The query body must be a string.')
                if (!plan) throw new TypeError('Emulator requests require a structured query plan.')
                const budget = deadline(
                    validateTimeout(requestOptions?.timeout ?? defaultTimeout),
                    requestOptions?.signal,
                )
                try {
                    if (budget.signal.aborted) throw budget.error('request')
                    return await within(executor(plan, body, requestOptions, budget.signal), budget, 'request')
                } finally {
                    budget.dispose()
                }
            },
            requestHttp() {
                return Promise.reject(new TypeError('This IGDB API is not supported in emulator mode.'))
            },
        }
    }

    const { clientId, accessToken, clientSecret } = options
    assertCredentialString(clientId, 'clientId')
    if ((accessToken !== undefined) === (clientSecret !== undefined)) {
        throw new TypeError('Provide exactly one of accessToken or clientSecret.')
    }
    const credential = accessToken ?? clientSecret
    assertCredentialString(credential, 'The authentication credential')
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
        throw new TypeError('fetch must be a function.')
    }
    const rawTokenCache: unknown = Reflect.get(options, 'tokenCache')
    const rawDedupeAuth: unknown = Reflect.get(options, 'dedupeAuth')
    if (accessToken !== undefined && (rawTokenCache !== undefined || rawDedupeAuth !== undefined)) {
        throw new TypeError('tokenCache and dedupeAuth are only supported with clientSecret.')
    }
    if (rawTokenCache !== undefined && !isTokenCache(rawTokenCache)) {
        throw new TypeError('tokenCache must implement get(), set(), and delete().')
    }
    if (rawDedupeAuth !== undefined && typeof rawDedupeAuth !== 'boolean') {
        throw new TypeError('dedupeAuth must be a boolean.')
    }
    const baseURL = validateBaseURL(options.baseURL)
    const defaultRetry = normalizeRetry(options.retry)
    const defaultRetryDelay = validateRetryDelay(options.retryDelay)
    const defaultRetryStatusCodes = normalizeRetryStatusCodes(options.retryStatusCodes)
    const rateLimiter = createRateLimiter(options.rateLimit)
    const configuredFetch = options.fetch
    const defaultFetch = configuredFetch ?? globalThis.fetch
    const tokenCache =
        rawTokenCache ??
        (clientSecret !== undefined &&
        globalThis.navigator?.userAgent === 'Cloudflare-Workers' &&
        typeof defaultFetch === 'function'
            ? getWorkerdTokenCache(defaultFetch)
            : undefined)
    const dedupeAuth = rawDedupeAuth ?? tokenCache === undefined
    let cached: IgdbToken | undefined
    let pending: Promise<IgdbToken> | undefined
    let pendingCached: Promise<IgdbToken> | undefined
    let derivedCacheKey: string | undefined
    let pendingCacheKey: Promise<string> | undefined

    function json(
        url: string,
        init: RequestInit,
        phase: IgdbErrorPhase,
        budget: Deadline,
        allowText = false,
    ): Promise<unknown> {
        return fetchJsonWithBudget(configuredFetch ?? globalThis.fetch, url, init, phase, budget, allowText)
    }

    async function resolveCacheKey(budget: Deadline): Promise<string> {
        if (derivedCacheKey !== undefined) return derivedCacheKey
        if (!dedupeAuth) {
            const key = await within(deriveTokenCacheKey(clientId, clientSecret!), budget, 'auth')
            derivedCacheKey = key
            return key
        }
        if (!pendingCacheKey) {
            const operation = deriveTokenCacheKey(clientId, clientSecret!)
            pendingCacheKey = operation
            void operation.then(
                (key) => {
                    derivedCacheKey = key
                    if (pendingCacheKey === operation) pendingCacheKey = undefined
                },
                () => {
                    if (pendingCacheKey === operation) pendingCacheKey = undefined
                },
            )
        }
        return await within(pendingCacheKey, budget, 'auth')
    }

    function acquireWithBudget(budget: Deadline): Promise<IgdbToken> {
        return requestTwitchToken(
            configuredFetch ?? globalThis.fetch,
            DEFAULT_TOKEN_URL,
            clientId,
            clientSecret!,
            budget,
        )
    }

    async function acquireShared(): Promise<IgdbToken> {
        // A caller's cancellation must not cancel shared authentication needed by other callers.
        const budget = deadline(defaultTimeout)
        try {
            return await acquireWithBudget(budget)
        } finally {
            budget.dispose()
        }
    }

    async function readOrAcquireCachedToken(
        cache: IgdbTokenCache,
        budget: Deadline,
        staleAccessToken?: string,
    ): Promise<IgdbToken> {
        const cacheKey = await resolveCacheKey(budget)
        if (budget.signal.aborted) throw budget.error('auth')
        // Keep synchronous cache reads and evictions in the same turn to avoid races.
        const rawExisting = cache.get(cacheKey)
        const existing = isPromiseLike(rawExisting)
            ? await within(Promise.resolve(rawExisting), budget, 'auth')
            : rawExisting
        if (isValidToken(existing) && (staleAccessToken === undefined || existing.accessToken !== staleAccessToken)) {
            return { accessToken: existing.accessToken, expiresAt: existing.expiresAt }
        }
        if (staleAccessToken !== undefined) {
            const deletion = cache.delete(cacheKey)
            if (isPromiseLike(deletion)) await within(Promise.resolve(deletion), budget, 'auth')
        }
        const token = await acquireWithBudget(budget)
        const save = cache.set(cacheKey, token)
        if (isPromiseLike(save)) await within(Promise.resolve(save), budget, 'auth')
        return token
    }

    async function runSharedWithCache(cache: IgdbTokenCache, evictAccessToken?: string): Promise<IgdbToken> {
        // Keep key derivation, cache read, OAuth fetch, and cache save under one shared budget
        // so concurrent callers never race or let an older save overwrite a newer token.
        const budget = deadline(defaultTimeout)
        try {
            return await readOrAcquireCachedToken(cache, budget, evictAccessToken)
        } finally {
            budget.dispose()
        }
    }

    function startSharedWithCache(cache: IgdbTokenCache, evictAccessToken?: string): Promise<IgdbToken> {
        const operation = runSharedWithCache(cache, evictAccessToken)
        pendingCached = operation
        const clear = () => {
            if (pendingCached === operation) pendingCached = undefined
        }
        void operation.then(clear, clear)
        return operation
    }

    async function getToken(requestBudget: Deadline, staleAccessToken?: string): Promise<IgdbToken> {
        if (accessToken !== undefined) {
            return { accessToken, expiresAt: Infinity }
        }
        if (tokenCache !== undefined) {
            if (!dedupeAuth) {
                return await readOrAcquireCachedToken(tokenCache, requestBudget, staleAccessToken)
            }

            if (pendingCached) {
                const resolved = await within(pendingCached, requestBudget, 'auth')
                if (staleAccessToken === undefined || resolved.accessToken !== staleAccessToken) {
                    return resolved
                }
                // The in-flight read returned the same stale token; fall through to start or join a refresh.
            }
            const operation = pendingCached ?? startSharedWithCache(tokenCache, staleAccessToken)
            return await within(operation, requestBudget, 'auth')
        }

        if (cached && cached.expiresAt > Date.now()) {
            return cached
        }
        if (!dedupeAuth) {
            const token = await acquireWithBudget(requestBudget)
            cached = token
            return token
        }
        if (!pending) {
            const operation = acquireShared()
            pending = operation
            void operation.then(
                (token) => {
                    cached = token
                    if (pending === operation) pending = undefined
                },
                () => {
                    if (pending === operation) pending = undefined
                },
            )
        }
        return await within(pending, requestBudget, 'auth')
    }

    async function executeHttp(
        method: 'GET' | 'POST' | 'DELETE',
        path: string,
        init: HttpRequestInit,
        requestOptions: RequestOptions = {},
    ): Promise<unknown> {
        const maxRetries = requestOptions.retry === undefined ? defaultRetry : normalizeRetry(requestOptions.retry)
        const retryDelayOpt =
            requestOptions.retryDelay === undefined ? defaultRetryDelay : validateRetryDelay(requestOptions.retryDelay)
        const retryCodes =
            requestOptions.retryStatusCodes === undefined
                ? defaultRetryStatusCodes
                : normalizeRetryStatusCodes(requestOptions.retryStatusCodes)
        const budget = deadline(validateTimeout(requestOptions.timeout ?? defaultTimeout), requestOptions.signal)
        try {
            let staleAccessToken: string | undefined
            let authRetries = 0
            let transientRetries = 0
            for (;;) {
                const phase = clientSecret === undefined || transientRetries > 0 ? 'request' : 'auth'
                if (budget.signal.aborted) throw budget.error(phase)
                // oxlint-disable-next-line no-await-in-loop -- Auth and retry attempts are inherently sequential.
                const token = await getToken(budget, staleAccessToken)
                staleAccessToken = undefined
                // oxlint-disable-next-line no-await-in-loop -- Rate limiting must gate each attempt sequentially.
                const release = rateLimiter ? await rateLimiter.acquire(budget) : undefined
                try {
                    try {
                        // oxlint-disable-next-line no-await-in-loop -- Request attempt runs inside retry loop.
                        return await json(
                            `${baseURL}/${path}`,
                            {
                                method,
                                headers: {
                                    ...init.headers,
                                    'Client-ID': clientId,
                                    Authorization: `Bearer ${token.accessToken}`,
                                },
                                ...(init.body === undefined ? {} : { body: init.body }),
                            },
                            'request',
                            budget,
                            init.allowText === true,
                        )
                    } finally {
                        release?.()
                    }
                } catch (error) {
                    if (
                        clientSecret !== undefined &&
                        error instanceof IgdbError &&
                        error.code === 'HTTP_ERROR' &&
                        error.status === 401
                    ) {
                        if (tokenCache !== undefined) {
                            if (authRetries === 0) {
                                authRetries += 1
                                staleAccessToken = token.accessToken
                                continue
                            }
                            // Final 401 after retry: evict only if no shared refresh is in flight and cache still holds this token.
                            if (!dedupeAuth || !pendingCached) {
                                try {
                                    // oxlint-disable-next-line no-await-in-loop -- Evicting stale token on final 401.
                                    const cacheKey = derivedCacheKey ?? (await resolveCacheKey(budget))
                                    const rawCurrent = tokenCache.get(cacheKey)
                                    const current = isPromiseLike(rawCurrent)
                                        ? // oxlint-disable-next-line no-await-in-loop -- Async tokenCache.get on final 401.
                                          await within(Promise.resolve(rawCurrent), budget, 'auth')
                                        : rawCurrent
                                    if (
                                        (!dedupeAuth || !pendingCached) &&
                                        (!isValidToken(current) || current.accessToken === token.accessToken)
                                    ) {
                                        const deletion = tokenCache.delete(cacheKey)
                                        if (isPromiseLike(deletion)) {
                                            // oxlint-disable-next-line no-await-in-loop -- Async tokenCache.delete on final 401.
                                            await within(Promise.resolve(deletion), budget, 'auth')
                                        }
                                    }
                                } catch {
                                    // Never mask the original 401 HTTP_ERROR with a cache eviction failure.
                                }
                            }
                            throw error
                        }
                        if (cached === token) {
                            // An older in-flight request must not evict a more recently acquired token.
                            cached = undefined
                        }
                        if (authRetries === 0) {
                            authRetries += 1
                            continue
                        }
                        throw error
                    }

                    if (
                        transientRetries < maxRetries &&
                        error instanceof IgdbError &&
                        error.phase === 'request' &&
                        error.code === 'HTTP_ERROR' &&
                        error.status !== undefined &&
                        retryCodes.has(error.status)
                    ) {
                        transientRetries += 1
                        const configuredDelay =
                            typeof retryDelayOpt === 'function'
                                ? retryDelayOpt({
                                      attempt: transientRetries,
                                      status: error.status,
                                      retryAfter: error.retryAfter,
                                      error,
                                  })
                                : retryDelayOpt
                        const retryAfterMs = error.retryAfter === undefined ? 0 : Math.ceil(error.retryAfter * 1000)
                        if (
                            typeof configuredDelay !== 'number' ||
                            !Number.isFinite(configuredDelay) ||
                            configuredDelay < 0 ||
                            configuredDelay > MAX_TIMEOUT_MS ||
                            !Number.isFinite(retryAfterMs) ||
                            retryAfterMs > MAX_TIMEOUT_MS
                        ) {
                            throw error
                        }
                        const waitMs = Math.max(configuredDelay, retryAfterMs)
                        if (waitMs >= budget.remainingMs()) {
                            throw error
                        }
                        // oxlint-disable-next-line no-await-in-loop -- Backoff delay before the next retry attempt.
                        await sleepWithBudget(waitMs, budget)
                        continue
                    }
                    throw error
                }
            }
        } finally {
            budget.dispose()
        }
    }

    return {
        request(endpoint, body, requestOptions) {
            if (!/^[a-z][a-z0-9_]*(?:\/count)?$/.test(endpoint)) {
                return Promise.reject(new TypeError('Invalid IGDB endpoint.'))
            }
            if (typeof body !== 'string') {
                return Promise.reject(new TypeError('The query body must be a string.'))
            }
            return executeHttp('POST', endpoint, { headers: { 'Content-Type': 'text/plain' }, body }, requestOptions)
        },
        requestHttp(method, path, init, requestOptions) {
            if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
                return Promise.reject(new TypeError('Unsupported HTTP method.'))
            }
            if (
                typeof path !== 'string' ||
                !/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9_-]+)*\/?(?:\?[a-z0-9_=&-]+)?$/i.test(path)
            ) {
                return Promise.reject(new TypeError('Invalid IGDB API path.'))
            }
            return executeHttp(method, path, init, requestOptions)
        },
    }
}
