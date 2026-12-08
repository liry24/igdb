import type { OrderAst, PredicateAst, QueryPlan } from './emulator-bridge.js'
import { endpoints } from './endpoints.js'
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
const endpointSet: ReadonlySet<string> = /* @__PURE__ */ new Set(endpoints)
const searchableEndpointSet: ReadonlySet<string> = /* @__PURE__ */ new Set(searchableEndpoints)

export type SearchableEndpoint = (typeof searchableEndpoints)[number]

/** @internal O(1) endpoint allowlist check backed by a Set. */
export function isKnownEndpoint(endpoint: unknown): endpoint is Endpoint {
    return typeof endpoint === 'string' && endpointSet.has(endpoint)
}

function normalizeFieldPaths(paths: readonly string[], pattern: RegExp, errorMessage: string): readonly string[] {
    const len = paths.length
    if (len === 0) throw new TypeError(errorMessage)
    const deduped: string[] = []
    const seen = len > 8 ? new Set<string>() : undefined
    for (let i = 0; i < len; i++) {
        const path = paths[i]
        if (typeof path !== 'string' || !pattern.test(path)) {
            throw new TypeError(errorMessage)
        }
        if (seen) {
            if (!seen.has(path)) {
                seen.add(path)
                deduped.push(path)
            }
        } else if (!deduped.includes(path)) {
            deduped.push(path)
        }
    }
    return deduped
}

/** @internal */
export function applyFieldsState(state: QueryState, paths: readonly string[]): QueryState {
    const fields = normalizeFieldPaths(paths, fieldPathPattern, 'fields() requires valid, nonempty IGDB field paths.')
    return { ...state, fields }
}

/** @internal */
export function applyExcludeState(state: QueryState, paths: readonly string[]): QueryState {
    const exclude = normalizeFieldPaths(
        paths,
        excludePathPattern,
        'exclude() requires valid, nonempty, non-wildcard IGDB field paths.',
    )
    return { ...state, exclude }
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
    if (!searchableEndpointSet.has(endpoint)) {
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
    const fieldsText = state.fields.length === 1 ? state.fields[0] : state.fields.join(',')
    let out = `fields ${fieldsText};`
    if (state.exclude !== undefined && state.exclude.length > 0) {
        const excludeText = state.exclude.length === 1 ? state.exclude[0] : state.exclude.join(',')
        out += ` exclude ${excludeText};`
    }
    if (state.search !== undefined) out += ` search ${state.search};`
    if (state.where !== undefined) out += ` where ${state.where};`
    if (state.orderBy !== undefined) out += ` sort ${state.orderBy};`
    if (state.limit !== undefined) out += ` limit ${state.limit};`
    if (state.offset !== undefined) out += ` offset ${state.offset};`
    return out
}

/** @internal */
export function serializeCountState(state: QueryState): string {
    if (state.search !== undefined && state.where !== undefined) {
        return `search ${state.search}; where ${state.where};`
    }
    if (state.search !== undefined) return `search ${state.search};`
    if (state.where !== undefined) return `where ${state.where};`
    return ''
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
