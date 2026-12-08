import type { QueryPlan } from './emulator-bridge.js'
import { endpoints } from './endpoints.js'
import { IgdbError } from './errors.js'
import {
    compileOrder,
    compilePredicate,
    createFields,
    escapeString,
    type OrderExpr,
    type Predicate,
} from './expressions.js'
import { getQuerySnapshot, type IgdbQuery, type QueryState } from './query.js'
import type { Endpoint } from './schema.js'
import type { RequestOptions, Transport } from './transport.js'
import type { EndpointFields, QueryResult, ValidateExcludeFields, ValidateFields } from './types.js'

const MAX_MULTIQUERY_ENTRIES = 10
const fieldPathPattern: RegExp = /^(?:\*|[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?:\.\*)?)$/
const excludePathPattern: RegExp = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/
const searchableEndpoints = ['characters', 'collections', 'games', 'platforms', 'search', 'themes'] as const
type SearchableEndpoint = (typeof searchableEndpoints)[number]

interface InternalMultiEntry {
    readonly scope: symbol
    readonly mode: 'query' | 'count'
    readonly endpoint: Endpoint
    readonly state: QueryState
    readonly buildBody: () => string
    readonly toPlan: () => QueryPlan
}

const entryRegistry: WeakMap<object, InternalMultiEntry> = /* @__PURE__ */ new WeakMap()

/** Opaque sub-query accepted inside `client.multiquery((q) => ({ ... }))`. */
export interface MultiQueryEntry<Result = unknown> {
    readonly '~result': Result
}

/** Inferred result object produced by `client.multiquery((q) => ({ ... }))`. */
export type MultiQueryResult<Entries extends Record<string, MultiQueryEntry>> = {
    [Key in keyof Entries]: Entries[Key] extends MultiQueryEntry<infer Result> ? Result : never
}

/** A lazy count sub-query created via `q(endpoint)...count()` inside `multiquery()`. */
export class IgdbCountSubQuery<E extends Endpoint> implements MultiQueryEntry<number> {
    declare readonly '~result': number
    readonly #endpoint: E

    /** @internal */
    constructor(scope: symbol, endpoint: E, state: QueryState) {
        this.#endpoint = endpoint
        entryRegistry.set(this, {
            scope,
            mode: 'count',
            endpoint,
            state,
            buildBody: () => serializeCountBody(state),
            toPlan: () => ({
                mode: 'count',
                endpoint: this.#endpoint,
                fields: state.fields,
                where: state.whereAst,
                search: state.searchRaw,
            }),
        })
    }
}

/**
 * A lazy, non-thenable sub-query builder passed to `client.multiquery((q) => ({ ... }))`.
 * Mirrors `IgdbQuery` clauses without executing on `await`, and supports `.count()` directly.
 */
export class IgdbSubQuery<
    E extends Endpoint,
    Selection extends string = 'id',
    Excluded extends string = never,
> implements MultiQueryEntry<QueryResult<E, Selection, Excluded>[]> {
    declare readonly '~result': QueryResult<E, Selection, Excluded>[]
    readonly #scope: symbol
    readonly #endpoint: E
    readonly #state: QueryState

    /** @internal */
    constructor(scope: symbol, endpoint: E, state: QueryState) {
        this.#scope = scope
        this.#endpoint = endpoint
        this.#state = state
        entryRegistry.set(this, {
            scope,
            mode: 'query',
            endpoint,
            state,
            buildBody: () => serializeQueryBody(state),
            toPlan: () => ({
                mode: 'query',
                endpoint: this.#endpoint,
                fields: state.fields,
                exclude: state.exclude,
                where: state.whereAst,
                orderBy: state.orderByAst,
                search: state.searchRaw,
                limit: state.limit,
                offset: state.offset,
            }),
        })
    }

    /** Replace the selected fields. Dotted paths expand related records. */
    fields<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateFields<E, P>
    ): IgdbSubQuery<E, P[number], Excluded> {
        if (paths.length === 0 || paths.some((path) => typeof path !== 'string' || !fieldPathPattern.test(path))) {
            throw new TypeError('fields() requires valid, nonempty IGDB field paths.')
        }
        return new IgdbSubQuery<E, P[number], Excluded>(this.#scope, this.#endpoint, {
            ...this.#state,
            fields: [...new Set(paths)],
        })
    }

    /** Exclude specific non-wildcard fields from the sub-query response. */
    exclude<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateExcludeFields<E, P>
    ): IgdbSubQuery<E, Selection, P[number]> {
        if (paths.length === 0 || paths.some((path) => typeof path !== 'string' || !excludePathPattern.test(path))) {
            throw new TypeError('exclude() requires valid, nonempty, non-wildcard IGDB field paths.')
        }
        return new IgdbSubQuery<E, Selection, P[number]>(this.#scope, this.#endpoint, {
            ...this.#state,
            exclude: [...new Set(paths)],
        })
    }

    /** Replace the filter. Returning `undefined` removes the existing filter. */
    where(callback: (fields: EndpointFields<E>) => Predicate<E> | undefined): IgdbSubQuery<E, Selection, Excluded> {
        if (typeof callback !== 'function') throw new TypeError('where() requires a callback.')
        const compiled = compilePredicate(callback(createFields(this.#endpoint)), this.#endpoint)
        return this.#with({
            where: compiled?.text,
            whereAst: compiled?.ast,
        })
    }

    /** Replace the sort with one field expression. */
    orderBy(callback: (fields: EndpointFields<E>) => OrderExpr<E>): IgdbSubQuery<E, Selection, Excluded> {
        if (typeof callback !== 'function') throw new TypeError('orderBy() requires a callback.')
        const compiled = compileOrder(callback(createFields(this.#endpoint)), this.#endpoint)
        return this.#with({
            orderBy: compiled.text,
            orderByAst: compiled.ast,
        })
    }

    /** Search by name on an endpoint that supports IGDB search. */
    search(text: [E] extends [SearchableEndpoint] ? string : never): IgdbSubQuery<E, Selection, Excluded> {
        if (!(searchableEndpoints as readonly Endpoint[]).includes(this.#endpoint)) {
            throw new TypeError('This IGDB endpoint does not support search().')
        }
        if (typeof text !== 'string') throw new TypeError('search() requires a string.')
        return this.#with({ search: escapeString(text), searchRaw: text })
    }

    /** Set the page size, from 1 to 500. */
    limit(count: number): IgdbSubQuery<E, Selection, Excluded> {
        if (!Number.isSafeInteger(count) || count < 1 || count > 500) {
            throw new RangeError('limit() must be an integer from 1 to 500.')
        }
        return this.#with({ limit: count })
    }

    /** Set the zero-based page offset. */
    offset(count: number): IgdbSubQuery<E, Selection, Excluded> {
        if (!Number.isSafeInteger(count) || count < 0) {
            throw new RangeError('offset() must be a nonnegative safe integer.')
        }
        return this.#with({ offset: count })
    }

    /** Convert this sub-query into a `/{endpoint}/count` sub-query inside the multiquery batch. */
    count(): IgdbCountSubQuery<E> {
        if (this.#endpoint === 'search') {
            throw new TypeError('The IGDB search endpoint does not support count().')
        }
        return new IgdbCountSubQuery<E>(this.#scope, this.#endpoint, this.#state)
    }

    #with(update: Partial<QueryState>): IgdbSubQuery<E, Selection, Excluded> {
        return new IgdbSubQuery<E, Selection, Excluded>(this.#scope, this.#endpoint, {
            ...this.#state,
            ...update,
        })
    }
}

/** Factory passed to `client.multiquery((q) => ({ ... }))` to build up to 10 sub-queries. */
export interface MultiqueryBuilder {
    /** Start a new lazy sub-query targeting an IGDB v4 endpoint. */
    <E extends Endpoint>(endpoint: E): IgdbSubQuery<E>
    /** Import an already-configured `IgdbQuery` into this multiquery batch. */
    from<E extends Endpoint, Selection extends string, Excluded extends string>(
        query: IgdbQuery<E, Selection, Excluded>,
    ): IgdbSubQuery<E, Selection, Excluded>
}

function serializeQueryBody(state: QueryState): string {
    const clauses = [`fields ${state.fields.join(',')};`]
    if (state.exclude !== undefined && state.exclude.length > 0) clauses.push(`exclude ${state.exclude.join(',')};`)
    if (state.search !== undefined) clauses.push(`search ${state.search};`)
    if (state.where !== undefined) clauses.push(`where ${state.where};`)
    if (state.orderBy !== undefined) clauses.push(`sort ${state.orderBy};`)
    if (state.limit !== undefined) clauses.push(`limit ${state.limit};`)
    if (state.offset !== undefined) clauses.push(`offset ${state.offset};`)
    return clauses.join(' ')
}

function serializeCountBody(state: QueryState): string {
    const clauses: string[] = []
    if (state.search !== undefined) clauses.push(`search ${state.search};`)
    if (state.where !== undefined) clauses.push(`where ${state.where};`)
    return clauses.join(' ')
}

interface CompiledMultiEntry {
    readonly name: string
    readonly entry: InternalMultiEntry
}

/**
 * A reusable, immutable IGDB `/multiquery` batch returning a typed result object.
 * Await it directly or call `.execute(options)` to run up to 10 sub-queries in one HTTP request.
 *
 * @see https://api-docs.igdb.com/#multi-query
 */
export class IgdbMultiQuery<Result extends Record<string, unknown>> implements PromiseLike<Result> {
    readonly #transport: Transport
    readonly #entries: readonly CompiledMultiEntry[]

    /** @internal Construct multiqueries via `client.multiquery()`. */
    constructor(transport: Transport, entries: readonly CompiledMultiEntry[]) {
        this.#transport = transport
        this.#entries = entries
        multiQuerySnapshots.set(this, entries)
    }

    /**
     * Serialize the full APICalypse `/multiquery` request body without performing network I/O.
     *
     * @returns Multi-line `query <endpoint> "<name>" { ... };` body string.
     * @example
     * ```ts
     * const mq = igdb.multiquery((q) => ({
     *   total: q('games').count(),
     *   items: q('games').fields('id', 'name').limit(5),
     * }))
     * mq.build()
     * ```
     * @see https://api-docs.igdb.com/#multi-query
     */
    build(): string {
        return this.#entries
            .map(({ name, entry }) => {
                const target = entry.mode === 'count' ? `${entry.endpoint}/count` : entry.endpoint
                const body = entry.buildBody()
                return body.length > 0
                    ? `query ${target} ${JSON.stringify(name)} { ${body} };`
                    : `query ${target} ${JSON.stringify(name)} {};`
            })
            .join('\n')
    }

    /**
     * Execute all sub-queries in a single `POST /v4/multiquery` request.
     *
     * @param options - Optional per-request `signal` or timeout override.
     * @returns An object mapping each requested key to its rows array or count number.
     * @throws {IgdbError} When authentication, transport, HTTP status, or response shape validation fails.
     * @see https://api-docs.igdb.com/#multi-query
     */
    async execute(options?: RequestOptions): Promise<Result> {
        const plan: QueryPlan = {
            mode: 'multiquery',
            endpoint: 'games',
            fields: ['id'],
            multiquery: this.#entries.map(({ name, entry }) => ({
                name,
                plan: entry.toPlan(),
            })),
        }
        const raw = await this.#transport.request('multiquery', this.build(), options, plan)
        if (!Array.isArray(raw)) {
            throw new IgdbError('INVALID_RESPONSE', 'request')
        }
        const byName = new Map<string, object>()
        for (const item of raw as readonly unknown[]) {
            if (item === null || typeof item !== 'object' || Array.isArray(item)) {
                throw new IgdbError('INVALID_RESPONSE', 'request')
            }
            const name: unknown = Reflect.get(item, 'name')
            if (typeof name !== 'string' || byName.has(name)) {
                throw new IgdbError('INVALID_RESPONSE', 'request')
            }
            byName.set(name, item)
        }
        const output: Record<string, unknown> = {}
        for (const { name, entry } of this.#entries) {
            const matched = byName.get(name)
            if (!matched) {
                throw new IgdbError('INVALID_RESPONSE', 'request')
            }
            let entryValue: unknown
            if (entry.mode === 'count') {
                const count: unknown = Object.hasOwn(matched, 'count') ? Reflect.get(matched, 'count') : undefined
                if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
                    throw new IgdbError('INVALID_RESPONSE', 'request')
                }
                entryValue = count
            } else {
                const rows: unknown = Object.hasOwn(matched, 'result') ? Reflect.get(matched, 'result') : undefined
                if (
                    !Array.isArray(rows) ||
                    rows.some((row: unknown) => row === null || typeof row !== 'object' || Array.isArray(row))
                ) {
                    throw new IgdbError('INVALID_RESPONSE', 'request')
                }
                entryValue = rows
            }
            Object.defineProperty(output, name, {
                value: entryValue,
                enumerable: true,
                writable: true,
                configurable: true,
            })
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Each entry is validated against its mode (count vs rows).
        return output as Result
    }

    /** Execute for `await` and Promise-compatible consumption. Each call fetches again. */
    // oxlint-disable-next-line unicorn/no-thenable -- MultiQueries intentionally implement PromiseLike for direct await.
    then<TResult1 = Result, TResult2 = never>(
        onFulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return this.execute().then(onFulfilled, onRejected)
    }
}

const RESERVED_MULTIQUERY_NAMES: ReadonlySet<string> = /* @__PURE__ */ new Set([
    '__proto__',
    'constructor',
    'prototype',
])

const multiQuerySnapshots: WeakMap<object, readonly CompiledMultiEntry[]> = /* @__PURE__ */ new WeakMap()

/** @internal Read compiled immutable multiquery entries so ViteHub can replay without re-invoking the callback. */
export function getMultiQueryEntries(query: object): readonly CompiledMultiEntry[] {
    const entries = multiQuerySnapshots.get(query)
    if (!entries) throw new TypeError('Expected an IgdbMultiQuery created by multiquery().')
    return entries
}

/** @internal Replay pre-compiled multiquery entries against a target transport. */
export function replayMultiQuery<Result extends Record<string, unknown>>(
    transport: Transport,
    entries: readonly CompiledMultiEntry[],
): IgdbMultiQuery<Result> {
    return new IgdbMultiQuery<Result>(transport, entries)
}

/** @internal */
export function createMultiQuery<Entries extends Record<string, MultiQueryEntry>>(
    transport: Transport,
    callback: (q: MultiqueryBuilder) => Entries,
): IgdbMultiQuery<MultiQueryResult<Entries>> {
    if (typeof callback !== 'function') {
        throw new TypeError('multiquery() requires a callback.')
    }
    const scope = Symbol('igdb.multiquery')
    const baseBuilder = <E extends Endpoint>(endpoint: E): IgdbSubQuery<E> => {
        if (typeof endpoint !== 'string' || !endpoints.includes(endpoint)) {
            throw new TypeError('Unknown IGDB endpoint.')
        }
        return new IgdbSubQuery<E>(scope, endpoint, { fields: ['id'] })
    }
    const builder: MultiqueryBuilder = Object.assign(baseBuilder, {
        from<E extends Endpoint, Selection extends string, Excluded extends string>(
            query: IgdbQuery<E, Selection, Excluded>,
        ): IgdbSubQuery<E, Selection, Excluded> {
            const snapshot = getQuerySnapshot(query)
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Snapshot preserves the exact endpoint of the IgdbQuery.
            return new IgdbSubQuery<E, Selection, Excluded>(scope, snapshot.endpoint as E, snapshot.state)
        },
    })

    const resultMap = callback(builder)
    if (typeof resultMap !== 'object' || resultMap === null || Array.isArray(resultMap)) {
        throw new TypeError('multiquery() callback must return an object of sub-queries.')
    }
    const rawEntries = Object.entries(resultMap)
    if (rawEntries.length === 0 || rawEntries.length > MAX_MULTIQUERY_ENTRIES) {
        throw new RangeError('multiquery() requires between 1 and 10 sub-queries.')
    }
    const compiled: CompiledMultiEntry[] = rawEntries.map(([name, value]) => {
        // oxlint-disable-next-line no-control-regex -- Intentionally rejecting ASCII control chars in multiquery keys.
        if (name.length === 0 || RESERVED_MULTIQUERY_NAMES.has(name) || /[\u0000-\u001F\u007F"\\{};]/.test(name)) {
            throw new TypeError(`Invalid multiquery entry name: "${name}".`)
        }
        const entry = typeof value === 'object' && value !== null ? entryRegistry.get(value) : undefined
        if (!entry || entry.scope !== scope) {
            throw new TypeError(`Invalid multiquery entry "${name}": expected a sub-query created by this callback.`)
        }
        return { name, entry }
    })
    return new IgdbMultiQuery<MultiQueryResult<Entries>>(transport, compiled)
}
