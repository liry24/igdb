import type { OrderAst, PredicateAst, QueryPlan } from './emulator-bridge.js'
import {
    compileOrder,
    compilePredicate,
    createFields,
    escapeString,
    type OrderExpr,
    type Predicate,
} from './expressions.js'
import type { Endpoint } from './schema.js'
import type { EndpointFields } from './types.js'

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

const fieldPathPattern = /^(?:\*|[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?:\.\*)?)$/
const excludePathPattern = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/
// Searchable endpoints listed at https://api-docs.igdb.com/, plus Search itself.
const searchableEndpoints = ['characters', 'collections', 'games', 'platforms', 'search', 'themes'] as const

export type SearchableEndpoint = (typeof searchableEndpoints)[number]

/** @internal */
export function applyFieldsState(state: QueryState, paths: readonly string[]): QueryState {
    if (paths.length === 0 || paths.some((path) => typeof path !== 'string' || !fieldPathPattern.test(path))) {
        throw new TypeError('fields() requires valid, nonempty IGDB field paths.')
    }
    return { ...state, fields: [...new Set(paths)] }
}

/** @internal */
export function applyExcludeState(state: QueryState, paths: readonly string[]): QueryState {
    if (paths.length === 0 || paths.some((path) => typeof path !== 'string' || !excludePathPattern.test(path))) {
        throw new TypeError('exclude() requires valid, nonempty, non-wildcard IGDB field paths.')
    }
    return { ...state, exclude: [...new Set(paths)] }
}

/** @internal */
export function applyWhereState<E extends Endpoint>(
    endpoint: E,
    state: QueryState,
    callback: (fields: EndpointFields<E>) => Predicate<E> | undefined,
): QueryState {
    if (typeof callback !== 'function') throw new TypeError('where() requires a callback.')
    const compiled = compilePredicate(callback(createFields(endpoint)), endpoint)
    return { ...state, where: compiled?.text, whereAst: compiled?.ast }
}

/** @internal */
export function applyOrderByState<E extends Endpoint>(
    endpoint: E,
    state: QueryState,
    callback: (fields: EndpointFields<E>) => OrderExpr<E>,
): QueryState {
    if (typeof callback !== 'function') throw new TypeError('orderBy() requires a callback.')
    const compiled = compileOrder(callback(createFields(endpoint)), endpoint)
    return { ...state, orderBy: compiled.text, orderByAst: compiled.ast }
}

/** @internal */
export function applySearchState(endpoint: Endpoint, state: QueryState, text: string): QueryState {
    if (!(searchableEndpoints as readonly Endpoint[]).includes(endpoint)) {
        throw new TypeError('This IGDB endpoint does not support search().')
    }
    if (typeof text !== 'string') throw new TypeError('search() requires a string.')
    return { ...state, search: escapeString(text), searchRaw: text }
}

/** @internal */
export function applyLimitState(state: QueryState, count: number): QueryState {
    if (!Number.isSafeInteger(count) || count < 1 || count > 500) {
        throw new RangeError('limit() must be an integer from 1 to 500.')
    }
    return { ...state, limit: count }
}

/** @internal */
export function applyOffsetState(state: QueryState, count: number): QueryState {
    if (!Number.isSafeInteger(count) || count < 0) {
        throw new RangeError('offset() must be a nonnegative safe integer.')
    }
    return { ...state, offset: count }
}

/** @internal */
export function serializeQueryState(state: QueryState): string {
    const clauses = [`fields ${state.fields.join(',')};`]
    if (state.exclude !== undefined && state.exclude.length > 0) clauses.push(`exclude ${state.exclude.join(',')};`)
    if (state.search !== undefined) clauses.push(`search ${state.search};`)
    if (state.where !== undefined) clauses.push(`where ${state.where};`)
    if (state.orderBy !== undefined) clauses.push(`sort ${state.orderBy};`)
    if (state.limit !== undefined) clauses.push(`limit ${state.limit};`)
    if (state.offset !== undefined) clauses.push(`offset ${state.offset};`)
    return clauses.join(' ')
}

/** @internal */
export function serializeCountState(state: QueryState): string {
    const clauses: string[] = []
    if (state.search !== undefined) clauses.push(`search ${state.search};`)
    if (state.where !== undefined) clauses.push(`where ${state.where};`)
    return clauses.join(' ')
}

/** @internal */
export function buildQueryPlan(endpoint: Endpoint, state: QueryState, mode?: 'query' | 'count'): QueryPlan {
    return mode === 'count'
        ? {
              mode: 'count',
              endpoint,
              fields: state.fields,
              where: state.whereAst,
              search: state.searchRaw,
          }
        : {
              ...(mode === undefined ? {} : { mode }),
              endpoint,
              fields: state.fields,
              exclude: state.exclude,
              where: state.whereAst,
              orderBy: state.orderByAst,
              search: state.searchRaw,
              limit: state.limit,
              offset: state.offset,
          }
}
