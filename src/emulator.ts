import type { EmulatorExecutor, OrderAst, PredicateAst, QueryPlan, Scalar } from './emulator-bridge.js'
import { rawEmulatorAliases, rawEmulatorDataset, type EmulatorDataset } from './emulator-fixtures.js'
import type { Endpoint, IgdbEmulator, RequestOptions } from './index.js'
import { relations } from './relations.js'

export type { EmulatorDataset } from './emulator-fixtures.js'
export type { IgdbEmulator } from './index.js'

const EMULATOR_TRANSPORT: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/emulator-transport')
const WORD_SEPARATOR = /[\s\-_:/.,]/g

export interface IgdbEmulatorQueryContext {
    readonly endpoint: Endpoint | 'multiquery' | `${Endpoint}/count`
    readonly mode: 'query' | 'count' | 'multiquery'
    readonly query: string
    readonly options?: RequestOptions
}

export interface IgdbEmulatorOptions {
    /**
     * Custom records keyed by endpoint name.
     * Example: { games: [{ id: 1, slug: 'my-game', name: 'My Game' }] }
     */
    data?: EmulatorDataset
    /**
     * How `data` interacts with built-in fixtures.
     * - 'merge' (default): starts from built-in fixtures and merges/overrides records by `id`.
     * - 'replace': uses only `data` (empty if omitted).
     */
    mode?: 'merge' | 'replace'
    /**
     * Additional search aliases keyed by game ID (e.g. { 191692: ['sf6'] }).
     * Merged with built-in aliases in 'merge' mode.
     */
    aliases?: Readonly<Record<number, readonly string[]>>
    /** Optional artificial latency in milliseconds to simulate network round-trip. */
    delayMs?: number
    /**
     * Optional interceptor invoked before resolving each query.
     * Throw an IgdbError here to simulate 429 / 502 / 503 / network failures.
     */
    onQuery?: (context: IgdbEmulatorQueryContext) => void | Promise<void>
}

type EntityRecord = Record<string, unknown>
type TableRecord = EntityRecord & { readonly id: number }
type TableIndex = ReadonlyMap<number, TableRecord>
type Tables = ReadonlyMap<string, TableIndex>

interface CompiledPath {
    readonly steps: readonly { readonly field: string; readonly targetIndex: TableIndex | undefined }[]
    readonly field: string
}

interface ProjectionNode {
    wildcard?: boolean
    readonly endpoint: string | undefined
    readonly targetIndex?: TableIndex | undefined
    readonly children: Map<string, ProjectionNode>
}

interface ExclusionNode {
    excluded?: boolean
    readonly children: Map<string, ExclusionNode>
}

type ExclusionMap = Map<string, ExclusionNode>

function isRecord(value: unknown): value is EntityRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepClone<T>(value: T): T {
    if (Array.isArray(value)) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Recursive clone preserves array element types.
        return value.map((item: unknown) => deepClone(item)) as unknown as T
    }
    if (isRecord(value)) {
        const copy: EntityRecord = {}
        for (const [key, entry] of Object.entries(value)) {
            // A JSON `__proto__` key would set the copy's prototype instead of a field: it is left out.
            if (key !== '__proto__') copy[key] = deepClone(entry)
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Recursive clone preserves object shape.
        return copy as unknown as T
    }
    return value
}

function deepFreeze<T>(value: T): T {
    if (typeof value === 'object' && value !== null) {
        for (const entry of Object.values(value)) deepFreeze(entry)
        Object.freeze(value)
    }
    return value
}

// A record's own field: a name every object inherits, such as `constructor`, has no value.
function fieldOf(record: EntityRecord, field: string): unknown {
    return Object.hasOwn(record, field) ? record[field] : undefined
}

function resolveRecord(value: unknown, targetIndex: TableIndex | undefined): EntityRecord | undefined {
    return isRecord(value) ? value : typeof value === 'number' ? targetIndex?.get(value) : undefined
}

export const defaultEmulatorDataset: Readonly<EmulatorDataset> = /* @__PURE__ */ deepFreeze(rawEmulatorDataset)

export const defaultEmulatorAliases: Readonly<Record<number, readonly string[]>> =
    /* @__PURE__ */ deepFreeze(rawEmulatorAliases)

function relatedEndpoint(endpoint: string | undefined, field: string, tables: Tables): string | undefined {
    if (endpoint === undefined) return undefined
    return (
        relations.get(`${endpoint}.${field}`) ??
        [field, `${field}s`, ...(field.endsWith('y') ? [`${field.slice(0, -1)}ies`] : [])].find((name) =>
            tables.has(name),
        )
    )
}

function buildTables(data: EmulatorDataset | undefined, mode: 'merge' | 'replace'): Tables {
    const tables = new Map<string, Map<number, TableRecord>>()
    const ingest = (source: EmulatorDataset | undefined): void => {
        if (!source) return
        for (const [endpoint, records] of Object.entries(source)) {
            if (!Array.isArray(records)) continue
            let byId = tables.get(endpoint)
            if (!byId) {
                byId = new Map()
                tables.set(endpoint, byId)
            }
            for (const raw of records) {
                if (!isRecord(raw) || typeof raw.id !== 'number') continue
                const cloned = deepClone(raw)
                // Map preserves first-seen key order while overwriting duplicate IDs in O(1).
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Verified `typeof raw.id === 'number'`.
                byId.set(raw.id, cloned as TableRecord)
            }
        }
    }
    if (mode === 'merge') ingest(defaultEmulatorDataset)
    ingest(data)
    return tables
}

function buildAliases(
    custom: Readonly<Record<number, readonly string[]>> | undefined,
    mode: 'merge' | 'replace',
): Map<number, Set<string>> {
    const aliases = new Map<number, Set<string>>()
    const add = (source: Readonly<Record<number, readonly string[]>> | undefined): void => {
        if (!source) return
        for (const [rawId, list] of Object.entries(source)) {
            const id = Number(rawId)
            if (!Number.isSafeInteger(id) || !Array.isArray(list)) continue
            const names = aliases.get(id) ?? new Set<string>()
            aliases.set(id, names)
            for (const alias of list) names.add(alias)
        }
    }
    if (mode === 'merge') add(defaultEmulatorAliases)
    add(custom)
    return aliases
}

function compilePath(endpoint: string, path: string, tables: Tables): CompiledPath {
    const segments = path.split('.')
    const field = segments.pop()!
    const steps: { readonly field: string; readonly targetIndex: TableIndex | undefined }[] = []
    let currentEndpoint: string | undefined = endpoint
    for (const segment of segments) {
        const nextEndpoint = relatedEndpoint(currentEndpoint, segment, tables)
        steps.push({
            field: segment,
            targetIndex: nextEndpoint !== undefined ? tables.get(nextEndpoint) : undefined,
        })
        currentEndpoint = nextEndpoint
    }
    return { steps, field }
}

function pathValues(record: EntityRecord, path: CompiledPath): unknown[] {
    let records: EntityRecord[] = [record]
    for (const step of path.steps) {
        const next: EntityRecord[] = []
        for (const current of records) {
            const raw = fieldOf(current, step.field)
            for (const item of Array.isArray(raw) ? raw : [raw]) {
                const resolved = resolveRecord(item, step.targetIndex)
                if (resolved) next.push(resolved)
            }
        }
        records = next
    }
    return records.flatMap((current) => {
        const value = fieldOf(current, path.field)
        return value === undefined ? [] : [value]
    })
}

const asId = (value: unknown): unknown => (isRecord(value) && typeof value.id === 'number' ? value.id : value)

const itemsAt = (record: EntityRecord, path: CompiledPath): unknown[] =>
    pathValues(record, path).flatMap((value) => (Array.isArray(value) ? value : [value]))

const hasPresentValue = (record: EntityRecord, path: CompiledPath): boolean =>
    pathValues(record, path).some((value) => value !== null)

const someListed = (values: readonly unknown[], targets: ReadonlySet<unknown>): boolean =>
    values.some((value) => targets.has(asId(value)))

const noneListed = (values: readonly unknown[], targets: ReadonlySet<unknown>): boolean =>
    values.every((value) => !targets.has(asId(value)))

function allListedPresent(values: readonly unknown[], targets: ReadonlySet<unknown>): boolean {
    const matched = new Set<unknown>()
    for (const value of values) {
        const normalized = asId(value)
        if (targets.has(normalized)) matched.add(normalized)
    }
    return matched.size === targets.size
}

const NUMERIC_COMPARATORS: Record<'>' | '>=' | '<' | '<=', (left: number, right: number) => boolean> = {
    '>': (left, right) => left > right,
    '>=': (left, right) => left >= right,
    '<': (left, right) => left < right,
    '<=': (left, right) => left <= right,
}

const STRING_MATCHERS: Record<
    'exact' | 'prefix' | 'postfix' | 'infix',
    (candidate: string, needle: string) => boolean
> = {
    exact: (candidate, needle) => candidate === needle,
    prefix: (candidate, needle) => candidate.startsWith(needle),
    postfix: (candidate, needle) => candidate.endsWith(needle),
    infix: (candidate, needle) => candidate.includes(needle),
}

function compilePredicate(endpoint: string, ast: PredicateAst, tables: Tables): (record: EntityRecord) => boolean {
    switch (ast.kind) {
        case 'const': {
            const result = ast.value
            return () => result
        }
        case 'and':
        case 'or': {
            const isAnd = ast.kind === 'and'
            const children = ast.children.map((child) => compilePredicate(endpoint, child, tables))
            return (record) => (isAnd ? children.every((fn) => fn(record)) : children.some((fn) => fn(record)))
        }
        case 'isNull':
        case 'isNotNull': {
            const wantNull = ast.kind === 'isNull'
            const path = compilePath(endpoint, ast.path, tables)
            return (record) => {
                const present = hasPresentValue(record, path)
                return wantNull ? !present : present
            }
        }
        case 'compare': {
            const path = compilePath(endpoint, ast.path, tables)
            switch (ast.op) {
                case '=': {
                    const target = ast.value
                    return (record) => itemsAt(record, path).some((value) => asId(value) === target)
                }
                case '!=': {
                    const target = ast.value
                    return (record) => {
                        const items = itemsAt(record, path)
                        return items.length > 0 && items.every((value) => value !== null && asId(value) !== target)
                    }
                }
            }
            const compareNumbers = NUMERIC_COMPARATORS[ast.op]
            const target = ast.value
            return (record) =>
                itemsAt(record, path).some((value) => {
                    const candidate = asId(value)
                    return typeof candidate === 'number' && compareNumbers(candidate, target)
                })
        }
        case 'in':
        case 'arrayOverlaps': {
            const path = compilePath(endpoint, ast.path, tables)
            const targets = new Set<unknown>(ast.values)
            return (record) => someListed(itemsAt(record, path), targets)
        }
        case 'notIn': {
            const path = compilePath(endpoint, ast.path, tables)
            const targets = new Set<unknown>(ast.values)
            return (record) => {
                const items = itemsAt(record, path)
                return items.length > 0 && items.every((value) => value !== null && !targets.has(asId(value)))
            }
        }
        case 'arrayContains':
        case 'arrayNotContains': {
            const negate = ast.kind === 'arrayNotContains'
            const path = compilePath(endpoint, ast.path, tables)
            const targets = new Set<unknown>(ast.values)
            return (record) =>
                negate
                    ? hasPresentValue(record, path) && !allListedPresent(itemsAt(record, path), targets)
                    : allListedPresent(itemsAt(record, path), targets)
        }
        case 'arrayNotOverlaps': {
            const path = compilePath(endpoint, ast.path, tables)
            const targets = new Set<unknown>(ast.values)
            return (record) => hasPresentValue(record, path) && noneListed(itemsAt(record, path), targets)
        }
        case 'arrayEquals': {
            const path = compilePath(endpoint, ast.path, tables)
            const targets = new Set<unknown>(ast.values)
            return (record) => {
                const actual = new Set(itemsAt(record, path).map(asId))
                return actual.size === targets.size && [...actual].every((value) => targets.has(value))
            }
        }
    }
    const path = compilePath(endpoint, ast.path, tables)
    const needle = ast.caseSensitive ? ast.value : ast.value.toLowerCase()
    const matchesText = STRING_MATCHERS[ast.mode]
    return (record) =>
        itemsAt(record, path).some(
            (value) =>
                typeof value === 'string' && matchesText(ast.caseSensitive ? value : value.toLowerCase(), needle),
        )
}

function searchScore(candidate: string, needle: string): number {
    const normalized = candidate.trim().toLowerCase()
    if (normalized === needle) return 0
    if (normalized.startsWith(needle)) return 1
    for (const separator of normalized.matchAll(WORD_SEPARATOR)) {
        if (normalized.startsWith(needle, separator.index + 1)) return 2
    }
    return normalized.includes(needle) ? 3 : Number.POSITIVE_INFINITY
}

function searchRows(
    rows: Iterable<TableRecord>,
    searchText: string,
    aliases?: ReadonlyMap<number, ReadonlySet<string>>,
): TableRecord[] {
    const needle = searchText.trim().toLowerCase()
    if (needle.length === 0) return []
    const ranked: { record: TableRecord; score: number }[] = []
    for (const record of rows) {
        let best = Number.POSITIVE_INFINITY
        for (const candidate of [
            record.name,
            record.slug,
            record.alternative_name,
            ...(aliases?.get(record.id) ?? []),
        ]) {
            if (typeof candidate !== 'string') continue
            best = Math.min(best, searchScore(candidate, needle))
        }
        if (Number.isFinite(best)) {
            ranked.push({ record, score: best })
        }
    }
    ranked.sort((a, b) => a.score - b.score || a.record.id - b.record.id)
    return ranked.map((entry) => entry.record)
}

function sortKey(record: EntityRecord, path: CompiledPath, direction: 'asc' | 'desc'): Scalar | undefined {
    let first: Scalar | undefined
    let extrema: number | undefined
    let allNumbers = true
    for (const value of itemsAt(record, path)) {
        if (typeof value === 'number') {
            if (!Number.isFinite(value)) continue
            if (first === undefined) first = value
            extrema =
                extrema === undefined
                    ? value
                    : direction === 'asc'
                      ? Math.min(extrema, value)
                      : Math.max(extrema, value)
        } else if (typeof value === 'string' || typeof value === 'boolean') {
            allNumbers = false
            if (first === undefined) first = value
        }
    }
    return allNumbers && extrema !== undefined ? extrema : first
}

function compareKeys(left: Scalar | undefined, right: Scalar | undefined, sign: number): number {
    if (left === undefined || right === undefined) {
        return Number(left === undefined) - Number(right === undefined)
    }
    if (typeof left === 'number' && typeof right === 'number') {
        return (left - right) * sign
    }
    const a = String(left)
    const b = String(right)
    return (a < b ? -1 : a > b ? 1 : 0) * sign
}

function sortRows(rows: readonly TableRecord[], endpoint: string, order: OrderAst, tables: Tables): TableRecord[] {
    const path = compilePath(endpoint, order.path, tables)
    const sign = order.direction === 'asc' ? 1 : -1
    const decorated = rows.map((record) => ({ record, key: sortKey(record, path, order.direction) }))
    decorated.sort((a, b) => compareKeys(a.key, b.key, sign))
    return decorated.map((entry) => entry.record)
}

function projectionOf(endpoint: string, fields: readonly string[], tables: Tables): ProjectionNode {
    const root: ProjectionNode = { endpoint, children: new Map() }
    for (const path of fields) {
        let node = root
        for (const segment of path.split('.')) {
            if (segment === '*') {
                node.wildcard = true
                break
            }
            let child = node.children.get(segment)
            if (!child) {
                const targetEndpoint = relatedEndpoint(node.endpoint, segment, tables)
                child = {
                    endpoint: targetEndpoint,
                    targetIndex: targetEndpoint !== undefined ? tables.get(targetEndpoint) : undefined,
                    children: new Map(),
                }
                node.children.set(segment, child)
            }
            node = child
        }
    }
    return root
}

const idOrCopy = (value: unknown): unknown =>
    isRecord(value) && typeof value.id === 'number' ? value.id : deepClone(value)

const collapse = (value: unknown): unknown => (Array.isArray(value) ? value.map(idOrCopy) : idOrCopy(value))

function projectEntity(record: EntityRecord, node: ProjectionNode): EntityRecord {
    const out: EntityRecord = {}
    if (typeof record.id === 'number') {
        out.id = record.id
    }
    if (node.wildcard) {
        for (const [key, value] of Object.entries(record)) {
            if (value === undefined || value === null || node.children.has(key)) continue
            out[key] = collapse(value)
        }
    }
    for (const [key, child] of node.children) {
        const raw = fieldOf(record, key)
        if (raw === undefined || raw === null) continue
        if (!child.wildcard && child.children.size === 0) {
            out[key] = collapse(raw)
            continue
        }
        if (Array.isArray(raw)) {
            const expanded: EntityRecord[] = []
            for (const element of raw) {
                const resolved = resolveRecord(element, child.targetIndex)
                if (resolved) expanded.push(projectEntity(resolved, child))
            }
            out[key] = expanded
        } else {
            const resolved = resolveRecord(raw, child.targetIndex)
            if (resolved) out[key] = projectEntity(resolved, child)
        }
    }
    return out
}

function exclusionOf(paths: readonly string[] | undefined): ExclusionMap | undefined {
    if (!paths || paths.length === 0) return undefined
    const root: ExclusionMap = new Map()
    for (const path of paths) {
        let children = root
        let node: ExclusionNode | undefined
        for (const segment of path.split('.')) {
            node = children.get(segment)
            if (!node) {
                node = { children: new Map() }
                children.set(segment, node)
            }
            children = node.children
        }
        node!.excluded = true
    }
    return root
}

function applyExclusions(entity: EntityRecord, excluded: ExclusionMap): EntityRecord {
    const out: EntityRecord = {}
    for (const [key, value] of Object.entries(entity)) {
        const child = excluded.get(key)
        if (child?.excluded) continue
        if (child) {
            if (Array.isArray(value)) {
                out[key] = value.map((item: unknown) => (isRecord(item) ? applyExclusions(item, child.children) : item))
                continue
            }
            if (isRecord(value)) {
                out[key] = applyExclusions(value, child.children)
                continue
            }
        }
        out[key] = value
    }
    return out
}

// Resolves after `ms`, or as soon as `signal` aborts; either way its timer is gone once it resolves.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    return new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        signal.addEventListener('abort', () => resolve())
    }).finally(() => clearTimeout(timer))
}

/**
 * Create an in-memory IGDB emulator adapter to pass into `createIgdbClient({ emulator })`.
 * Requires no Twitch credentials and performs no network requests.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createIgdbEmulator(options: IgdbEmulatorOptions = {}): IgdbEmulator {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
        throw new TypeError('emulator options must be an object.')
    }
    const mode = options.mode ?? 'merge'
    if (mode !== 'merge' && mode !== 'replace') {
        throw new TypeError("emulator mode must be 'merge' or 'replace'.")
    }
    const delayMs = options.delayMs ?? 0
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
        throw new TypeError('delayMs must be a non-negative finite number no greater than 2147483647.')
    }
    if (options.onQuery !== undefined && typeof options.onQuery !== 'function') {
        throw new TypeError('onQuery must be a function.')
    }
    const { onQuery } = options
    const tables = buildTables(options.data, mode)
    const aliases = buildAliases(options.aliases, mode)

    const prepareTable = (subPlan: QueryPlan): TableIndex | undefined => {
        if (subPlan.search !== undefined && subPlan.orderBy !== undefined) {
            throw new TypeError('IGDB does not allow combining search() with orderBy().')
        }
        return tables.get(subPlan.endpoint)
    }

    const searchAndFilter = (table: TableIndex, subPlan: QueryPlan, search: string): readonly TableRecord[] => {
        const ranked = searchRows(table.values(), search, subPlan.endpoint === 'games' ? aliases : undefined)
        return subPlan.where ? ranked.filter(compilePredicate(subPlan.endpoint, subPlan.where, tables)) : ranked
    }

    const evaluateCount = (subPlan: QueryPlan, table: TableIndex | undefined): { readonly count: number } => {
        if (!table) return { count: 0 }
        if (subPlan.search !== undefined) {
            return { count: searchAndFilter(table, subPlan, subPlan.search).length }
        }
        if (!subPlan.where) return { count: table.size }
        const matches = compilePredicate(subPlan.endpoint, subPlan.where, tables)
        let count = 0
        for (const record of table.values()) {
            if (matches(record)) count += 1
        }
        return { count }
    }

    const evaluateQuery = (subPlan: QueryPlan, table: TableIndex | undefined): readonly EntityRecord[] => {
        if (!table) return []
        const offset = subPlan.offset ?? 0
        const limit = subPlan.limit ?? 10
        let page: readonly TableRecord[]
        if (subPlan.search !== undefined) {
            page = searchAndFilter(table, subPlan, subPlan.search).slice(offset, offset + limit)
        } else if (subPlan.orderBy !== undefined) {
            const rows = subPlan.where
                ? [...table.values()].filter(compilePredicate(subPlan.endpoint, subPlan.where, tables))
                : [...table.values()]
            page = sortRows(rows, subPlan.endpoint, subPlan.orderBy, tables).slice(offset, offset + limit)
        } else {
            const matches = subPlan.where ? compilePredicate(subPlan.endpoint, subPlan.where, tables) : undefined
            const collected: TableRecord[] = []
            let skipped = 0
            for (const record of table.values()) {
                if (matches && !matches(record)) continue
                if (skipped < offset) {
                    skipped += 1
                    continue
                }
                collected.push(record)
                if (collected.length >= limit) break
            }
            page = collected
        }
        const projection = projectionOf(subPlan.endpoint, subPlan.fields, tables)
        const exclusion = exclusionOf(subPlan.exclude)
        return page.map((record) => {
            const projected = projectEntity(record, projection)
            return exclusion ? applyExclusions(projected, exclusion) : projected
        })
    }

    const execute: EmulatorExecutor = async (
        plan: QueryPlan,
        query: string,
        requestOptions: RequestOptions | undefined,
        signal: AbortSignal,
    ): Promise<unknown> => {
        if (delayMs > 0) {
            await sleep(delayMs, signal)
        }
        signal.throwIfAborted()
        if (onQuery) {
            const queryMode = plan.mode ?? 'query'
            const endpoint: IgdbEmulatorQueryContext['endpoint'] =
                queryMode === 'multiquery'
                    ? 'multiquery'
                    : queryMode === 'count'
                      ? `${plan.endpoint}/count`
                      : plan.endpoint
            const context: IgdbEmulatorQueryContext =
                requestOptions === undefined
                    ? { endpoint, mode: queryMode, query }
                    : { endpoint, mode: queryMode, query, options: requestOptions }
            await onQuery(context)
        }
        if (plan.multiquery !== undefined) {
            return plan.multiquery.map(({ name, plan: subPlan }) => {
                const table = prepareTable(subPlan)
                return subPlan.mode === 'count'
                    ? { name, ...evaluateCount(subPlan, table) }
                    : { name, result: evaluateQuery(subPlan, table) }
            })
        }
        const table = prepareTable(plan)
        return plan.mode === 'count' ? evaluateCount(plan, table) : evaluateQuery(plan, table)
    }

    const adapter = Object.freeze({ [EMULATOR_TRANSPORT]: execute })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Opaque brand hides the symbol-keyed executor from public callers.
    return adapter as unknown as IgdbEmulator
}
