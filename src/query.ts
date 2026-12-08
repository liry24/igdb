import type { OrderAst, PredicateAst, QueryPlan } from './emulator-bridge.js'
import { IgdbError } from './errors.js'
import {
    compileOrder,
    compilePredicate,
    createFields,
    escapeString,
    type OrderExpr,
    type Predicate,
} from './expressions.js'
import type { Endpoint } from './schema.js'
import type { RequestOptions, Transport } from './transport.js'
import type { EndpointFields, QueryResult, ValidateExcludeFields, ValidateFields } from './types.js'

/** @internal */
export interface QueryState {
    readonly fields: readonly string[]
    readonly exclude?: readonly string[] | undefined
    readonly where?: string | undefined
    readonly whereAst?: PredicateAst | undefined
    readonly orderBy?: string | undefined
    readonly orderByAst?: OrderAst | undefined
    readonly search?: string | undefined
    readonly searchRaw?: string | undefined
    readonly limit?: number | undefined
    readonly offset?: number | undefined
}

const fieldPathPattern: RegExp = /^(?:\*|[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?:\.\*)?)$/
const excludePathPattern: RegExp = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/

// Searchable endpoints listed at https://api-docs.igdb.com/, plus Search itself.
const searchableEndpoints = ['characters', 'collections', 'games', 'platforms', 'search', 'themes'] as const
type SearchableEndpoint = (typeof searchableEndpoints)[number]

/** Options for `query.paginate()` automatic page iteration. */
export interface PaginateOptions extends RequestOptions {
    /** Number of records to fetch per page, from 1 to 500. Defaults to the query's `.limit()` or `500`. */
    readonly pageSize?: number | undefined
    /** Maximum number of pages to fetch before stopping. */
    readonly maxPages?: number | undefined
}

/** A reusable, immutable query. Await it or call execute() to fetch a fresh page. */
export class IgdbQuery<
    E extends Endpoint,
    Selection extends string = 'id',
    Excluded extends string = never,
> implements PromiseLike<QueryResult<E, Selection, Excluded>[]> {
    readonly #endpoint: E
    readonly #transport: Transport
    readonly #state: QueryState

    /** @internal Construct queries with createIgdbClient().query(). */
    constructor(endpoint: E, transport: Transport, state: QueryState) {
        this.#endpoint = endpoint
        this.#transport = transport
        this.#state = state
        querySnapshots.set(this, { endpoint, state })
    }

    /**
     * Replace the selected fields. Dotted paths (for example `'cover.image_id'`) expand related records.
     *
     * @param paths - One or more valid IGDB field paths or `'*'`.
     * @returns A new immutable query with the updated projection type.
     * @throws {TypeError} When no paths are supplied or any path is invalid.
     * @example
     * ```ts
     * igdb.query('games').fields('id', 'name', 'cover.image_id')
     * ```
     * @see https://api-docs.igdb.com/#fields
     */
    fields<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateFields<E, P>
    ): IgdbQuery<E, P[number], Excluded> {
        if (paths.length === 0 || paths.some((path) => typeof path !== 'string' || !fieldPathPattern.test(path))) {
            throw new TypeError('fields() requires valid, nonempty IGDB field paths.')
        }
        return new IgdbQuery<E, P[number], Excluded>(this.#endpoint, this.#transport, {
            ...this.#state,
            fields: [...new Set(paths)],
        })
    }

    /**
     * Exclude specific fields from the response, typically combined with `.fields('*')`.
     * Replaces any previously excluded paths and omits them from the inferred result type.
     *
     * Serializes as an APICalypse `exclude <paths>;` clause. Wildcards (`'*'`) are not allowed.
     *
     * @param paths - One or more valid IGDB field paths (including dotted nested paths) to exclude.
     * @returns A new immutable query with the excluded fields applied.
     * @throws {TypeError} When no paths are supplied or any path is not a valid non-wildcard IGDB field path.
     * @example
     * ```ts
     * const games = await igdb.query('games').fields('*').exclude('screenshots', 'keywords').limit(10)
     * ```
     * @see https://api-docs.igdb.com/#exclude
     */
    exclude<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateExcludeFields<E, P>
    ): IgdbQuery<E, Selection, P[number]> {
        if (paths.length === 0 || paths.some((path) => typeof path !== 'string' || !excludePathPattern.test(path))) {
            throw new TypeError('exclude() requires valid, nonempty, non-wildcard IGDB field paths.')
        }
        return new IgdbQuery<E, Selection, P[number]>(this.#endpoint, this.#transport, {
            ...this.#state,
            exclude: [...new Set(paths)],
        })
    }

    /**
     * Replace the APICalypse `where` filter. Returning `undefined` removes the existing filter.
     *
     * @param callback - Receives typed field references for the target endpoint and returns a `Predicate` or `undefined`.
     * @returns A new immutable query with the filter applied.
     * @throws {TypeError} When `callback` is not a function or returns a predicate from another endpoint.
     * @example
     * ```ts
     * igdb.query('games').where((g) => and(gte(g.rating, 80), arrayOverlaps(g.platforms, [6])))
     * ```
     * @see https://api-docs.igdb.com/#filters
     */
    where(callback: (fields: EndpointFields<E>) => Predicate<E> | undefined): IgdbQuery<E, Selection, Excluded> {
        if (typeof callback !== 'function') throw new TypeError('where() requires a callback.')
        const compiled = compilePredicate(callback(createFields(this.#endpoint)), this.#endpoint)
        return this.#with({
            where: compiled?.text,
            whereAst: compiled?.ast,
        })
    }

    /**
     * Replace the APICalypse `sort` clause with one field expression (`asc()` or `desc()`).
     *
     * @param callback - Receives typed field references and returns an `OrderExpr`.
     * @returns A new immutable query with the sort applied.
     * @throws {TypeError} When `callback` is not a function or references another endpoint.
     * @example
     * ```ts
     * igdb.query('games').orderBy((g) => desc(g.rating))
     * ```
     * @see https://api-docs.igdb.com/#sorting
     */
    orderBy(callback: (fields: EndpointFields<E>) => OrderExpr<E>): IgdbQuery<E, Selection, Excluded> {
        if (typeof callback !== 'function') throw new TypeError('orderBy() requires a callback.')
        const compiled = compileOrder(callback(createFields(this.#endpoint)), this.#endpoint)
        return this.#with({
            orderBy: compiled.text,
            orderByAst: compiled.ast,
        })
    }

    /**
     * Search by name on an IGDB endpoint that supports `search` (`characters`, `collections`, `games`, `platforms`, `search`, `themes`).
     *
     * @param text - Search query string.
     * @returns A new immutable query with the search clause applied.
     * @throws {TypeError} When the endpoint does not support `search()` or `text` is not a string.
     * @example
     * ```ts
     * igdb.query('games').fields('id', 'name').search('Zelda').limit(10)
     * ```
     * @see https://api-docs.igdb.com/#search-1
     */
    search(text: [E] extends [SearchableEndpoint] ? string : never): IgdbQuery<E, Selection, Excluded> {
        if (!(searchableEndpoints as readonly Endpoint[]).includes(this.#endpoint)) {
            throw new TypeError('This IGDB endpoint does not support search().')
        }
        if (typeof text !== 'string') throw new TypeError('search() requires a string.')
        return this.#with({ search: escapeString(text), searchRaw: text })
    }

    /**
     * Set the APICalypse `limit` page size (IGDB default is `10`, maximum is `500`).
     *
     * @param count - Integer between `1` and `500`.
     * @returns A new immutable query with the page size set.
     * @throws {RangeError} When `count` is not an integer between `1` and `500`.
     * @see https://api-docs.igdb.com/#pagination
     */
    limit(count: number): IgdbQuery<E, Selection, Excluded> {
        if (!Number.isSafeInteger(count) || count < 1 || count > 500) {
            throw new RangeError('limit() must be an integer from 1 to 500.')
        }
        return this.#with({ limit: count })
    }

    /**
     * Set the zero-based APICalypse `offset` for pagination.
     *
     * @param count - Non-negative safe integer offset.
     * @returns A new immutable query with the offset set.
     * @throws {RangeError} When `count` is negative or not a safe integer.
     * @see https://api-docs.igdb.com/#pagination
     */
    offset(count: number): IgdbQuery<E, Selection, Excluded> {
        if (!Number.isSafeInteger(count) || count < 0) {
            throw new RangeError('offset() must be a nonnegative safe integer.')
        }
        return this.#with({ offset: count })
    }

    /**
     * Serialize the APICalypse request body synchronously without fetching or acquiring a token.
     *
     * @returns The APICalypse query string.
     * @see https://api-docs.igdb.com/#apicalypse-1
     */
    build(): string {
        const { fields, exclude, where, orderBy, search, limit, offset } = this.#state
        const clauses = [`fields ${fields.join(',')};`]
        if (exclude !== undefined && exclude.length > 0) clauses.push(`exclude ${exclude.join(',')};`)
        if (search !== undefined) clauses.push(`search ${search};`)
        if (where !== undefined) clauses.push(`where ${where};`)
        if (orderBy !== undefined) clauses.push(`sort ${orderBy};`)
        if (limit !== undefined) clauses.push(`limit ${limit};`)
        if (offset !== undefined) clauses.push(`offset ${offset};`)
        return clauses.join(' ')
    }

    /**
     * Serialize the APICalypse body for `POST /v4/{endpoint}/count` without executing network I/O.
     * Includes only `search` and `where` clauses because `/count` ignores field selection, sorting, and pagination.
     *
     * @returns The serialized APICalypse count query body (empty string when no filter or search is set).
     * @example
     * ```ts
     * igdb.query('games').where((g) => gte(g.rating, 80)).buildCount()
     * // => 'where rating >= 80;'
     * ```
     * @see https://api-docs.igdb.com/#examples
     */
    buildCount(): string {
        const { where, search } = this.#state
        const clauses: string[] = []
        if (search !== undefined) clauses.push(`search ${search};`)
        if (where !== undefined) clauses.push(`where ${where};`)
        return clauses.join(' ')
    }

    /**
     * Count matching records via `POST /v4/{endpoint}/count`.
     * Uses only the configured `where` and `search` clauses.
     *
     * @param options - Optional per-request `signal` or timeout override.
     * @returns Total number of matching records.
     * @throws {IgdbError} When authentication, transport, HTTP status, or `{ count }` response validation fails.
     * @example
     * ```ts
     * const total = await igdb.query('games').where((g) => gte(g.rating, 80)).count()
     * ```
     * @see https://api-docs.igdb.com/#examples
     */
    async count(options?: RequestOptions): Promise<number> {
        if (this.#endpoint === 'search') {
            throw new TypeError('The IGDB search endpoint does not support count().')
        }
        const plan: QueryPlan = {
            mode: 'count',
            endpoint: this.#endpoint,
            fields: this.#state.fields,
            where: this.#state.whereAst,
            search: this.#state.searchRaw,
        }
        const result = await this.#transport.request(`${this.#endpoint}/count`, this.buildCount(), options, plan)
        if (typeof result !== 'object' || result === null || Array.isArray(result) || !Object.hasOwn(result, 'count')) {
            throw new IgdbError('INVALID_RESPONSE', 'request')
        }
        const count: unknown = Reflect.get(result, 'count')
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
            throw new IgdbError('INVALID_RESPONSE', 'request')
        }
        return count
    }

    /**
     * Execute the query via `POST /v4/{endpoint}` and return one page of results.
     *
     * @param options - Optional per-request `signal`, `timeout`, or retry overrides.
     * @returns Array of matching IGDB records projected to the selected fields.
     * @throws {IgdbError} When authentication, network, HTTP status, timeout, or response validation fails.
     * @see https://api-docs.igdb.com/#requests
     */
    async execute(options?: RequestOptions): Promise<QueryResult<E, Selection, Excluded>[]> {
        const plan: QueryPlan = {
            endpoint: this.#endpoint,
            fields: this.#state.fields,
            exclude: this.#state.exclude,
            where: this.#state.whereAst,
            orderBy: this.#state.orderByAst,
            search: this.#state.searchRaw,
            limit: this.#state.limit,
            offset: this.#state.offset,
        }
        const result = await this.#transport.request(this.#endpoint, this.build(), options, plan)
        if (
            !Array.isArray(result) ||
            result.some((record: unknown) => record === null || typeof record !== 'object' || Array.isArray(record))
        ) {
            throw new IgdbError('INVALID_RESPONSE', 'request')
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- IGDB owns the selected entity shapes; only the response envelope is checked here.
        return result as QueryResult<E, Selection, Excluded>[]
    }

    /**
     * Iterate through pages sequentially as an `AsyncGenerator`, automatically advancing `offset`.
     * Stops when IGDB returns fewer records than `pageSize`, an empty page, or `maxPages` is reached.
     *
     * @param options - Optional `pageSize` (1–500), `maxPages`, `signal`, and timeout settings.
     * @returns An `AsyncGenerator` yielding each non-empty page of records.
     * @throws {RangeError} When `pageSize` is outside 1–500 or `maxPages` is not a positive safe integer.
     * @throws {IgdbError} When any page request fails.
     * @example
     * ```ts
     * for await (const page of igdb.query('games').fields('id', 'name').paginate({ pageSize: 500, maxPages: 5 })) {
     *   console.log(page.length)
     * }
     * ```
     * @see https://api-docs.igdb.com/#pagination
     */
    paginate(options?: PaginateOptions): AsyncGenerator<QueryResult<E, Selection, Excluded>[], void, undefined> {
        if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
            throw new TypeError('paginate() options must be an object.')
        }
        const pageSize = options?.pageSize ?? this.#state.limit ?? 500
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) {
            throw new RangeError('pageSize must be an integer from 1 to 500.')
        }
        const maxPages = options?.maxPages
        if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) {
            throw new RangeError('maxPages must be a positive safe integer.')
        }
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
    ): AsyncGenerator<QueryResult<E, Selection, Excluded>[], void, undefined> {
        let offset = this.#state.offset ?? 0
        const pageLimit = maxPages ?? Number.POSITIVE_INFINITY
        for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
            const pageQuery =
                offset === 0 && this.#state.offset === undefined
                    ? this.limit(pageSize)
                    : this.limit(pageSize).offset(offset)
            // oxlint-disable-next-line no-await-in-loop -- Pagination fetches pages sequentially until exhausted.
            const page = await pageQuery.execute(requestOptions)
            if (page.length === 0) break
            yield page
            if (page.length < pageSize) break
            if (offset > Number.MAX_SAFE_INTEGER - pageSize) break
            offset += pageSize
        }
    }

    /** Execute for await and Promise-compatible consumption. Each call fetches again. */
    // oxlint-disable-next-line unicorn/no-thenable -- Queries intentionally implement PromiseLike for direct await.
    then<TResult1 = QueryResult<E, Selection, Excluded>[], TResult2 = never>(
        onFulfilled?: ((value: QueryResult<E, Selection, Excluded>[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.execute().then(onFulfilled, onRejected)
    }

    #with(update: Partial<QueryState>): IgdbQuery<E, Selection, Excluded> {
        return new IgdbQuery<E, Selection, Excluded>(this.#endpoint, this.#transport, {
            ...this.#state,
            ...update,
        })
    }
}

const querySnapshots: WeakMap<object, { readonly endpoint: Endpoint; readonly state: QueryState }> =
    /* @__PURE__ */ new WeakMap()

/** @internal Read the endpoint and immutable state of an `IgdbQuery` for `q.from()`. */
export function getQuerySnapshot(query: object): { readonly endpoint: Endpoint; readonly state: QueryState } {
    const snapshot = typeof query === 'object' && query !== null ? querySnapshots.get(query) : undefined
    if (!snapshot) {
        throw new TypeError('Expected an IgdbQuery created by createIgdbClient().query().')
    }
    return snapshot
}

/** @internal */
export function createQuery<E extends Endpoint>(endpoint: E, transport: Transport): IgdbQuery<E> {
    return new IgdbQuery<E>(endpoint, transport, { fields: ['id'] })
}
