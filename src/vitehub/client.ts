import type { IgdbEmulatorOptions } from '../emulator.js'
import {
    createIgdbClient,
    type Endpoint,
    type EndpointFields,
    type IgdbClient,
    type IgdbEmulator,
    type IgdbQuery,
    type IgdbTokenCache,
    type OrderExpr,
    type Predicate,
    type QueryResult,
    type RequestOptions,
    type ValidateFields,
} from '../index.js'
import { TESTING_EMULATOR_KEY } from '../testing-registry.js'
import { normalizeCacheOptions, runCached, type NormalizedCacheOptions } from './cache.js'
import { resolveIgdbConfiguration, type ResolvedIgdbConfiguration } from './env.js'
import { igdbErrors, mapIgdbError } from './errors.js'
import { createKvTokenCache } from './kv-cache.js'
import type {
    IgdbCacheOptions,
    IgdbMode,
    IgdbResult,
    KvTokenCacheOptions,
    ViteHubIgdbOptions,
    ViteHubKvLike,
} from './types.js'

const EMULATOR_TRANSPORT: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/emulator-transport')

const inertPreviewClient: IgdbClient = /* @__PURE__ */ createIgdbClient({
    clientId: '0',
    accessToken: '0',
    fetch: (): never => {
        throw new Error('Inert preview client cannot execute requests.')
    },
})

interface QueryClauses<E extends Endpoint> {
    readonly fields?: readonly [string, ...string[]] | undefined
    readonly where?: Predicate<E> | undefined
    readonly orderBy?: OrderExpr<E> | undefined
    readonly search?: Parameters<IgdbQuery<E>['search']>[0] | undefined
    readonly limit?: number | undefined
    readonly offset?: number | undefined
    readonly cache?: NormalizedCacheOptions | undefined
}

type QueryExecutor<E extends Endpoint> = (
    endpoint: E,
    clauses: QueryClauses<E>,
    options?: RequestOptions,
) => Promise<IgdbResult<unknown[]>>

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIgdbEmulator(value: unknown): value is IgdbEmulator {
    return isRecord(value) && typeof Reflect.get(value, EMULATOR_TRANSPORT) === 'function'
}

function isKvLike(value: unknown): value is ViteHubKvLike {
    return (
        isRecord(value) &&
        typeof Reflect.get(value, 'get') === 'function' &&
        typeof Reflect.get(value, 'set') === 'function' &&
        typeof Reflect.get(value, 'delete') === 'function'
    )
}

function isTokenCache(value: unknown): value is IgdbTokenCache {
    return (
        isRecord(value) &&
        typeof Reflect.get(value, 'get') === 'function' &&
        typeof Reflect.get(value, 'set') === 'function' &&
        typeof Reflect.get(value, 'delete') === 'function'
    )
}

function isKvTokenCacheOptions(value: unknown): value is KvTokenCacheOptions {
    if (!isRecord(value)) return false
    return !isKvLike(value)
}

function validateTimeoutMs(value: number): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
        throw new TypeError('timeoutMs must be a positive number no greater than 2147483647.')
    }
}

function isDevOrTest(override?: boolean): boolean {
    if (typeof override === 'boolean') return override
    const meta: unknown = import.meta
    if (isRecord(meta)) {
        if (Reflect.get(meta, 'dev') === true) return true
        const metaEnv: unknown = Reflect.get(meta, 'env')
        if (isRecord(metaEnv) && Reflect.get(metaEnv, 'DEV') === true) return true
    }
    const proc: unknown = Reflect.get(globalThis, 'process')
    if (isRecord(proc)) {
        const procEnv: unknown = Reflect.get(proc, 'env')
        if (isRecord(procEnv)) {
            if (Reflect.get(procEnv, 'VITEST')) return true
            const nodeEnv: unknown = Reflect.get(procEnv, 'NODE_ENV')
            if (nodeEnv === 'test' || nodeEnv === 'development') return true
        }
    }
    return false
}

type ExecutionPlan =
    | { readonly mode: 'emulator'; readonly emulator?: IgdbEmulator | undefined }
    | {
          readonly mode: 'live'
          readonly clientId: string
          readonly auth: 'accessToken' | 'clientSecret'
          readonly credential: string
      }
    | { readonly mode: 'unconfigured'; readonly envKey: string | undefined }

const EMULATOR_PLAN: ExecutionPlan = { mode: 'emulator' }

function shouldUseEmulator(options: ViteHubIgdbOptions, config: ResolvedIgdbConfiguration): boolean {
    if (options.emulator === false) return false
    // An IgdbEmulator instance and IgdbEmulatorOptions are both records.
    if (options.emulator === true || isRecord(options.emulator)) return true
    // Turning the emulator off from env is always safe; turning it on is limited to dev/test unless allowed,
    // so a leftover IGDB_USE_EMULATOR=true cannot switch production to fixture data.
    if (config.emulatorFlag === false) return false
    const devOrTest = isDevOrTest(options.dev)
    if (config.emulatorFlag === true && (devOrTest || options.allowEmulatorInProduction === true)) return true
    const hasLiveCredentials = Boolean(config.clientId && (config.clientSecret || config.accessToken))
    return !hasLiveCredentials && devOrTest
}

function getTestingEmulator(): IgdbEmulator | undefined {
    const value: unknown = Reflect.get(globalThis, TESTING_EMULATOR_KEY)
    return isIgdbEmulator(value) ? value : undefined
}

/** Decide which source answers a request. Shared by `mode()` and query execution so both always agree. */
function resolveExecution(options: ViteHubIgdbOptions): ExecutionPlan {
    // An emulator installed by @liry24/igdb/testing overrides everything else.
    const testingEmulator = getTestingEmulator()
    if (testingEmulator !== undefined) return { mode: 'emulator', emulator: testingEmulator }

    const config = resolveIgdbConfiguration(options)
    if (shouldUseEmulator(options, config)) return EMULATOR_PLAN

    const unconfigured: ExecutionPlan = { mode: 'unconfigured', envKey: config.envKey }
    const { clientId, clientSecret, accessToken } = config
    if (clientId === undefined) return unconfigured
    if (
        accessToken !== undefined &&
        clientSecret !== undefined &&
        options.accessToken === undefined &&
        options.clientSecret === undefined
    ) {
        throw new TypeError('Provide at most one of accessToken or clientSecret.')
    }
    if (accessToken !== undefined && options.clientSecret === undefined) {
        return { mode: 'live', clientId, auth: 'accessToken', credential: accessToken }
    }
    if (clientSecret !== undefined) {
        return { mode: 'live', clientId, auth: 'clientSecret', credential: clientSecret }
    }
    return unconfigured
}

function validateUseIgdbOptions(options: ViteHubIgdbOptions): void {
    if (options.timeoutMs !== undefined) validateTimeoutMs(options.timeoutMs)
    if (options.accessToken !== undefined && options.clientSecret !== undefined) {
        throw new TypeError('Provide at most one of accessToken or clientSecret.')
    }
    if (options.tokenCache !== undefined) {
        if (!isTokenCache(options.tokenCache)) {
            throw new TypeError('tokenCache must implement get(), set(), and delete().')
        }
        if (options.accessToken !== undefined) {
            throw new TypeError('tokenCache is only supported with clientSecret.')
        }
        if (options.kv !== undefined && options.kv !== false) {
            throw new TypeError('tokenCache cannot be combined with kv.')
        }
    }
    if (
        options.kv !== undefined &&
        typeof options.kv !== 'boolean' &&
        typeof options.kv !== 'string' &&
        !isKvLike(options.kv) &&
        !isKvTokenCacheOptions(options.kv)
    ) {
        throw new TypeError('kv must be a boolean, store name, KV handle, or KvTokenCacheOptions.')
    }
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
        throw new TypeError('fetch must be a function.')
    }
    if (
        options.emulator !== undefined &&
        options.emulator !== 'auto' &&
        typeof options.emulator !== 'boolean' &&
        !isRecord(options.emulator)
    ) {
        throw new TypeError('emulator must be "auto", a boolean, an IgdbEmulator, or IgdbEmulatorOptions.')
    }
    if (options.allowEmulatorInProduction !== undefined && typeof options.allowEmulatorInProduction !== 'boolean') {
        throw new TypeError('allowEmulatorInProduction must be a boolean.')
    }
}

function applyFields<E extends Endpoint, Current extends string, Next extends string>(
    query: IgdbQuery<E, Current>,
    paths: readonly [string, ...string[]],
): IgdbQuery<E, Next> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Paths are already validated by ValidateFields at the public ViteHubIgdbQuery.fields() boundary.
    const target = query as unknown as {
        fields(...args: readonly string[]): IgdbQuery<E, Next>
    }
    return target.fields(...paths)
}

function replayQuery<E extends Endpoint>(
    client: IgdbClient,
    endpoint: E,
    clauses: QueryClauses<E>,
): IgdbQuery<E, string> {
    let query = client.query(endpoint)
    if (clauses.where !== undefined) {
        const predicate = clauses.where
        query = query.where(() => predicate)
    }
    if (clauses.orderBy !== undefined) {
        const order = clauses.orderBy
        query = query.orderBy(() => order)
    }
    if (clauses.search !== undefined) {
        query = query.search(clauses.search)
    }
    if (clauses.limit !== undefined) {
        query = query.limit(clauses.limit)
    }
    if (clauses.offset !== undefined) {
        query = query.offset(clauses.offset)
    }
    if (clauses.fields !== undefined) {
        return applyFields<E, 'id', string>(query, clauses.fields)
    }
    return applyFields<E, 'id', string>(query, ['id'])
}

/** Resolve with `IGDB_ABORTED` when `signal` aborts, without cancelling the shared `result`. */
function detachOnAbort(
    result: Promise<IgdbResult<unknown[]>>,
    signal: AbortSignal | undefined,
): Promise<IgdbResult<unknown[]>> {
    if (signal === undefined) return result
    return new Promise<IgdbResult<unknown[]>>((resolve, reject) => {
        const onAbort = (): void => resolve([igdbErrors.IGDB_ABORTED({ phase: 'request' }), undefined])
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
        void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
}

/**
 * Execute a live query through `vite-hub/cache`. The shared run never receives the caller's signal,
 * so one caller aborting does not cancel the request other callers (and the cache) are waiting on.
 */
function executeCached<E extends Endpoint>(
    cache: NormalizedCacheOptions,
    endpoint: E,
    query: IgdbQuery<E, string>,
    requestOptions: RequestOptions | undefined,
): Promise<IgdbResult<unknown[]>> {
    const sharedOptions: RequestOptions | undefined =
        requestOptions?.timeoutMs === undefined ? undefined : { timeoutMs: requestOptions.timeoutMs }
    const shared = runCached(cache, endpoint, query.build(), async () => {
        try {
            return await query.execute(sharedOptions)
        } catch (error) {
            // Throwing the Result error lets vite-hub/cache serve stored rows with staleIfError.
            throw mapIgdbError(error)
        }
    }).then(
        (rows): IgdbResult<unknown[]> => [undefined, rows],
        (error: unknown): IgdbResult<unknown[]> => {
            if (igdbErrors.is(error)) return [error, undefined]
            throw error
        },
    )
    return detachOnAbort(shared, requestOptions?.signal)
}

/** A ViteHub-native, reusable, immutable IGDB query returning `[error, data]` tuples. */
export class ViteHubIgdbQuery<E extends Endpoint, Selection extends string = 'id'> implements PromiseLike<
    IgdbResult<QueryResult<E, Selection>[]>
> {
    readonly #endpoint: E
    readonly #preview: IgdbQuery<E, Selection>
    readonly #clauses: QueryClauses<E>
    readonly #run: QueryExecutor<E>

    /** @internal Construct queries with `useIgdb().query()`. */
    constructor(endpoint: E, preview: IgdbQuery<E, Selection>, clauses: QueryClauses<E>, run: QueryExecutor<E>) {
        this.#endpoint = endpoint
        this.#preview = preview
        this.#clauses = clauses
        this.#run = run
    }

    /** Replace the selected fields. Dotted paths expand related records. */
    fields<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateFields<E, P>
    ): ViteHubIgdbQuery<E, P[number]> {
        const nextPreview = applyFields<E, Selection, P[number]>(this.#preview, paths)
        return new ViteHubIgdbQuery<E, P[number]>(
            this.#endpoint,
            nextPreview,
            { ...this.#clauses, fields: paths },
            this.#run,
        )
    }

    /** Replace the filter. Returning `undefined` removes the existing filter. */
    where(callback: (fields: EndpointFields<E>) => Predicate<E> | undefined): ViteHubIgdbQuery<E, Selection> {
        let evaluated: Predicate<E> | undefined
        const nextPreview = this.#preview.where((fields) => {
            evaluated = callback(fields)
            return evaluated
        })
        return this.#with(nextPreview, { where: evaluated })
    }

    /** Replace the sort with one field expression. */
    orderBy(callback: (fields: EndpointFields<E>) => OrderExpr<E>): ViteHubIgdbQuery<E, Selection> {
        let evaluated: OrderExpr<E> | undefined
        const nextPreview = this.#preview.orderBy((fields) => {
            evaluated = callback(fields)
            return evaluated
        })
        return this.#with(nextPreview, { orderBy: evaluated })
    }

    /** Search by name on an endpoint that supports IGDB search. */
    search(text: Parameters<IgdbQuery<E, Selection>['search']>[0]): ViteHubIgdbQuery<E, Selection> {
        const nextPreview = this.#preview.search(text)
        return this.#with(nextPreview, { search: text })
    }

    /** Set the page size, from 1 to 500. */
    limit(count: number): ViteHubIgdbQuery<E, Selection> {
        const nextPreview = this.#preview.limit(count)
        return this.#with(nextPreview, { limit: count })
    }

    /** Set the zero-based page offset. */
    offset(count: number): ViteHubIgdbQuery<E, Selection> {
        const nextPreview = this.#preview.offset(count)
        return this.#with(nextPreview, { offset: count })
    }

    /**
     * Cache live results with `defineCachedFunction()` from `vite-hub/cache`, keyed by endpoint and the `.build()` body.
     * Emulator and unconfigured executions bypass the cache. Pass `false` to remove caching from a derived query.
     * `vite-hub/cache` needs a Nitro server and is imported on the first cached live execution.
     */
    cache(options: IgdbCacheOptions | false): ViteHubIgdbQuery<E, Selection> {
        return this.#with(this.#preview, { cache: options === false ? undefined : normalizeCacheOptions(options) })
    }

    /** Serialize the APICalypse query synchronously without fetching or acquiring a token. */
    build(): string {
        return this.#preview.build()
    }

    /** Execute the query and return a ViteHub `[error, data]` Result tuple. */
    async execute(options?: RequestOptions): Promise<IgdbResult<QueryResult<E, Selection>[]>> {
        if (options?.timeoutMs !== undefined) validateTimeoutMs(options.timeoutMs)
        const result = await this.#run(this.#endpoint, this.#clauses, options)
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Projection matches Selection on success.
        return result as IgdbResult<QueryResult<E, Selection>[]>
    }

    /** Execute for `await` and Promise-compatible consumption, returning `[error, data]`. */
    // oxlint-disable-next-line unicorn/no-thenable -- Queries intentionally implement PromiseLike for direct await.
    then<TResult1 = IgdbResult<QueryResult<E, Selection>[]>, TResult2 = never>(
        onFulfilled?: ((value: IgdbResult<QueryResult<E, Selection>[]>) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.execute().then(onFulfilled, onRejected)
    }

    #with(preview: IgdbQuery<E, Selection>, update: Partial<QueryClauses<E>>): ViteHubIgdbQuery<E, Selection> {
        return new ViteHubIgdbQuery<E, Selection>(this.#endpoint, preview, { ...this.#clauses, ...update }, this.#run)
    }
}

/** ViteHub-native IGDB client returning `[error, data]` Result tuples. */
export interface ViteHubIgdbClient {
    /** Choose an IGDB v4 endpoint. This does not perform any network I/O. */
    query<E extends Endpoint>(endpoint: E): ViteHubIgdbQuery<E>
    /**
     * Report which source would answer a query executed now, using the same resolution as query execution:
     * - `'live'`: the IGDB API with the resolved Twitch credentials
     * - `'emulator'`: `@liry24/igdb/emulator`
     * - `'unconfigured'`: queries return `IGDB_CONFIG_MISSING`
     *
     * Synchronous and free of network I/O. It reads `useServerEnv()`, so call it where a query would run
     * (for example inside a request handler). Throws `TypeError` for the same misconfigurations as execution.
     */
    mode(): IgdbMode
}

/**
 * Create a ViteHub-native IGDB client.
 * Synchronous and stateless across requests (`workerd`-safe): resolves `useServerEnv()`,
 * `SecretEnv.unseal()`, `vite-hub/kv` token caching, and dev/test emulator fallback at execution time.
 */
export function useIgdb(options: ViteHubIgdbOptions = {}): ViteHubIgdbClient {
    validateUseIgdbOptions(options)

    let cachedEmulator: IgdbEmulator | undefined = isIgdbEmulator(options.emulator) ? options.emulator : undefined
    let resolvedKvCache: IgdbTokenCache | undefined = options.tokenCache

    function getTokenCache(): IgdbTokenCache | undefined {
        if (resolvedKvCache) return resolvedKvCache
        if (options.kv === false) return undefined
        if (options.kv === undefined || options.kv === true) {
            resolvedKvCache = createKvTokenCache()
        } else if (typeof options.kv === 'string' || isKvLike(options.kv)) {
            resolvedKvCache = createKvTokenCache({ kv: options.kv })
        } else {
            resolvedKvCache = createKvTokenCache(options.kv)
        }
        return resolvedKvCache
    }

    async function getOrCreateEmulator(): Promise<IgdbEmulator> {
        if (cachedEmulator) return cachedEmulator
        const { createIgdbEmulator } = await import('../emulator.js')
        const emulatorOptions: IgdbEmulatorOptions | undefined =
            isRecord(options.emulator) && !isIgdbEmulator(options.emulator) ? options.emulator : undefined
        cachedEmulator = createIgdbEmulator(emulatorOptions)
        return cachedEmulator
    }

    async function executeQuery<E extends Endpoint>(
        endpoint: E,
        clauses: QueryClauses<E>,
        requestOptions?: RequestOptions,
    ): Promise<IgdbResult<unknown[]>> {
        if (requestOptions?.signal?.aborted) {
            return [igdbErrors.IGDB_ABORTED({ phase: 'request' }), undefined]
        }

        const plan = resolveExecution(options)
        if (plan.mode === 'unconfigured') {
            return [igdbErrors.IGDB_CONFIG_MISSING(plan.envKey === undefined ? {} : { envKey: plan.envKey }), undefined]
        }

        let client: IgdbClient
        if (plan.mode === 'emulator') {
            const emulator = plan.emulator ?? (await getOrCreateEmulator())
            client = createIgdbClient({
                emulator,
                ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            })
        } else if (plan.auth === 'accessToken') {
            client = createIgdbClient({
                clientId: plan.clientId,
                accessToken: plan.credential,
                ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
                ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            })
        } else {
            const tokenCache = getTokenCache()
            client = createIgdbClient({
                clientId: plan.clientId,
                clientSecret: plan.credential,
                ...(tokenCache === undefined ? {} : { tokenCache }),
                ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
                ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            })
        }

        const query = replayQuery(client, endpoint, clauses)
        if (plan.mode === 'live' && clauses.cache !== undefined) {
            return executeCached(clauses.cache, endpoint, query, requestOptions)
        }
        try {
            const rows = await query.execute(requestOptions)
            return [undefined, rows]
        } catch (error) {
            return [mapIgdbError(error), undefined]
        }
    }

    return {
        query<E extends Endpoint>(endpoint: E): ViteHubIgdbQuery<E> {
            const preview = inertPreviewClient.query(endpoint)
            return new ViteHubIgdbQuery<E>(endpoint, preview, {}, executeQuery)
        },
        mode(): IgdbMode {
            return resolveExecution(options).mode
        },
    }
}
