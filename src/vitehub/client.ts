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
    type MultiQueryEntry,
    type MultiQueryResult,
    type IgdbTokenCache,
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
import { isKvLike, isRecord, isTokenCache } from './shared.js'
import type { IgdbCacheOptions, IgdbMode, IgdbResult, ViteHubIgdbOptions } from './types.js'

const inertFetch: typeof globalThis.fetch = (): never => {
    throw new Error('Inert preview client cannot execute requests.')
}

const inertPreviewClient: IgdbClient = /* @__PURE__ */ createIgdbClient({
    clientId: '0',
    accessToken: '0',
    fetch: inertFetch,
})

const viteHubQueryPreviews: WeakMap<object, IgdbQuery<Endpoint, string, string>> = /* @__PURE__ */ new WeakMap()

/** Builder passed to `useIgdb().multiquery(callback)` supporting both core `IgdbQuery` and `ViteHubIgdbQuery` in `q.from()`. */
export interface ViteHubMultiqueryBuilder {
    <E extends Endpoint>(endpoint: E): IgdbSubQuery<E>
    from<E extends Endpoint, Selection extends string, Excluded extends string>(
        query: IgdbQuery<E, Selection, Excluded> | ViteHubIgdbQuery<E, Selection, Excluded>,
    ): IgdbSubQuery<E, Selection, Excluded>
}

interface QueryClauses<E extends Endpoint> {
    readonly fields?: readonly [string, ...string[]] | undefined
    readonly exclude?: readonly [string, ...string[]] | undefined
    readonly where?: Predicate<E> | undefined
    readonly orderBy?: OrderExpr<E> | undefined
    readonly search?: Parameters<IgdbQuery<E>['search']>[0] | undefined
    readonly limit?: number | undefined
    readonly offset?: number | undefined
    readonly cache?: NormalizedCacheOptions | undefined
}

type QueryExecutor<E extends Endpoint> = {
    execute(
        endpoint: E,
        query: { build(): string },
        clauses: QueryClauses<E>,
        options?: RequestOptions,
    ): Promise<IgdbResult<unknown[]>>
    count(
        endpoint: E,
        query: { buildCount(): string },
        clauses: QueryClauses<E>,
        options?: RequestOptions,
    ): Promise<IgdbResult<number>>
}

function validateTimeout(value: number): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
        throw new TypeError('timeout must be a positive number no greater than 2147483647.')
    }
}

type LiveExecutionPlan = {
    readonly mode: 'live'
    readonly clientId: string
    readonly auth: 'accessToken' | 'clientSecret'
    readonly credential: string
}

type ExecutionPlan =
    | { readonly mode: 'emulator'; readonly emulator?: IgdbEmulator | undefined }
    | LiveExecutionPlan
    | { readonly mode: 'unconfigured'; readonly envKey: string | undefined }

const EMULATOR_PLAN: ExecutionPlan = { mode: 'emulator' }

/** Decide which source answers a request. Shared by `mode()` and query execution so both always agree. */
function resolveExecution(options: ViteHubIgdbOptions): ExecutionPlan {
    // An emulator installed by @liry24/igdb/testing overrides everything else.
    const testingEmulator = getTestingEmulator()
    if (testingEmulator !== undefined) return { mode: 'emulator', emulator: testingEmulator }

    // An IgdbEmulator instance and IgdbEmulatorOptions are both records.
    if (options.emulator === true || isRecord(options.emulator)) return EMULATOR_PLAN

    const config = resolveIgdbConfiguration(options)
    // Only present when declared with igdbEnv({ emulator: true }) or supplied through the env option.
    if (options.emulator !== false && config.emulatorFlag === true) return EMULATOR_PLAN

    const { clientId, clientSecret, accessToken } = config
    if (clientId !== undefined) {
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
    }

    // The library never guesses the environment; falling back is an explicit choice of the caller.
    if (options.emulator === 'fallback' && config.emulatorFlag === undefined) return EMULATOR_PLAN
    return { mode: 'unconfigured', envKey: config.envKey }
}

function validateUseIgdbOptions(options: ViteHubIgdbOptions): void {
    if (options.timeout !== undefined) validateTimeout(options.timeout)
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
        !isRecord(options.kv)
    ) {
        throw new TypeError('kv must be a boolean, store name, KV handle, or KvTokenCacheOptions.')
    }
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
        throw new TypeError('fetch must be a function.')
    }
    if (
        options.emulator !== undefined &&
        options.emulator !== 'fallback' &&
        typeof options.emulator !== 'boolean' &&
        !isRecord(options.emulator)
    ) {
        throw new TypeError(
            'emulator must be a boolean, "fallback", an IgdbEmulator, or IgdbEmulatorOptions (omit it for the default; "auto" was removed).',
        )
    }
    // Removed option: fail loudly instead of silently ignoring it.
    if (Reflect.get(options, 'dev') !== undefined) {
        throw new TypeError(
            'useIgdb({ dev }) was removed. Pass emulator: "fallback" where missing credentials should use the emulator.',
        )
    }
    if (
        options.baseURL !== undefined ||
        options.retry !== undefined ||
        options.retryDelay !== undefined ||
        options.retryStatusCodes !== undefined ||
        options.rateLimit !== undefined
    ) {
        createIgdbClient({
            clientId: '0',
            accessToken: '0',
            ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
            ...(options.retry === undefined ? {} : { retry: options.retry }),
            ...(options.retryDelay === undefined ? {} : { retryDelay: options.retryDelay }),
            ...(options.retryStatusCodes === undefined ? {} : { retryStatusCodes: options.retryStatusCodes }),
            ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
            fetch: inertFetch,
        })
    }
}

function applyFields<E extends Endpoint, Current extends string, Next extends string, Excluded extends string>(
    query: IgdbQuery<E, Current, Excluded>,
    paths: readonly [string, ...string[]],
): IgdbQuery<E, Next, Excluded> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Paths are already validated by ValidateFields at the public ViteHubIgdbQuery.fields() boundary.
    const target = query as unknown as {
        fields(...args: readonly string[]): IgdbQuery<E, Next, Excluded>
    }
    return target.fields(...paths)
}

function applyExclude<
    E extends Endpoint,
    Selection extends string,
    CurrentExcluded extends string,
    NextExcluded extends string,
>(
    query: IgdbQuery<E, Selection, CurrentExcluded>,
    paths: readonly [string, ...string[]],
): IgdbQuery<E, Selection, NextExcluded> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Paths are already validated by ValidateExcludeFields at the public ViteHubIgdbQuery.exclude() boundary.
    const target = query as unknown as {
        exclude(...args: readonly string[]): IgdbQuery<E, Selection, NextExcluded>
    }
    return target.exclude(...paths)
}

function replayQuery<E extends Endpoint>(
    client: IgdbClient,
    endpoint: E,
    { fields, exclude, where, orderBy, search, limit, offset }: QueryClauses<E>,
): { execute(options?: RequestOptions): Promise<unknown[]>; count(options?: RequestOptions): Promise<number> } {
    let query = client.query(endpoint)
    if (where !== undefined) query = query.where(() => where)
    if (orderBy !== undefined) query = query.orderBy(() => orderBy)
    if (search !== undefined) query = query.search(search)
    if (limit !== undefined) query = query.limit(limit)
    if (offset !== undefined) query = query.offset(offset)
    if (fields === undefined) {
        return exclude === undefined ? query : applyExclude<E, 'id', never, string>(query, exclude)
    }
    const selected = applyFields<E, 'id', string, never>(query, fields)
    return exclude === undefined ? selected : applyExclude<E, string, never, string>(selected, exclude)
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

/**
 * Execute a live query through `vite-hub/cache`. The shared run never receives the caller's signal,
 * so one caller aborting does not cancel the request other callers (and the cache) are waiting on.
 */
function stripSignal(options: RequestOptions | undefined): RequestOptions | undefined {
    if (options === undefined) return undefined
    const shared: RequestOptions = {
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
        ...(options.retryDelay === undefined ? {} : { retryDelay: options.retryDelay }),
        ...(options.retryStatusCodes === undefined ? {} : { retryStatusCodes: options.retryStatusCodes }),
    }
    return Object.keys(shared).length === 0 ? undefined : shared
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

/** A ViteHub-native, reusable, immutable IGDB query returning `[error, data]` tuples. */
export class ViteHubIgdbQuery<
    E extends Endpoint,
    Selection extends string = 'id',
    Excluded extends string = never,
> implements PromiseLike<IgdbResult<QueryResult<E, Selection, Excluded>[]>> {
    readonly #endpoint: E
    readonly #preview: IgdbQuery<E, Selection, Excluded>
    readonly #clauses: QueryClauses<E>
    readonly #run: QueryExecutor<E>
    #built: string | undefined

    /** @internal Construct queries with `useIgdb().query()`. */
    constructor(
        endpoint: E,
        preview: IgdbQuery<E, Selection, Excluded>,
        clauses: QueryClauses<E>,
        run: QueryExecutor<E>,
    ) {
        this.#endpoint = endpoint
        this.#preview = preview
        this.#clauses = clauses
        this.#run = run
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Erased preview reference for q.from() unwrapping.
        viteHubQueryPreviews.set(this, preview as unknown as IgdbQuery<Endpoint, string, string>)
    }

    /** Replace the selected fields. Dotted paths expand related records. */
    fields<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateFields<E, P>
    ): ViteHubIgdbQuery<E, P[number], Excluded> {
        const nextPreview = applyFields<E, Selection, P[number], Excluded>(this.#preview, paths)
        return new ViteHubIgdbQuery<E, P[number], Excluded>(
            this.#endpoint,
            nextPreview,
            { ...this.#clauses, fields: paths },
            this.#run,
        )
    }

    /**
     * Exclude specific fields from the response, typically combined with `.fields('*')`.
     * Replaces any previously excluded paths and omits them from the inferred result type.
     *
     * @param paths - One or more valid non-wildcard IGDB field paths to exclude.
     * @returns A new immutable ViteHub query with the excluded fields applied.
     * @throws {TypeError} When no paths are supplied or any path is invalid.
     * @see https://api-docs.igdb.com/#exclude
     */
    exclude<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateExcludeFields<E, P>
    ): ViteHubIgdbQuery<E, Selection, P[number]> {
        const nextPreview = applyExclude<E, Selection, Excluded, P[number]>(this.#preview, paths)
        return new ViteHubIgdbQuery<E, Selection, P[number]>(
            this.#endpoint,
            nextPreview,
            { ...this.#clauses, exclude: paths },
            this.#run,
        )
    }

    /** Replace the filter. Returning `undefined` removes the existing filter. */
    where(callback: (fields: EndpointFields<E>) => Predicate<E> | undefined): ViteHubIgdbQuery<E, Selection, Excluded> {
        let evaluated: Predicate<E> | undefined
        const nextPreview = this.#preview.where((fields) => {
            evaluated = callback(fields)
            return evaluated
        })
        return this.#with(nextPreview, { where: evaluated })
    }

    /** Replace the sort with one field expression. */
    orderBy(callback: (fields: EndpointFields<E>) => OrderExpr<E>): ViteHubIgdbQuery<E, Selection, Excluded> {
        let evaluated: OrderExpr<E> | undefined
        const nextPreview = this.#preview.orderBy((fields) => {
            evaluated = callback(fields)
            return evaluated
        })
        return this.#with(nextPreview, { orderBy: evaluated })
    }

    /** Search by name on an endpoint that supports IGDB search. */
    search(text: Parameters<IgdbQuery<E, Selection, Excluded>['search']>[0]): ViteHubIgdbQuery<E, Selection, Excluded> {
        const nextPreview = this.#preview.search(text)
        return this.#with(nextPreview, { search: text })
    }

    /** Set the page size, from 1 to 500. */
    limit(count: number): ViteHubIgdbQuery<E, Selection, Excluded> {
        const nextPreview = this.#preview.limit(count)
        return this.#with(nextPreview, { limit: count })
    }

    /** Set the zero-based page offset. */
    offset(count: number): ViteHubIgdbQuery<E, Selection, Excluded> {
        const nextPreview = this.#preview.offset(count)
        return this.#with(nextPreview, { offset: count })
    }

    /**
     * Cache live results with `defineCachedFunction()` from `vite-hub/cache`, keyed by endpoint and the `.build()` body.
     * Emulator and unconfigured executions bypass the cache. Pass `false` to remove caching from a derived query.
     * `vite-hub/cache` needs a Nitro server and is imported on the first cached live execution.
     */
    cache(options: IgdbCacheOptions | false): ViteHubIgdbQuery<E, Selection, Excluded> {
        return this.#with(this.#preview, { cache: options === false ? undefined : normalizeCacheOptions(options) })
    }

    /** Serialize the APICalypse query synchronously without fetching or acquiring a token. */
    build(): string {
        return (this.#built ??= this.#preview.build())
    }

    /**
     * Serialize the APICalypse count query body for `POST /v4/{endpoint}/count`.
     *
     * @returns The serialized `search` and `where` clauses.
     * @see https://api-docs.igdb.com/#examples
     */
    buildCount(): string {
        return this.#preview.buildCount()
    }

    /** Execute the query and return a ViteHub `[error, data]` Result tuple. */
    async execute(options?: RequestOptions): Promise<IgdbResult<QueryResult<E, Selection, Excluded>[]>> {
        if (options?.timeout !== undefined) validateTimeout(options.timeout)
        const result = await this.#run.execute(this.#endpoint, this, this.#clauses, options)
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Projection matches Selection on success.
        return result as IgdbResult<QueryResult<E, Selection, Excluded>[]>
    }

    /**
     * Count matching records via `POST /v4/{endpoint}/count` and return a ViteHub `[error, count]` Result tuple.
     * Supports `.cache()` on live executions.
     *
     * @param options - Optional per-request `signal` or timeout override.
     * @returns `[undefined, count]` on success or `[error, undefined]` on failure.
     * @see https://api-docs.igdb.com/#examples
     */
    async count(options?: RequestOptions): Promise<IgdbResult<number>> {
        if (options?.timeout !== undefined) validateTimeout(options.timeout)
        return this.#run.count(this.#endpoint, this, this.#clauses, options)
    }

    /**
     * Iterate through pages sequentially, yielding `[error, page]` ViteHub Result tuples.
     * Stops immediately after yielding an error, an empty page, a partial page, or `maxPages`.
     *
     * @param options - Optional `pageSize` (1–500), `maxPages`, `signal`, and timeout settings.
     * @returns An `AsyncGenerator` of `[error, page]` Result tuples.
     * @throws {RangeError} When `pageSize` or `maxPages` is out of range.
     * @see https://api-docs.igdb.com/#pagination
     */
    async *paginate(
        options?: PaginateOptions,
    ): AsyncGenerator<IgdbResult<QueryResult<E, Selection, Excluded>[]>, void, undefined> {
        const pageSize = options?.pageSize ?? this.#clauses.limit ?? 500
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) {
            throw new RangeError('pageSize must be an integer from 1 to 500.')
        }
        const maxPages = options?.maxPages
        if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) {
            throw new RangeError('maxPages must be a positive safe integer.')
        }
        const requestOptions: RequestOptions | undefined =
            options === undefined
                ? undefined
                : {
                      ...(options.signal === undefined ? {} : { signal: options.signal }),
                      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
                      ...(options.retry === undefined ? {} : { retry: options.retry }),
                      ...(options.retryDelay === undefined ? {} : { retryDelay: options.retryDelay }),
                      ...(options.retryStatusCodes === undefined ? {} : { retryStatusCodes: options.retryStatusCodes }),
                  }
        const initialOffset = this.#clauses.offset
        let offset = initialOffset ?? 0
        const pageLimit = maxPages ?? Number.POSITIVE_INFINITY
        for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
            const pageQuery =
                offset === 0 && initialOffset === undefined ? this.limit(pageSize) : this.limit(pageSize).offset(offset)
            // oxlint-disable-next-line no-await-in-loop -- Pagination fetches pages sequentially until exhausted.
            const result = await pageQuery.execute(requestOptions)
            if (result[0] !== undefined) {
                yield result
                break
            }
            if (result[1].length === 0) break
            yield result
            if (result[1].length < pageSize) break
            offset += pageSize
        }
    }

    /** Execute for `await` and Promise-compatible consumption, returning `[error, data]`. */
    // oxlint-disable-next-line unicorn/no-thenable -- Queries intentionally implement PromiseLike for direct await.
    then<TResult1 = IgdbResult<QueryResult<E, Selection, Excluded>[]>, TResult2 = never>(
        onFulfilled?:
            | ((value: IgdbResult<QueryResult<E, Selection, Excluded>[]>) => TResult1 | PromiseLike<TResult1>)
            | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.execute().then(onFulfilled, onRejected)
    }

    #with(
        preview: IgdbQuery<E, Selection, Excluded>,
        update: Partial<QueryClauses<E>>,
    ): ViteHubIgdbQuery<E, Selection, Excluded> {
        return new ViteHubIgdbQuery<E, Selection, Excluded>(
            this.#endpoint,
            preview,
            { ...this.#clauses, ...update },
            this.#run,
        )
    }
}

const MULTIQUERY_REPLAY: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/multiquery-replay')

/** A ViteHub-native, reusable, immutable IGDB `/multiquery` batch returning `[error, data]` tuples. */
export class ViteHubIgdbMultiQuery<Result extends Record<string, unknown>> implements PromiseLike<IgdbResult<Result>> {
    readonly #preview: IgdbMultiQuery<Result>
    readonly #cache: NormalizedCacheOptions | undefined
    readonly #run: (
        preview: IgdbMultiQuery<Result>,
        cache: NormalizedCacheOptions | undefined,
        options?: RequestOptions,
    ) => Promise<IgdbResult<Result>>
    #built: string | undefined

    /** @internal */
    constructor(
        preview: IgdbMultiQuery<Result>,
        cache: NormalizedCacheOptions | undefined,
        run: (
            preview: IgdbMultiQuery<Result>,
            cache: NormalizedCacheOptions | undefined,
            options?: RequestOptions,
        ) => Promise<IgdbResult<Result>>,
    ) {
        this.#preview = preview
        this.#cache = cache
        this.#run = run
    }

    /** Cache live multiquery results with `vite-hub/cache`, keyed by the `.build()` body. */
    cache(options: IgdbCacheOptions | false): ViteHubIgdbMultiQuery<Result> {
        return new ViteHubIgdbMultiQuery<Result>(
            this.#preview,
            options === false ? undefined : normalizeCacheOptions(options),
            this.#run,
        )
    }

    /** Serialize the APICalypse `/multiquery` body synchronously. */
    build(): string {
        return (this.#built ??= this.#preview.build())
    }

    /** Execute the multiquery and return a ViteHub `[error, data]` Result tuple. */
    async execute(options?: RequestOptions): Promise<IgdbResult<Result>> {
        if (options?.timeout !== undefined) validateTimeout(options.timeout)
        return this.#run(this.#preview, this.#cache, options)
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

/** ViteHub-native IGDB client returning `[error, data]` Result tuples. */
export interface ViteHubIgdbClient {
    /** Choose an IGDB v4 endpoint. This does not perform any network I/O. */
    query<E extends Endpoint>(endpoint: E): ViteHubIgdbQuery<E>
    /**
     * Batch up to 10 sub-queries into a single `POST /v4/multiquery` request returning `[error, data]`.
     *
     * @see https://api-docs.igdb.com/#multi-query
     */
    multiquery<Entries extends Record<string, MultiQueryEntry>>(
        callback: (q: ViteHubMultiqueryBuilder) => Entries,
    ): ViteHubIgdbMultiQuery<MultiQueryResult<Entries>>
    /**
     * Report which source would answer a query executed now, using the same resolution as query execution:
     * - `'live'`: the IGDB API with the resolved Twitch credentials
     * - `'emulator'`: `@liry24/igdb/emulator`
     * - `'unconfigured'`: queries return `IGDB_CONFIG_MISSING`
     *
     * Synchronous and free of network I/O. It reads `useServerEnv()`, so call it where a query would run
     * (for example inside a request handler). Throws `TypeError` for the same misconfigurations as execution,
     * and rethrows Server Env errors from `useServerEnv()` (for example `ENV_REQUIRED_MISSING`) unchanged.
     */
    mode(): IgdbMode
}

/**
 * Create a ViteHub-native IGDB client.
 * Synchronous and stateless across requests (`workerd`-safe): resolves `useServerEnv()`,
 * `SecretEnv.unseal()`, `vite-hub/kv` token caching, and emulator selection at execution time.
 */
export function useIgdb(options: ViteHubIgdbOptions = {}): ViteHubIgdbClient {
    validateUseIgdbOptions(options)

    let cachedEmulator: IgdbEmulator | undefined = isIgdbEmulator(options.emulator) ? options.emulator : undefined
    let resolvedKvCache: IgdbTokenCache | undefined = options.tokenCache
    let cachedLive:
        | {
              readonly auth: 'accessToken' | 'clientSecret'
              readonly clientId: string
              readonly credential: string
              readonly client: IgdbClient
          }
        | undefined
    let cachedEmulatorClient: { readonly emulator: IgdbEmulator; readonly client: IgdbClient } | undefined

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
        if (cachedEmulator) return cachedEmulator
        const emulatorOptions: IgdbEmulatorOptions | undefined =
            isRecord(options.emulator) && !isIgdbEmulator(options.emulator) ? options.emulator : undefined
        cachedEmulator = createIgdbEmulator(emulatorOptions)
        return cachedEmulator
    }

    function getLiveClient(plan: LiveExecutionPlan): IgdbClient {
        if (
            cachedLive !== undefined &&
            cachedLive.auth === plan.auth &&
            cachedLive.clientId === plan.clientId &&
            cachedLive.credential === plan.credential
        ) {
            return cachedLive.client
        }
        const shared = {
            clientId: plan.clientId,
            ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
            ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
            ...(options.retry === undefined ? {} : { retry: options.retry }),
            ...(options.retryDelay === undefined ? {} : { retryDelay: options.retryDelay }),
            ...(options.retryStatusCodes === undefined ? {} : { retryStatusCodes: options.retryStatusCodes }),
            ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        }
        let client: IgdbClient
        if (plan.auth === 'accessToken') {
            client = createIgdbClient({ ...shared, accessToken: plan.credential })
        } else {
            const tokenCache = getTokenCache()
            client = createIgdbClient({
                ...shared,
                clientSecret: plan.credential,
                ...(tokenCache === undefined ? {} : { tokenCache }),
            })
        }
        cachedLive = { auth: plan.auth, clientId: plan.clientId, credential: plan.credential, client }
        return client
    }

    function getEmulatorClient(emulator: IgdbEmulator): IgdbClient {
        if (cachedEmulatorClient?.emulator === emulator) {
            return cachedEmulatorClient.client
        }
        const client = createIgdbClient({
            emulator,
            ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        })
        cachedEmulatorClient = { emulator, client }
        return client
    }

    let cacheBasePrefix = ''
    if (options.baseURL) {
        let end = options.baseURL.length
        while (end > 0 && options.baseURL.charCodeAt(end - 1) === 47) end -= 1
        cacheBasePrefix = `${options.baseURL.slice(0, end)}::`
    }

    async function runOperation<T>(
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
            return [igdbErrors.IGDB_CONFIG_MISSING(plan.envKey === undefined ? {} : { envKey: plan.envKey }), undefined]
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
                ? getEmulatorClient(plan.emulator ?? (await getOrCreateEmulator()))
                : getLiveClient(plan)

        try {
            const data = await invoke(client, requestOptions)
            return [undefined, data]
        } catch (error) {
            return [mapIgdbError(error), undefined]
        }
    }

    const queryExecutor = {
        execute<E extends Endpoint>(
            endpoint: E,
            query: { build(): string },
            clauses: QueryClauses<E>,
            requestOptions?: RequestOptions,
        ): Promise<IgdbResult<unknown[]>> {
            return runOperation(
                clauses.cache,
                endpoint,
                'query',
                query.build(),
                endpoint,
                (client, opts) => replayQuery(client, endpoint, clauses).execute(opts),
                requestOptions,
            )
        },
        count<E extends Endpoint>(
            endpoint: E,
            query: { buildCount(): string },
            clauses: QueryClauses<E>,
            requestOptions?: RequestOptions,
        ): Promise<IgdbResult<number>> {
            return runOperation(
                clauses.cache,
                endpoint,
                'count',
                query.buildCount(),
                `${endpoint}/count`,
                (client, opts) => replayQuery(client, endpoint, clauses).count(opts),
                requestOptions,
            )
        },
    }

    function executeMultiQuery<Result extends Record<string, unknown>>(
        preview: IgdbMultiQuery<Result>,
        cache: NormalizedCacheOptions | undefined,
        requestOptions?: RequestOptions,
    ): Promise<IgdbResult<Result>> {
        return runOperation(
            cache,
            'multiquery',
            'multiquery',
            preview.build(),
            'multiquery',
            (client, opts) => {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Internal symbol-keyed replay helper on IgdbClient.
                const replay = Reflect.get(client, MULTIQUERY_REPLAY) as (
                    target: object,
                    requestOptions?: RequestOptions,
                ) => Promise<Result>
                return replay(preview, opts)
            },
            requestOptions,
        )
    }

    return {
        query<E extends Endpoint>(endpoint: E): ViteHubIgdbQuery<E> {
            const preview = inertPreviewClient.query(endpoint)
            return new ViteHubIgdbQuery<E>(endpoint, preview, {}, queryExecutor)
        },
        multiquery<Entries extends Record<string, MultiQueryEntry>>(
            callback: (q: ViteHubMultiqueryBuilder) => Entries,
        ): ViteHubIgdbMultiQuery<MultiQueryResult<Entries>> {
            if (typeof callback !== 'function') {
                throw new TypeError('multiquery() expects a builder callback function.')
            }
            const preview = inertPreviewClient.multiquery((q) => {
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
            return new ViteHubIgdbMultiQuery<MultiQueryResult<Entries>>(preview, undefined, executeMultiQuery)
        },
        mode(): IgdbMode {
            return resolveExecution(options).mode
        },
    }
}
