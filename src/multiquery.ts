import type { QueryPlan } from './emulator-bridge.js'
import { typeError, rangeError, invalidResponse } from './errors.js'
import type { OrderExpr, Predicate } from './expressions.js'
import {
    applyExcludeState,
    applyFieldsState,
    applyLimitState,
    applyOffsetState,
    applyOrderByState,
    applySearchState,
    applyWhereState,
    buildQueryPlan,
    isKnownEndpoint,
    serializeCountState,
    serializeQueryState,
    type QueryState,
    type SearchableEndpoint,
} from './query-state.js'
import { getQuerySnapshot, type IgdbQuery } from './query.js'
import type { Endpoint } from './schema.js'
import type { RequestOptions, Transport } from './transport.js'
import type { EndpointFields, QueryResult, ValidateExcludeFields, ValidateFields } from './types.js'

const MAX_MULTIQUERY_ENTRIES = 10
const DEFAULT_SUBQUERY_STATE: QueryState = /* @__PURE__ */ Object.freeze({
    fields: /* @__PURE__ */ Object.freeze(['id']),
})

interface InternalMultiEntry {
    readonly scope: symbol
    readonly mode: 'query' | 'count'
    readonly endpoint: Endpoint
    readonly state: QueryState
}

const subQueries = /* @__PURE__ */ new WeakMap<object, InternalMultiEntry>()
const multiQueryEntries = /* @__PURE__ */ new WeakMap<object, readonly CompiledMultiEntry[]>()

function isSafeInt(value: unknown): value is number {
    return Number.isSafeInteger(value)
}

function isRecord(value: unknown): value is object {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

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

    /** @internal */
    constructor(scope: symbol, endpoint: E, state: QueryState) {
        subQueries.set(this, { scope, mode: 'count', endpoint, state })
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
        subQueries.set(this, { scope, mode: 'query', endpoint, state })
    }

    #derive<NextSelection extends string = Selection, NextExcluded extends string = Excluded>(
        state: QueryState,
    ): IgdbSubQuery<E, NextSelection, NextExcluded> {
        return new IgdbSubQuery<E, NextSelection, NextExcluded>(this.#scope, this.#endpoint, state)
    }

    /** Replace the selected fields. Dotted paths expand related records. */
    fields<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateFields<E, P>
    ): IgdbSubQuery<E, P[number], Excluded> {
        return this.#derive<P[number]>(applyFieldsState(this.#state, paths))
    }

    /** Exclude specific non-wildcard fields from the sub-query response. */
    exclude<const P extends readonly [string, ...string[]]>(
        ...paths: P & ValidateExcludeFields<E, P>
    ): IgdbSubQuery<E, Selection, P[number]> {
        return this.#derive<Selection, P[number]>(applyExcludeState(this.#state, paths))
    }

    /** Replace the filter. Returning `undefined` removes the existing filter. */
    where(callback: (fields: EndpointFields<E>) => Predicate<E> | undefined): IgdbSubQuery<E, Selection, Excluded> {
        return this.#derive(applyWhereState(this.#endpoint, this.#state, callback))
    }

    /** Replace the sort with one field expression. */
    orderBy(callback: (fields: EndpointFields<E>) => OrderExpr<E>): IgdbSubQuery<E, Selection, Excluded> {
        return this.#derive(applyOrderByState(this.#endpoint, this.#state, callback))
    }

    /** Search by name on an endpoint that supports IGDB search. */
    search(text: [E] extends [SearchableEndpoint] ? string : never): IgdbSubQuery<E, Selection, Excluded> {
        return this.#derive(applySearchState(this.#endpoint, this.#state, text))
    }

    /** Set the page size, from 1 to 500. */
    limit(count: number): IgdbSubQuery<E, Selection, Excluded> {
        return this.#derive(applyLimitState(this.#state, count))
    }

    /** Set the zero-based page offset. */
    offset(count: number): IgdbSubQuery<E, Selection, Excluded> {
        return this.#derive(applyOffsetState(this.#state, count))
    }

    /** Convert this sub-query into a `/{endpoint}/count` sub-query inside the multiquery batch. */
    count(): IgdbCountSubQuery<E> {
        if (this.#endpoint === 'search') {
            typeError('The IGDB search endpoint does not support count().')
        }
        return new IgdbCountSubQuery<E>(this.#scope, this.#endpoint, this.#state)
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

interface CompiledMultiEntry {
    readonly name: string
    readonly entry: InternalMultiEntry
}

// A field of a reply item: its own property only, so an inherited one counts as absent.
function own(item: object, key: string): unknown {
    return Object.hasOwn(item, key) ? Reflect.get(item, key) : undefined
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
    #built: string | undefined

    /** @internal Construct multiqueries via `client.multiquery()`. */
    constructor(transport: Transport, entries: readonly CompiledMultiEntry[]) {
        this.#transport = transport
        this.#entries = entries
        multiQueryEntries.set(this, entries)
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
        this.#built ??= this.#entries
            .map(({ name, entry }) => {
                const target = entry.mode === 'count' ? `${entry.endpoint}/count` : entry.endpoint
                const body =
                    entry.mode === 'count' ? serializeCountState(entry.state) : serializeQueryState(entry.state)
                return `query ${target} ${JSON.stringify(name)} ${body.length > 0 ? `{ ${body} }` : '{}'};`
            })
            .join('\n')
        return this.#built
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
                plan: buildQueryPlan(entry.endpoint, entry.state, entry.mode),
            })),
        }
        const raw = await this.#transport.request('multiquery', this.build(), options, plan)
        if (!Array.isArray(raw)) {
            invalidResponse()
        }
        const byName = new Map<string, object>()
        for (const item of raw as readonly unknown[]) {
            if (!isRecord(item)) {
                invalidResponse()
            }
            const name = own(item, 'name')
            if (typeof name !== 'string' || byName.has(name)) {
                invalidResponse()
            }
            byName.set(name, item)
        }
        const output: Record<string, unknown> = {}
        for (const { name, entry } of this.#entries) {
            const matched = byName.get(name)
            if (!matched) {
                invalidResponse()
            }
            let entryValue: unknown
            if (entry.mode === 'count') {
                const count = own(matched, 'count')
                if (!isSafeInt(count) || count < 0) {
                    invalidResponse()
                }
                entryValue = count
            } else {
                const rows = own(matched, 'result')
                if (!Array.isArray(rows) || !rows.every(isRecord)) {
                    invalidResponse()
                }
                entryValue = rows
            }
            // RESERVED_MULTIQUERY_NAMES already forbids '__proto__', 'constructor', and 'prototype'.
            output[name] = entryValue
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
// oxlint-disable-next-line no-control-regex -- Intentionally rejecting ASCII control chars in multiquery keys.
const INVALID_MULTIQUERY_NAME_PATTERN = /[\u0000-\u001F\u007F"\\{};]/

/** @internal Read compiled immutable multiquery entries so ViteHub can replay without re-invoking the callback. */
export function getMultiQueryEntries(query: object): readonly CompiledMultiEntry[] {
    const target: object = Object(query)
    const entries = multiQueryEntries.get(target)
    if (!entries) typeError('Expected an IgdbMultiQuery created by multiquery().')
    return entries
}

/** @internal */
export function createMultiQuery<Entries extends Record<string, MultiQueryEntry>>(
    transport: Transport,
    callback: (q: MultiqueryBuilder) => Entries,
): IgdbMultiQuery<MultiQueryResult<Entries>> {
    if (typeof callback !== 'function') {
        typeError('multiquery() requires a callback.')
    }
    const scope = Symbol('igdb.multiquery')
    const baseBuilder = <E extends Endpoint>(endpoint: E): IgdbSubQuery<E> => {
        if (!isKnownEndpoint(endpoint)) {
            typeError('Unknown IGDB endpoint.')
        }
        return new IgdbSubQuery<E>(scope, endpoint, DEFAULT_SUBQUERY_STATE)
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
    if (!isRecord(resultMap)) {
        typeError('multiquery() callback must return an object of sub-queries.')
    }
    const rawEntries = Object.entries(resultMap)
    if (rawEntries.length === 0 || rawEntries.length > MAX_MULTIQUERY_ENTRIES) {
        rangeError('multiquery() requires between 1 and 10 sub-queries.')
    }
    const compiled: CompiledMultiEntry[] = []
    for (const [name, value] of rawEntries) {
        if (name.length === 0 || RESERVED_MULTIQUERY_NAMES.has(name) || INVALID_MULTIQUERY_NAME_PATTERN.test(name)) {
            typeError(`Invalid multiquery entry name: "${name}".`)
        }
        const target: object = Object(value)
        const entry = subQueries.get(target)
        if (!entry || entry.scope !== scope) {
            typeError(`Invalid multiquery entry "${name}": expected a sub-query created by this callback.`)
        }
        compiled.push({ name, entry })
    }
    return new IgdbMultiQuery<MultiQueryResult<Entries>>(transport, compiled)
}
