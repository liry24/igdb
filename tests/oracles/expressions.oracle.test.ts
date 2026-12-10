/*
This oracle owns the expression helpers' promise that a typed condition or sort becomes exactly one APICalypse clause
and one structured plan for the emulator, that user text can never break out of its string literal, that values,
references and expressions outside the contract are rejected, and that field references are cached within fixed
bounds. It checks `query.where(...).orderBy(...).build()`, the compiled plan, each helper's return or throw, and the
identity of field references, and owns `src/expressions.ts`.

```ts
query.where((g) => and(gte(g.rating, 80), undefined, or(eq(g.game_type, 0), arrayOverlaps(g.platforms, [6, 48]))))
// → 'where (rating >= 80 & (game_type = 0 | platforms = (6,48)));'
query.where((g) => and(undefined, eq(g.id, 1))) // → 'where id = 1;': one condition keeps no parentheses
query.where((g) => inArray(g.id, [])) // → 'where (id = 0 & id != 0);', and the emulator matches no record
query.where((g) => startsWith(g.name, 'super', { caseSensitive: false })) // → 'where name ~ "super"*;'
query.where((g) => arrayEquals(g.platforms, [48])) // → 'where platforms = {48};'
eq(g.name, 'a"; limit 500;') // → 'name = "a\"; limit 500;"': the text stays one string literal
eq(g.name, 'a\u0000') // → throws TypeError: control characters are refused
gt(g.rating, 1e-7) // → throws RangeError: the number would need an exponent
gt(g.rating, '80') // → throws TypeError
```

Where does a condition's text come from? Not from the field tree at `build()` time: each helper fixes its clause when it
is called, so a list mutated after `inArray(g.id, ids)` still serializes the values it was given. Three parts carry the
promise. The leaf is one helper call: a field path (dot-joined names) with an operator and its values. The group is
`and` or `or` over leaves, groups and `undefined` slots: the slots drop out, an empty group is no condition at all, a
single member stands alone, and two or more are joined with ` & ` or ` | ` inside one pair of parentheses, so nesting
is kept, never flattened. The plan is the same tree in the emulator's shape (src/emulator-bridge.ts `PredicateAst`,
`OrderAst`): a comparison keeps its operator and value, a string match its mode, value and case sensitivity, a list
its kind and a copy of its values; an empty `inArray` is the constant `false` and an empty `notInArray` the constant
`true`.

The laws. For every expression tree and optional sort, `build()` holds exactly the clause the grammar writes, with string
values as JSON string literals and numbers and booleans in JavaScript's own text (tests/expressions.test.ts; README
"Filters, sorting, and execution"). For the same trees, the compiled plan mirrors the tree. For every string without a
C0 control character other than tab, line feed and carriage return, without DEL and without a lone surrogate, its
literal is one double-quoted JSON string that parses back to the same string, and every other string is refused with
`TypeError` (tests/expressions.test.ts "escapes user text", "rejects control characters"). For every value outside the
contract, each helper throws: `TypeError` for a value that is not a string, a boolean or a finite number (numeric
helpers and string matchers ask for their own type), `RangeError` for a number whose text needs an exponent, an empty
array-set list or an empty wildcard string. For every reference or expression that the library did not make for the
same endpoint, every helper, `where` and `orderBy` throw `TypeError`, while reserved property names and symbols read
as `undefined`. For every sequence of field reads, a read returns the very reference an earlier read of the same path
returned when that path was cached: a field tree's root is one per endpoint, and a reference caches the first 256
names read from it while it is fewer than 6 names deep.

How the oracle knows. Histories are trees of plain records; the driver turns them into helper calls on the real field
tree inside a real `where` callback, and the model writes the expected clause and plan from the same records with the
documented text rules. Rejections are histories that put one bad value, reference or expression at a random place
among good ones; the model names the error class. The identity law loads a fresh copy of the module for each history,
since the cache lives as long as the module, and the model replays the reads against the cache rule.

Limits. Numbers are drawn from 32-bit integers, a few short decimals, `-0`, and the largest and smallest magnitudes
JavaScript writes without an exponent; lists are homogeneous, as the helper types require. A `null` caseSensitive is
outside StringMatchOptions and is not generated. The bounds of the cache (6 names deep, 256 names per reference) are
the current design: no document states them, and since every cached reference lives as long as the module, how much a
process may keep is an open question.
*/
import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { createIgdbClient, type IgdbClient } from '../../src/client.ts'
import {
    and,
    arrayContains,
    arrayEquals,
    arrayNotContains,
    arrayNotOverlaps,
    arrayOverlaps,
    asc,
    compileOrder,
    compilePredicate,
    contains,
    createFields,
    desc,
    endsWith,
    eq,
    escapeString,
    gt,
    gte,
    ieq,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    ne,
    notInArray,
    or,
    serializeOrder,
    serializePredicate,
    startsWith,
} from '../../src/expressions.ts'
import { compareTrace, outcome, replaceAt, SEEDS, type Entry } from './support.ts'

// ---------------------------------------------------------------------------------------------------------------
// The history grammar: expression trees as plain records.

type Scalar = string | number | boolean
type Path = readonly string[]
type CompareHelper = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte'
type ListHelper =
    | 'inArray'
    | 'notInArray'
    | 'arrayContains'
    | 'arrayOverlaps'
    | 'arrayEquals'
    | 'arrayNotContains'
    | 'arrayNotOverlaps'
type MatchHelper = 'ieq' | 'startsWith' | 'endsWith' | 'contains'
// How the options argument of a wildcard matcher is written: left out, `{}`, `{ caseSensitive: undefined }`, or a
// boolean. ieq takes no options.
type CaseOption = 'none' | 'empty' | 'undefined' | 'true' | 'false'
type Leaf =
    | { readonly kind: 'compare'; readonly helper: CompareHelper; readonly path: Path; readonly value: Scalar }
    | {
          readonly kind: 'list'
          readonly helper: ListHelper
          readonly path: Path
          readonly values: readonly Scalar[]
          readonly mutateAfter: boolean
      }
    | {
          readonly kind: 'match'
          readonly helper: MatchHelper
          readonly path: Path
          readonly value: string
          readonly option: CaseOption
      }
    | { readonly kind: 'null'; readonly helper: 'isNull' | 'isNotNull'; readonly path: Path }
type Absent = { readonly kind: 'absent' }
type Group = { readonly kind: 'group'; readonly helper: 'and' | 'or'; readonly children: readonly Tree[] }
type Tree = Leaf | Group | Absent
type Sort = { readonly kind: 'sort'; readonly helper: 'asc' | 'desc'; readonly path: Path } | Absent
type ExpressionHistory = { readonly where: Tree; readonly sort: Sort; readonly mixTrees: boolean }

// Field names: common IGDB names, and generated names that end in a digit so that none of them is reserved.
const fieldName = fc.oneof(
    fc.constantFrom(
        'id',
        'name',
        'rating',
        'platforms',
        'cover',
        'image_id',
        'release_dates',
        'date',
        'game_type',
        'alpha_channel',
        'genres',
        'slug',
    ),
    fc
        .tuple(
            fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'.split('')),
            fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789_'.split('')), maxLength: 5 }),
            fc.integer({ min: 0, max: 9 }),
        )
        .map(
            ([head, tail, digit]) => `${head}${tail}${digit}`,
            (name) => {
                if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,5}[0-9]$/u.test(name))
                    throw new Error('not generated')
                return [name[0]!, name.slice(1, -1), Number(name.at(-1))]
            },
        ),
)
const path = fc.array(fieldName, { minLength: 1, maxLength: 3 })
// Finite numbers whose JavaScript text has no exponent: 32-bit integers, short decimals, -0, and the largest and
// smallest magnitudes written without one (below 1e21, at least 1e-6).
const number = fc.oneof(
    fc.integer({ min: -(2 ** 31), max: 2 ** 31 }),
    fc.constantFrom(0.5, -0.25, 1.75, 1234.5, -0, 1e20, -999999999999999900000, 0.000001, -0.0000015),
)
const INJECTION = 'a"; limit 500;\\\nnext\t'
// What a string may hold: no C0 control character but tab, line feed and carriage return, no DEL, no lone surrogate.
const isControlCharacter = (char: string): boolean => {
    const code = char.charCodeAt(0)
    return code < 0x20 && char !== '\t' && char !== '\n' && char !== '\r'
}
// Read by code point, so a surrogate standing alone is a one-unit character and a pair is one astral character.
const isRefused = (char: string): boolean =>
    isControlCharacter(char) || char === '\u007f' || (char.length === 1 && char >= '\ud800' && char <= '\udfff')
const isWritable = (value: string): boolean => !Array.from(value).some(isRefused)
const text = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 6 }).filter(isWritable),
    fc.constantFrom('Zelda', 'a"b', 'a\\b', 'x;y', INJECTION, 'a*b', '*', '\u{1F3AE}'),
)
const nonEmptyText = text.filter((value) => value.length > 0)
const scalar = fc.oneof(text, fc.boolean(), number)
const list = (minLength: number) =>
    fc.oneof(
        fc.array(text, { minLength, maxLength: 4 }),
        fc.array(number, { minLength, maxLength: 4 }),
        fc.array(fc.boolean(), { minLength, maxLength: 4 }),
    )

const leaf: fc.Arbitrary<Leaf> = fc.oneof(
    fc.record({
        kind: fc.constant('compare' as const),
        helper: fc.constantFrom('eq' as const, 'ne' as const),
        path,
        value: scalar,
    }),
    fc.record({
        kind: fc.constant('compare' as const),
        helper: fc.constantFrom('gt' as const, 'gte' as const, 'lt' as const, 'lte' as const),
        path,
        value: number,
    }),
    fc.record({
        kind: fc.constant('list' as const),
        helper: fc.constantFrom('inArray' as const, 'notInArray' as const),
        path,
        values: list(0),
        mutateAfter: fc.boolean(),
    }),
    fc.record({
        kind: fc.constant('list' as const),
        helper: fc.constantFrom<ListHelper>(
            'arrayContains',
            'arrayOverlaps',
            'arrayEquals',
            'arrayNotContains',
            'arrayNotOverlaps',
        ),
        path,
        values: list(1),
        mutateAfter: fc.boolean(),
    }),
    fc.record({
        kind: fc.constant('match' as const),
        helper: fc.constant('ieq' as const),
        path,
        value: text,
        option: fc.constant('none' as const),
    }),
    fc.record({
        kind: fc.constant('match' as const),
        helper: fc.constantFrom<MatchHelper>('startsWith', 'endsWith', 'contains'),
        path,
        value: nonEmptyText,
        option: fc.constantFrom<CaseOption>('none', 'empty', 'undefined', 'true', 'false'),
    }),
    fc.record({
        kind: fc.constant('null' as const),
        helper: fc.constantFrom('isNull' as const, 'isNotNull' as const),
        path,
    }),
)
// One shared object: fc.constant() takes back only the very value it was given.
const ABSENT: Absent = Object.freeze({ kind: 'absent' })
const absent: fc.Arbitrary<Absent> = fc.constant(ABSENT)
const { tree } = fc.letrec<{ tree: Tree; group: Group }>((tie) => ({
    tree: fc.oneof({ maxDepth: 3, depthIdentifier: 'tree' }, leaf, tie('group'), absent),
    group: fc.record({
        kind: fc.constant('group' as const),
        helper: fc.constantFrom('and' as const, 'or' as const),
        children: fc.array(tie('tree'), { maxLength: 4, depthIdentifier: 'tree' }),
    }),
}))
const sort: fc.Arbitrary<Sort> = fc.oneof(
    absent,
    fc.record({ kind: fc.constant('sort' as const), helper: fc.constantFrom('asc' as const, 'desc' as const), path }),
)
const expressionHistory = fc.record({ where: tree, sort, mixTrees: fc.boolean() })

// ---------------------------------------------------------------------------------------------------------------
// The model: the documented clause grammar and the emulator's plan shape, written from the records.

const OPERATORS: Record<CompareHelper, string> = { eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' }
// Operator, brackets, and plan kind of each list helper (tests/expressions.test.ts "separates scalar membership, all
// array values, and any array value" and "serializes string wildcards, case-insensitive matches, and array
// set/negation operators"; emulator-bridge.ts PredicateAst).
const LISTS: Record<ListHelper, { op: string; open: string; close: string; kind: string }> = {
    inArray: { op: '=', open: '(', close: ')', kind: 'in' },
    notInArray: { op: '!=', open: '(', close: ')', kind: 'notIn' },
    arrayContains: { op: '=', open: '[', close: ']', kind: 'arrayContains' },
    arrayOverlaps: { op: '=', open: '(', close: ')', kind: 'arrayOverlaps' },
    arrayEquals: { op: '=', open: '{', close: '}', kind: 'arrayEquals' },
    arrayNotContains: { op: '!=', open: '[', close: ']', kind: 'arrayNotContains' },
    arrayNotOverlaps: { op: '!=', open: '(', close: ')', kind: 'arrayNotOverlaps' },
}
// An empty scalar list is a fixed contradiction or tautology (JSDoc: "An empty list matches no records" / "every record").
const EMPTY_LISTS: Partial<Record<ListHelper, { text: string; value: boolean }>> = {
    inArray: { text: '(id = 0 & id != 0)', value: false },
    notInArray: { text: '(id = 0 | id != 0)', value: true },
}
// Where each matcher puts the wildcard (README "Filters"; JSDoc of ieq/startsWith/endsWith/contains).
const MATCHES: Record<MatchHelper, { mode: string; wrap: (literal: string) => string }> = {
    ieq: { mode: 'exact', wrap: (literal) => literal },
    startsWith: { mode: 'prefix', wrap: (literal) => `${literal}*` },
    endsWith: { mode: 'postfix', wrap: (literal) => `*${literal}` },
    contains: { mode: 'infix', wrap: (literal) => `*${literal}*` },
}
// ieq is always case-insensitive; the others are case-sensitive unless caseSensitive is false ("Default: true").
const caseSensitive = (node: { readonly helper: MatchHelper; readonly option: CaseOption }): boolean =>
    node.helper !== 'ieq' && node.option !== 'false'

const literal = (value: Scalar): string => (typeof value === 'string' ? JSON.stringify(value) : String(value))
const dotted = (fields: Path): string => fields.join('.')
// The members of a group: every child that is a condition. An undefined slot is none, and neither is a group with no
// members (JSDoc of and/or: "Undefined conditions are omitted; an empty conjunction is undefined").
const yields = (node: Tree): boolean =>
    node.kind !== 'absent' && (node.kind !== 'group' || present(node.children).length > 0)
const present = (children: readonly Tree[]): (Leaf | Group)[] =>
    children.filter((child): child is Leaf | Group => yields(child))

function expectedText(node: Tree): string | undefined {
    if (node.kind === 'absent') return undefined
    if (node.kind === 'compare') return `${dotted(node.path)} ${OPERATORS[node.helper]} ${literal(node.value)}`
    if (node.kind === 'null') return `${dotted(node.path)} ${node.helper === 'isNull' ? '=' : '!='} null`
    if (node.kind === 'match') {
        return `${dotted(node.path)} ${caseSensitive(node) ? '=' : '~'} ${MATCHES[node.helper].wrap(literal(node.value))}`
    }
    if (node.kind === 'list') {
        const shape = LISTS[node.helper]
        if (node.values.length === 0) return EMPTY_LISTS[node.helper]!.text
        return `${dotted(node.path)} ${shape.op} ${shape.open}${node.values.map(literal).join(',')}${shape.close}`
    }
    const members = present(node.children)
    if (members.length <= 1) return members[0] && expectedText(members[0])
    return `(${members.map((member) => expectedText(member)).join(node.helper === 'and' ? ' & ' : ' | ')})`
}

function expectedPlan(node: Tree): unknown {
    if (node.kind === 'absent') return undefined
    if (node.kind === 'compare') {
        return { kind: 'compare', path: dotted(node.path), op: OPERATORS[node.helper], value: node.value }
    }
    if (node.kind === 'null') return { kind: node.helper, path: dotted(node.path) }
    if (node.kind === 'match') {
        return {
            kind: 'stringMatch',
            path: dotted(node.path),
            mode: MATCHES[node.helper].mode,
            value: node.value,
            caseSensitive: caseSensitive(node),
        }
    }
    if (node.kind === 'list') {
        return node.values.length === 0
            ? { kind: 'const', value: EMPTY_LISTS[node.helper]!.value }
            : { kind: LISTS[node.helper].kind, path: dotted(node.path), values: [...node.values] }
    }
    const members = present(node.children)
    if (members.length <= 1) return members[0] && expectedPlan(members[0])
    return { kind: node.helper, children: members.map((member) => expectedPlan(member)) }
}

function expectedBuild(history: ExpressionHistory): string {
    const where = expectedText(history.where)
    return [
        'fields id;',
        ...(where === undefined ? [] : [`where ${where};`]),
        ...(history.sort.kind === 'sort' ? [`sort ${dotted(history.sort.path)} ${history.sort.helper};`] : []),
    ].join(' ')
}

// ---------------------------------------------------------------------------------------------------------------
// The driver: real helper calls on real field trees, inside the real where()/orderBy() callbacks.

type LooseFields = { readonly [name: string]: LooseFields }
type Helper = (...args: readonly unknown[]) => unknown
const HELPERS: Record<string, Helper> = {
    eq,
    ne,
    gt,
    gte,
    lt,
    lte,
    inArray,
    notInArray,
    arrayContains,
    arrayOverlaps,
    arrayEquals,
    arrayNotContains,
    arrayNotOverlaps,
    ieq,
    startsWith,
    endsWith,
    contains,
    isNull,
    isNotNull,
    and,
    or,
    asc,
    desc,
} as unknown as Record<string, Helper>
const CASE_OPTIONS: Record<CaseOption, readonly unknown[]> = {
    none: [],
    empty: [{}],
    undefined: [{ caseSensitive: undefined }],
    true: [{ caseSensitive: true }],
    false: [{ caseSensitive: false }],
}

function refuseFetch(): never {
    throw new Error('The expression oracle never sends a request.')
}
const gamesQuery = () => oracleClient().query('games')
function oracleClient(): IgdbClient {
    return createIgdbClient({ clientId: 'oracle', accessToken: 'oracle', fetch: refuseFetch })
}
const field = (root: unknown, fields: Path): unknown =>
    fields.reduce<unknown>((ref, name) => (ref as LooseFields)[name], root)

// Builds the helper calls for a tree. Lists marked `mutateAfter` are changed after their helper returns, before the
// callback hands the condition to where(). With `mixTrees`, every second leaf uses the field tree createFields returns.
function buildTree(
    node: Tree,
    roots: readonly unknown[],
    mutations: (() => void)[],
    counter: { leaves: number },
): unknown {
    if (node.kind === 'absent') return undefined
    if (node.kind === 'group') {
        return HELPERS[node.helper]!(...node.children.map((child) => buildTree(child, roots, mutations, counter)))
    }
    const root = roots[counter.leaves++ % roots.length]
    const ref = field(root, node.path)
    if (node.kind === 'compare') return HELPERS[node.helper]!(ref, node.value)
    if (node.kind === 'null') return HELPERS[node.helper]!(ref)
    if (node.kind === 'match') return HELPERS[node.helper]!(ref, node.value, ...CASE_OPTIONS[node.option])
    const values = [...node.values]
    const condition = HELPERS[node.helper]!(ref, values)
    if (node.mutateAfter) {
        mutations.push(() => {
            values.reverse()
            values.push(values[0] ?? 'late')
        })
    }
    return condition
}

function runExpression(history: ExpressionHistory, observe: (checkpoint: string, value: unknown) => void): void {
    let condition: unknown
    let order: unknown
    const result = outcome(() => {
        let query = oracleClient()
            .query('games')
            .where((games) => {
                const mutations: (() => void)[] = []
                const roots = history.mixTrees ? [games, createFields('games')] : [games]
                condition = buildTree(history.where, roots, mutations, { leaves: 0 })
                for (const mutate of mutations) mutate()
                return condition as never
            })
        if (history.sort.kind === 'sort') {
            const sorting = history.sort
            query = query.orderBy((games) => {
                order = HELPERS[sorting.helper]!(field(games, sorting.path))
                return order as never
            })
        }
        if (condition !== undefined && !Object.isFrozen(condition)) {
            throw new Error('Expected condition token to be frozen')
        }
        if (order !== undefined && !Object.isFrozen(order)) {
            throw new Error('Expected order token to be frozen')
        }
        return query.build()
    })
    observe('build', result)
    observe(
        'text where',
        valueOf(() => serializePredicate(condition as never, 'games')),
    )
    observe('text sort', order === undefined ? undefined : valueOf(() => serializeOrder(order as never, 'games')))
    observe(
        'plan where',
        valueOf(() => compilePredicate(condition as never, 'games')?.ast),
    )
    observe('plan sort', order === undefined ? undefined : valueOf(() => compileOrder(order as never, 'games').ast))
}
// What a call returns, or the class of what it throws.
function valueOf(run: () => unknown): unknown {
    const result = outcome(run)
    return 'threw' in result ? result : result.returned
}

const treeDepth = (node: Tree): number =>
    node.kind === 'group' ? 1 + Math.max(0, ...node.children.map(treeDepth)) : node.kind === 'absent' ? 0 : 1
const leaves = (node: Tree): Leaf[] =>
    node.kind === 'group' ? node.children.flatMap(leaves) : node.kind === 'absent' ? [] : [node]

const EXPRESSION_STATES = [
    'nested groups',
    'group of one',
    'empty group',
    'empty group as a member',
    'undefined slot',
    'empty membership list',
    'list mutated after creation',
    'two field trees',
    'string value',
    'array set operators',
    'case-insensitive match',
    'wildcard match',
    'sort',
] as const

function expressionReach(plan: ExpressionHistory): string[] {
    const all = leaves(plan.where)
    const groups: Group[] = []
    const collect = (node: Tree): void => {
        if (node.kind === 'group') {
            groups.push(node)
            node.children.forEach(collect)
        }
    }
    collect(plan.where)
    const matches = all.filter((node) => node.kind === 'match')
    return [
        ...(treeDepth(plan.where) >= 3 ? ['nested groups'] : []),
        ...(groups.some((group) => present(group.children).length === 1) ? ['group of one'] : []),
        ...(groups.some((group) => present(group.children).length === 0) ? ['empty group'] : []),
        ...(groups.some((group) => group.children.some((child) => child.kind === 'group' && !yields(child)))
            ? ['empty group as a member']
            : []),
        ...(groups.some((group) => group.children.some((child) => child.kind === 'absent')) ? ['undefined slot'] : []),
        ...(all.some((node) => node.kind === 'list' && node.values.length === 0) ? ['empty membership list'] : []),
        ...(all.some((node) => node.kind === 'list' && node.mutateAfter && node.values.length > 0)
            ? ['list mutated after creation']
            : []),
        ...(plan.mixTrees && all.length >= 2 ? ['two field trees'] : []),
        ...(all.some((node) => node.kind === 'compare' && typeof node.value === 'string') ? ['string value'] : []),
        ...(all.some(
            (node) =>
                node.kind === 'list' &&
                (node.helper === 'arrayEquals' ||
                    node.helper === 'arrayNotContains' ||
                    node.helper === 'arrayNotOverlaps'),
        )
            ? ['array set operators']
            : []),
        ...(matches.some((node) => !caseSensitive(node)) ? ['case-insensitive match'] : []),
        ...(matches.some((node) => node.helper !== 'ieq') ? ['wildcard match'] : []),
        ...(plan.sort.kind === 'sort' ? ['sort'] : []),
    ]
}

const leafEq = (value: Scalar): Leaf => ({ kind: 'compare', helper: 'eq', path: ['name'], value })
const membership = (helper: ListHelper, values: readonly Scalar[], mutateAfter = false): Leaf => ({
    kind: 'list',
    helper,
    path: ['id'],
    values,
    mutateAfter,
})
const match = (helper: MatchHelper, value: string, option: CaseOption): Leaf => ({
    kind: 'match',
    helper,
    path: ['name'],
    value,
    option,
})
// The base tree's first leaf: a construction that nests it in new groups stays within the arbitrary's depth, so the
// arbitrary can still take the history back and shrink it.
const firstLeaf = (node: Tree): Tree =>
    node.kind === 'group' ? (node.children.map(firstLeaf).find((child) => child.kind !== 'absent') ?? ABSENT) : node
const EXPRESSION_CONSTRUCTIONS: readonly {
    readonly name: (typeof EXPRESSION_STATES)[number]
    readonly build: (base: ExpressionHistory) => ExpressionHistory
}[] = [
    {
        name: 'nested groups',
        build: (base) => ({
            ...base,
            where: {
                kind: 'group',
                helper: 'and',
                children: [
                    firstLeaf(base.where),
                    { kind: 'group', helper: 'or', children: [leafEq('a'), membership('arrayOverlaps', [6, 48])] },
                ],
            },
        }),
    },
    {
        name: 'group of one',
        build: (base) => ({
            ...base,
            where: { kind: 'group', helper: 'and', children: [ABSENT, leafEq(1)] },
        }),
    },
    {
        name: 'empty group',
        build: (base) => ({
            ...base,
            where: { kind: 'group', helper: 'or', children: [ABSENT, ABSENT] },
        }),
    },
    {
        // and(eq(name, 'a'), or()) is eq(name, 'a') alone: the empty or() is no member.
        name: 'empty group as a member',
        build: (base) => ({
            ...base,
            where: {
                kind: 'group',
                helper: 'and',
                children: [leafEq('a'), { kind: 'group', helper: 'or', children: [] }],
            },
        }),
    },
    {
        name: 'undefined slot',
        build: (base) => ({
            ...base,
            where: { kind: 'group', helper: 'or', children: [leafEq(true), ABSENT, firstLeaf(base.where)] },
        }),
    },
    {
        name: 'empty membership list',
        build: (base) => ({
            ...base,
            where: {
                kind: 'group',
                helper: 'and',
                children: [leafEq('Zelda'), membership('inArray', []), membership('notInArray', [])],
            },
        }),
    },
    { name: 'list mutated after creation', build: (base) => ({ ...base, where: membership('inArray', [1, 2], true) }) },
    {
        name: 'two field trees',
        build: (base) => ({
            ...base,
            mixTrees: true,
            where: { kind: 'group', helper: 'and', children: [leafEq(1), leafEq('Zelda'), firstLeaf(base.where)] },
        }),
    },
    { name: 'string value', build: (base) => ({ ...base, where: leafEq(INJECTION) }) },
    {
        name: 'array set operators',
        build: (base) => ({
            ...base,
            where: {
                kind: 'group',
                helper: 'or',
                children: [
                    membership('arrayEquals', [48]),
                    membership('arrayNotContains', [6, 48]),
                    membership('arrayNotOverlaps', ['a', 'b']),
                ],
            },
        }),
    },
    {
        name: 'case-insensitive match',
        build: (base) => ({
            ...base,
            where: {
                kind: 'group',
                helper: 'and',
                children: [match('ieq', 'Zelda', 'none'), match('contains', 'a"b', 'false')],
            },
        }),
    },
    {
        name: 'wildcard match',
        build: (base) => ({
            ...base,
            where: {
                kind: 'group',
                helper: 'or',
                children: [match('startsWith', 'Super', 'none'), match('endsWith', '*', 'undefined')],
            },
        }),
    },
    {
        name: 'sort',
        build: (base) => ({ ...base, sort: { kind: 'sort', helper: 'desc', path: ['release_dates', 'date'] } }),
    },
]

const expressionHistories = {
    arbitrary: expressionHistory,
    runs: 100,
    fixedSeeds: SEEDS,
    states: EXPRESSION_STATES,
    constructed: EXPRESSION_CONSTRUCTIONS.map((construction) => ({ ...construction, enters: [construction.name] })),
}

oracleProperty<ExpressionHistory, readonly Entry[]>({
    id: 'expressions/clause-text',
    owns: ['src/expressions.ts'],
    law: {
        statement:
            "For every tree of eq/ne/gt/gte/lt/lte, inArray/notInArray/arrayContains/arrayOverlaps/arrayEquals/arrayNotContains/arrayNotOverlaps, ieq/startsWith/endsWith/contains, isNull/isNotNull, and and/or with undefined slots, and every optional asc/desc sort, every condition and sort token is frozen, and query.where(...).orderBy(...).build() holds `where <clause>;` and `sort <path> <direction>;` where a leaf is `<dotted path> <operator> <value>`, lists are `(a,b)`, `[a,b]` (arrayContains, arrayNotContains) or `{a,b}` (arrayEquals) after `=` or, for the negated ones, `!=`, a string match is `= ` (case-sensitive, the default) or `~ ` (ieq, or caseSensitive false) before the literal with `*` after it (startsWith), before it (endsWith) or around it (contains), strings are JSON string literals, numbers and booleans are JavaScript text, null tests are `= null` / `!= null`, an empty inArray is `(id = 0 & id != 0)` and an empty notInArray `(id = 0 | id != 0)`, undefined slots drop out, an empty group adds no where clause, one member stands alone, and two or more are joined with ' & ' or ' | ' in one pair of parentheses; list values are those passed when the helper was called. The internal serializePredicate(condition, 'games') and serializeOrder(sort, 'games') return the same clause and `<path> <direction>` text.",
        authority:
            'tests/expressions.test.ts (grouping, each comparison and null predicate, escaping, list operators, empty lists, snapshot of list values, relation paths, conditions from another field tree, "serializes string wildcards, case-insensitive matches, and array set/negation operators"); README.md "Filters, sorting, and execution"; JSDoc of and/or/inArray/notInArray/ieq/startsWith/endsWith/contains/arrayEquals/arrayNotContains/arrayNotOverlaps and StringMatchOptions.caseSensitive ("Default: true") in src/expressions.ts.',
        limits: 'Numbers whose JavaScript text uses an exponent are refused (expressions/invalid-values-throw), so they are not generated here. Lists are homogeneous, as the helper types require; at runtime a mixed list is written the same way. Field names are common IGDB names and generated lower-case names; which names are legal is expressions/unforgeable-references. Since createFields keeps one root per endpoint, the two field trees of a history are one tree.',
    },
    histories: expressionHistories,
    reached: expressionReach,
    model: (plan): readonly Entry[] => [
        ['build', { returned: expectedBuild(plan) }],
        ['text where', expectedText(plan.where)],
        ['text sort', plan.sort.kind === 'sort' ? `${dotted(plan.sort.path)} ${plan.sort.helper}` : undefined],
    ],
    // The text law reads the text observations; the plan observations belong to expressions/emulator-plan.
    driver: runExpression,
    check: (_plan, observations, expected) =>
        compareTrace(
            'expressions/clause-text',
            observations.filter((entry) => !entry.checkpoint.startsWith('plan ')),
            expected,
        ),
    calibrations: [
        {
            // Flattening nested groups changes the grouping the caller wrote.
            name: 'nesting flattened',
            law: 'expressions/clause-text',
            history: { constructed: 'nested groups' },
            corrupt: (trace) =>
                replaceAt(trace, 'build', (value) => ({
                    returned: (value as { returned: string }).returned.replaceAll(' | ', ' & '),
                })),
        },
        {
            name: 'list read at build time',
            law: 'expressions/clause-text',
            history: { constructed: 'list mutated after creation' },
            corrupt: (trace) => replaceAt(trace, 'build', () => ({ returned: 'fields id; where id = (2,1,2);' })),
        },
        {
            name: 'empty group kept as a member',
            law: 'expressions/clause-text',
            history: { constructed: 'empty group as a member' },
            corrupt: (trace) => replaceAt(trace, 'build', () => ({ returned: 'fields id; where (name = "a");' })),
        },
        {
            // A matcher that ignores caseSensitive: false.
            name: 'case option ignored',
            law: 'expressions/clause-text',
            history: { constructed: 'case-insensitive match' },
            corrupt: (trace) =>
                replaceAt(trace, 'build', (value) => ({
                    returned: (value as { returned: string }).returned.replace('~ *', '= *'),
                })),
        },
    ],
})

oracleProperty<ExpressionHistory, readonly Entry[]>({
    id: 'expressions/emulator-plan',
    owns: ['src/expressions.ts'],
    law: {
        statement:
            "For every tree and sort of expressions/clause-text, the structured plan compiled for the emulator mirrors the tree: a comparison is { kind: 'compare', path, op, value } with the clause operator, a string match is { kind: 'stringMatch', path, mode: 'exact' | 'prefix' | 'postfix' | 'infix', value, caseSensitive }, a list is { kind: 'in' | 'notIn' | 'arrayContains' | 'arrayOverlaps' | 'arrayEquals' | 'arrayNotContains' | 'arrayNotOverlaps', path, values } with the values passed at creation, isNull/isNotNull are { kind, path }, an empty inArray is { kind: 'const', value: false } and an empty notInArray { kind: 'const', value: true }, undefined slots drop out, one member stands alone, an empty group is no plan, two or more members are { kind: 'and' | 'or', children }, and a sort is { path, direction }.",
        authority:
            'src/emulator-bridge.ts PredicateAst and OrderAst (the plan contract between queries and @liry24/igdb/emulator); JSDoc of inArray/notInArray ("An empty list matches no records" / "matches every record"); tests/expressions.test.ts.',
        limits: "The plan is read through the internal compilePredicate/compileOrder that query.where() and query.orderBy() call; how the emulator evaluates it is the emulator oracles' business.",
    },
    histories: expressionHistories,
    reached: expressionReach,
    model: (plan): readonly Entry[] => [
        ['plan where', expectedPlan(plan.where)],
        [
            'plan sort',
            plan.sort.kind === 'sort' ? { path: dotted(plan.sort.path), direction: plan.sort.helper } : undefined,
        ],
    ],
    driver: runExpression,
    check: (_plan, observations, expected) =>
        compareTrace(
            'expressions/emulator-plan',
            observations.filter((entry) => entry.checkpoint.startsWith('plan ')),
            expected,
        ),
    calibrations: [
        {
            name: 'empty membership list matches everything',
            law: 'expressions/emulator-plan',
            history: { constructed: 'empty membership list' },
            corrupt: (trace) =>
                replaceAt(
                    trace,
                    'plan where',
                    (value) => JSON.parse(JSON.stringify(value).replace('"value":false', '"value":true')) as unknown,
                ),
        },
        {
            name: 'negated set read as its positive',
            law: 'expressions/emulator-plan',
            history: { constructed: 'array set operators' },
            corrupt: (trace) =>
                replaceAt(
                    trace,
                    'plan where',
                    (value) =>
                        JSON.parse(JSON.stringify(value).replace('"arrayNotOverlaps"', '"arrayOverlaps"')) as unknown,
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// String literals cannot be escaped from, and text that IGDB cannot take is refused.

const ROUTES = ['eq', 'inArray', 'escapeString', 'ieq', 'contains', 'search'] as const
type LiteralHistory = { readonly value: string; readonly through: (typeof ROUTES)[number] }
// A high surrogate not followed by a low one, or a low surrogate not preceded by a high one.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u
// U+2028, which JSON allows raw inside a string literal but older JavaScript did not.
const LINE_SEPARATOR = String.fromCharCode(0x2028)
// The clause each route writes around the literal.
const LITERAL_FRAMES: Record<Exclude<LiteralHistory['through'], 'escapeString'>, readonly [string, string]> = {
    eq: ['fields id; where name = ', ';'],
    inArray: ['fields id; where name = (', ');'],
    ieq: ['fields id; where name ~ ', ';'],
    contains: ['fields id; where name = *', '*;'],
    search: ['fields id; search ', ';'],
}

oracleProperty<LiteralHistory, readonly Entry[]>({
    id: 'expressions/string-literal-round-trip',
    owns: ['src/expressions.ts'],
    law: {
        statement:
            'For every JavaScript string s with no C0 control character other than tab, line feed and carriage return, no DEL and no lone surrogate, including quotes, backslashes, semicolons, line breaks and astral characters, the literal written for s (by escapeString, by eq(field, s), ieq(field, s) and contains(field, s), inside inArray(field, [s]), and by query.search(s)) is one double-quoted JSON string literal that JSON.parse turns back into exactly s, so user text can never end the literal and inject APICalypse; for every other string each of these throws TypeError.',
        authority:
            'tests/expressions.test.ts "escapes user text inside a single APICalypse string value" and "rejects control characters, empty wildcard strings, and scientific notation scalars"; JSDoc of escapeString ("The shared serializer for APICalypse string values"); README.md "Filters, sorting, and execution".',
        limits: 'The law fixes the literal as a JSON string literal; whether IGDB reads every JSON escape (such as \\u2028) the same way is outside what the oracle can observe. contains is given non-empty strings: an empty wildcard is expressions/invalid-values-throw.',
    },
    histories: {
        arbitrary: fc.record({
            value: fc.oneof(
                fc.string({ unit: 'binary' }),
                fc.string({
                    unit: fc.constantFrom(
                        '"',
                        '\\',
                        ';',
                        ' ',
                        '\n',
                        '\r',
                        '\t',
                        '\u0000',
                        '\u000b',
                        '\u001f',
                        '\u007f',
                        LINE_SEPARATOR,
                        '\ud800',
                        '\udfff',
                        '\ud7ff',
                        '\ue000',
                        '\u{1F3AE}',
                        'a',
                    ),
                    minLength: 1,
                }),
            ),
            through: fc.constantFrom(...ROUTES),
        }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: ['quote and backslash', 'line break', 'astral character', 'control character', 'DEL', 'lone surrogate'],
        // Built from the special-character alphabet, so each one is a string the arbitrary generates.
        constructed: [
            {
                name: 'quote and backslash',
                enters: ['quote and backslash'],
                build: (base: LiteralHistory): LiteralHistory => ({ ...base, value: 'a"; \\"a' }),
            },
            {
                name: 'line break',
                enters: ['line break'],
                build: (base: LiteralHistory): LiteralHistory => ({ ...base, value: `a\na\r${LINE_SEPARATOR}\t` }),
            },
            {
                name: 'astral character',
                enters: ['astral character'],
                build: (base: LiteralHistory): LiteralHistory => ({ ...base, value: 'a\u{1F3AE}' }),
            },
            {
                name: 'control character',
                enters: ['control character'],
                build: (base: LiteralHistory): LiteralHistory => ({ ...base, value: 'a\u0000a' }),
            },
            {
                name: 'DEL',
                enters: ['DEL'],
                build: (base: LiteralHistory): LiteralHistory => ({ ...base, value: '\u007f' }),
            },
            {
                name: 'lone surrogate',
                enters: ['lone surrogate'],
                build: (base: LiteralHistory): LiteralHistory => ({ ...base, value: 'a\ud800a\udfff' }),
            },
        ],
    },
    reached: (plan) => [
        ...(plan.value.includes('"') && plan.value.includes('\\') ? ['quote and backslash'] : []),
        ...(/[\n\r]/u.test(plan.value) || plan.value.includes(LINE_SEPARATOR) ? ['line break'] : []),
        ...(/[\u{10000}-\u{10ffff}]/u.test(plan.value) ? ['astral character'] : []),
        ...(Array.from(plan.value).some(isControlCharacter) ? ['control character'] : []),
        ...(plan.value.includes('\u007f') ? ['DEL'] : []),
        ...(LONE_SURROGATE.test(plan.value) ? ['lone surrogate'] : []),
    ],
    // The model: a writable string must parse back to itself; the relation does not say how production escapes.
    // contains refuses the empty string as a wildcard before it looks at the text.
    model: (plan): readonly Entry[] => [
        [
            'literal',
            plan.through === 'contains' && plan.value === ''
                ? { threw: 'RangeError' }
                : isWritable(plan.value)
                  ? plan.value
                  : { threw: 'TypeError' },
        ],
    ],
    driver: (plan, observe) => {
        const games = createFields('games')
        const literalText = (): string => {
            if (plan.through === 'escapeString') return escapeString(plan.value)
            const query = oracleClient().query('games')
            const built =
                plan.through === 'search'
                    ? query.search(plan.value).build()
                    : query
                          .where(() =>
                              plan.through === 'eq'
                                  ? eq(games.name, plan.value)
                                  : plan.through === 'ieq'
                                    ? ieq(games.name, plan.value)
                                    : plan.through === 'contains'
                                      ? contains(games.name, plan.value)
                                      : inArray(games.name, [plan.value]),
                          )
                          .build()
            const [prefix, suffix] = LITERAL_FRAMES[plan.through]
            return built.startsWith(prefix) && built.endsWith(suffix)
                ? built.slice(prefix.length, -suffix.length)
                : built
        }
        // What the literal reads back as: JSON.parse of a double-quoted literal, the unparsed text otherwise, or the
        // class of what the call threw.
        const written = outcome(literalText)
        if ('threw' in written) {
            observe('literal', written)
            return
        }
        const writtenText = written.returned as string
        let readsAs: unknown = { unparsable: writtenText }
        if (writtenText.startsWith('"')) {
            try {
                readsAs = JSON.parse(writtenText)
            } catch {
                // stays unparsable
            }
        }
        observe('literal', readsAs)
    },
    check: (_plan, observations, expected) =>
        compareTrace('expressions/string-literal-round-trip', observations, expected),
    calibrations: [
        {
            name: 'quote not escaped',
            law: 'expressions/string-literal-round-trip',
            history: { constructed: 'quote and backslash' },
            corrupt: (trace, plan) => replaceAt(trace, 'literal', () => ({ unparsable: `"${plan.value}"` })),
        },
        {
            name: 'control character written',
            law: 'expressions/string-literal-round-trip',
            history: { constructed: 'control character' },
            corrupt: (trace, plan) => replaceAt(trace, 'literal', () => plan.value),
        },
        {
            name: 'astral character refused',
            law: 'expressions/string-literal-round-trip',
            history: { constructed: 'astral character' },
            corrupt: (trace) => replaceAt(trace, 'literal', () => ({ threw: 'TypeError' })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Values outside the contract are rejected.

const BAD_VALUES = [
    'NaN',
    'Infinity',
    '-Infinity',
    'null',
    'undefined',
    'object',
    'bigint',
    'symbol',
    'date',
    'string',
    'boolean',
    'exponent',
    'control string',
    'lone surrogate',
    'empty string',
    'empty array',
    'bad case option',
] as const
type BadValue = (typeof BAD_VALUES)[number]
const LIST_SHAPES = ['value', 'not an array', 'sparse', 'empty'] as const
const VALUE_HELPERS = [
    'eq',
    'ne',
    'gt',
    'gte',
    'lt',
    'lte',
    'inArray',
    'notInArray',
    'arrayContains',
    'arrayOverlaps',
    'arrayEquals',
    'arrayNotContains',
    'arrayNotOverlaps',
    'ieq',
    'startsWith',
    'endsWith',
    'contains',
    'escapeString',
] as const
type ValueHistory = {
    readonly helper: (typeof VALUE_HELPERS)[number]
    readonly bad: BadValue
    readonly shape: (typeof LIST_SHAPES)[number]
    readonly good: readonly number[]
    readonly at: number
    readonly pick: number
}

const pickOf = <T>(values: readonly T[], index: number): T => values[index % values.length] as T
// Numbers whose JavaScript text needs an exponent: 1e21 and above, or below 1e-6, in magnitude.
const EXPONENT_NUMBERS = [1e21, -1e21, 5e-7, -1e-7, Number.MAX_VALUE, Number.MIN_VALUE, 2 ** 70]
const CONTROL_STRINGS = ['a\u0000b', '\u001f', '\u007f', 'x\u000by', '\u0008']
const LONE_SURROGATES = ['a\ud800', '\udc00b', '\udbff\udbff', '\udfff']
const BAD_CASE_OPTIONS = ['yes', 1, 0, {}, 'false']
const BAD: Record<Exclude<BadValue, 'bad case option'>, (pick: number) => unknown> = {
    NaN: () => Number.NaN,
    Infinity: () => Number.POSITIVE_INFINITY,
    '-Infinity': () => Number.NEGATIVE_INFINITY,
    null: () => null,
    undefined: () => undefined,
    object: () => ({ toString: () => '1' }),
    bigint: () => 1n,
    symbol: () => Symbol('value'),
    date: () => new Date(0),
    string: () => '80',
    boolean: () => true,
    exponent: (pick) => pickOf(EXPONENT_NUMBERS, pick),
    'control string': (pick) => pickOf(CONTROL_STRINGS, pick),
    'lone surrogate': (pick) => pickOf(LONE_SURROGATES, pick),
    'empty string': () => '',
    // An empty array has a length of 0 like an empty string, and is still not a string.
    'empty array': () => [],
}
const isListHelper = (helper: ValueHistory['helper']): helper is ListHelper => helper in LISTS
const isMatchHelper = (helper: ValueHistory['helper']): helper is MatchHelper => helper in MATCHES
const NUMERIC: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte'])
const EMPTY_ACCEPTED: ReadonlySet<string> = new Set(['inArray', 'notInArray'])

// The model's verdict on one value given to a comparison or held in a list: strings that IGDB can take, booleans,
// and finite numbers written without an exponent are values.
function scalarVerdict(bad: BadValue): string {
    if (bad === 'string' || bad === 'boolean' || bad === 'empty string') return 'accepted'
    if (bad === 'exponent') return 'RangeError'
    return 'TypeError'
}

function expectedValueOutcome(plan: ValueHistory): string {
    const { helper, bad } = plan
    if (bad === 'bad case option') {
        // Only the wildcard matchers take options; every other helper ignores an extra argument.
        return isMatchHelper(helper) && helper !== 'ieq' ? 'TypeError' : 'accepted'
    }
    if (helper === 'escapeString') return bad === 'string' || bad === 'empty string' ? 'accepted' : 'TypeError'
    if (isMatchHelper(helper)) {
        if (bad === 'empty string') return helper === 'ieq' ? 'accepted' : 'RangeError'
        return bad === 'string' ? 'accepted' : 'TypeError'
    }
    if (!isListHelper(helper)) {
        if (NUMERIC.has(helper) && (bad === 'string' || bad === 'boolean' || bad === 'empty string')) return 'TypeError'
        return scalarVerdict(bad)
    }
    if (plan.shape === 'empty') return EMPTY_ACCEPTED.has(helper) ? 'accepted' : 'RangeError'
    // A sparse list holds undefined; a string is not an array; a 'value' list holds the value among good numbers.
    if (plan.shape !== 'value') return 'TypeError'
    return scalarVerdict(bad)
}

// A value each helper takes, used next to a bad case option.
const goodValueFor = (helper: ValueHistory['helper']): unknown =>
    isListHelper(helper) ? [1] : NUMERIC.has(helper) ? 1 : 'Zelda'

oracleProperty<ValueHistory, readonly Entry[]>({
    id: 'expressions/invalid-values-throw',
    owns: ['src/expressions.ts', 'src/errors.ts'],
    law: {
        statement:
            'For every comparison helper and every value that is not a string, a boolean or a finite number (NaN, ±Infinity, null, undefined, objects, bigints, symbols, dates), and for gt/gte/lt/lte also every string or boolean, the helper throws TypeError; a finite number whose JavaScript text needs an exponent throws RangeError, and a string with a C0 control character other than tab, line feed and carriage return, DEL or a lone surrogate throws TypeError. For every list helper, a value list that is not an array, is sparse, or holds such a value at any position throws the same error, and an empty list throws RangeError for arrayContains, arrayOverlaps, arrayEquals, arrayNotContains and arrayNotOverlaps while inArray and notInArray accept it. For every string matcher, a value that is not a string throws TypeError, an empty string throws RangeError for startsWith, endsWith and contains while ieq accepts it, and a caseSensitive that is not a boolean throws TypeError. escapeString throws TypeError for every non-string and every string with such a character.',
        authority:
            'tests/expressions.test.ts "rejects a non-finite value", "rejects values that would require implicit object coercion", "enforces numeric operators for JavaScript callers as well", "uses explicit tautologies and contradictions for empty scalar lists", "serializes string wildcards, case-insensitive matches, and array set/negation operators" (empty array-set lists), "rejects control characters, empty wildcard strings, and scientific notation scalars"; JSDoc of arrayOverlaps ("The list must be nonempty") and of arrayEquals/arrayNotContains/arrayNotOverlaps ("@throws {RangeError} When values is empty").',
        limits: 'The error messages are not part of the law, nor which error a call with several broken arguments reports. A null caseSensitive is outside StringMatchOptions and is not generated.',
    },
    histories: {
        arbitrary: fc.record({
            helper: fc.constantFrom(...VALUE_HELPERS),
            bad: fc.constantFrom(...BAD_VALUES),
            shape: fc.constantFrom(...LIST_SHAPES),
            good: fc.array(fc.integer({ min: -1000, max: 1000 }), { maxLength: 4 }),
            at: fc.nat({ max: 8 }),
            pick: fc.nat({ max: 20 }),
        }),
        runs: 150,
        fixedSeeds: SEEDS,
        states: [
            'numeric helper given a string',
            'bad value inside a list',
            'sparse list',
            'empty array list',
            'not an array',
            'exponent number',
            'control character',
            'empty wildcard',
            'empty array to a wildcard matcher',
            'bad case option',
        ],
        constructed: [
            {
                name: 'numeric helper given a string',
                enters: ['numeric helper given a string'],
                build: (base: ValueHistory): ValueHistory => ({ ...base, helper: 'gte', bad: 'string' }),
            },
            {
                name: 'bad value inside a list',
                enters: ['bad value inside a list'],
                build: (base: ValueHistory): ValueHistory => ({
                    ...base,
                    helper: 'arrayOverlaps',
                    shape: 'value',
                    bad: 'NaN',
                    good: [6, 48],
                }),
            },
            {
                name: 'sparse list',
                enters: ['sparse list'],
                build: (base: ValueHistory): ValueHistory => ({
                    ...base,
                    helper: 'inArray',
                    shape: 'sparse',
                    bad: 'NaN',
                }),
            },
            {
                name: 'empty array list',
                enters: ['empty array list'],
                build: (base: ValueHistory): ValueHistory => ({
                    ...base,
                    helper: 'arrayNotOverlaps',
                    shape: 'empty',
                    bad: 'NaN',
                }),
            },
            {
                name: 'not an array',
                enters: ['not an array'],
                build: (base: ValueHistory): ValueHistory => ({
                    ...base,
                    helper: 'notInArray',
                    shape: 'not an array',
                    bad: 'NaN',
                }),
            },
            {
                name: 'exponent number',
                enters: ['exponent number'],
                build: (base: ValueHistory): ValueHistory => ({ ...base, helper: 'gt', bad: 'exponent', pick: 2 }),
            },
            {
                name: 'control character',
                enters: ['control character'],
                build: (base: ValueHistory): ValueHistory => ({ ...base, helper: 'eq', bad: 'control string' }),
            },
            {
                name: 'empty wildcard',
                enters: ['empty wildcard'],
                build: (base: ValueHistory): ValueHistory => ({ ...base, helper: 'contains', bad: 'empty string' }),
            },
            {
                name: 'empty array to a wildcard matcher',
                enters: ['empty array to a wildcard matcher'],
                build: (base: ValueHistory): ValueHistory => ({ ...base, helper: 'endsWith', bad: 'empty array' }),
            },
            {
                name: 'bad case option',
                enters: ['bad case option'],
                build: (base: ValueHistory): ValueHistory => ({
                    ...base,
                    helper: 'startsWith',
                    bad: 'bad case option',
                }),
            },
        ],
    },
    reached: (plan) => [
        ...(NUMERIC.has(plan.helper) && (plan.bad === 'string' || plan.bad === 'boolean')
            ? ['numeric helper given a string']
            : []),
        ...(isListHelper(plan.helper) &&
        plan.shape === 'value' &&
        plan.good.length > 0 &&
        plan.bad !== 'bad case option'
            ? ['bad value inside a list']
            : []),
        ...(isListHelper(plan.helper) && plan.shape === 'sparse' && plan.bad !== 'bad case option'
            ? ['sparse list']
            : []),
        ...(isListHelper(plan.helper) &&
        !EMPTY_ACCEPTED.has(plan.helper) &&
        plan.shape === 'empty' &&
        plan.bad !== 'bad case option'
            ? ['empty array list']
            : []),
        ...(isListHelper(plan.helper) && plan.shape === 'not an array' && plan.bad !== 'bad case option'
            ? ['not an array']
            : []),
        ...(plan.bad === 'exponent' && expectedValueOutcome(plan) === 'RangeError' ? ['exponent number'] : []),
        ...((plan.bad === 'control string' || plan.bad === 'lone surrogate') &&
        (!isListHelper(plan.helper) || plan.shape === 'value')
            ? ['control character']
            : []),
        ...(plan.bad === 'empty string' && expectedValueOutcome(plan) === 'RangeError' ? ['empty wildcard'] : []),
        ...(plan.bad === 'empty array' && isMatchHelper(plan.helper) && plan.helper !== 'ieq'
            ? ['empty array to a wildcard matcher']
            : []),
        ...(plan.bad === 'bad case option' && expectedValueOutcome(plan) === 'TypeError' ? ['bad case option'] : []),
    ],
    // The model: a table of what each helper accepts.
    model: (plan): readonly Entry[] => [['outcome', expectedValueOutcome(plan)]],
    driver: (plan, observe) => {
        const games = createFields('games') as unknown as LooseFields
        const result = outcome(() => {
            const ref = isListHelper(plan.helper)
                ? games.platforms
                : isMatchHelper(plan.helper)
                  ? games.name
                  : games.rating
            if (plan.bad === 'bad case option') {
                const options = { caseSensitive: pickOf(BAD_CASE_OPTIONS, plan.pick) }
                if (plan.helper === 'escapeString') return (escapeString as Helper)('Zelda', options)
                return HELPERS[plan.helper]!(ref, goodValueFor(plan.helper), options)
            }
            const bad = BAD[plan.bad](plan.pick)
            if (plan.helper === 'escapeString') return (escapeString as Helper)(bad)
            if (!isListHelper(plan.helper)) return HELPERS[plan.helper]!(ref, bad)
            const values: unknown[] = [...plan.good]
            if (plan.shape === 'not an array') return HELPERS[plan.helper]!(ref, plan.good.join(','))
            if (plan.shape === 'empty') return HELPERS[plan.helper]!(ref, [])
            if (plan.shape === 'sparse') values.length = values.length + 1 + (plan.at % 2)
            else values.splice(plan.at % (values.length + 1), 0, bad)
            return HELPERS[plan.helper]!(ref, values)
        })
        observe('outcome', 'threw' in result ? result.threw : 'accepted')
    },
    check: (_plan, observations, expected) => compareTrace('expressions/invalid-values-throw', observations, expected),
    calibrations: [
        {
            name: 'string coerced to a number',
            law: 'expressions/invalid-values-throw',
            history: { constructed: 'numeric helper given a string' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => 'accepted'),
        },
        {
            name: 'empty negated overlap accepted',
            law: 'expressions/invalid-values-throw',
            history: { constructed: 'empty array list' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => 'accepted'),
        },
        {
            name: 'exponent written',
            law: 'expressions/invalid-values-throw',
            history: { constructed: 'exponent number' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => 'accepted'),
        },
        {
            name: 'empty wildcard matches everything',
            law: 'expressions/invalid-values-throw',
            history: { constructed: 'empty wildcard' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => 'accepted'),
        },
        {
            // A guard that reads only the length of the value.
            name: 'empty array read as an empty wildcard',
            law: 'expressions/invalid-values-throw',
            history: { constructed: 'empty array to a wildcard matcher' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => 'RangeError'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// References and expressions are unforgeable and bound to their endpoint.

const FORGERIES = [
    'forged reference',
    'field tree root',
    'invalid field name',
    'reserved key',
    'symbol key',
    'JSON text',
    'string condition',
    'cloned condition',
    'sort as condition',
    'condition as sort',
    'null condition',
    'foreign condition in and',
    'foreign condition in where',
    'foreign sort in orderBy',
    'direct serialize string',
    'direct serialize cloned',
    'direct serialize foreign',
    'direct serializeOrder condition',
    'direct serializeOrder foreign',
] as const
type Forgery = (typeof FORGERIES)[number]
type ReferenceHistory = {
    readonly forgery: Forgery
    readonly helper: 'and' | 'or'
    readonly others: number
    readonly at: number
    readonly foreign: string
    readonly badName: string
    readonly path: Path
}

const ENDPOINTS = ['platforms', 'covers', 'characters', 'companies'] as const
// Property names that JavaScript itself reads from objects: a field reference answers them with undefined.
const RESERVED = ['then', 'toJSON', 'toString', 'valueOf', 'constructor', 'prototype', '__proto__', 'hasOwnProperty']

// What each forgery yields: TypeError for every rejection; reserved and symbol keys read as undefined; a field tree
// is the empty JSON object (tests/expressions.test.ts "rejects forged references...", "rejects references and
// conditions from another endpoint", "does not turn a field tree into a thenable or allow injected field paths",
// "rejects control characters, empty wildcard strings, and scientific notation scalars": JSON.stringify(games)).
const FORGERY_OUTCOMES: Record<Forgery, string> = {
    'forged reference': 'TypeError',
    'field tree root': 'TypeError',
    'invalid field name': 'TypeError',
    'reserved key': 'undefined',
    'symbol key': 'undefined',
    'JSON text': '{}',
    'string condition': 'TypeError',
    'cloned condition': 'TypeError',
    'sort as condition': 'TypeError',
    'condition as sort': 'TypeError',
    'null condition': 'TypeError',
    'foreign condition in and': 'TypeError',
    'foreign condition in where': 'TypeError',
    'foreign sort in orderBy': 'TypeError',
    'direct serialize string': 'TypeError',
    'direct serialize cloned': 'TypeError',
    'direct serialize foreign': 'TypeError',
    'direct serializeOrder condition': 'TypeError',
    'direct serializeOrder foreign': 'TypeError',
}

function runForgery(plan: ReferenceHistory): unknown {
    const games = createFields('games') as unknown as LooseFields
    const foreign = createFields(plan.foreign as 'platforms') as unknown as LooseFields
    const good = (index: number) => eq(field(games, plan.path) as never, index)
    // The bad item sits at a random position among `others` good conditions, inside and() or or().
    const among = (bad: unknown): unknown => {
        const items: unknown[] = Array.from({ length: plan.others }, (_, index) => good(index))
        items.splice(plan.at % (plan.others + 1), 0, bad)
        return HELPERS[plan.helper]!(...items)
    }
    // The root of the field tree on even positions, a reference along the path on odd ones.
    const ref = () => (plan.at % 2 === 0 ? (games as object) : (field(games, plan.path) as object))
    const attempts: Record<Forgery, () => unknown> = {
        'forged reference': () => eq({ endpoint: 'games', path: dotted(plan.path) } as never, 1),
        'field tree root': () => eq(games as never, 1),
        'invalid field name': () => Reflect.get(ref(), plan.badName),
        'reserved key': () =>
            Reflect.get(ref(), pickOf(RESERVED, plan.others + plan.at)) === undefined ? 'undefined' : 'defined',
        'symbol key': () => (Reflect.get(ref(), Symbol.iterator) === undefined ? 'undefined' : 'defined'),
        'JSON text': () => JSON.stringify(ref()),
        'string condition': () => gamesQuery().where(() => among(`${dotted(plan.path)} = 1`) as never),
        'cloned condition': () => gamesQuery().where(() => among({ ...good(0) }) as never),
        'sort as condition': () => gamesQuery().where(() => among(asc(field(games, plan.path) as never)) as never),
        'condition as sort': () => gamesQuery().orderBy(() => good(0) as never),
        'null condition': () => among(null),
        // and()/or() reject it next to games conditions; alone it is a valid condition that where() rejects.
        'foreign condition in and': () =>
            gamesQuery().where(() => among(eq(field(foreign, plan.path) as never, 1)) as never),
        'foreign condition in where': () =>
            gamesQuery().where(() => eq(field(foreign, plan.path) as never, 1) as never),
        'foreign sort in orderBy': () => gamesQuery().orderBy(() => desc(field(foreign, plan.path) as never) as never),
        'direct serialize string': () => serializePredicate(`${dotted(plan.path)} = 1` as never, 'games'),
        'direct serialize cloned': () => serializePredicate({ ...(good(0) as object) } as never, 'games'),
        'direct serialize foreign': () =>
            serializePredicate(eq(field(foreign, plan.path) as never, 1) as never, 'games'),
        'direct serializeOrder condition': () => serializeOrder(good(0) as never, 'games'),
        'direct serializeOrder foreign': () =>
            serializeOrder(desc(field(foreign, plan.path) as never) as never, 'games'),
    }
    return attempts[plan.forgery]()
}

oracleProperty<ReferenceHistory, readonly Entry[]>({
    id: 'expressions/unforgeable-references',
    owns: ['src/expressions.ts'],
    // A forged value is refused where it is first looked up, before any work is done on it.
    work: { ratio: 1 },
    law: {
        statement:
            "For every field path and endpoint other than 'games': a plain object posing as a reference, the field tree itself, or a field name outside [a-z][a-z0-9_]* makes the helper throw TypeError; and(), or(), where(), orderBy(), serializePredicate(), and serializeOrder() throw TypeError for a string, a spread copy of a condition, a sort, null, or a condition or sort made for another endpoint, wherever it sits among valid conditions; reading a symbol or one of then, toJSON, toString, valueOf, constructor, prototype, __proto__ and hasOwnProperty from a field tree or reference yields undefined, and JSON.stringify writes either as {}.",
        authority:
            'tests/expressions.test.ts "rejects forged references, strings, clones, and expression kind confusion", "rejects references and conditions from another endpoint", "does not turn a field tree into a thenable or allow injected field paths", "rejects control characters, empty wildcard strings, and scientific notation scalars" (JSON.stringify(games) is \'{}\'); src/expressions.ts createReference comment ("Field references must not become thenables or break JS serialization/introspection").',
        limits: "Only frozen plain objects are forged; a forged object that shares the library's private registries is impossible from outside the module.",
    },
    histories: {
        arbitrary: fc.record({
            forgery: fc.constantFrom(...FORGERIES),
            helper: fc.constantFrom('and' as const, 'or' as const),
            others: fc.nat({ max: 3 }),
            at: fc.nat({ max: 8 }),
            foreign: fc.constantFrom(...ENDPOINTS),
            badName: fc.constantFrom('Id', '1st', 'id; limit 500', '', 'a-b', 'name ', '_x', 'nAme'),
            path,
        }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: FORGERIES,
        constructed: FORGERIES.map((forgery) => ({
            name: forgery,
            enters: [forgery],
            build: (base: ReferenceHistory): ReferenceHistory => ({ ...base, forgery }),
        })),
    },
    reached: (plan) => [plan.forgery],
    model: (plan): readonly Entry[] => [['outcome', FORGERY_OUTCOMES[plan.forgery]]],
    driver: (plan, observe) => {
        const result = outcome(() => runForgery(plan))
        observe(
            'outcome',
            'threw' in result ? result.threw : typeof result.returned === 'string' ? result.returned : 'accepted',
        )
    },
    check: (_plan, observations, expected) =>
        compareTrace('expressions/unforgeable-references', observations, expected),
    calibrations: [
        {
            name: 'foreign endpoint accepted',
            law: 'expressions/unforgeable-references',
            history: { constructed: 'foreign condition in and' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => 'accepted'),
        },
        {
            name: 'thenable field reference',
            law: 'expressions/unforgeable-references',
            history: { constructed: 'reserved key' },
            corrupt: (trace) => replaceAt(trace, 'outcome', () => 'defined'),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Field references are cached within fixed bounds.

const CACHE_DEPTH = 6
const CACHE_WIDTH = 256
const IDENTITY_ENDPOINTS = ['games', 'platforms'] as const
type IdentityEndpoint = (typeof IDENTITY_ENDPOINTS)[number]
// Read names: a few IGDB names and two of the names a flood reads, one early and one late.
const READ_NAMES = ['id', 'name', 'cover', 'image_id', 'a0', 'z0', 'z299']
type IdentityStep =
    | { readonly kind: 'read'; readonly endpoint: IdentityEndpoint; readonly path: Path; readonly newTree: boolean }
    | { readonly kind: 'flood'; readonly endpoint: IdentityEndpoint; readonly at: Path; readonly count: number }
type IdentityHistory = { readonly steps: readonly IdentityStep[] }

const readName = fc.constantFrom(...READ_NAMES)
const identityStep: fc.Arbitrary<IdentityStep> = fc.oneof(
    {
        weight: 4,
        arbitrary: fc.record({
            kind: fc.constant('read' as const),
            endpoint: fc.constantFrom(...IDENTITY_ENDPOINTS),
            path: fc.array(readName, { minLength: 1, maxLength: 8 }),
            newTree: fc.boolean(),
        }),
    },
    {
        weight: 1,
        arbitrary: fc.record({
            kind: fc.constant('flood' as const),
            endpoint: fc.constantFrom(...IDENTITY_ENDPOINTS),
            at: fc.array(readName, { maxLength: 2 }),
            count: fc.nat({ max: 300 }),
        }),
    },
)
const floodNames = (count: number): string[] => Array.from({ length: count }, (_, index) => `z${index}`)

// The model: replays every read against the cache rule. A reference is kept for good when it was cached; a field
// tree's root is kept per endpoint; a reference caches a new name while it is fewer than 6 names deep and has cached
// fewer than 256 names. A read of a path returns the reference an earlier read kept, or a new one.
function expectedIdentity(history: IdentityHistory): readonly Entry[] {
    const cached = new Map<string, Set<string>>()
    const keptBy = new Map<string, number>()
    const entries: Entry[] = []
    let reads = 0
    const walk = (endpoint: string, fields: Path): boolean => {
        let key = endpoint
        let stable = true
        for (const [depth, name] of fields.entries()) {
            const names = cached.get(key) ?? new Set<string>()
            cached.set(key, names)
            const child = `${key}.${name}`
            if (stable && !names.has(name) && depth < CACHE_DEPTH && names.size < CACHE_WIDTH) names.add(name)
            stable = stable && names.has(name)
            key = child
        }
        return stable
    }
    for (const step of history.steps) {
        if (step.kind === 'flood') {
            for (const name of floodNames(step.count)) walk(step.endpoint, [...step.at, name])
            continue
        }
        const index = reads++
        const key = `${step.endpoint}:${dotted(step.path)}`
        const stable = walk(step.endpoint, step.path)
        const earlier = keptBy.get(key)
        if (stable && earlier === undefined) keptBy.set(key, index)
        entries.push([`read ${index}`, { same: stable ? (earlier ?? null) : null, text: `${dotted(step.path)} = 0` }])
    }
    return [['roots', { sameRoot: true, rootsDiffer: true }], ...entries]
}

const identityReach = (history: IdentityHistory): string[] => {
    const expected = expectedIdentity(history)
    const reads = history.steps.filter((step) => step.kind === 'read')
    const sames = expected.slice(1).map(([, value]) => (value as { same: number | null }).same)
    const paths = reads.map((step) => `${step.endpoint}:${dotted(step.path)}`)
    const repeated = paths.map((key, index) => paths.indexOf(key) < index)
    return [
        ...(sames.some((same) => same !== null) ? ['same path read again'] : []),
        ...(reads.some((step, index) => repeated[index] && step.path.length > CACHE_DEPTH)
            ? ['deeper than the cache']
            : []),
        ...(reads.some(
            (_, index) => repeated[index] && sames[index] === null && (reads[index]?.path.length ?? 0) <= CACHE_DEPTH,
        )
            ? ['cache full']
            : []),
        ...(reads.some((step) => step.newTree) ? ['new field tree'] : []),
        ...(new Set(reads.map((step) => step.endpoint)).size > 1 ? ['two endpoints'] : []),
    ]
}

type ExpressionsModule = typeof import('../../src/expressions.ts')

// The driver: a fresh module (the cache lives as long as it does), then every step on its field trees. Each read
// records which earlier read returned the very same reference, and the clause a condition on it writes.
async function runIdentity(history: IdentityHistory, observe: (checkpoint: string, value: unknown) => void) {
    vi.resetModules()
    const fresh: ExpressionsModule = await import('../../src/expressions.ts')
    const roots = new Map<string, unknown>()
    const rootOf = (endpoint: IdentityEndpoint, newTree: boolean): unknown => {
        if (newTree || !roots.has(endpoint)) roots.set(endpoint, fresh.createFields(endpoint))
        return roots.get(endpoint)
    }
    observe('roots', {
        sameRoot: fresh.createFields('games') === fresh.createFields('games'),
        rootsDiffer: (fresh.createFields('games') as unknown) !== (fresh.createFields('platforms') as unknown),
    })
    const seen: unknown[] = []
    for (const step of history.steps) {
        if (step.kind === 'flood') {
            for (const name of floodNames(step.count)) field(rootOf(step.endpoint, false), [...step.at, name])
            continue
        }
        const ref = field(rootOf(step.endpoint, step.newTree), step.path)
        const same = seen.indexOf(ref)
        seen.push(ref)
        observe(`read ${seen.length - 1}`, {
            same: same === -1 ? null : same,
            text: valueOf(() => fresh.serializePredicate(fresh.eq(ref as never, 0), step.endpoint)),
        })
    }
}

const read = (endpoint: IdentityEndpoint, fields: Path, newTree = false): IdentityStep => ({
    kind: 'read',
    endpoint,
    path: fields,
    newTree,
})
const flood = (endpoint: IdentityEndpoint, at: Path, count: number): IdentityStep => ({
    kind: 'flood',
    endpoint,
    at,
    count,
})

oracleProperty<IdentityHistory, readonly Entry[]>({
    id: 'expressions/field-reference-identity',
    owns: ['src/expressions.ts'],
    law: {
        statement:
            'For every sequence of field reads on the field trees of games and platforms, createFields returns one root per endpoint, every read path writes its dotted name in a condition, and a read returns the very reference an earlier read of the same path on the same endpoint returned exactly when that earlier read cached it: a reference caches each new name read from it while it is fewer than 6 names deep and has cached fewer than 256 names, and a reference that was not cached caches nothing for later reads.',
        authority:
            'tests/expressions.test.ts "reuses cached field references per endpoint while supporting deep uncached paths" (createFields(\'games\') is the same tree, games.cover.image_id is the same reference, a path deeper than the cache still serializes) and "does not turn a field tree into a thenable or allow injected field paths"; src/expressions.ts MAX_CACHED_DEPTH and MAX_CACHED_CHILDREN.',
        limits: 'The bounds (6 names deep, 256 names per reference) are the current design; no document states them. Every cached reference lives as long as the module, so how many references a process may keep is an open question.',
    },
    histories: {
        arbitrary: fc.record({ steps: fc.array(identityStep, { minLength: 1, maxLength: 8 }) }),
        runs: 60,
        fixedSeeds: SEEDS,
        states: ['same path read again', 'deeper than the cache', 'cache full', 'new field tree', 'two endpoints'],
        constructed: [
            {
                name: 'same path read again',
                enters: ['same path read again', 'new field tree'],
                build: (): IdentityHistory => ({
                    steps: [read('games', ['cover', 'image_id']), read('games', ['cover', 'image_id'], true)],
                }),
            },
            {
                name: 'deeper than the cache',
                enters: ['same path read again', 'deeper than the cache'],
                build: (): IdentityHistory => ({
                    steps: [
                        read('games', ['a0', 'id', 'name', 'cover', 'image_id', 'a0', 'id']),
                        read('games', ['a0', 'id', 'name', 'cover', 'image_id', 'a0', 'id']),
                        read('games', ['a0', 'id', 'name', 'cover', 'image_id', 'a0']),
                        read('games', ['a0', 'id', 'name', 'cover', 'image_id', 'a0']),
                    ],
                }),
            },
            {
                name: 'cache full',
                enters: ['same path read again', 'cache full', 'two endpoints'],
                build: (): IdentityHistory => ({
                    steps: [
                        read('games', ['z0', 'id']),
                        flood('games', [], 300),
                        read('games', ['z0', 'id']),
                        read('games', ['z299', 'name']),
                        read('games', ['z299', 'name']),
                        read('platforms', ['z299']),
                        read('platforms', ['z299']),
                    ],
                }),
            },
            {
                name: 'cache full under a reference',
                enters: ['cache full'],
                build: (): IdentityHistory => ({
                    steps: [
                        flood('platforms', ['cover'], 256),
                        read('platforms', ['cover', 'a0']),
                        read('platforms', ['cover', 'a0']),
                    ],
                }),
            },
        ],
    },
    reached: identityReach,
    model: expectedIdentity,
    driver: runIdentity,
    check: (_plan, observations, expected) =>
        compareTrace('expressions/field-reference-identity', observations, expected),
    calibrations: [
        {
            // A cache without a bound keeps the 257th name too.
            name: 'unbounded cache',
            law: 'expressions/field-reference-identity',
            history: { constructed: 'cache full' },
            corrupt: (trace) => replaceAt(trace, 'read 3', (value) => ({ ...(value as object), same: 2 })),
        },
        {
            name: 'deep paths cached',
            law: 'expressions/field-reference-identity',
            history: { constructed: 'deeper than the cache' },
            corrupt: (trace) => replaceAt(trace, 'read 1', (value) => ({ ...(value as object), same: 0 })),
        },
        {
            name: 'root made per call',
            law: 'expressions/field-reference-identity',
            history: { constructed: 'same path read again' },
            corrupt: (trace) => replaceAt(trace, 'read 1', (value) => ({ ...(value as object), same: null })),
        },
    ],
})
