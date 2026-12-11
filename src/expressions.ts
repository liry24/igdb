import type { OrderAst, PredicateAst, Scalar } from './emulator-bridge.js'
import { typeError, rangeError } from './errors.js'
import type { Endpoint } from './schema.js'
import type { EndpointFields } from './types.js'

declare const fieldBrand: unique symbol
declare const predicateBrand: unique symbol
declare const orderBrand: unique symbol

/** A typed reference, not the value returned by IGDB. */
export interface FieldRef<E extends Endpoint = Endpoint, Value = unknown, Many extends boolean = false> {
    readonly [fieldBrand]: {
        readonly endpoint: E
        readonly value: Value
        readonly many: Many
    }
}

/** An opaque, endpoint-specific APICalypse condition. */
export interface Predicate<E extends Endpoint = Endpoint> {
    readonly [predicateBrand]: E
}

/** An opaque, endpoint-specific sort expression. */
export interface OrderExpr<E extends Endpoint = Endpoint> {
    readonly [orderBrand]: E
}

type AnyField = FieldRef<Endpoint, unknown, boolean>

interface Reference<E extends Endpoint = Endpoint> {
    readonly endpoint: E
    readonly path: string
}

interface PredicateEntry<E extends Endpoint = Endpoint> {
    readonly endpoint: E
    readonly text: string
    readonly ast: PredicateAst
}

interface OrderEntry extends CompiledOrder {
    readonly endpoint: Endpoint
}

/** @internal */
export interface CompiledPredicate {
    readonly text: string
    readonly ast: PredicateAst
}

/** @internal */
export interface CompiledOrder {
    readonly text: string
    readonly ast: OrderAst
}

const references: WeakMap<object, Reference> = /* @__PURE__ */ new WeakMap()
const predicates: WeakMap<object, PredicateEntry> = /* @__PURE__ */ new WeakMap()
const orders: WeakMap<object, OrderEntry> = /* @__PURE__ */ new WeakMap()
// What compileOrder reads for a value the registry does not hold: an entry of no endpoint, refused like a foreign one.
const NO_ORDER: Partial<OrderEntry> = {}
const fieldRootCache: Map<Endpoint, object> = /* @__PURE__ */ new Map()
const FROZEN_EMPTY: Readonly<Record<string, never>> = /* @__PURE__ */ Object.freeze({})
const MAX_CACHED_CHILDREN = 256
const MAX_CACHED_DEPTH = 6
const fieldNamePattern: RegExp = /^[a-z][a-z0-9_]*$/

function getReference<E extends Endpoint>(value: FieldRef<E, unknown, boolean>): Reference<E> {
    // A WeakMap answers undefined for every value it does not hold, primitives included.
    const reference = references.get(value)
    if (!reference || reference.path.length === 0) {
        typeError('Expected an IGDB field reference.')
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The registry preserves the endpoint used to create each opaque reference.
    return reference as Reference<E>
}

function getPredicateEntry<E extends Endpoint>(value: Predicate<E>): PredicateEntry<E> {
    const entry = predicates.get(value)
    if (!entry) typeError('Expected an IGDB expression.')
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only predicate factories can add entries to this registry.
    return entry as PredicateEntry<E>
}

const RESERVED_FIELD_PROPS: ReadonlySet<string> = /* @__PURE__ */ new Set([
    'then',
    'toJSON',
    'toString',
    'valueOf',
    'constructor',
    'prototype',
    '__proto__',
    'hasOwnProperty',
])

function createReference(endpoint: Endpoint, path: string, depth: number): object {
    let children: Map<string, object> | undefined
    const reference = new Proxy(FROZEN_EMPTY, {
        get(_target, key): unknown {
            // Field references must not become thenables or break JS serialization/introspection.
            if (typeof key !== 'string' || RESERVED_FIELD_PROPS.has(key)) return undefined
            if (!fieldNamePattern.test(key)) typeError('Invalid IGDB field name.')
            let child = children?.get(key)
            if (!child) {
                child = createReference(endpoint, path ? `${path}.${key}` : key, depth + 1)
                if (depth < MAX_CACHED_DEPTH) {
                    if (!children) children = new Map<string, object>()
                    if (children.size < MAX_CACHED_CHILDREN) {
                        children.set(key, child)
                    }
                }
            }
            return child
        },
    })
    references.set(reference, { endpoint, path })
    return reference
}

/** @internal Creates only the field paths accessed by the caller. */
export function createFields<E extends Endpoint>(endpoint: E): EndpointFields<E> {
    let root = fieldRootCache.get(endpoint)
    if (!root) {
        root = createReference(endpoint, '', 0)
        fieldRootCache.set(endpoint, root)
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The Proxy constructs typed field paths lazily instead of materializing the schema.
    return root as EndpointFields<E>
}

/** @internal The shared serializer for APICalypse string values. */
export function escapeString(value: string): string {
    if (typeof value !== 'string') typeError('Expected a string.')
    // A string iterates by code point, so a one-unit surrogate is an unpaired one.
    for (const char of value) {
        const code = char.charCodeAt(0)
        if (
            code < 0x20
                ? code !== 0x09 && code !== 0x0a && code !== 0x0d
                : code === 0x7f || (char.length === 1 && code >= 0xd800 && code <= 0xdfff)
        ) {
            typeError('IGDB string values must not contain control characters or unpaired surrogates.')
        }
    }
    return JSON.stringify(value)
}

function validateScalar(value: unknown): Scalar {
    if (
        typeof value !== 'string' &&
        typeof value !== 'boolean' &&
        !(typeof value === 'number' && Number.isFinite(value))
    ) {
        typeError('IGDB values must be strings, booleans, or finite numbers.')
    }
    return value
}

function formatScalar(value: Scalar): string {
    if (typeof value === 'string') return escapeString(value)
    if (typeof value === 'number') {
        const text = String(value)
        // JavaScript writes an exponent with a lower-case e.
        if (text.includes('e')) {
            rangeError('IGDB numeric values must not require scientific notation.')
        }
        return text
    }
    return String(value)
}

function predicate<E extends Endpoint>(endpoint: E, text: string, ast: PredicateAst): Predicate<E> {
    const result = Object.freeze({})
    predicates.set(result, { endpoint, text, ast })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private registry supplies the opaque brand without a runtime symbol.
    return result as Predicate<E>
}

function comparison<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    op: '=' | '!=',
    value: unknown,
): Predicate<E> {
    const reference = getReference(field)
    const validated = validateScalar(value)
    return predicate<E>(reference.endpoint, `${reference.path} ${op} ${formatScalar(validated)}`, {
        kind: 'compare',
        path: reference.path,
        op,
        value: validated,
    })
}

function numericComparison<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    op: '>' | '>=' | '<' | '<=',
    value: number,
): Predicate<E> {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        typeError('Numeric comparisons require a finite number.')
    }
    const reference = getReference(field)
    return predicate<E>(reference.endpoint, `${reference.path} ${op} ${formatScalar(value)}`, {
        kind: 'compare',
        path: reference.path,
        op,
        value,
    })
}

/** Compare a scalar field with a value of the same type. */
/* @__NO_SIDE_EFFECTS__ */
export function eq<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value>,
    value: NoInfer<Value>,
): Predicate<E> {
    return comparison(field, '=', value)
}

/* @__NO_SIDE_EFFECTS__ */
export function ne<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value>,
    value: NoInfer<Value>,
): Predicate<E> {
    return comparison(field, '!=', value)
}

/** Numeric comparisons also support numeric paths through a many relation. */
/* @__NO_SIDE_EFFECTS__ */
export function gt<E extends Endpoint, Value extends number>(
    field: FieldRef<E, Value, boolean>,
    value: NoInfer<Value>,
): Predicate<E> {
    return numericComparison(field, '>', value)
}

/* @__NO_SIDE_EFFECTS__ */
export function gte<E extends Endpoint, Value extends number>(
    field: FieldRef<E, Value, boolean>,
    value: NoInfer<Value>,
): Predicate<E> {
    return numericComparison(field, '>=', value)
}

/* @__NO_SIDE_EFFECTS__ */
export function lt<E extends Endpoint, Value extends number>(
    field: FieldRef<E, Value, boolean>,
    value: NoInfer<Value>,
): Predicate<E> {
    return numericComparison(field, '<', value)
}

/* @__NO_SIDE_EFFECTS__ */
export function lte<E extends Endpoint, Value extends number>(
    field: FieldRef<E, Value, boolean>,
    value: NoInfer<Value>,
): Predicate<E> {
    return numericComparison(field, '<=', value)
}

function combine<E extends Endpoint>(
    operator: '&' | '|',
    conditions: readonly (Predicate<E> | undefined)[],
): Predicate<E> | undefined {
    let first: PredicateEntry<E> | undefined
    let text = ''
    let children: PredicateAst[] | undefined
    const separator = operator === '&' ? ' & ' : ' | '

    for (const condition of conditions) {
        if (condition === undefined) continue
        const entry = getPredicateEntry(condition)
        if (!first) {
            first = entry
            text = entry.text
        } else {
            if (entry.endpoint !== first.endpoint) {
                typeError('Cannot combine conditions from different IGDB endpoints.')
            }
            if (!children) {
                children = [first.ast]
            }
            text += separator + entry.text
            children.push(entry.ast)
        }
    }

    if (!first) return undefined
    if (!children) {
        return predicate<E>(first.endpoint, first.text, first.ast)
    }
    return predicate<E>(first.endpoint, `(${text})`, {
        kind: operator === '&' ? 'and' : 'or',
        children,
    })
}

/** Undefined conditions are omitted; an empty conjunction is undefined. */
/* @__NO_SIDE_EFFECTS__ */
export function and<E extends Endpoint>(
    ...conditions: readonly (Predicate<E> | undefined)[]
): Predicate<E> | undefined {
    return combine('&', conditions)
}

/** Undefined conditions are omitted; an empty disjunction is undefined. */
/* @__NO_SIDE_EFFECTS__ */
export function or<E extends Endpoint>(...conditions: readonly (Predicate<E> | undefined)[]): Predicate<E> | undefined {
    return combine('|', conditions)
}

/** Options controlling string matching helpers (`startsWith`, `endsWith`, `contains`). */
export interface StringMatchOptions {
    /** Whether matching is case-sensitive (`=` when `true`, `~` when `false`). Default: `true`. */
    readonly caseSensitive?: boolean | undefined
}

function stringMatch<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    mode: 'exact' | 'prefix' | 'postfix' | 'infix',
    value: string,
    caseSensitive: boolean,
): Predicate<E> {
    const reference = getReference(field)
    if (typeof value !== 'string') typeError('String match helpers require a string value.')
    if (mode !== 'exact' && value.length === 0) {
        rangeError('Wildcard string match helpers require a non-empty string value.')
    }
    if (typeof caseSensitive !== 'boolean') typeError('caseSensitive must be a boolean.')
    const op = caseSensitive ? '=' : '~'
    const escaped = escapeString(value)
    const rhs =
        mode === 'exact'
            ? escaped
            : mode === 'prefix'
              ? `${escaped}*`
              : mode === 'postfix'
                ? `*${escaped}`
                : `*${escaped}*`
    return predicate<E>(reference.endpoint, `${reference.path} ${op} ${rhs}`, {
        kind: 'stringMatch',
        path: reference.path,
        mode,
        value,
        caseSensitive,
    })
}

/**
 * Case-insensitive exact string match (`field ~ "value"`).
 *
 * @param field - A string field reference on the target endpoint.
 * @param value - The exact string to compare without case sensitivity.
 * @returns An opaque predicate for `.where()`.
 * @throws {TypeError} When `field` is not a valid field reference or `value` is not a string.
 * @example
 * ```ts
 * igdb.query('games').where((g) => ieq(g.name, 'elden ring'))
 * ```
 * @see https://api-docs.igdb.com/#filters
 */
/* @__NO_SIDE_EFFECTS__ */
export function ieq<E extends Endpoint>(field: FieldRef<E, string, boolean>, value: string): Predicate<E> {
    return stringMatch(field, 'exact', value, false)
}

/**
 * Prefix string match (`field = "prefix"*` or `field ~ "prefix"*`).
 *
 * @param field - A string field reference on the target endpoint.
 * @param value - The prefix string to match.
 * @param options - Optional matching settings (`caseSensitive` defaults to `true`).
 * @returns An opaque predicate for `.where()`.
 * @throws {TypeError} When `field` is invalid or `value` is not a string.
 * @example
 * ```ts
 * igdb.query('games').where((g) => startsWith(g.name, 'Super', { caseSensitive: false }))
 * ```
 * @see https://api-docs.igdb.com/#filters
 */
/* @__NO_SIDE_EFFECTS__ */
export function startsWith<E extends Endpoint>(
    field: FieldRef<E, string, boolean>,
    value: string,
    options?: StringMatchOptions,
): Predicate<E> {
    return stringMatch(field, 'prefix', value, options?.caseSensitive ?? true)
}

/**
 * Postfix string match (`field = *"suffix"` or `field ~ *"suffix"`).
 *
 * @param field - A string field reference on the target endpoint.
 * @param value - The suffix string to match.
 * @param options - Optional matching settings (`caseSensitive` defaults to `true`).
 * @returns An opaque predicate for `.where()`.
 * @throws {TypeError} When `field` is invalid or `value` is not a string.
 * @example
 * ```ts
 * igdb.query('games').where((g) => endsWith(g.name, 'World'))
 * ```
 * @see https://api-docs.igdb.com/#filters
 */
/* @__NO_SIDE_EFFECTS__ */
export function endsWith<E extends Endpoint>(
    field: FieldRef<E, string, boolean>,
    value: string,
    options?: StringMatchOptions,
): Predicate<E> {
    return stringMatch(field, 'postfix', value, options?.caseSensitive ?? true)
}

/**
 * Infix (substring) string match (`field = *"part"*` or `field ~ *"part"*`).
 *
 * @param field - A string field reference on the target endpoint.
 * @param value - The substring to match anywhere within the field.
 * @param options - Optional matching settings (`caseSensitive` defaults to `true`).
 * @returns An opaque predicate for `.where()`.
 * @throws {TypeError} When `field` is invalid or `value` is not a string.
 * @example
 * ```ts
 * igdb.query('games').where((g) => contains(g.name, 'zelda', { caseSensitive: false }))
 * ```
 * @see https://api-docs.igdb.com/#filters
 */
/* @__NO_SIDE_EFFECTS__ */
export function contains<E extends Endpoint>(
    field: FieldRef<E, string, boolean>,
    value: string,
    options?: StringMatchOptions,
): Predicate<E> {
    return stringMatch(field, 'infix', value, options?.caseSensitive ?? true)
}

function listComparison<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    kind: 'in' | 'notIn' | 'arrayContains' | 'arrayOverlaps' | 'arrayEquals' | 'arrayNotContains' | 'arrayNotOverlaps',
    operator: '=' | '!=',
    values: readonly Scalar[],
    bracket: '(' | '[' | '{',
    empty?: boolean,
): Predicate<E> {
    const reference = getReference(field)
    if (!Array.isArray(values)) typeError('Expected an array of IGDB values.')
    const len = values.length
    if (len === 0) {
        if (empty === undefined) rangeError('Array comparisons require at least one value.')
        return predicate<E>(reference.endpoint, empty ? '(id = 0 | id != 0)' : '(id = 0 & id != 0)', {
            kind: 'const',
            value: empty,
        })
    }
    const validated: Scalar[] = []
    let serialized = ''
    for (let i = 0; i < len; i++) {
        const item = validateScalar(values[i])
        validated.push(item)
        const formatted = formatScalar(item)
        serialized = i === 0 ? formatted : `${serialized},${formatted}`
    }
    const closing = bracket === '(' ? ')' : bracket === '[' ? ']' : '}'
    return predicate<E>(reference.endpoint, `${reference.path} ${operator} ${bracket}${serialized}${closing}`, {
        kind,
        path: reference.path,
        values: validated,
    })
}

/** Scalar membership. An empty list matches no records. */
/* @__NO_SIDE_EFFECTS__ */
export function inArray<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value>,
    values: readonly NoInfer<Value>[],
): Predicate<E> {
    return listComparison(field, 'in', '=', values, '(', false)
}

/** Scalar non-membership. An empty list matches every record. */
/* @__NO_SIDE_EFFECTS__ */
export function notInArray<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value>,
    values: readonly NoInfer<Value>[],
): Predicate<E> {
    return listComparison(field, 'notIn', '!=', values, '(', true)
}

/* @__NO_SIDE_EFFECTS__ */
export function isNull<E extends Endpoint>(field: FieldRef<E, unknown, boolean>): Predicate<E> {
    const reference = getReference(field)
    return predicate<E>(reference.endpoint, `${reference.path} = null`, {
        kind: 'isNull',
        path: reference.path,
    })
}

/* @__NO_SIDE_EFFECTS__ */
export function isNotNull<E extends Endpoint>(field: FieldRef<E, unknown, boolean>): Predicate<E> {
    const reference = getReference(field)
    return predicate<E>(reference.endpoint, `${reference.path} != null`, {
        kind: 'isNotNull',
        path: reference.path,
    })
}

/** Match every supplied value in an array or a path through a many relation. */
export function arrayContains<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, readonly Value[], boolean>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
export function arrayContains<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value, true>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
/* @__NO_SIDE_EFFECTS__ */
export function arrayContains<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    values: readonly Scalar[],
): Predicate<E> {
    return listComparison(field, 'arrayContains', '=', values, '[')
}

/** Match at least one supplied value. The list must be nonempty. */
export function arrayOverlaps<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, readonly Value[], boolean>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
export function arrayOverlaps<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value, true>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
/* @__NO_SIDE_EFFECTS__ */
export function arrayOverlaps<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    values: readonly Scalar[],
): Predicate<E> {
    return listComparison(field, 'arrayOverlaps', '=', values, '(')
}

/**
 * Exact array set equality (`field = {v1,v2}`). Matches records whose array contains
 * the exact set of supplied values and no others (for example, platform exclusives).
 *
 * @param field - An array or many-relation field reference.
 * @param values - Non-empty list of values that must match the array exactly.
 * @returns An opaque predicate for `.where()`.
 * @throws {RangeError} When `values` is empty.
 * @example
 * ```ts
 * // PlayStation 4 exclusives
 * igdb.query('games').where((g) => arrayEquals(g.platforms, [48]))
 * ```
 * @see https://api-docs.igdb.com/#filters
 */
export function arrayEquals<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, readonly Value[], boolean>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
export function arrayEquals<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value, true>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
/* @__NO_SIDE_EFFECTS__ */
export function arrayEquals<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    values: readonly Scalar[],
): Predicate<E> {
    return listComparison(field, 'arrayEquals', '=', values, '{')
}

/**
 * Negated all-match on an array (`field != [v1,v2]`). Matches records whose array does
 * not contain every supplied value.
 *
 * @param field - An array or many-relation field reference.
 * @param values - Non-empty list of values.
 * @returns An opaque predicate for `.where()`.
 * @throws {RangeError} When `values` is empty.
 * @example
 * ```ts
 * igdb.query('games').where((g) => arrayNotContains(g.platforms, [6, 48]))
 * ```
 * @see https://api-docs.igdb.com/#filters
 */
export function arrayNotContains<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, readonly Value[], boolean>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
export function arrayNotContains<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value, true>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
/* @__NO_SIDE_EFFECTS__ */
export function arrayNotContains<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    values: readonly Scalar[],
): Predicate<E> {
    return listComparison(field, 'arrayNotContains', '!=', values, '[')
}

/**
 * Negated any-match on an array (`field != (v1,v2)`). Matches records whose array
 * contains none of the supplied values (for example, excluding specific themes).
 *
 * @param field - An array or many-relation field reference.
 * @param values - Non-empty list of values to exclude.
 * @returns An opaque predicate for `.where()`.
 * @throws {RangeError} When `values` is empty.
 * @example
 * ```ts
 * igdb.query('games').where((g) => arrayNotOverlaps(g.themes, [42]))
 * ```
 * @see https://api-docs.igdb.com/#filters
 */
export function arrayNotOverlaps<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, readonly Value[], boolean>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
export function arrayNotOverlaps<E extends Endpoint, Value extends Scalar>(
    field: FieldRef<E, Value, true>,
    values: readonly NoInfer<Value>[],
): Predicate<E>
/* @__NO_SIDE_EFFECTS__ */
export function arrayNotOverlaps<E extends Endpoint>(
    field: FieldRef<E, unknown, boolean>,
    values: readonly Scalar[],
): Predicate<E> {
    return listComparison(field, 'arrayNotOverlaps', '!=', values, '(')
}

function order<E extends Endpoint>(field: AnyField, direction: 'asc' | 'desc'): OrderExpr<E> {
    const reference = getReference(field)
    const result = Object.freeze({})
    orders.set(result, {
        endpoint: reference.endpoint,
        text: `${reference.path} ${direction}`,
        ast: { path: reference.path, direction },
    })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The private registry supplies the opaque brand without a runtime symbol.
    return result as OrderExpr<E>
}

/* @__NO_SIDE_EFFECTS__ */
export function asc<E extends Endpoint>(field: FieldRef<E, Scalar, boolean>): OrderExpr<E> {
    return order<E>(field, 'asc')
}

/* @__NO_SIDE_EFFECTS__ */
export function desc<E extends Endpoint>(field: FieldRef<E, Scalar, boolean>): OrderExpr<E> {
    return order<E>(field, 'desc')
}

/** @internal Rejects forged predicates and references to another endpoint. */
export function compilePredicate<E extends Endpoint>(
    condition: Predicate<E> | undefined,
    endpoint: E,
): CompiledPredicate | undefined {
    if (condition === undefined) return undefined
    const entry = getPredicateEntry(condition)
    if (entry.endpoint !== endpoint) {
        typeError('The condition belongs to a different IGDB endpoint.')
    }
    return { text: entry.text, ast: entry.ast }
}

/** @internal Rejects forged predicates and references to another endpoint. */
export function serializePredicate<E extends Endpoint>(
    condition: Predicate<E> | undefined,
    endpoint: E,
): string | undefined {
    return compilePredicate(condition, endpoint)?.text
}

/** @internal Rejects forged sorts and sorts of another endpoint. */
export function compileOrder<E extends Endpoint>(expression: OrderExpr<E>, endpoint: E): CompiledOrder {
    const entry = orders.get(expression) ?? NO_ORDER
    if (!isOrderOf(entry, endpoint)) typeError('Expected an IGDB sort expression for this endpoint.')
    return entry
}

function isOrderOf(entry: Partial<OrderEntry>, endpoint: Endpoint): entry is OrderEntry {
    return entry.endpoint === endpoint
}

/** @internal */
export function serializeOrder<E extends Endpoint>(expression: OrderExpr<E>, endpoint: E): string {
    return compileOrder(expression, endpoint).text
}
