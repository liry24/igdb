import type { EmulatorExecutor, IgdbEmulator, QueryPlan } from './emulator-bridge.js'
import { IgdbError, invalidResponse, typeError, type IgdbErrorPhase } from './errors.js'

const EMULATOR_TRANSPORT: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/emulator-transport')
const RATE_LIMITER_ACQUIRE: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/rate-limiter')
declare const rateLimiterBrand: unique symbol

/** Opaque client-side rate limiter created by `createRateLimiter()`. */
export interface IgdbRateLimiter {
    readonly [rateLimiterBrand]: true
}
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
const DEFAULT_RETRY_STATUS_CODE_SET: ReadonlySet<number> = /* @__PURE__ */ new Set(DEFAULT_RETRY_STATUS_CODES)
const EMULATOR_FORBIDDEN_OPTIONS = [
    'clientId',
    'accessToken',
    'clientSecret',
    'tokenCache',
    'dedupeAuth',
    'baseURL',
    'retry',
    'retryDelay',
    'retryStatusCodes',
    'rateLimit',
    'fetch',
] as const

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

interface IgdbHttpTransportOptions {
    /** Base URL for IGDB v4 requests (for example a CORS proxy). Default: `'https://api.igdb.com/v4'`. */
    baseURL?: string | undefined
    /** Maximum retry attempts for transient failures. Default: `false`. */
    retry?: number | false | undefined
    /** Delay between retries in milliseconds, or a function computing it. Default: `0`. */
    retryDelay?: number | ((context: IgdbRetryContext) => number) | undefined
    /** HTTP status codes eligible for retry. Default: `[408, 409, 425, 429, 500, 502, 503, 504]`. */
    retryStatusCodes?: readonly number[] | undefined
    /** Opt-in client-side rate limiter created via `createRateLimiter()`. Default: `false`. */
    rateLimit?: IgdbRateLimiter | false | undefined
    fetch?: typeof globalThis.fetch | undefined
    emulator?: never
}

export type IgdbClientOptions = {
    /** Total request timeout in milliseconds, including authentication and retries. Default: `10_000`. */
    timeout?: number | undefined
} & (
    | (IgdbHttpTransportOptions & {
          clientId: string
          accessToken: string
          clientSecret?: never
          tokenCache?: never
          dedupeAuth?: never
      })
    | (IgdbHttpTransportOptions & {
          clientId: string
          clientSecret: string
          accessToken?: never
          tokenCache?: IgdbTokenCache | undefined
          /** Share in-flight authentication within this client. On Workers, opt in only for a request-scoped client. */
          dedupeAuth?: boolean | undefined
      })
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
    signal?: AbortSignal | undefined
    /** Per-request timeout in milliseconds. */
    timeout?: number | undefined
    /** Per-request retry count override. */
    retry?: number | false | undefined
    /** Per-request retry delay override in milliseconds. */
    retryDelay?: number | ((context: IgdbRetryContext) => number) | undefined
    /** Per-request retry status code list override. */
    retryStatusCodes?: readonly number[] | undefined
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
    expire(): void
    dispose(): void
}

const MAX_TIMEOUT_MS = 2_147_483_647

function isSafeInt(value: unknown): value is number {
    return Number.isSafeInteger(value)
}

function isFiniteNumber(value: unknown): value is number {
    return Number.isFinite(value)
}

function isTokenString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value)
}

function field(value: unknown, key: PropertyKey): unknown {
    return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}

function monotonicNow(): number {
    return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()
}

/** Create a lightweight synchronous in-memory token cache safe to share across requests in workerd. */
/* @__NO_SIDE_EFFECTS__ */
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
            entries.delete(key)
            for (const oldest of entries.keys()) {
                if (entries.size < MAX_MEMORY_CACHE_ENTRIES) break
                entries.delete(oldest)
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

function awaitCacheOp<T>(value: T | PromiseLike<T>, budget: Deadline): T | Promise<T> {
    return isPromiseLike(value) ? within(Promise.resolve(value), budget, 'auth') : value
}

function validateTimeout(value: number): number {
    if (!isFiniteNumber(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
        typeError('timeout must be a positive number no greater than 2147483647.')
    }
    return value
}

const LOOPBACK_HOSTS: ReadonlySet<string> = /* @__PURE__ */ new Set(['localhost', '127.0.0.1', '[::1]'])
const CREDENTIAL_PATTERN = /^[\x21-\x7e]+$/

function assertCredentialString(value: unknown, label: string): asserts value is string {
    if (typeof value !== 'string' || !CREDENTIAL_PATTERN.test(value)) {
        typeError(`${label} must be a non-empty printable ASCII string without whitespace or control characters.`)
    }
}

function validateURL(
    value: string | undefined,
    fallback: string,
    label: 'baseURL' | 'tokenURL',
    stripTrailingSlash: boolean,
): string {
    if (value === undefined) return fallback
    if (typeof value !== 'string') {
        typeError(`${label} must be a non-empty HTTPS URL string.`)
    }
    if (value.includes('?') || value.includes('#')) {
        typeError(`${label} must not include query parameters or a hash fragment.`)
    }
    const parsed = new URL(value)
    if (parsed.username || parsed.password) {
        typeError(`${label} must not include embedded credentials.`)
    }
    const isHttpLoopback = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    if (parsed.protocol !== 'https:' && !isHttpLoopback) {
        typeError(`${label} must use https: (http: is only allowed for loopback hosts).`)
    }
    const normalized = `${parsed.origin}${parsed.pathname}`
    return stripTrailingSlash ? normalized.replace(/\/+$/, '') : normalized
}

function validateBaseURL(value: string | undefined): string {
    return validateURL(value, DEFAULT_BASE_URL, 'baseURL', true)
}

function normalizeRetry(value: number | false | undefined): number {
    const count = value === undefined || value === false ? 0 : value
    if (!isSafeInt(count) || count < 0) {
        typeError('retry must be false or a non-negative safe integer.')
    }
    return count
}

function validateRetryDelay(
    value: number | ((context: IgdbRetryContext) => number) | undefined,
): number | ((context: IgdbRetryContext) => number) {
    const delay = value ?? 0
    if (typeof delay === 'function') return delay
    if (!isFiniteNumber(delay) || delay < 0 || delay > MAX_TIMEOUT_MS) {
        typeError('retryDelay must be a non-negative finite number or function.')
    }
    return delay
}

function normalizeRetryStatusCodes(codes: readonly number[] | undefined): ReadonlySet<number> {
    if (codes === undefined) return DEFAULT_RETRY_STATUS_CODE_SET
    if (!Array.isArray(codes) || codes.some((code) => !isSafeInt(code) || code < 100 || code > 599)) {
        typeError('retryStatusCodes must be an array of HTTP status codes (100-599).')
    }
    return new Set(codes)
}

function sleepWithBudget(ms: number, budget: Deadline): Promise<number> {
    let timer: ReturnType<typeof setTimeout> | undefined
    return new Promise<number>((resolve, reject) => {
        timer = setTimeout(() => resolve(monotonicNow()), Math.min(ms, MAX_TIMEOUT_MS))
        budget.signal.addEventListener('abort', () => reject(budget.error('request')))
    }).finally(() => clearTimeout(timer))
}

type RateLimiterAcquire = (budget: Deadline) => Promise<() => void>

/**
 * Create an opt-in client-side rate limiter matching IGDB's API limits
 * (default: 4 requests/second and 8 concurrent in-flight requests).
 *
 * Pass the returned instance to `createIgdbClient({ ..., rateLimit: createRateLimiter() })`
 * or `useIgdbQuery('games', { rateLimit: createRateLimiter() })`.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createRateLimiter(options?: IgdbRateLimitOptions): IgdbRateLimiter {
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
        typeError('createRateLimiter() options must be an object.')
    }
    const maxPerSecond = options?.maxPerSecond ?? 4
    const maxConcurrent = options?.maxConcurrent ?? 8
    if (!isSafeInt(maxPerSecond) || maxPerSecond < 1) {
        typeError('rateLimit.maxPerSecond must be a positive safe integer.')
    }
    if (!isSafeInt(maxConcurrent) || maxConcurrent < 1) {
        typeError('rateLimit.maxConcurrent must be a positive safe integer.')
    }

    const windowMs = 1000
    let timestamps: number[] = []
    let active = 0
    const waiters: (() => void)[] = []

    const release = (): void => {
        const next = waiters.shift()
        if (next) next()
        else active -= 1
    }

    const acquire: RateLimiterAcquire = async (budget: Deadline): Promise<() => void> => {
        if (active < maxConcurrent) {
            active += 1
        } else {
            await new Promise<void>((resolve, reject) => {
                const onWake = (): void => resolve()
                waiters.push(onWake)
                budget.signal.addEventListener('abort', () => {
                    const idx = waiters.indexOf(onWake)
                    if (idx !== -1) {
                        waiters.splice(idx, 1)
                        reject(budget.error('request'))
                    }
                })
            })
        }
        try {
            let now = monotonicNow()
            for (;;) {
                if (budget.remainingMs() === 0) budget.expire()
                if (budget.signal.aborted) throw budget.error('request')
                timestamps = timestamps.filter((t) => now - t < windowMs)
                if (timestamps.length < maxPerSecond) break
                const waitMs = Math.max(1, Math.ceil(windowMs - (now - timestamps[0]!)))
                now = await sleepWithBudget(waitMs, budget)
            }
            timestamps.push(now)
            return release
        } catch (error) {
            release()
            throw error
        }
    }

    const limiter = {}
    Object.defineProperty(limiter, RATE_LIMITER_ACQUIRE, { value: acquire })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Opaque brand backed by a non-enumerable symbol.
    return Object.freeze(limiter) as IgdbRateLimiter
}

function resolveRateLimiter(option: IgdbRateLimiter | false | undefined): RateLimiterAcquire | undefined {
    if (option === undefined || option === false) return undefined
    const acquire = field(option, RATE_LIMITER_ACQUIRE)
    if (typeof acquire !== 'function') {
        typeError('rateLimit must be false or created with createRateLimiter().')
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only createRateLimiter() attaches this symbol-keyed acquire function.
    return acquire as RateLimiterAcquire
}

function isTokenCache(value: unknown): value is IgdbTokenCache {
    return (
        typeof field(value, 'get') === 'function' &&
        typeof field(value, 'set') === 'function' &&
        typeof field(value, 'delete') === 'function'
    )
}

function isValidToken(value: unknown): value is IgdbToken {
    const accessToken = field(value, 'accessToken')
    const expiresAt = field(value, 'expiresAt')
    return isTokenString(accessToken) && isFiniteNumber(expiresAt) && expiresAt > Date.now()
}

function resolveEmulatorExecutor(value: unknown): EmulatorExecutor {
    const executor = field(value, EMULATOR_TRANSPORT)
    if (typeof executor !== 'function') typeError('emulator must be created with createIgdbEmulator().')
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
    const expire = (): void => {
        timedOut = true
        controller.abort()
    }
    if (external?.aborted) abort()
    else external?.addEventListener('abort', abort)
    const timer = setTimeout(expire, timeoutMs)
    return {
        signal: controller.signal,
        error: (phase) => new IgdbError(timedOut ? 'TIMEOUT' : 'ABORTED', phase),
        remainingMs: () => Math.max(0, expiresAt - monotonicNow()),
        expire,
        dispose() {
            clearTimeout(timer)
            external?.removeEventListener('abort', abort)
        },
    }
}

/** Also bounds custom fetch implementations that do not honor AbortSignal. */
function within<T>(promise: Promise<T>, budget: Deadline, phase: IgdbErrorPhase): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(budget.error(phase))
        budget.signal.addEventListener('abort', abort)
        if (budget.signal.aborted) abort()
        promise.then(resolve, reject)
    })
}

function retryAfter(response: Response): number | undefined {
    const value = response.headers.get('retry-after')?.trim() ?? ''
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
            invalidResponse(phase)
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
        throw invalidResponse(phase)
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
    const accessToken = field(data, 'access_token')
    const expiresIn = field(data, 'expires_in')
    if (!isTokenString(accessToken) || typeof expiresIn !== 'number') {
        invalidResponse('auth')
    }
    const now = Date.now()
    const lifetime = expiresIn * 1000
    const expiresAt = now + lifetime - Math.min(60_000, lifetime / 10)
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        invalidResponse('auth')
    }
    return {
        accessToken,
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
    if (typeof options !== 'object') {
        typeError('getIgdbAccessToken() requires an options object.')
    }
    const { clientId, clientSecret } = options
    assertCredentialString(clientId, 'clientId')
    assertCredentialString(clientSecret, 'clientSecret')
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
        typeError('fetch must be a function.')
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
    if (typeof options !== 'object') {
        typeError('createIgdbClient() requires an options object.')
    }
    const defaultTimeout = validateTimeout(options.timeout ?? 10_000)

    if ('emulator' in options && options.emulator !== undefined) {
        if (EMULATOR_FORBIDDEN_OPTIONS.some((key) => Reflect.get(options, key) !== undefined)) {
            typeError('emulator cannot be combined with authentication, transport, or fetch options.')
        }
        const executor = resolveEmulatorExecutor(options.emulator)
        return {
            async request(_endpoint, body, requestOptions, plan) {
                const budget = deadline(
                    validateTimeout(requestOptions?.timeout ?? defaultTimeout),
                    requestOptions?.signal,
                )
                try {
                    if (budget.signal.aborted) throw budget.error('request')
                    return await within(executor(plan!, body, requestOptions, budget.signal), budget, 'request')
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
        typeError('Provide exactly one of accessToken or clientSecret.')
    }
    const credential = accessToken ?? clientSecret
    assertCredentialString(credential, 'The authentication credential')
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
        typeError('fetch must be a function.')
    }
    const rawTokenCache: unknown = Reflect.get(options, 'tokenCache')
    const rawDedupeAuth: unknown = Reflect.get(options, 'dedupeAuth')
    if (accessToken !== undefined && (rawTokenCache !== undefined || rawDedupeAuth !== undefined)) {
        typeError('tokenCache and dedupeAuth are only supported with clientSecret.')
    }
    if (rawTokenCache !== undefined && !isTokenCache(rawTokenCache)) {
        typeError('tokenCache must implement get(), set(), and delete().')
    }
    if (rawDedupeAuth !== undefined && typeof rawDedupeAuth !== 'boolean') {
        typeError('dedupeAuth must be a boolean.')
    }
    const baseURL = validateBaseURL(options.baseURL)
    const defaultRetry = normalizeRetry(options.retry)
    const defaultRetryDelay = validateRetryDelay(options.retryDelay)
    const defaultRetryStatusCodes = normalizeRetryStatusCodes(options.retryStatusCodes)
    const acquireRateLimit = resolveRateLimiter(options.rateLimit)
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
    let cacheKey: Promise<string> | undefined

    function json(
        url: string,
        init: RequestInit,
        phase: IgdbErrorPhase,
        budget: Deadline,
        allowText: boolean,
    ): Promise<unknown> {
        return fetchJsonWithBudget(configuredFetch ?? globalThis.fetch, url, init, phase, budget, allowText)
    }

    function resolveCacheKey(budget: Deadline): Promise<string> {
        cacheKey ??= deriveTokenCacheKey(clientId, clientSecret!).catch((error: unknown) => {
            cacheKey = undefined
            throw error
        })
        return within(cacheKey, budget, 'auth')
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
        const key = await resolveCacheKey(budget)
        // Keep synchronous cache reads and evictions in the same turn to avoid races.
        const existing = await awaitCacheOp(cache.get(key), budget)
        if (isValidToken(existing) && existing.accessToken !== staleAccessToken) {
            return existing
        }
        if (staleAccessToken !== undefined) {
            await awaitCacheOp(cache.delete(key), budget)
        }
        const token = await acquireWithBudget(budget)
        await awaitCacheOp(cache.set(key, token), budget)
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
        pendingCached = runSharedWithCache(cache, evictAccessToken).finally(() => {
            pendingCached = undefined
        })
        return pendingCached
    }

    async function getToken(
        requestBudget: Deadline,
        staleAccessToken?: string,
    ): Promise<{ readonly accessToken: string }> {
        if (accessToken !== undefined) {
            return { accessToken }
        }
        if (tokenCache !== undefined) {
            if (!dedupeAuth) {
                return await readOrAcquireCachedToken(tokenCache, requestBudget, staleAccessToken)
            }

            if (pendingCached) {
                const resolved = await within(pendingCached, requestBudget, 'auth')
                if (resolved.accessToken !== staleAccessToken) {
                    return resolved
                }
                // The in-flight read returned the same stale token; fall through to start or join a refresh.
            }
            return await within(
                pendingCached ?? startSharedWithCache(tokenCache, staleAccessToken),
                requestBudget,
                'auth',
            )
        }

        if (cached && cached.expiresAt > Date.now()) {
            return cached
        }
        if (!dedupeAuth) {
            const token = await acquireWithBudget(requestBudget)
            cached = token
            return token
        }
        pending ??= acquireShared().then(
            (token) => {
                cached = token
                pending = undefined
                return token
            },
            (error: unknown) => {
                pending = undefined
                throw error
            },
        )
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
                const token = await getToken(budget, staleAccessToken)
                staleAccessToken = undefined
                const release = acquireRateLimit ? await acquireRateLimit(budget) : undefined
                try {
                    try {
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
                            if (!pendingCached) {
                                try {
                                    const key = await resolveCacheKey(budget)
                                    const current = await awaitCacheOp(tokenCache.get(key), budget)
                                    if (!isValidToken(current) || current.accessToken === token.accessToken) {
                                        await awaitCacheOp(tokenCache.delete(key), budget)
                                    }
                                } catch {
                                    if (budget.signal.aborted) throw budget.error('auth')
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
                        if (!isFiniteNumber(configuredDelay) || configuredDelay < 0) {
                            throw error
                        }
                        const waitMs = Math.max(configuredDelay, retryAfterMs)
                        if (waitMs >= budget.remainingMs()) {
                            throw error
                        }
                        if (waitMs > 0) await sleepWithBudget(waitMs, budget)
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
