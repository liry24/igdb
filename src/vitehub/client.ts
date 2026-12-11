import type { IgdbEmulatorOptions } from '../emulator.js'
import {
    createIgdbClient,
    type Endpoint,
    type EndpointFields,
    type IgdbClient,
    type IgdbEmulator,
    type IgdbMultiQuery,
    type IgdbQuery,
    type IgdbSubQuery,
    type IgdbTokenCache,
    type MultiQueryEntry,
    type MultiQueryResult,
    type OrderExpr,
    type PaginateOptions,
    type Predicate,
    type QueryResult,
    type RequestOptions,
    type ValidateExcludeFields,
    type ValidateFields,
} from '../index.js'
import { getTestingEmulator, isIgdbEmulator } from '../testing-registry.js'
import { normalizeCacheOptions, runCached, type NormalizedCacheOptions } from './cache.js'
import { resolveIgdbConfiguration } from './env.js'
import { igdbErrors, mapIgdbError } from './errors.js'
import { createKvTokenCache } from './kv-cache.js'
import { isKvLike, isRecord, isTokenCache, setBounded } from './shared.js'
import type { IgdbCacheOptions, IgdbMode, IgdbResult, ViteHubIgdbOptions } from './types.js'

const QUERY_REPLAY: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/query-replay')
const MULTIQUERY_REPLAY: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/multiquery-replay')

// Builds queries and multiqueries only: each one runs by replay on the client that answers it.
const previewClient: IgdbClient = /* @__PURE__ */ createIgdbClient({ clientId: '0', accessToken: '0' })

const viteHubQueryPreviews: WeakMap<object, object> = /* @__PURE__ */ new WeakMap()

/** Builder passed to `useIgdbMultiquery(callback)` supporting both core `IgdbQuery` and `ViteHubIgdbQuery` in `q.from()`. */
export interface ViteHubMultiqueryBuilder {
    <E extends Endpoint>(endpoint: E): IgdbSubQuery<E>
    from<E extends Endpoint, Selection extends string, Excluded extends string>(
        query: IgdbQuery<E, Selection, Excluded> | ViteHubIgdbQuery<E, Selection, Excluded>,
    ): IgdbSubQuery<E, Selection, Excluded>
}

function typeError(message: string): never {
    throw new TypeError(message)
}

function validateTimeout(value: number): void {
    if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
        typeError('timeout must be a positive number no greater than 2147483647.')
    }
}

type LiveExecutionPlan = { readonly mode: 'live'; readonly clientId: string } & (
    | { readonly accessToken: string; readonly clientSecret?: undefined }
    | { readonly clientSecret: string; readonly accessToken?: undefined }
)

type ExecutionPlan =
    | {
          readonly mode: 'emulator'
          // An emulator to answer with, else options to make one with (none for the built-in fixtures).
          readonly emulator?: IgdbEmulator | undefined
          readonly options?: IgdbEmulatorOptions | undefined
      }
    | LiveExecutionPlan
    | { readonly mode: 'unconfigured'; readonly envKey: string | undefined }

const EMULATOR_PLAN: ExecutionPlan = { mode: 'emulator' }

/** Decide which source answers a request. Shared by `useIgdbMode()` and query execution so both always agree. */
function resolveExecution(options: ViteHubIgdbOptions): ExecutionPlan {
    // An emulator installed by @liry24/igdb/testing overrides everything else.
    const testingEmulator = getTestingEmulator()
    if (testingEmulator !== undefined) return { mode: 'emulator', emulator: testingEmulator }

    const { emulator } = options
    if (emulator === true) return EMULATOR_PLAN
    // An IgdbEmulator instance and IgdbEmulatorOptions are both records.
    if (isRecord(emulator)) {
        return isIgdbEmulator(emulator) ? { mode: 'emulator', emulator } : { mode: 'emulator', options: emulator }
    }

    const config = resolveIgdbConfiguration(options)
    // Only present when declared with igdbEnv({ emulator: true }) or supplied through the env option.
    if (emulator !== false && config.emulatorFlag === true) return EMULATOR_PLAN

    const { clientId, clientSecret, accessToken } = config
    if (clientId !== undefined) {
        if (
            accessToken !== undefined &&
            clientSecret !== undefined &&
            options.accessToken === undefined &&
            options.clientSecret === undefined
        ) {
            typeError('Provide at most one of accessToken or clientSecret.')
        }
        if (accessToken !== undefined && options.clientSecret === undefined) {
            return { mode: 'live', clientId, accessToken }
        }
        if (clientSecret !== undefined) {
            return { mode: 'live', clientId, clientSecret }
        }
    }

    // The library never guesses the environment; falling back is an explicit choice of the caller.
    if (emulator === 'fallback' && config.emulatorFlag === undefined) return EMULATOR_PLAN
    return { mode: 'unconfigured', envKey: config.envKey }
}

function validateViteHubOptions(options: ViteHubIgdbOptions): void {
    if (options.timeout !== undefined) validateTimeout(options.timeout)
    if (options.accessToken !== undefined && options.clientSecret !== undefined) {
        typeError('Provide at most one of accessToken or clientSecret.')
    }
    if (options.tokenCache !== undefined) {
        if (!isTokenCache(options.tokenCache)) {
            typeError('tokenCache must implement get(), set(), and delete().')
        }
        if (options.accessToken !== undefined) {
            typeError('tokenCache is only supported with clientSecret.')
        }
        if (options.kv !== undefined && options.kv !== false) {
            typeError('tokenCache cannot be combined with kv.')
        }
    }
    if (
        options.kv !== undefined &&
        typeof options.kv !== 'boolean' &&
        typeof options.kv !== 'string' &&
        !isRecord(options.kv)
    ) {
        typeError('kv must be a boolean, store name, KV handle, or KvTokenCacheOptions.')
    }
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
        typeError('fetch must be a function.')
    }
    if (
        options.emulator !== undefined &&
        options.emulator !== 'fallback' &&
        typeof options.emulator !== 'boolean' &&
        !isRecord(options.emulator)
    ) {
        typeError(
            'emulator must be a boolean, "fallback", an IgdbEmulator, or IgdbEmulatorOptions (omit it for the default; "auto" was removed).',
        )
    }
    // Removed option: fail loudly instead of silently ignoring it.
    if (Reflect.get(options, 'dev') !== undefined) {
        typeError(
            'dev option was removed. Pass emulator: "fallback" where missing credentials should use the emulator.',
        )
    }
    // createIgdbClient() checks the transport options; the client itself is never used.
    const { baseURL, retry, retryDelay, retryStatusCodes, rateLimit } = options
    if (
        baseURL !== undefined ||
        retry !== undefined ||
        retryDelay !== undefined ||
        retryStatusCodes !== undefined ||
        rateLimit !== undefined
    ) {
        createIgdbClient({ clientId: '0', accessToken: '0', baseURL, retry, retryDelay, retryStatusCodes, rateLimit })
    }
}

/** Resolve with `IGDB_ABORTED` when `signal` aborts, without cancelling the shared `result`. */
function detachOnAbort<T>(result: Promise<IgdbResult<T>>, signal: AbortSignal | undefined): Promise<IgdbResult<T>> {
    if (signal === undefined) return result
    if (signal.aborted) {
        void result.catch(() => {})
        return Promise.resolve([igdbErrors.IGDB_ABORTED({ phase: 'request' }), undefined])
    }
    return new Promise<IgdbResult<T>>((resolve, reject) => {
        const onAbort = (): void => resolve([igdbErrors.IGDB_ABORTED({ phase: 'request' }), undefined])
        signal.addEventListener('abort', onAbort, { once: true })
        void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
}

function stripSignal(options: RequestOptions | undefined): RequestOptions | undefined {
    if (options?.signal === undefined) return options
    const { signal: _ignored, ...rest } = options
    return rest
}

function executeCached<T>(
    cache: NormalizedCacheOptions,
    endpoint: Endpoint | 'multiquery',
    mode: 'query' | 'count' | 'multiquery',
    queryText: string,
    runLive: (sharedOptions: RequestOptions | undefined) => Promise<T>,
    requestOptions: RequestOptions | undefined,
    keyPrefix?: string,
): Promise<IgdbResult<T>> {
    const sharedOptions = stripSignal(requestOptions)
    const shared = runCached(
        cache,
        endpoint,
        mode,
        queryText,
        async () => {
            try {
                return await runLive(sharedOptions)
            } catch (error) {
                // Throwing the Result error lets vite-hub/cache serve stored rows with staleIfError.
                throw mapIgdbError(error)
            }
        },
        keyPrefix,
    ).then(
        (value): IgdbResult<T> => [undefined, value],
        (error: unknown): IgdbResult<T> => {
            if (igdbErrors.is(error)) return [error, undefined]
            throw error
        },
    )
    return detachOnAbort(shared, requestOptions?.signal)
}

interface ExecutionRuntime {
    runOperation<T>(
        cache: NormalizedCacheOptions | undefined,
        endpoint: Endpoint | 'multiquery',
        mode: 'query' | 'count' | 'multiquery',
        queryText: string,
        keyPrefix: string,
        invoke: (client: IgdbClient, opts: RequestOptions | undefined) => Promise<T>,
        requestOptions?: RequestOptions,
    ): Promise<IgdbResult<T>>
}

const MAX_SHARED_CLIENTS_PER_FETCH = 32
const sharedLiveClientsByFetch: WeakMap<
    typeof globalThis.fetch,
    Map<string, IgdbClient>
> = /* @__PURE__ */ new WeakMap()

function canShareLiveClient(options: ViteHubIgdbOptions): boolean {
    return (
        options.tokenCache === undefined &&
        options.retryDelay === undefined &&
        options.retryStatusCodes === undefined &&
        options.rateLimit === undefined &&
        (options.kv === undefined || typeof options.kv === 'boolean' || typeof options.kv === 'string')
    )
}

// The emulator module, with its fixtures, loads only when an emulator answers.
async function createEmulator(options: IgdbEmulatorOptions | undefined): Promise<IgdbEmulator> {
    const { createIgdbEmulator } = await import('../emulator.js')
    return createIgdbEmulator(options)
}

function createExecutionRuntime(options: ViteHubIgdbOptions): ExecutionRuntime {
    let resolvedKvCache: IgdbTokenCache | undefined = options.tokenCache
    // The core client of the credentials this runtime used last, by their JSON.
    let cachedLive: { readonly identity: string; readonly client: IgdbClient } | undefined
    // Requests that start together share one emulator, made from the options once.
    let createdEmulator: Promise<IgdbEmulator> | undefined
    let cachedEmulatorClient: { readonly emulator: IgdbEmulator; readonly client: IgdbClient } | undefined

    function getTokenCache(): IgdbTokenCache | undefined {
        if (resolvedKvCache !== undefined || options.kv === false) return resolvedKvCache
        const kv = options.kv
        resolvedKvCache = createKvTokenCache(
            typeof kv === 'object' && !isKvLike(kv) ? kv : { kv: kv === true ? undefined : kv },
        )
        return resolvedKvCache
    }

    function createLiveClient(plan: LiveExecutionPlan): IgdbClient {
        const transport = {
            clientId: plan.clientId,
            timeout: options.timeout,
            baseURL: options.baseURL,
            retry: options.retry,
            retryDelay: options.retryDelay,
            retryStatusCodes: options.retryStatusCodes,
            rateLimit: options.rateLimit,
            fetch: options.fetch,
        }
        if (plan.accessToken !== undefined) return createIgdbClient({ ...transport, accessToken: plan.accessToken })
        const tokenCache = getTokenCache()
        return createIgdbClient({
            ...transport,
            clientSecret: plan.clientSecret,
            ...(tokenCache === undefined ? {} : { tokenCache }),
        })
    }

    function shareLiveClient(plan: LiveExecutionPlan, identity: string): IgdbClient {
        const fetchKey = options.fetch ?? globalThis.fetch
        if (!canShareLiveClient(options) || typeof fetchKey !== 'function') return createLiveClient(plan)
        let bucket = sharedLiveClientsByFetch.get(fetchKey)
        if (!bucket) {
            bucket = new Map<string, IgdbClient>()
            sharedLiveClientsByFetch.set(fetchKey, bucket)
        }
        // The token store: none (false), the default store (true or omitted), or a store by its name.
        const key = JSON.stringify([identity, options.baseURL, options.timeout, options.retry, options.kv ?? true])
        return bucket.get(key) ?? setBounded(bucket, key, createLiveClient(plan), MAX_SHARED_CLIENTS_PER_FETCH)
    }

    function getLiveClient(plan: LiveExecutionPlan): IgdbClient {
        const identity = JSON.stringify([plan.clientId, plan.accessToken, plan.clientSecret])
        if (cachedLive?.identity !== identity) cachedLive = { identity, client: shareLiveClient(plan, identity) }
        return cachedLive.client
    }

    function getEmulatorClient(emulator: IgdbEmulator): IgdbClient {
        if (cachedEmulatorClient?.emulator === emulator) {
            return cachedEmulatorClient.client
        }
        const client = createIgdbClient({ emulator, timeout: options.timeout })
        cachedEmulatorClient = { emulator, client }
        return client
    }

    let cacheBasePrefix = ''
    if (options.baseURL) {
        let end = options.baseURL.length
        while (options.baseURL.charCodeAt(end - 1) === 47) end -= 1
        cacheBasePrefix = `${options.baseURL.slice(0, end)}::`
    }

    return {
        async runOperation<T>(
            cache: NormalizedCacheOptions | undefined,
            endpoint: Endpoint | 'multiquery',
            mode: 'query' | 'count' | 'multiquery',
            queryText: string,
            keyPrefix: string,
            invoke: (client: IgdbClient, opts: RequestOptions | undefined) => Promise<T>,
            requestOptions?: RequestOptions,
        ): Promise<IgdbResult<T>> {
            if (requestOptions?.signal?.aborted) {
                return [igdbErrors.IGDB_ABORTED({ phase: 'request' }), undefined]
            }

            const plan = resolveExecution(options)
            if (plan.mode === 'unconfigured') {
                return [
                    igdbErrors.IGDB_CONFIG_MISSING(plan.envKey === undefined ? {} : { envKey: plan.envKey }),
                    undefined,
                ]
            }

            if (plan.mode === 'live' && cache !== undefined) {
                return executeCached(
                    cache,
                    endpoint,
                    mode,
                    queryText,
                    (sharedOptions) => invoke(getLiveClient(plan), sharedOptions),
                    requestOptions,
                    `${cacheBasePrefix}${keyPrefix}`,
                )
            }

            const client =
                plan.mode === 'emulator'
                    ? getEmulatorClient(plan.emulator ?? (await (createdEmulator ??= createEmulator(plan.options))))
                    : getLiveClient(plan)

            try {
                const data = await invoke(client, requestOptions)
                return [undefined, data]
            } catch (error) {
                return [mapIgdbError(error), undefined]
            }
        },
    }
}

function replayCoreQuery<T>(
    client: IgdbClient,
    preview: object,
    mode: 'query' | 'count',
    requestOptions: RequestOptions | undefined,
): Promise<T> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Internal symbol-keyed replay helper on IgdbClient.
    const replay = Reflect.get(client, QUERY_REPLAY) as (
        target: object,
        mode: 'query' | 'count',
        opts?: RequestOptions,
    ) => Promise<T>
    return replay(preview, mode, requestOptions)
}

/** A ViteHub-native, reusable, immutable IGDB query returning `[error, data]` tuples. */
export class ViteHubIgdbQuery<
    E extends Endpoint,
    Selection extends string = 'id',
    Excluded extends string = never,
> implements PromiseLike<IgdbResult<QueryResult<E, Selection, Excluded>[]>> {
    readonly #endpoint: E
    readonly #preview: IgdbQuery<E, Selection, Excluded>
    readonly #cache: NormalizedCacheOptions | undefined
    readonly #runtime: ExecutionRuntime
    readonly #limit: number | undefined
    readonly #offset: number | undefined

    /** @internal */
    constructor(
        endpoint: E,
        preview: IgdbQuery<E, Selection, Excluded>,
        cache: NormalizedCacheOptions | undefined,
        runtime: ExecutionRuntime,
        limit?: number,
        offset?: number,
    ) {
        this.#endpoint = endpoint
        this.#preview = preview
        this.#cache = cache
        this.#runtime = runtime
        this.#limit = limit
        this.#offset = offset
        viteHubQueryPreviews.set(this, preview)
    }

    /** Replace the selected fields. Dotted paths expand related records. */
    fields<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateFields<E, P>
    ): ViteHubIgdbQuery<E, P[number], Excluded> {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Paths are already validated by ValidateFields at the public boundary.
        const target = this.#preview as unknown as {
            fields(...args: readonly string[]): IgdbQuery<E, P[number], Excluded>
        }
        return this.#derive<P[number]>(target.fields(...paths))
    }

    /** Exclude specific non-wildcard fields from the response, typically with `.fields('*')`. */
    exclude<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateExcludeFields<E, P>
    ): ViteHubIgdbQuery<E, Selection, P[number]> {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Paths are already validated by ValidateExcludeFields at the public boundary.
        const target = this.#preview as unknown as {
            exclude(...args: readonly string[]): IgdbQuery<E, Selection, P[number]>
        }
        return this.#derive<Selection, P[number]>(target.exclude(...paths))
    }

    /** Replace the filter. Returning `undefined` removes the existing filter. */
    where(callback: (fields: EndpointFields<E>) => Predicate<E> | undefined): ViteHubIgdbQuery<E, Selection, Excluded> {
        return this.#derive(this.#preview.where(callback))
    }

    /** Replace the sort with one field expression. */
    orderBy(callback: (fields: EndpointFields<E>) => OrderExpr<E>): ViteHubIgdbQuery<E, Selection, Excluded> {
        return this.#derive(this.#preview.orderBy(callback))
    }

    /** Search by name on an endpoint that supports IGDB search. */
    search(text: Parameters<IgdbQuery<E>['search']>[0]): ViteHubIgdbQuery<E, Selection, Excluded> {
        return this.#derive(this.#preview.search(text))
    }

    /** Set the page size, from 1 to 500. */
    limit(count: number): ViteHubIgdbQuery<E, Selection, Excluded> {
        return new ViteHubIgdbQuery<E, Selection, Excluded>(
            this.#endpoint,
            this.#preview.limit(count),
            this.#cache,
            this.#runtime,
            count,
            this.#offset,
        )
    }

    /** Set the zero-based page offset. */
    offset(count: number): ViteHubIgdbQuery<E, Selection, Excluded> {
        return new ViteHubIgdbQuery<E, Selection, Excluded>(
            this.#endpoint,
            this.#preview.offset(count),
            this.#cache,
            this.#runtime,
            this.#limit,
            count,
        )
    }

    /**
     * Cache live results with `vite-hub/cache` (requires a Nitro server).
     * Emulator and unconfigured calls bypass the cache. Pass `false` to clear caching on a derived query.
     */
    cache(options: IgdbCacheOptions | false): ViteHubIgdbQuery<E, Selection, Excluded> {
        return new ViteHubIgdbQuery<E, Selection, Excluded>(
            this.#endpoint,
            this.#preview,
            options === false ? undefined : normalizeCacheOptions(options),
            this.#runtime,
            this.#limit,
            this.#offset,
        )
    }

    /** Serialize the APICalypse request body synchronously without I/O. */
    build(): string {
        return this.#preview.build()
    }

    /** Serialize the APICalypse body for `POST /v4/{endpoint}/count` synchronously without I/O. */
    buildCount(): string {
        return this.#preview.buildCount()
    }

    /** Count matching records via `POST /v4/{endpoint}/count` and return `[error, count]`. */
    async count(options?: RequestOptions): Promise<IgdbResult<number>> {
        if (this.#endpoint === 'search') {
            typeError('The IGDB search endpoint does not support count().')
        }
        if (options?.timeout !== undefined) validateTimeout(options.timeout)
        return this.#runtime.runOperation(
            this.#cache,
            this.#endpoint,
            'count',
            this.#preview.buildCount(),
            `${this.#endpoint}/count`,
            (client, opts) => replayCoreQuery<number>(client, this.#preview, 'count', opts),
            options,
        )
    }

    /** Execute the query and return a ViteHub `[error, data]` Result tuple. */
    async execute(options?: RequestOptions): Promise<IgdbResult<QueryResult<E, Selection, Excluded>[]>> {
        if (options?.timeout !== undefined) validateTimeout(options.timeout)
        return this.#runtime.runOperation(
            this.#cache,
            this.#endpoint,
            'query',
            this.#preview.build(),
            this.#endpoint,
            (client, opts) =>
                replayCoreQuery<QueryResult<E, Selection, Excluded>[]>(client, this.#preview, 'query', opts),
            options,
        )
    }

    /**
     * Iterate through pages sequentially, yielding `[error, page]` tuples.
     * Stops after yielding a non-empty error tuple, an empty page, a short page, or `maxPages`.
     */
    paginate(
        options?: PaginateOptions,
    ): AsyncGenerator<IgdbResult<QueryResult<E, Selection, Excluded>[]>, void, undefined> {
        const rawOptions: unknown = options
        if (rawOptions !== undefined && !isRecord(rawOptions)) {
            typeError('paginate() options must be an object.')
        }
        const pageSize = options?.pageSize ?? this.#limit ?? 500
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) {
            throw new RangeError('pageSize must be an integer from 1 to 500.')
        }
        const maxPages = options?.maxPages
        if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) {
            throw new RangeError('maxPages must be a positive safe integer.')
        }
        if (options?.timeout !== undefined) validateTimeout(options.timeout)
        let requestOptions: RequestOptions | undefined
        if (options !== undefined) {
            const { pageSize: _ps, maxPages: _mp, ...rest } = options
            requestOptions = rest
        }
        return this.#paginatePages(pageSize, maxPages, requestOptions)
    }

    async *#paginatePages(
        pageSize: number,
        maxPages: number | undefined,
        requestOptions: RequestOptions | undefined,
    ): AsyncGenerator<IgdbResult<QueryResult<E, Selection, Excluded>[]>, void, undefined> {
        let offset = this.#offset ?? 0
        const pageLimit = maxPages ?? Number.POSITIVE_INFINITY
        const limited = this.limit(pageSize)
        for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
            const pageQuery = offset === 0 && this.#offset === undefined ? limited : limited.offset(offset)
            // oxlint-disable-next-line no-await-in-loop -- Pagination fetches pages sequentially until exhausted.
            const result = await pageQuery.execute(requestOptions)
            if (result[0]) {
                yield result
                return
            }
            const page = result[1]
            if (page.length === 0) break
            yield result
            if (page.length < pageSize) break
            if (offset > Number.MAX_SAFE_INTEGER - pageSize) break
            offset += pageSize
        }
    }

    /** Execute for await and Promise-compatible consumption, returning `[error, data]`. */
    // oxlint-disable-next-line unicorn/no-thenable -- Queries intentionally implement PromiseLike for direct await.
    then<TResult1 = IgdbResult<QueryResult<E, Selection, Excluded>[]>, TResult2 = never>(
        onFulfilled?:
            | ((value: IgdbResult<QueryResult<E, Selection, Excluded>[]>) => TResult1 | PromiseLike<TResult1>)
            | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.execute().then(onFulfilled, onRejected)
    }

    #derive<NextSelection extends string = Selection, NextExcluded extends string = Excluded>(
        preview: IgdbQuery<E, NextSelection, NextExcluded>,
    ): ViteHubIgdbQuery<E, NextSelection, NextExcluded> {
        return new ViteHubIgdbQuery<E, NextSelection, NextExcluded>(
            this.#endpoint,
            preview,
            this.#cache,
            this.#runtime,
            this.#limit,
            this.#offset,
        )
    }
}

/** A ViteHub-native, reusable, immutable IGDB `/multiquery` batch returning `[error, data]` tuples. */
export class ViteHubIgdbMultiQuery<Result extends Record<string, unknown>> implements PromiseLike<IgdbResult<Result>> {
    readonly #preview: IgdbMultiQuery<Result>
    readonly #cache: NormalizedCacheOptions | undefined
    readonly #runtime: ExecutionRuntime

    /** @internal */
    constructor(preview: IgdbMultiQuery<Result>, cache: NormalizedCacheOptions | undefined, runtime: ExecutionRuntime) {
        this.#preview = preview
        this.#cache = cache
        this.#runtime = runtime
    }

    /** Cache live multiquery results with `vite-hub/cache`, keyed by the `.build()` body. */
    cache(options: IgdbCacheOptions | false): ViteHubIgdbMultiQuery<Result> {
        return new ViteHubIgdbMultiQuery<Result>(
            this.#preview,
            options === false ? undefined : normalizeCacheOptions(options),
            this.#runtime,
        )
    }

    /** Serialize the APICalypse `/multiquery` body synchronously. */
    build(): string {
        return this.#preview.build()
    }

    /** Execute the multiquery and return a ViteHub `[error, data]` Result tuple. */
    async execute(options?: RequestOptions): Promise<IgdbResult<Result>> {
        if (options?.timeout !== undefined) validateTimeout(options.timeout)
        return this.#runtime.runOperation(
            this.#cache,
            'multiquery',
            'multiquery',
            this.#preview.build(),
            'multiquery',
            (client, opts) => {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Internal symbol-keyed replay helper on IgdbClient.
                const replay = Reflect.get(client, MULTIQUERY_REPLAY) as (
                    target: object,
                    requestOptions?: RequestOptions,
                ) => Promise<Result>
                return replay(this.#preview, opts)
            },
            options,
        )
    }

    /** Execute for `await` and Promise-compatible consumption, returning `[error, data]`. */
    // oxlint-disable-next-line unicorn/no-thenable -- MultiQueries intentionally implement PromiseLike for direct await.
    then<TResult1 = IgdbResult<Result>, TResult2 = never>(
        onFulfilled?: ((value: IgdbResult<Result>) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.execute().then(onFulfilled, onRejected)
    }
}

/**
 * Create a ViteHub-native IGDB query for an endpoint, returning `[error, data]` Result tuples.
 * Synchronous and stateless across requests (`workerd`-safe): resolves `useServerEnv()`,
 * `SecretEnv.unseal()`, `vite-hub/kv` token caching, and emulator selection at execution time.
 */
/* @__NO_SIDE_EFFECTS__ */
export function useIgdbQuery<E extends Endpoint>(endpoint: E, options: ViteHubIgdbOptions = {}): ViteHubIgdbQuery<E> {
    validateViteHubOptions(options)
    const preview = previewClient.query(endpoint)
    return new ViteHubIgdbQuery<E>(endpoint, preview, undefined, createExecutionRuntime(options))
}

/**
 * Batch up to 10 sub-queries into a single `POST /v4/multiquery` request returning `[error, data]`.
 *
 * @see https://api-docs.igdb.com/#multi-query
 */
export function useIgdbMultiquery<Entries extends Record<string, MultiQueryEntry>>(
    callback: (q: ViteHubMultiqueryBuilder) => Entries,
    options: ViteHubIgdbOptions = {},
): ViteHubIgdbMultiQuery<MultiQueryResult<Entries>> {
    validateViteHubOptions(options)
    if (typeof callback !== 'function') {
        typeError('useIgdbMultiquery() expects a builder callback function.')
    }
    const preview = previewClient.multiquery((q) => {
        const wrapped = Object.assign(<E extends Endpoint>(endpoint: E): IgdbSubQuery<E> => q(endpoint), {
            from<E extends Endpoint, Selection extends string, Excluded extends string>(
                source: IgdbQuery<E, Selection, Excluded> | ViteHubIgdbQuery<E, Selection, Excluded>,
            ): IgdbSubQuery<E, Selection, Excluded> {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Unwrapping stored preview preserves query type parameters.
                const raw = (viteHubQueryPreviews.get(source) ?? source) as IgdbQuery<E, Selection, Excluded>
                return q.from(raw)
            },
        })
        return callback(wrapped)
    })
    return new ViteHubIgdbMultiQuery<MultiQueryResult<Entries>>(preview, undefined, createExecutionRuntime(options))
}

/**
 * Report which source would answer a query executed now, using the same resolution as query execution:
 * - `'live'`: the IGDB API with the resolved Twitch credentials
 * - `'emulator'`: `@liry24/igdb/emulator`
 * - `'unconfigured'`: queries return `IGDB_CONFIG_MISSING`
 *
 * Synchronous and free of network I/O. Reads `useServerEnv()`, so call it where a query would run.
 */
export function useIgdbMode(options: ViteHubIgdbOptions = {}): IgdbMode {
    validateViteHubOptions(options)
    return resolveExecution(options).mode
}
