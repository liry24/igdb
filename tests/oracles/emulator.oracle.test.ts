/*
This oracle owns the emulator's promise that a query answers like a full scan of the in-memory tables: the table holds
the given records by id, a filter keeps the records whose field values match, a search ranks by name, a sort orders by
one key, and the page is a slice projected to the requested fields. It checks what `createIgdbClient({ emulator })`
returns, and owns `src/emulator.ts`, `src/emulator-bridge.ts`, and the relation map that `scripts/generate-schema.ts`
writes to `src/relations.ts`.

```ts
const igdb = createIgdbClient({ emulator: createIgdbEmulator({ mode: 'replace', data: { games, covers } }) })
await igdb.query('games').fields('name').where((g) => eq(g.cover.image_id, 'co_gamma')) // [{ id: 3, name: 'Gamma' }]
await igdb.query('games').fields('name').search('NOVA') // exact, prefix, word start, substring, then by id
await igdb.query('games').orderBy((g) => asc(g.rating)) // records without a rating come last, ties keep their order
await igdb.query('games').fields('cover.*', 'platforms') // { id, cover: { id, ...cover }, platforms: [6, 48] }
```

Where does a field value come from? From the record's own data, followed through relations. A path is a list of
field names; every name but the last steps from a record to related records, and the last reads the value. A step
follows an embedded object as it is, and a number as the id of a record in the table the relation names; a dangling id,
or a relation whose table is absent, leads nowhere. Which table a field names is fixed by the IGDB schema in
src/schema.ts, which the model reads (`cover` is a cover, a company's `websites` are company websites, an embedded
record is of the declared entity even when its table is absent), and for a field the schema does not declare on the
endpoint, by the tables present: the field name itself, its plural with `s` or `es`, or `y` turned into `ies`. A list value
counts as its items. A name the record does not own, such as `constructor`, has no value, even though every JavaScript
object inherits one.

The laws, for every dataset (custom records in replace or merge mode, built-in fixtures, aliases) and every query:
the wildcard read of a table lists its records in first-seen id order, the last record with an id winning and records
without a numeric id ignored (tests/emulator.test.ts "preserves first-seen ID order on duplicate overrides", "supports
merge and replace modes"); a filter keeps exactly the records each predicate accepts, in table order (tests "evaluates
all 14 predicates, empty list boundaries, and dotted relation filters"); a search keeps the records whose name, slug,
alternative name or alias contains the trimmed, lower-cased text, ranked exact, prefix, word start, substring, then id
(tests "ranks search matches"); a sort orders by the record's key with missing keys last and ties in their prior order
(tests "sorts stably with null/undefined last", "sorts records with large numeric relation arrays"); the page is the
slice from `offset` (default 0) of `limit` (default 10) records (tests "defaults pagination to offset 0, limit 10"); and
each row holds `id`, the requested fields, relations collapsed to ids unless a deeper path or `.*` expands them (tests
"projects fields with implicit id, wildcards, relation expansion, and omitted undefined fields"); and every relation the
schema declares reaches its declared table, in projection and in where (src/schema.ts).

How the oracle knows. A history is a dataset of plain records and one query. The driver runs it through the real
client four times: the whole table with `*`, the matching ids in order with no page limit, the requested page, and
`count()`; a throw is recorded in place of an answer. The relations law runs one dataset per declared relation: a source record, the
related record by id or embedded, one relation further, and optionally decoy tables under every other name with the
same ids. The model scans the same records with the rules above.

Limits. Values of one field share one JSON type, so sort keys of different types are never compared: the emulator
compares them as strings, which is not a total order. Which predicate a missing field satisfies (`!=` and `notInArray`
reject it, `isNull` accepts it), that an empty list is not null, that non-finite numbers are not sort keys, that a list
sorts by its least value ascending and its greatest descending, and the table inference rule are the emulator's current
design, which no document decides; they are open questions for the maintainer.
*/
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import { oracleProperty, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { createIgdbClient } from '../../src/client.ts'
import { createIgdbEmulator, defaultEmulatorAliases, defaultEmulatorDataset } from '../../src/emulator.ts'
import * as helpers from '../../src/expressions.ts'
import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

// ---------------------------------------------------------------------------------------------------------------
// The history grammar: tables of plain records, and one query.

type Scalar = string | number | boolean
type Row = { readonly [field: string]: unknown }
type Junk = 'null' | 'string' | 'no id' | 'string id'

// Names with every word separator the search knows, and blank ones.
const WORDS = [
    'Nova',
    'Super Nova',
    'Chronova',
    'nova-strike',
    'Alpha',
    ' Beta ',
    'Hades II',
    'hades:2',
    'co-op',
    '  ',
    'Alpha/Nova',
    'alpha.nova',
    'Alpha,Nova',
    'alpha_nova',
    'Alpha\tNova',
]
const word = fc.constantFrom(...WORDS)
// Game ids collide with each other and with two built-in games, so merge mode overrides fixtures.
const gameId = fc.oneof(fc.integer({ min: 1, max: 9 }), fc.constantFrom(126459, 115))
const coverId = fc.oneof(fc.integer({ min: 10, max: 13 }), fc.constant(1001))
const platformId = fc.constantFrom(6, 48, 130, 999)
// Numbers with ties, fractions, negatives, and the non-finite values that a JavaScript fixture can hold; null, and a
// field present with the value undefined, which is no value.
const rating = fc.oneof(
    fc.constantFrom(60, 75, 90, 0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NaN),
    fc.constant(null),
    fc.constant(undefined),
)

const gameRecord = fc.record(
    {
        id: gameId,
        name: word,
        slug: fc.constantFrom('nova', 'super-nova', 'alpha', 'hades-ii', 'nova_zero'),
        alternative_name: word,
        rating,
        featured: fc.boolean(),
        cover: fc.oneof(
            coverId,
            fc.record({ id: coverId, image_id: fc.constantFrom('emb1', 'emb2') }),
            fc.constant(null),
            fc.record({ image_id: fc.constantFrom('emb3') }),
            fc.record({ id: fc.constant('11'), image_id: fc.constantFrom('emb4') }),
        ),
        platforms: fc.array(
            fc.oneof(
                platformId,
                fc.record({ id: fc.constantFrom(6, 48), name: fc.constantFrom('Embedded PC', 'Embedded PS4') }),
                fc.record({ name: fc.constantFrom('Loose') }),
                // A list inside the list: neither a record nor an id, so it leads nowhere.
                fc.tuple(fc.constantFrom(6, 48)),
            ),
            { maxLength: 3 },
        ),
        // A record of no known entity: the relations inside it name no table.
        extra: fc.record({ cover: coverId, platforms: fc.array(platformId, { maxLength: 2 }) }),
        release_dates: fc.array(fc.integer({ min: 100, max: 104 }), { maxLength: 3 }),
        // Strings and single digits: compared as strings, they order as the digits do and before every letter.
        tags: fc.array(fc.constantFrom('b', 'a', 'co-op', 2, 7), { maxLength: 3 }),
        genre: fc.integer({ min: 1, max: 3 }),
        category: fc.integer({ min: 1, max: 3 }),
        categories: fc.array(fc.integer({ min: 1, max: 3 }), { maxLength: 2 }),
    },
    { requiredKeys: ['id'] },
)
const named = (ids: fc.Arbitrary<number>) =>
    fc.record({ id: ids, name: fc.constantFrom('PC', 'PS4', 'Shooter', 'Main', 'nova') }, { requiredKeys: ['id'] })

const dataset = fc.record({
    games: fc.array(gameRecord, { maxLength: 7 }),
    covers: fc.array(
        fc.record(
            { id: coverId, image_id: fc.constantFrom('c10', 'c11', 'co_x'), game: gameId },
            { requiredKeys: ['id'] },
        ),
        { maxLength: 4 },
    ),
    platforms: fc.array(
        fc.record(
            {
                id: platformId,
                name: fc.constantFrom('PC', 'PS4', 'Switch', 'Nova Box'),
                abbreviation: fc.constantFrom('PC', 'NB'),
            },
            { requiredKeys: ['id'] },
        ),
        { maxLength: 3 },
    ),
    release_dates: fc.array(
        fc.record(
            { id: fc.integer({ min: 100, max: 104 }), date: fc.constantFrom(5, 9, 9, 12), platform: platformId },
            { requiredKeys: ['id'] },
        ),
        { maxLength: 4 },
    ),
    // Sometimes absent, so that a field's name infers another table; genries is one that genre must not infer.
    genres: fc.option(fc.array(named(fc.integer({ min: 1, max: 3 })), { maxLength: 2 }), { nil: undefined }),
    genries: fc.array(named(fc.integer({ min: 1, max: 3 })), { maxLength: 2 }),
    categories: fc.array(named(fc.integer({ min: 1, max: 3 })), { maxLength: 2 }),
    companies: fc.array(
        fc.record(
            { id: fc.integer({ min: 1, max: 3 }), name: word, logo: fc.integer({ min: 1, max: 3 }) },
            { requiredKeys: ['id'] },
        ),
        {
            maxLength: 2,
        },
    ),
    company_logos: fc.array(
        fc.record({ id: fc.integer({ min: 1, max: 3 }), image_id: fc.constantFrom('cl1', 'cl2') }),
        { maxLength: 2 },
    ),
    // Entries that are not records with a numeric id, mixed into the games table; and a table that is not a list.
    junk: fc.array(fc.constantFrom<Junk>('null', 'string', 'no id', 'string id'), { maxLength: 4 }),
    themesNotAList: fc.boolean(),
    // A game parsed from JSON text with an own `__proto__` key.
    protoKey: fc.boolean(),
})
type Dataset = typeof dataset extends fc.Arbitrary<infer T> ? T : never

const aliases = fc.record({
    entries: fc.array(
        fc.tuple(gameId, fc.array(fc.constantFrom('sn', 'nova', 'zz', 'Hades 2', ' '), { maxLength: 2 })),
        { maxLength: 3 },
    ),
    junk: fc.boolean(),
})
type Aliases = typeof aliases extends fc.Arbitrary<infer T> ? T : never

const PATHS = [
    'id',
    'name',
    'slug',
    'rating',
    'featured',
    'cover',
    'cover.image_id',
    'cover.game',
    'platforms',
    'platforms.name',
    'release_dates.date',
    'release_dates.platform',
    'release_dates.platform.name',
    'tags',
    'genre.name',
    'category.name',
    'categories.name',
    'image_id',
    'game.name',
    'date',
    'logo.image_id',
    'extra.cover',
    'extra.cover.image_id',
] as const
const NUMBERS = [0, 1, 2, 6, 10, 48, 60, 75, 90, 100, 1.5, -1] as const
const STRINGS = ['Nova', 'PC', 'emb1', 'c10', 'a', 'b', 'co-op', 'Shooter', 'Main', 'cl1', 'Embedded PC'] as const
const scalar = fc.oneof(fc.constantFrom(...NUMBERS), fc.constantFrom(...STRINGS), fc.boolean())
// The values each path holds in the generated datasets, so that most comparisons can match; any scalar can still be
// compared with any path.
const GAME_IDS = [1, 2, 3, 4, 5, 9, 115, 126459]
const COVER_IDS = [10, 11, 12, 13, 1001]
const PLATFORM_IDS = [6, 48, 130, 999]
const PLATFORM_NAMES = ['PC', 'PS4', 'Switch', 'Nova Box', 'Embedded PC', 'Embedded PS4', 'Loose']
const NAMED = ['PC', 'PS4', 'Shooter', 'Main', 'nova']
const IMAGE_IDS = ['emb1', 'emb2', 'emb3', 'emb4', 'c10', 'c11', 'co_x']
const HELD: Readonly<Record<(typeof PATHS)[number], readonly Scalar[]>> = {
    id: [...GAME_IDS, ...COVER_IDS, 6, 48, 100, 101],
    name: [...WORDS, ...NAMED, 'Switch', 'Nova Box'],
    slug: ['nova', 'super-nova', 'alpha', 'hades-ii', 'nova_zero'],
    rating: [60, 75, 90, 0, -1, 1.5],
    featured: [true, false],
    cover: COVER_IDS,
    'cover.image_id': IMAGE_IDS,
    'cover.game': GAME_IDS,
    platforms: PLATFORM_IDS,
    'platforms.name': PLATFORM_NAMES,
    'release_dates.date': [5, 9, 12],
    'release_dates.platform': PLATFORM_IDS,
    'release_dates.platform.name': PLATFORM_NAMES,
    tags: ['a', 'b', 'co-op'],
    'genre.name': NAMED,
    'category.name': NAMED,
    'categories.name': NAMED,
    image_id: [...IMAGE_IDS, 'cl1', 'cl2'],
    'game.name': WORDS,
    date: [5, 9, 12],
    'logo.image_id': ['cl1', 'cl2'],
    'extra.cover': COVER_IDS,
    'extra.cover.image_id': IMAGE_IDS,
}
const heldNumbers = (fieldPath: (typeof PATHS)[number]): readonly number[] => {
    const numbers = HELD[fieldPath].filter((value) => typeof value === 'number')
    return numbers.length > 0 ? numbers : NUMBERS
}
const valueAt = (fieldPath: (typeof PATHS)[number]) =>
    fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...HELD[fieldPath]) }, { weight: 1, arbitrary: scalar })
const listAt = (fieldPath: (typeof PATHS)[number], minLength: number) =>
    fc.oneof(
        { weight: 3, arbitrary: fc.array(fc.constantFrom(...HELD[fieldPath]), { minLength, maxLength: 3 }) },
        { weight: 1, arbitrary: scalarList(minLength) },
    )
// Text to match: the strings a path holds, in other cases, and pieces of them; never empty, which a wildcard refuses.
const FRAGMENTS = ['nova', 'NOVA', 'Nova', 'super', 'a', 'A', 'pc', 'PC', 'Embedded', 'emb', 'c1', 'co', 'op', 'II']
const textAt = (fieldPath: (typeof PATHS)[number]) => {
    const held = HELD[fieldPath].filter((value): value is string => typeof value === 'string' && value !== '')
    return fc.oneof(
        { weight: 2, arbitrary: fc.constantFrom(...(held.length > 0 ? held : FRAGMENTS)) },
        { weight: 2, arbitrary: fc.constantFrom(...FRAGMENTS) },
    )
}
const scalarList = (minLength: number) =>
    fc.oneof(
        fc.array(fc.constantFrom(...NUMBERS), { minLength, maxLength: 3 }),
        fc.array(fc.constantFrom(...STRINGS), { minLength, maxLength: 3 }),
        fc.array(fc.boolean(), { minLength, maxLength: 2 }),
    )

type Leaf =
    | { readonly kind: 'equal'; readonly op: 'eq' | 'ne'; readonly path: string; readonly value: Scalar }
    | {
          readonly kind: 'order'
          readonly op: 'gt' | 'gte' | 'lt' | 'lte'
          readonly path: string
          readonly value: number
      }
    | {
          readonly kind: 'list'
          readonly op:
              | 'inArray'
              | 'notInArray'
              | 'arrayContains'
              | 'arrayOverlaps'
              | 'arrayEquals'
              | 'arrayNotContains'
              | 'arrayNotOverlaps'
          readonly path: string
          readonly values: readonly Scalar[]
      }
    | {
          readonly kind: 'match'
          readonly op: 'ieq' | 'startsWith' | 'endsWith' | 'contains'
          readonly path: string
          readonly value: string
          // null: no options; ieq takes none.
          readonly caseSensitive: boolean | null
      }
    | { readonly kind: 'null'; readonly op: 'isNull' | 'isNotNull'; readonly path: string }
type Group = { readonly kind: 'group'; readonly op: 'and' | 'or'; readonly children: readonly Tree[] }
type Tree = Leaf | Group

// One choice per path, each path with the values it holds (fc.constant takes a path back, so constructed leaves shrink).
const leafAt = (fieldPath: (typeof PATHS)[number]): fc.Arbitrary<Leaf> =>
    fc.oneof(
        fc.record({
            kind: fc.constant('equal' as const),
            op: fc.constantFrom('eq' as const, 'ne' as const),
            path: fc.constant(fieldPath),
            value: valueAt(fieldPath),
        }),
        fc.record({
            kind: fc.constant('order' as const),
            op: fc.constantFrom('gt' as const, 'gte' as const, 'lt' as const, 'lte' as const),
            path: fc.constant(fieldPath),
            value: fc.oneof(fc.constantFrom(...heldNumbers(fieldPath)), fc.constantFrom(...NUMBERS)),
        }),
        fc.record({
            kind: fc.constant('list' as const),
            op: fc.constantFrom('inArray' as const, 'notInArray' as const),
            path: fc.constant(fieldPath),
            values: listAt(fieldPath, 0),
        }),
        fc.record({
            kind: fc.constant('list' as const),
            op: fc.constantFrom(
                'arrayContains' as const,
                'arrayOverlaps' as const,
                'arrayEquals' as const,
                'arrayNotContains' as const,
                'arrayNotOverlaps' as const,
            ),
            path: fc.constant(fieldPath),
            values: listAt(fieldPath, 1),
        }),
        fc.record({
            kind: fc.constant('match' as const),
            op: fc.constantFrom('ieq' as const, 'startsWith' as const, 'endsWith' as const, 'contains' as const),
            path: fc.constant(fieldPath),
            value: textAt(fieldPath),
            caseSensitive: fc.constantFrom(null, true, false),
        }),
        fc.record({
            kind: fc.constant('null' as const),
            op: fc.constantFrom('isNull' as const, 'isNotNull' as const),
            path: fc.constant(fieldPath),
        }),
    )
const leaf: fc.Arbitrary<Leaf> = fc.oneof(...PATHS.map(leafAt))
const path = fc.constantFrom(...PATHS)
const { tree } = fc.letrec<{ tree: Tree; group: Group }>((tie) => ({
    tree: fc.oneof({ maxDepth: 2, depthIdentifier: 'where' }, leaf, tie('group')),
    group: fc.record({
        kind: fc.constant('group' as const),
        op: fc.constantFrom('and' as const, 'or' as const),
        children: fc.array(tie('tree'), { minLength: 1, maxLength: 3, depthIdentifier: 'where' }),
    }),
}))

// Endpoints the client accepts; `categories` is only a table that a relation can name.
const ENDPOINTS = ['games', 'covers', 'platforms', 'release_dates', 'companies', 'genres', 'themes'] as const
type EmulatedEndpoint = (typeof ENDPOINTS)[number]
// Endpoints where search() is allowed (src/query.ts); a search on any other endpoint is left out of the query.
const SEARCHABLE: ReadonlySet<string> = new Set(['games', 'platforms', 'themes'])
const FIELDS = [
    'id',
    '*',
    'name',
    'slug',
    'rating',
    'featured',
    'cover',
    'cover.image_id',
    'cover.*',
    'platforms',
    'platforms.name',
    'platforms.*',
    'release_dates.date',
    'release_dates.platform.name',
    'tags',
    'genre.name',
    'category.*',
    'categories.name',
    'image_id',
    'game.name',
    'logo.*',
    'name.*',
    'date',
    'constructor',
    'extra',
    'extra.cover.*',
    'extra.cover.image_id',
] as const

// Paths exclude() takes: top-level fields, id among them, and fields inside relations and embedded records.
const EXCLUDED = [
    'id',
    'name',
    'rating',
    'cover',
    'cover.image_id',
    'cover.game',
    'platforms.name',
    'release_dates.platform',
    'release_dates.platform.name',
    'tags',
    'extra.cover',
    'game.name',
    'logo.image_id',
    'image_id',
    'date',
] as const
type Query = {
    readonly endpoint: EmulatedEndpoint
    readonly fields: readonly string[]
    readonly where: Tree | null
    readonly search: string | null
    readonly sort: { readonly path: string; readonly direction: 'asc' | 'desc' } | null
    readonly limit: number | null
    readonly offset: number | null
    // Paths removed from each row by exclude(); none when empty.
    readonly exclude: readonly string[]
}
type EmulatorHistory = {
    readonly mode: 'replace' | 'merge'
    readonly data: Dataset
    readonly aliases: Aliases
    readonly query: Query
}

const endpointChoice = fc.oneof(
    { weight: 3, arbitrary: fc.constant('games' as const) },
    { weight: 2, arbitrary: fc.constantFrom(...ENDPOINTS) },
)
const searchText = fc.constantFrom(
    'nova',
    'NOVA',
    ' nova ',
    'sn',
    'hades',
    'ii',
    '2',
    'zz',
    '  ',
    'a',
    'strike',
    'super nova',
    'pc',
    '-strike',
    // Aliases of built-in games, which only 'merge' mode adds.
    'val',
    'lol',
    'proto',
)
const sortChoice = fc.record({ path, direction: fc.constantFrom('asc' as const, 'desc' as const) })
const queryOf = (parts: {
    where: fc.Arbitrary<Tree | null>
    search: fc.Arbitrary<string | null>
    sort: fc.Arbitrary<Query['sort']>
}): fc.Arbitrary<Query> =>
    fc.record({
        endpoint: endpointChoice,
        fields: fc.array(fc.constantFrom(...FIELDS), { minLength: 1, maxLength: 4 }),
        where: parts.where,
        search: parts.search,
        sort: parts.sort,
        limit: fc.oneof(fc.constant(null), fc.integer({ min: 1, max: 6 }), fc.constant(500)),
        offset: fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 6 })),
        exclude: fc.oneof(
            // An empty list as an array arbitrary, so that a constructed query's own [] is one it can take back.
            { weight: 2, arbitrary: fc.uniqueArray(fc.constantFrom(...EXCLUDED), { maxLength: 0 }) },
            { weight: 1, arbitrary: fc.uniqueArray(fc.constantFrom(...EXCLUDED), { minLength: 1, maxLength: 3 }) },
        ),
    })
const historyOf = (query: fc.Arbitrary<Query>): fc.Arbitrary<EmulatorHistory> =>
    fc.record({ mode: fc.constantFrom('replace' as const, 'merge' as const), data: dataset, aliases, query })

const none = fc.constant(null)
const optional = <T>(arbitrary: fc.Arbitrary<T>) => fc.oneof(none, arbitrary)

// ---------------------------------------------------------------------------------------------------------------
// The dataset as the emulator receives it. Building the input is not a rule: both sides read the same records.

const JUNK: Record<Junk, unknown> = {
    null: null,
    string: 'not a record',
    'no id': { name: 'Nova' },
    'string id': { id: '7', name: 'Nova' },
}

// JSON.parse makes `__proto__` an own key holding an object, where an object literal would set the prototype.
const PROTO_GAME = '{"id": 8, "name": "Nova", "__proto__": {"rating": 90, "slug": "proto", "cover": 10}}'

function inputData(history: EmulatorHistory): Record<string, unknown> {
    const { junk, themesNotAList, protoKey, ...tables } = history.data
    return {
        ...tables,
        games: [...tables.games, ...junk.map((kind) => JUNK[kind]), ...(protoKey ? [JSON.parse(PROTO_GAME)] : [])],
        ...(themesNotAList ? { themes: 'not a list' } : {}),
    }
}
function inputAliases(history: EmulatorHistory): Record<string, unknown> {
    return {
        ...Object.fromEntries(history.aliases.entries),
        ...(history.aliases.junk ? { x: ['nova'], '1.5': ['nova'], 3: 'nova', 4: [7, 'four'] } : {}),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The model: a full scan with the documented rules.

type Tables = ReadonlyMap<string, ReadonlyMap<number, Row>>
const isRecord = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)
// A record's field is its own property: an inherited name such as `constructor` is no field.
const own = (row: Row, field: string): unknown => (Object.hasOwn(row, field) ? row[field] : undefined)

function tablesFrom(sources: readonly Readonly<Record<string, unknown>>[]): Tables {
    const tables = new Map<string, Map<number, Row>>()
    for (const source of sources) {
        for (const [name, records] of Object.entries(source)) {
            if (!Array.isArray(records)) continue
            const byId = tables.get(name) ?? new Map<number, Row>()
            tables.set(name, byId)
            // A Map keeps the first position of an id and the last record given for it.
            for (const record of records)
                if (isRecord(record) && typeof own(record, 'id') === 'number')
                    byId.set(own(record, 'id') as number, record)
        }
    }
    return tables
}
const loadTables = (history: EmulatorHistory): Tables =>
    tablesFrom(history.mode === 'merge' ? [defaultEmulatorDataset, inputData(history)] : [inputData(history)])

function loadAliases(history: EmulatorHistory): ReadonlyMap<number, readonly string[]> {
    const byId = new Map<number, string[]>()
    const load = (source: Readonly<Record<string, unknown>>): void => {
        for (const [key, list] of Object.entries(source)) {
            const id = Number(key)
            if (!Number.isSafeInteger(id) || !Array.isArray(list)) continue
            const known = byId.get(id) ?? []
            byId.set(id, [
                ...known,
                ...list.filter((alias): alias is string => typeof alias === 'string' && !known.includes(alias)),
            ])
        }
    }
    if (history.mode === 'merge') load(defaultEmulatorAliases)
    load(inputAliases(history))
    return byId
}

// The relations the IGDB schema declares: src/schema.ts, generated from the official igdbapi.proto, types each
// relation `field?: number | Entity` or `field?: number[] | Entity[]`, and its EndpointMap names each entity's table.
type Reference = { readonly endpoint: string; readonly field: string; readonly target: string }
function schemaReferences(source: string): readonly Reference[] {
    const bodies = new Map(
        [...source.matchAll(/export interface (\w+)(?: extends \w+)? \{\n([\s\S]*?)\n\}/gu)].map((match) => [
            match[1]!,
            match[2]!,
        ]),
    )
    const endpoints = [...(bodies.get('EndpointMap') ?? '').matchAll(/^\s+(\w+): (\w+)$/gmu)].map(
        (match) => [match[1]!, match[2]!] as const,
    )
    const endpointOf = new Map(endpoints.map(([endpoint, entity]) => [entity, endpoint]))
    return endpoints.flatMap(([endpoint, entity]) =>
        [...(bodies.get(entity) ?? '').matchAll(/^\s+(\w+)\?: number(?:\[\])? \| (\w+)(?:\[\])?$/gmu)].flatMap(
            (match) => {
                const target = endpointOf.get(match[2]!)
                return target === undefined ? [] : [{ endpoint, field: match[1]!, target }]
            },
        ),
    )
}
const REFERENCES = schemaReferences(readFileSync(new URL('../../src/schema.ts', import.meta.url), 'utf8'))
// The schema declares 155 relations; reading fewer means its format changed and this model must follow it.
if (REFERENCES.length < 150) throw new Error(`read only ${REFERENCES.length} relations from src/schema.ts`)
const DECLARED = new Map(REFERENCES.map((reference) => [`${reference.endpoint}.${reference.field}`, reference.target]))
const ENDPOINT_NAMES = [...new Set(REFERENCES.flatMap((reference) => [reference.endpoint, reference.target]))]

// A field the schema declares on the record's endpoint names its table, present or not; any other field names the
// first present table among the field name itself, its plural with `s` or `es`, and `y` turned into `ies`.
const inferredTables = (field: string): string[] => [
    field,
    `${field}s`,
    `${field}es`,
    ...(field.endsWith('y') ? [`${field.slice(0, -1)}ies`] : []),
]
function relationTable(endpoint: string | undefined, field: string, tables: Tables): string | undefined {
    if (endpoint === undefined) return undefined
    return DECLARED.get(`${endpoint}.${field}`) ?? inferredTables(field).find((name) => tables.has(name))
}

type Located = { readonly row: Row; readonly endpoint: string | undefined }
// The records one value leads to: an embedded object as it is, a number through the table, anything else nowhere.
function resolve(value: unknown, target: string | undefined, tables: Tables): Located[] {
    if (isRecord(value)) return [{ row: value, endpoint: target }]
    const found = typeof value === 'number' && target !== undefined ? tables.get(target)?.get(value) : undefined
    return found ? [{ row: found, endpoint: target }] : []
}

// The values a path reaches from a record: every name but the last follows relations, the last reads the field.
function reach(start: Located, fields: string, tables: Tables): unknown[] {
    const names = fields.split('.')
    let current: Located[] = [start]
    for (const name of names.slice(0, -1)) {
        current = current.flatMap((located) => {
            const value = own(located.row, name)
            const target = relationTable(located.endpoint, name, tables)
            return (Array.isArray(value) ? value : [value]).flatMap((item: unknown) => resolve(item, target, tables))
        })
    }
    const last = names.at(-1)!
    return current.map((located) => own(located.row, last)).filter((value) => value !== undefined)
}
const leavesOf = (start: Located, fields: string, tables: Tables): unknown[] =>
    reach(start, fields, tables).flatMap((value) => (Array.isArray(value) ? (value as unknown[]) : [value]))

const isScalar = (value: unknown): value is Scalar =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
// Compared with a number, an embedded record counts as its id.
const asId = (value: unknown, numeric: boolean): unknown =>
    numeric && isRecord(value) && typeof own(value, 'id') === 'number' ? own(value, 'id') : value
const COMPARE: Record<'gt' | 'gte' | 'lt' | 'lte', (left: number, right: number) => boolean> = {
    gt: (left, right) => left > right,
    gte: (left, right) => left >= right,
    lt: (left, right) => left < right,
    lte: (left, right) => left <= right,
}

function accepts(node: Tree, start: Located, tables: Tables): boolean {
    if (node.kind === 'group') {
        return node.op === 'and'
            ? node.children.every((child) => accepts(child, start, tables))
            : node.children.some((child) => accepts(child, start, tables))
    }
    if (node.kind === 'null') {
        const values = reach(start, node.path, tables)
        return node.op === 'isNull' ? values.every((value) => value === null) : values.some((value) => value !== null)
    }
    const leaves = leavesOf(start, node.path, tables)
    if (node.kind === 'equal') {
        const equal = (value: unknown): boolean => asId(value, typeof node.value === 'number') === node.value
        return node.op === 'eq'
            ? leaves.some(equal)
            : leaves.length > 0 && leaves.every((value) => value !== null && !equal(value))
    }
    if (node.kind === 'order') {
        const compare = COMPARE[node.op]
        return leaves.some((value) => {
            const number = asId(value, true)
            return typeof number === 'number' && compare(number, node.value)
        })
    }
    if (node.kind === 'match') {
        // ieq never minds case; the wildcard matchers mind it unless caseSensitive is false.
        const fold = (text: string): string =>
            node.op === 'ieq' || node.caseSensitive === false ? text.toLowerCase() : text
        const needle = fold(node.value)
        const MATCHES = {
            ieq: (text: string) => text === needle,
            startsWith: (text: string) => text.startsWith(needle),
            endsWith: (text: string) => text.endsWith(needle),
            contains: (text: string) => text.includes(needle),
        }
        return leaves.some((value) => typeof value === 'string' && MATCHES[node.op](fold(value)))
    }
    const numeric = node.values.some((value) => typeof value === 'number')
    const listed = (value: unknown): boolean => {
        const item = asId(value, numeric)
        return isScalar(item) && node.values.includes(item)
    }
    const containsAll = (): boolean =>
        node.values.every((wanted) => leaves.some((value) => asId(value, numeric) === wanted))
    // The negated array operators need the field to hold something: an empty list does, a missing or null field not.
    const present = (): boolean => reach(start, node.path, tables).some((value) => value !== null)
    switch (node.op) {
        // An empty inArray matches nothing and an empty notInArray everything (JSDoc of inArray/notInArray).
        case 'inArray':
        case 'arrayOverlaps':
            return leaves.some(listed)
        case 'notInArray':
            return (
                node.values.length === 0 ||
                (leaves.length > 0 && leaves.every((value) => value !== null && !listed(value)))
            )
        case 'arrayContains':
            return containsAll()
        case 'arrayNotContains':
            return present() && !containsAll()
        case 'arrayNotOverlaps':
            return present() && !leaves.some(listed)
        default: {
            // arrayEquals: the values, as a set, are exactly the listed ones.
            const items = leaves.map((value) => asId(value, numeric))
            return (
                items.length > 0 &&
                items.every((item) => isScalar(item) && node.values.includes(item)) &&
                new Set(items).size === new Set(node.values).size
            )
        }
    }
}

// Search: the trimmed, lower-cased text against each name; 0 exact, 1 prefix, 2 word start, 3 substring.
const WORD_SEPARATORS = new Set([' ', '\t', '\n', '\r', '-', '_', ':', '/', '.', ','])
function score(candidate: string, needle: string): number | undefined {
    const text = candidate.trim().toLowerCase()
    if (text === '' || !text.includes(needle)) return undefined
    if (text === needle) return 0
    if (text.startsWith(needle)) return 1
    for (let at = 1; at + needle.length <= text.length; at += 1) {
        if (text.startsWith(needle, at) && (WORD_SEPARATORS.has(text[at - 1]!) || /\s/u.test(text[at - 1]!))) return 2
    }
    return 3
}
function searchScore(
    row: Row,
    needle: string,
    aliasesById: ReadonlyMap<number, readonly string[]>,
): number | undefined {
    const names = [
        own(row, 'name'),
        own(row, 'slug'),
        own(row, 'alternative_name'),
        ...(aliasesById.get(own(row, 'id') as number) ?? []),
    ]
    const scores = names
        .flatMap((name) => (typeof name === 'string' ? [score(name, needle)] : []))
        .filter((value) => value !== undefined)
    return scores.length === 0 ? undefined : Math.min(...scores)
}

// Sort: a record's key is its value at the path; a list of numbers sorts by its least value ascending and its
// greatest descending; otherwise the first scalar counts. Non-finite numbers and non-scalars are no key.
function sortKey(start: Located, order: NonNullable<Query['sort']>, tables: Tables): Scalar | undefined {
    const keys = leavesOf(start, order.path, tables).filter(
        (value): value is Scalar =>
            typeof value === 'string' ||
            typeof value === 'boolean' ||
            (typeof value === 'number' && Number.isFinite(value)),
    )
    if (keys.length === 0) return undefined
    if (keys.every((key) => typeof key === 'number')) {
        return keys.reduce((best, value) =>
            order.direction === 'asc' ? (value < best ? value : best) : value > best ? value : best,
        )
    }
    return keys[0]
}
function compareKeys(left: Scalar, right: Scalar): number {
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'boolean' && typeof right === 'boolean') return Number(left) - Number(right)
    const [a, b] = [String(left), String(right)]
    return a === b ? 0 : a < b ? -1 : 1
}

// A search and a sort together are refused: IGDB ranks a search itself (src/emulator.ts, IGDB parity).
const searches = (query: Query): boolean => query.search !== null && SEARCHABLE.has(query.endpoint)
const refusesSort = (query: Query): boolean => searches(query) && query.sort !== null
// Aliases name games only.
const aliasesFor = (history: EmulatorHistory): ReadonlyMap<number, readonly string[]> =>
    history.query.endpoint === 'games' ? loadAliases(history) : new Map()

function orderedRows(history: EmulatorHistory, tables: Tables, sorted = true): Row[] {
    const { query } = history
    const table = [...(tables.get(query.endpoint)?.values() ?? [])]
    const located = (row: Row): Located => ({ row, endpoint: query.endpoint })
    let rows = query.where === null ? table : table.filter((row) => accepts(query.where!, located(row), tables))
    if (searches(query)) {
        const needle = query.search!.trim().toLowerCase()
        const aliasesById = aliasesFor(history)
        const scored = needle === '' ? [] : rows.map((row) => ({ row, score: searchScore(row, needle, aliasesById) }))
        const ranked = scored.filter((entry): entry is { row: Row; score: number } => entry.score !== undefined)
        ranked.sort((a, b) => a.score - b.score || (own(a.row, 'id') as number) - (own(b.row, 'id') as number))
        rows = ranked.map((entry) => entry.row)
    }
    if (sorted && query.sort !== null) {
        const order = query.sort
        const sign = order.direction === 'asc' ? 1 : -1
        const keyed = rows.map((row, index) => ({ row, index, key: sortKey(located(row), order, tables) }))
        keyed.sort((a, b) => {
            if (a.key === undefined || b.key === undefined) {
                return Number(a.key === undefined) - Number(b.key === undefined) || a.index - b.index
            }
            return sign * compareKeys(a.key, b.key) || a.index - b.index
        })
        rows = keyed.map((entry) => entry.row)
    }
    return rows
}

// Projection: `id`, then the requested fields; a relation stays an id (or a list of ids) unless a deeper path or
// `.*` expands it, and a wildcard lists every own field the same way.
type Projection = { wildcard: boolean; readonly children: Map<string, Projection> }
function projectionOf(fields: readonly string[]): Projection {
    const root: Projection = { wildcard: false, children: new Map() }
    for (const fieldPath of fields) {
        let node = root
        for (const name of fieldPath.split('.')) {
            if (name === '*') {
                node.wildcard = true
                break
            }
            const child = node.children.get(name) ?? { wildcard: false, children: new Map() }
            node.children.set(name, child)
            node = child
        }
    }
    return root
}
const expands = (node: Projection): boolean => node.wildcard || node.children.size > 0
const isNullish = (value: unknown): boolean => value === undefined || value === null
const copyData = (value: unknown): unknown =>
    Array.isArray(value)
        ? value.map(copyData)
        : isRecord(value)
          ? Object.fromEntries(
                Object.entries(value)
                    .filter(([, item]) => item !== undefined)
                    .map(([key, item]) => [key, copyData(item)]),
            )
          : value
const idOrCopy = (item: unknown): unknown =>
    isRecord(item) && typeof own(item, 'id') === 'number' ? own(item, 'id') : copyData(item)
const collapse = (value: unknown): unknown => (Array.isArray(value) ? value.map(idOrCopy) : idOrCopy(value))
function project(row: Row, node: Projection, endpoint: string | undefined, tables: Tables): Row {
    const out: Record<string, unknown> = {}
    if (typeof own(row, 'id') === 'number') out.id = own(row, 'id')
    if (node.wildcard) {
        for (const [field, value] of Object.entries(row)) {
            // A JSON `__proto__` key names no field.
            if (field === '__proto__') continue
            const child = node.children.get(field)
            if (!isNullish(value) && !(child && expands(child))) out[field] = collapse(value)
        }
    }
    for (const [field, child] of node.children) {
        const value = own(row, field)
        // A null field is left out, like a missing one.
        if (isNullish(value)) continue
        if (!expands(child)) {
            out[field] = collapse(value)
            continue
        }
        const target = relationTable(endpoint, field, tables)
        const expand = (item: unknown): Row[] =>
            resolve(item, target, tables).map((located) => project(located.row, child, target, tables))
        if (Array.isArray(value)) out[field] = value.flatMap(expand)
        else {
            const [expanded] = expand(value)
            if (expanded) out[field] = expanded
        }
    }
    return out
}

// exclude(): each excluded path is removed from the row, inside every expanded record (and every one in a list) on
// the way; a path through a collapsed id or a plain value removes nothing.
function excluded(row: Row, paths: readonly (readonly string[])[]): Row {
    const out: Record<string, unknown> = {}
    for (const [field, value] of Object.entries(row)) {
        if (paths.some((names) => names.length === 1 && names[0] === field)) continue
        const deeper = paths.filter((names) => names.length > 1 && names[0] === field).map((names) => names.slice(1))
        out[field] =
            deeper.length === 0
                ? value
                : Array.isArray(value)
                  ? value.map((item: unknown) => (isRecord(item) ? excluded(item, deeper) : item))
                  : isRecord(value)
                    ? excluded(value, deeper)
                    : value
    }
    return out
}

function emulatorModel(history: EmulatorHistory): readonly Entry[] {
    const tables = loadTables(history)
    const { query } = history
    const table = [...(tables.get(query.endpoint)?.values() ?? [])]
    const wildcard = projectionOf(['*'])
    const counted: Entry = ['count', orderedRows(history, tables, false).length]
    const tableEntry: Entry = [
        'table',
        table.slice(0, 500).map((row) => project(row, wildcard, query.endpoint, tables)),
    ]
    if (refusesSort(query)) {
        const refused = { threw: 'TypeError' }
        return [tableEntry, ['order', refused], ['page ids', refused], ['page rows', refused], counted]
    }
    const ordered = orderedRows(history, tables)
    const offset = query.offset ?? 0
    const page = ordered.slice(offset, offset + (query.limit ?? 10))
    const projection = projectionOf(query.fields)
    const removed = query.exclude.map((excludedPath) => excludedPath.split('.'))
    const rows = page.map((row) => excluded(project(row, projection, query.endpoint, tables), removed))
    return [
        tableEntry,
        ['order', ordered.slice(0, 500).map((row) => own(row, 'id'))],
        // The ids the page answers with: none when exclude() removed them.
        ['page ids', rows.map((row) => own(row, 'id'))],
        ['page rows', rows],
        counted,
    ]
}

// ---------------------------------------------------------------------------------------------------------------
// The driver: the real client over the real emulator.

type LooseFields = { readonly [name: string]: LooseFields }
type Helper = (...args: readonly unknown[]) => unknown
const HELPERS = helpers as unknown as Record<string, Helper>
const fieldAt = (fields: unknown, dotted: string): unknown =>
    dotted.split('.').reduce<unknown>((ref, name) => (ref as LooseFields)[name], fields)
function condition(node: Tree, fields: unknown): unknown {
    if (node.kind === 'group') return HELPERS[node.op]!(...node.children.map((child) => condition(child, fields)))
    const ref = fieldAt(fields, node.path)
    if (node.kind === 'null') return HELPERS[node.op]!(ref)
    if (node.kind === 'match') {
        const options = node.op === 'ieq' || node.caseSensitive === null ? [] : [{ caseSensitive: node.caseSensitive }]
        return HELPERS[node.op]!(ref, node.value, ...options)
    }
    return HELPERS[node.op]!(ref, node.kind === 'list' ? [...node.values] : node.value)
}

type LooseQuery = { [method: string]: (...args: readonly unknown[]) => LooseQuery } & PromiseLike<unknown[]>
// Rows as observation data: a function, which no JSON answer holds, is recorded by its name.
const asData = (value: unknown): unknown =>
    typeof value === 'function'
        ? { notData: `function ${value.name}` }
        : Array.isArray(value)
          ? value.map(asData)
          : isRecord(value)
            ? Object.fromEntries(Object.entries(value).map(([field, item]) => [field, asData(item)]))
            : value
type Observe = (checkpoint: string, value: unknown) => void
// An answer, or the class of what was thrown in its place: a throw is an observation the laws reject.
async function answer(observe: Observe, checkpoints: readonly string[], run: () => Promise<readonly unknown[]>) {
    try {
        const values = await run()
        for (const [index, checkpoint] of checkpoints.entries()) observe(checkpoint, values[index])
    } catch (error) {
        for (const checkpoint of checkpoints) observe(checkpoint, { threw: errorClass(error) })
    }
}
// One client per history, made on first use so that a throw while making it is observed like any other.
const clientOver = (options: Parameters<typeof createIgdbEmulator>[0]) => {
    let client: ReturnType<typeof createIgdbClient> | undefined
    return (endpoint: string): LooseQuery => {
        client ??= createIgdbClient({ emulator: createIgdbEmulator(options) })
        return client.query(endpoint as never) as unknown as LooseQuery
    }
}

function runWith(stages: ReadonlySet<'table' | 'order' | 'page' | 'count'>) {
    return async function runFocusedQuery(history: EmulatorHistory, observe: Observe): Promise<void> {
        const { query } = history
        const over = clientOver({
            mode: history.mode,
            data: inputData(history),
            aliases: inputAliases(history) as never,
        })
        const start = () => over(query.endpoint)
        const shaped = (base: LooseQuery, sorted = true): LooseQuery => {
            let shapedQuery = base
            if (query.where !== null) {
                const where = query.where
                shapedQuery = shapedQuery.where!((fields: unknown) => condition(where, fields))
            }
            if (query.search !== null && SEARCHABLE.has(query.endpoint)) shapedQuery = shapedQuery.search!(query.search)
            if (sorted && query.sort !== null) {
                const order = query.sort
                shapedQuery = shapedQuery.orderBy!((fields: unknown) =>
                    HELPERS[order.direction]!(fieldAt(fields, order.path)),
                )
            }
            return shapedQuery
        }
        if (stages.has('table')) {
            await answer(observe, ['table'], async () => [asData(await start().fields!('*').limit!(500))])
        }
        if (stages.has('order')) {
            await answer(observe, ['order'], async () => [
                ((await shaped(start().fields!('id')).limit!(500)) as Row[]).map((row) => row.id),
            ])
        }
        if (stages.has('page')) {
            await answer(observe, ['page ids', 'page rows'], async () => {
                let page = shaped(start().fields!(...query.fields))
                if (query.limit !== null) page = page.limit!(query.limit)
                if (query.offset !== null) page = page.offset!(query.offset)
                if (query.exclude.length > 0) page = page.exclude!(...query.exclude)
                const rows = (await page) as Row[]
                return [rows.map((row) => row.id), asData(rows)]
            })
        }
        if (stages.has('count')) {
            await answer(observe, ['count'], async () => [
                await (shaped(start(), false) as unknown as { count(): Promise<number> }).count(),
            ])
        }
    }
}
const runTable = runWith(new Set(['table']))
const runOrder = runWith(new Set(['order']))
const runPage = runWith(new Set(['page']))
const runCount = runWith(new Set(['count']))

const keep =
    (law: string, checkpoints: readonly string[]) =>
    (_plan: EmulatorHistory, observations: ReadonlyArray<Observation>, expected: readonly Entry[]) =>
        compareTrace(
            law,
            observations.filter((entry) => checkpoints.includes(entry.checkpoint)),
            expected.filter(([checkpoint]) => checkpoints.includes(checkpoint)),
        )

// ---------------------------------------------------------------------------------------------------------------
// A fixed dataset for the constructed histories: every value is one the grammar generates.

const FIXTURE: Dataset = {
    games: [
        {
            id: 1,
            slug: 'alpha',
            name: 'Alpha',
            rating: 90,
            featured: true,
            cover: 10,
            platforms: [6, 48],
            release_dates: [100, 102],
            tags: ['b', 'a'],
        },
        { id: 2, slug: 'nova', name: 'Nova', rating: 75, platforms: [6], release_dates: [101], genre: 1 },
        {
            id: 3,
            slug: 'super-nova',
            name: 'Super Nova',
            rating: 60,
            featured: false,
            cover: { id: 11, image_id: 'emb1' },
            platforms: [999, { id: 48, name: 'Embedded PS4' }],
            category: 2,
        },
        { id: 4, name: 'Chronova', rating: Number.POSITIVE_INFINITY, cover: 13 },
    ],
    covers: [
        { id: 10, image_id: 'c10', game: 1 },
        { id: 11, image_id: 'c11', game: 3 },
    ],
    platforms: [
        { id: 6, name: 'PC', abbreviation: 'PC' },
        { id: 48, name: 'PS4' },
    ],
    release_dates: [
        { id: 100, date: 5, platform: 6 },
        { id: 101, date: 9, platform: 48 },
        { id: 102, date: 12 },
        { id: 103, date: 9 },
    ],
    genres: [{ id: 1, name: 'Shooter' }],
    genries: [],
    categories: [{ id: 2, name: 'Main' }],
    companies: [{ id: 1, name: 'Alpha', logo: 1 }],
    company_logos: [{ id: 1, image_id: 'cl1' }],
    junk: [],
    themesNotAList: false,
    protoKey: false,
}
const FIXTURE_ALIASES: Aliases = { entries: [[3, ['sn']]], junk: false }
const BARE: Query = {
    endpoint: 'games',
    fields: ['id'],
    where: null,
    search: null,
    sort: null,
    limit: null,
    offset: null,
    exclude: [],
}
const onFixture = (base: EmulatorHistory, query: Partial<Query>, data: Partial<Dataset> = {}): EmulatorHistory => ({
    ...base,
    mode: 'replace',
    data: { ...FIXTURE, ...data },
    aliases: FIXTURE_ALIASES,
    query: { ...BARE, ...query },
})
const constructions = <S extends string, H = EmulatorHistory>(entries: readonly { name: S; build: (base: H) => H }[]) =>
    entries.map((entry) => ({ ...entry, enters: [entry.name] }))
const rowsOf = (value: unknown): Row[] => value as Row[]
const usesPath = (node: Tree | null, test: (fieldPath: string) => boolean): boolean =>
    node !== null && ('children' in node ? node.children.some((child) => usesPath(child, test)) : test(node.path))
const leavesIn = (node: Tree | null): Leaf[] =>
    node === null ? [] : 'children' in node ? node.children.flatMap(leavesIn) : [node]

// ---------------------------------------------------------------------------------------------------------------
// The tables.

const DATASET_STATES = [
    'merge mode',
    'duplicate id',
    'record without a numeric id',
    'table that is not a list',
    'missing table',
] as const
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'emulator/dataset',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            "For every dataset and mode, query(endpoint).fields('*') lists the endpoint's table: in 'replace' mode the given records, in 'merge' mode the built-in fixtures followed by the given records, each id once at the position where it first appeared, holding the last record given for it, with entries that are not records with a numeric id ignored and a table that is not a list treated as absent; each row is { id, ...every own field }, with relations collapsed to ids.",
        authority:
            'tests/emulator.test.ts "preserves first-seen ID order on duplicate overrides", "supports merge and replace modes without leaking external mutations", "projects fields with implicit id, wildcards..."; JSDoc of IgdbEmulatorOptions.mode ("merges/overrides records by `id`"; "uses only `data`").',
        limits: 'Ignoring entries without a numeric id and tables that are not lists is the current design; no document decides it.',
    },
    histories: {
        arbitrary: historyOf(queryOf({ where: none, search: none, sort: none })),
        runs: 60,
        fixedSeeds: SEEDS,
        states: DATASET_STATES,
        constructed: constructions<(typeof DATASET_STATES)[number]>([
            {
                name: 'merge mode',
                build: (base) => ({
                    ...onFixture(base, {}, { games: [{ id: 126459, name: 'Nova', rating: 0 }, ...FIXTURE.games] }),
                    mode: 'merge',
                }),
            },
            {
                name: 'duplicate id',
                build: (base) =>
                    onFixture(
                        base,
                        {},
                        { games: [...FIXTURE.games, { id: 2, slug: 'nova_zero', name: 'Nova', rating: 0 }] },
                    ),
            },
            {
                name: 'record without a numeric id',
                build: (base) => onFixture(base, {}, { junk: ['null', 'string', 'no id', 'string id'] }),
            },
            {
                name: 'table that is not a list',
                build: (base) => onFixture(base, { endpoint: 'themes' }, { themesNotAList: true }),
            },
            { name: 'missing table', build: (base) => onFixture(base, { endpoint: 'themes' }) },
        ]),
    },
    reached: (plan) => {
        const ids = plan.data.games.map((game) => game.id)
        return [
            ...(plan.mode === 'merge' ? ['merge mode'] : []),
            ...(new Set(ids).size < ids.length || (plan.mode === 'merge' && ids.some((id) => id > 100))
                ? ['duplicate id']
                : []),
            ...(plan.data.junk.length > 0 && plan.query.endpoint === 'games' ? ['record without a numeric id'] : []),
            ...(plan.data.themesNotAList && plan.query.endpoint === 'themes' ? ['table that is not a list'] : []),
            ...(plan.query.endpoint === 'themes' && !plan.data.themesNotAList ? ['missing table'] : []),
        ]
    },
    model: emulatorModel,
    driver: runTable,
    check: keep('emulator/dataset', ['table']),
    calibrations: [
        {
            name: 'duplicate moved to its last position',
            law: 'emulator/dataset',
            history: { constructed: 'duplicate id' },
            corrupt: (trace) =>
                replaceAt(trace, 'table', (value) => [
                    ...rowsOf(value).filter((row) => row.id !== 2),
                    ...rowsOf(value).filter((row) => row.id === 2),
                ]),
        },
        {
            name: 'string id accepted',
            law: 'emulator/dataset',
            history: { constructed: 'record without a numeric id' },
            corrupt: (trace) => replaceAt(trace, 'table', (value) => [...rowsOf(value), { id: '7', name: 'Nova' }]),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Filters.

const FILTER_STATES = [
    'relation through an id',
    'embedded relation',
    'missing field',
    'empty list',
    'inferred table',
    'relation fixed by the endpoint',
    'embedded record listed by id',
    'embedded record excluded by id',
    'embedded records contained by id',
    'every member accepts',
    'ordering boundary',
    'string match',
    'case-insensitive match',
    'array set equality',
    'negated array over an empty list',
    'negated array over a missing field',
    'JSON __proto__ key',
] as const
const NEGATED_ARRAY_OPS: ReadonlySet<string> = new Set(['arrayNotContains', 'arrayNotOverlaps'])
// A leaf that compares a relation holding embedded records with numbers, in a dataset that holds such a record.
const comparesEmbeddedIds = (plan: EmulatorHistory, ops: readonly string[]): boolean =>
    leavesIn(plan.query.where).some(
        (node) =>
            ops.includes(node.op) &&
            (node.path === 'cover' || node.path === 'platforms') &&
            ('values' in node ? node.values : 'value' in node ? [node.value] : []).some(
                (value) => typeof value === 'number',
            ),
    ) && plan.data.games.some((game) => isRecord(game.cover) || game.platforms?.some(isRecord))
const groupsIn = (node: Tree | null): Group[] =>
    node === null || !('children' in node) ? [] : [node, ...node.children.flatMap(groupsIn)]
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'emulator/filter',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            "For every dataset and condition, query(endpoint).where(condition) returns, in table order, exactly the records the condition accepts, where a path's values are what it reaches through the record's own fields and its relations (an embedded object as it is, a number as the id of a record in the related table, a list as its items): eq/inArray/arrayOverlaps accept when some value is listed (a record compared with a number counts as its id), arrayContains when every listed value is among the values, arrayEquals when the values, as a set, are exactly the listed ones, arrayNotContains when the field holds something (an empty list does, a missing or null field not) and some listed value is not among its values, arrayNotOverlaps when the field holds something and none of its values is listed, ieq/startsWith/endsWith/contains when some string value equals, starts with, ends with or contains the text (ieq, and the others with caseSensitive: false, after lower-casing both), gt/gte/lt/lte when some numeric value compares, ne and notInArray when there is at least one value and none is null or listed, isNull when every value reached is null (or there is none), isNotNull when some value is not null, an empty inArray never and an empty notInArray always, and and/or combine. A record parsed from JSON with a `__proto__` key holds no field through it.",
        authority:
            'tests/emulator.test.ts "evaluates all 14 predicates, empty list boundaries, and dotted relation filters", "evaluates string match helpers and array set/negation operators", "distinguishes empty arrays from missing/null fields for negated array operators"; JSDoc of inArray/notInArray/arrayContains/arrayOverlaps/arrayEquals/arrayNotContains/arrayNotOverlaps and the string matchers in src/expressions.ts; src/schema.ts for which table each relation names; maintainer decisions C5 and C6 (2026-12-08: a JSON __proto__ key and inherited names are no fields).',
        limits: 'What a missing field satisfies (rejected by ne and notInArray, accepted by isNull), that an empty list is not null, and the inference of a table from a field name are the current design: open questions.',
    },
    histories: {
        arbitrary: historyOf(queryOf({ where: tree, search: none, sort: none })),
        runs: 100,
        fixedSeeds: SEEDS,
        states: FILTER_STATES,
        constructed: [
            ...constructions<(typeof FILTER_STATES)[number]>([
                {
                    name: 'relation through an id',
                    build: (base) =>
                        onFixture(base, { where: { kind: 'equal', op: 'eq', path: 'cover.image_id', value: 'c10' } }),
                },
                {
                    name: 'embedded relation',
                    build: (base) =>
                        onFixture(base, {
                            where: { kind: 'equal', op: 'eq', path: 'platforms.name', value: 'Embedded PC' },
                        }),
                },
                {
                    name: 'missing field',
                    build: (base) => onFixture(base, { where: { kind: 'equal', op: 'ne', path: 'slug', value: 'b' } }),
                },
                {
                    name: 'empty list',
                    build: (base) =>
                        onFixture(base, {
                            where: {
                                kind: 'group',
                                op: 'or',
                                children: [
                                    { kind: 'list', op: 'inArray', path: 'id', values: [] },
                                    { kind: 'list', op: 'notInArray', path: 'tags', values: [] },
                                ],
                            },
                        }),
                },
                {
                    name: 'inferred table',
                    build: (base) =>
                        onFixture(base, {
                            where: {
                                kind: 'group',
                                op: 'or',
                                children: [
                                    { kind: 'equal', op: 'eq', path: 'genre.name', value: 'Shooter' },
                                    { kind: 'equal', op: 'eq', path: 'category.name', value: 'Main' },
                                ],
                            },
                        }),
                },
                {
                    name: 'relation fixed by the endpoint',
                    build: (base) =>
                        onFixture(base, {
                            endpoint: 'companies',
                            where: { kind: 'equal', op: 'eq', path: 'logo.image_id', value: 'cl1' },
                        }),
                },
                {
                    name: 'embedded record listed by id',
                    build: (base) =>
                        onFixture(base, { where: { kind: 'list', op: 'inArray', path: 'cover', values: [11] } }),
                },
                {
                    name: 'embedded record excluded by id',
                    build: (base) => onFixture(base, { where: { kind: 'equal', op: 'ne', path: 'cover', value: 11 } }),
                },
                {
                    name: 'embedded records contained by id',
                    build: (base) =>
                        onFixture(base, {
                            where: { kind: 'list', op: 'arrayContains', path: 'platforms', values: [48] },
                        }),
                },
                {
                    // Game 3 is rated exactly 60.
                    name: 'ordering boundary',
                    build: (base) =>
                        onFixture(base, { where: { kind: 'order', op: 'lte', path: 'rating', value: 60 } }),
                },
                {
                    name: 'every member accepts',
                    build: (base) =>
                        onFixture(base, {
                            where: {
                                kind: 'group',
                                op: 'and',
                                children: [
                                    { kind: 'null', op: 'isNotNull', path: 'name' },
                                    { kind: 'order', op: 'gte', path: 'rating', value: 60 },
                                ],
                            },
                        }),
                },
                {
                    // Case-sensitive: only Chronova holds 'nova'; Nova and Super Nova hold 'Nova'.
                    name: 'string match',
                    build: (base) =>
                        onFixture(base, {
                            where: { kind: 'match', op: 'contains', path: 'name', value: 'nova', caseSensitive: true },
                        }),
                },
                {
                    name: 'case-insensitive match',
                    build: (base) =>
                        onFixture(base, {
                            where: {
                                kind: 'group',
                                op: 'or',
                                children: [
                                    {
                                        kind: 'match',
                                        op: 'startsWith',
                                        path: 'name',
                                        value: 'NOVA',
                                        caseSensitive: false,
                                    },
                                    {
                                        kind: 'match',
                                        op: 'ieq',
                                        path: 'platforms.name',
                                        value: 'pc',
                                        caseSensitive: null,
                                    },
                                ],
                            },
                        }),
                },
                {
                    name: 'array set equality',
                    build: (base) =>
                        onFixture(base, {
                            where: { kind: 'list', op: 'arrayEquals', path: 'platforms', values: [48, 6] },
                        }),
                },
                {
                    // Game 5's platforms are an empty list, game 4 has none: only the empty list holds something.
                    name: 'negated array over an empty list',
                    build: (base) =>
                        onFixture(
                            base,
                            { where: { kind: 'list', op: 'arrayNotOverlaps', path: 'platforms', values: [6] } },
                            { games: [...FIXTURE.games, { id: 5, name: 'Alpha', platforms: [] }] },
                        ),
                },
                {
                    // Game 4 has no platforms.
                    name: 'negated array over a missing field',
                    build: (base) =>
                        onFixture(base, {
                            where: { kind: 'list', op: 'arrayNotContains', path: 'platforms', values: [6] },
                        }),
                },
                {
                    // Game 8 is JSON text whose __proto__ key holds a rating of 90; only game 1 owns one.
                    name: 'JSON __proto__ key',
                    build: (base) => ({
                        ...onFixture(base, { where: { kind: 'equal', op: 'eq', path: 'rating', value: 90 } }),
                        data: { ...FIXTURE, protoKey: true },
                    }),
                },
            ]),
            {
                name: 'prefix and postfix match',
                enters: ['string match', 'case-insensitive match'],
                build: (base) =>
                    onFixture(
                        base,
                        {
                            where: {
                                kind: 'group',
                                op: 'or',
                                children: [
                                    {
                                        kind: 'match',
                                        op: 'startsWith',
                                        path: 'name',
                                        value: 'super',
                                        caseSensitive: false,
                                    },
                                    { kind: 'match', op: 'endsWith', path: 'slug', value: 'a', caseSensitive: true },
                                ],
                            },
                        },
                        {
                            games: FIXTURE.games.map((game) =>
                                game.id === 3 ? { id: 3, name: 'Super Nova', slug: 'hades-ii' } : game,
                            ),
                        },
                    ),
            },
            {
                name: 'embedded record ordered by id',
                enters: ['ordering boundary'],
                build: (base) => onFixture(base, { where: { kind: 'order', op: 'gt', path: 'cover', value: 10 } }),
            },
            {
                name: 'partial array containment',
                enters: ['embedded records contained by id'],
                build: (base) =>
                    onFixture(base, {
                        where: { kind: 'list', op: 'arrayContains', path: 'platforms', values: [48, 130] },
                    }),
            },
        ],
    },
    reached: (plan) => {
        const { where } = plan.query
        const tables = loadTables(plan)
        const rows = [...(tables.get(plan.query.endpoint)?.values() ?? [])]
        const located = (row: Row): Located => ({ row, endpoint: plan.query.endpoint })
        return [
            ...(comparesEmbeddedIds(plan, ['eq', 'inArray', 'arrayOverlaps']) ? ['embedded record listed by id'] : []),
            ...(comparesEmbeddedIds(plan, ['ne', 'notInArray']) ? ['embedded record excluded by id'] : []),
            ...(comparesEmbeddedIds(plan, ['arrayContains']) ? ['embedded records contained by id'] : []),
            ...(leavesIn(where).some(
                (node) =>
                    node.kind === 'order' &&
                    rows.some((row) => leavesOf(located(row), node.path, tables).includes(node.value)),
            )
                ? ['ordering boundary']
                : []),
            ...(groupsIn(where).some(
                (group) =>
                    group.op === 'and' &&
                    group.children.length > 1 &&
                    rows.some((row) => accepts(group, located(row), tables)),
            )
                ? ['every member accepts']
                : []),
            ...(usesPath(where, (fieldPath) => /^(cover|release_dates|game)\./u.test(fieldPath))
                ? ['relation through an id']
                : []),
            ...(usesPath(where, (fieldPath) => /^(cover|platforms)\./u.test(fieldPath)) &&
            plan.data.games.some((game) => isRecord(game.cover) || game.platforms?.some(isRecord))
                ? ['embedded relation']
                : []),
            ...(leavesIn(where).some((node) => node.op === 'ne' || node.op === 'notInArray') ? ['missing field'] : []),
            ...(leavesIn(where).some((node) => 'values' in node && node.values.length === 0) ? ['empty list'] : []),
            ...(leavesIn(where).some((node) => node.kind === 'match') ? ['string match'] : []),
            ...(leavesIn(where).some(
                (node) => node.kind === 'match' && (node.op === 'ieq' || node.caseSensitive === false),
            )
                ? ['case-insensitive match']
                : []),
            ...(leavesIn(where).some((node) => node.op === 'arrayEquals') ? ['array set equality'] : []),
            ...(leavesIn(where).some(
                (node) =>
                    NEGATED_ARRAY_OPS.has(node.op) &&
                    rows.some((row) =>
                        reach(located(row), node.path, tables).some(
                            (value) => Array.isArray(value) && value.length === 0,
                        ),
                    ),
            )
                ? ['negated array over an empty list']
                : []),
            ...(leavesIn(where).some(
                (node) =>
                    NEGATED_ARRAY_OPS.has(node.op) &&
                    rows.some((row) => reach(located(row), node.path, tables).length === 0),
            )
                ? ['negated array over a missing field']
                : []),
            ...(plan.data.protoKey && plan.query.endpoint === 'games' && where !== null ? ['JSON __proto__ key'] : []),
            ...(usesPath(where, (fieldPath) => /^(genre|category|categories)\./u.test(fieldPath))
                ? ['inferred table']
                : []),
            ...(plan.query.endpoint === 'companies' && usesPath(where, (fieldPath) => fieldPath.startsWith('logo.'))
                ? ['relation fixed by the endpoint']
                : []),
        ]
    },
    model: emulatorModel,
    driver: runOrder,
    check: keep('emulator/filter', ['order']),
    calibrations: [
        {
            name: 'missing field accepted by ne',
            law: 'emulator/filter',
            history: { constructed: 'missing field' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [1, 2, 3, 4]),
        },
        {
            name: 'case ignored by a case-sensitive match',
            law: 'emulator/filter',
            history: { constructed: 'string match' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [2, 3, 4]),
        },
        {
            name: 'empty list treated as missing',
            law: 'emulator/filter',
            history: { constructed: 'negated array over an empty list' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [3]),
        },
        {
            name: 'prototype of a JSON record read',
            law: 'emulator/filter',
            history: { constructed: 'JSON __proto__ key' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [1, 8]),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Search.

const SEARCH_STATES = [
    'exact',
    'prefix',
    'word start',
    'substring',
    'alias',
    'alias that is not a string',
    'word start before a substring',
    'blank text',
    'search and filter',
] as const
const searchQuery = queryOf({ where: optional(tree), search: searchText, sort: none })
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'emulator/search',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            "For every dataset, alias list and search text on a searchable endpoint, query(endpoint).search(text) (with any filter) returns the records whose name, slug, alternative_name or alias contains the trimmed, lower-cased text, ranked by their best name: equal to the text, then starting with it, then containing it right after whitespace or one of - _ : / . ,, then containing it anywhere, ties by ascending id; a blank text returns nothing; aliases are the built-in ones in 'merge' mode plus the given ones, keyed by integer id.",
        authority:
            'tests/emulator.test.ts "ranks search matches by exact, prefix, word boundary, substring, then id, and supports aliases"; JSDoc of IgdbEmulatorOptions.aliases ("Merged with built-in aliases in \'merge\' mode").',
        limits: 'The separator characters and that a blank text matches nothing are the current design.',
    },
    histories: {
        arbitrary: historyOf(searchQuery),
        runs: 100,
        fixedSeeds: SEEDS,
        states: SEARCH_STATES,
        constructed: [
            ...constructions<(typeof SEARCH_STATES)[number]>([
                { name: 'exact', build: (base) => onFixture(base, { search: 'nova' }) },
                { name: 'prefix', build: (base) => onFixture(base, { search: 'a' }) },
                {
                    name: 'word start',
                    build: (base) =>
                        onFixture(base, { search: 'NOVA', where: { kind: 'order', op: 'gte', path: 'id', value: 2 } }),
                },
                {
                    name: 'substring',
                    build: (base) =>
                        onFixture(base, { search: ' nova ', where: { kind: 'order', op: 'gt', path: 'id', value: 2 } }),
                },
                { name: 'alias', build: (base) => onFixture(base, { search: 'sn' }) },
                {
                    // Game 4 starts a word with the text, game 3 only contains it: 4 ranks first despite its id.
                    name: 'word start before a substring',
                    build: (base) =>
                        onFixture(
                            base,
                            { search: 'nova' },
                            {
                                games: [
                                    { id: 3, name: 'Chronova' },
                                    { id: 4, name: 'Super Nova' },
                                ],
                            },
                        ),
                },
                {
                    // Game 4's given aliases are [7, 'four']: the number is no name. Keys that are not integer ids and an
                    // alias that is not a list add nothing.
                    name: 'alias that is not a string',
                    build: (base) => ({
                        ...onFixture(base, { search: 'nova' }),
                        aliases: { ...FIXTURE_ALIASES, junk: true },
                    }),
                },
                { name: 'blank text', build: (base) => onFixture(base, { search: '  ' }) },
                {
                    name: 'search and filter',
                    build: (base) =>
                        onFixture(base, {
                            search: 'nova',
                            where: { kind: 'order', op: 'lt', path: 'rating', value: 75 },
                        }),
                },
            ]),
            {
                name: 'exact before a prefix',
                enters: ['exact', 'prefix'],
                build: (base) =>
                    onFixture(
                        base,
                        { search: 'nova' },
                        {
                            games: [
                                { id: 1, name: 'nova-strike' },
                                { id: 2, name: 'Nova' },
                            ],
                        },
                    ),
            },
            {
                name: 'proto key search',
                enters: [],
                build: (base) => ({
                    ...onFixture(base, { search: 'proto' }),
                    data: { ...FIXTURE, protoKey: true },
                }),
            },
            {
                name: 'merge mode aliases',
                enters: ['alias'],
                build: (base) => ({
                    ...onFixture(base, { search: 'val' }, { games: [{ id: 126459, name: 'Alpha' }] }),
                    mode: 'merge' as const,
                    aliases: { entries: [[126459, ['sn']]], junk: false },
                }),
            },
        ],
    },
    reached: (plan) => {
        const needle = plan.query.search?.trim().toLowerCase() ?? ''
        if (!SEARCHABLE.has(plan.query.endpoint) || plan.query.search === null) return []
        const tables = loadTables(plan)
        const aliasesById = aliasesFor(plan)
        const rows = [...(tables.get(plan.query.endpoint)?.values() ?? [])]
        const scores = needle === '' ? [] : rows.map((row) => searchScore(row, needle, aliasesById))
        const viaAlias = rows.some((row) => {
            const direct = searchScore({ ...row, id: -1 }, needle, new Map())
            const best = needle === '' ? undefined : searchScore(row, needle, aliasesById)
            return best !== undefined && (direct === undefined || best < direct)
        })
        return [
            ...(['exact', 'prefix', 'word start', 'substring'] as const).filter((_, index) => scores.includes(index)),
            ...(viaAlias ? ['alias'] : []),
            ...(rows.some((wordStart) =>
                rows.some(
                    (substring) =>
                        (own(substring, 'id') as number) < (own(wordStart, 'id') as number) &&
                        searchScore(wordStart, needle, aliasesById) === 2 &&
                        searchScore(substring, needle, aliasesById) === 3,
                ),
            )
                ? ['word start before a substring']
                : []),
            ...(needle !== '' && plan.aliases.junk && rows.some((row) => own(row, 'id') === 4)
                ? ['alias that is not a string']
                : []),
            ...(needle === '' ? ['blank text'] : []),
            ...(plan.query.where !== null ? ['search and filter'] : []),
        ]
    },
    model: emulatorModel,
    driver: runOrder,
    check: keep('emulator/search', ['order']),
    calibrations: [
        {
            name: 'word start ranked before exact',
            law: 'emulator/search',
            history: { constructed: 'exact' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [3, 2, 4]),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Sort.

const SORT_STATES = [
    'missing key',
    'tie',
    'list of numbers',
    'booleans',
    'strings',
    'non-finite number',
    'descending',
    'search with sort refused',
    'keys of different types',
    'large numeric list',
] as const
const LARGE_NUMERIC_LIST_HISTORY: EmulatorHistory = {
    mode: 'replace',
    data: {
        ...FIXTURE,
        games: FIXTURE.games.map((game) =>
            game.id === 1
                ? {
                      ...game,
                      platforms: Array.from({ length: 130_000 }, (_, i) =>
                          i % 2 === 0 ? (130 as const) : (48 as const),
                      ),
                  }
                : game,
        ),
    },
    aliases: FIXTURE_ALIASES,
    query: { ...BARE, sort: { path: 'platforms', direction: 'asc' } },
}
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'emulator/sort',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            'For every dataset and sort, query(endpoint).orderBy(asc|desc(path)) (with any filter) orders the records by their key at the path, numbers numerically, booleans false before true, strings by UTF-16 code units and keys of different types as strings, reversed for desc; a list of numbers is keyed by its least value ascending and its greatest descending, other lists by their first scalar; records without a key (no value, null, non-finite numbers or objects only) come last in both directions; and records with equal keys keep their table order. A sort together with a search is refused: the query rejects with TypeError.',
        authority:
            'tests/emulator.test.ts "sorts stably with null/undefined last and defaults pagination to offset 0, limit 10", "sorts records with large numeric relation arrays iteratively without stack overflow" (least date ascending, greatest descending); src/emulator.ts ("IGDB does not allow combining search() with orderBy()", the IGDB parity change of #43).',
        limits: 'Keys of different types compare as strings: the current design, and an open question. As strings they are a total order only for some values, so the generated mixed keys are single digits, letters and booleans, whose string order is total. Ignoring non-finite numbers is the current design.',
    },
    histories: {
        arbitrary: fc.oneof(
            {
                weight: 100,
                arbitrary: historyOf(
                    queryOf({ where: optional(tree), search: optional(searchText), sort: sortChoice }),
                ),
            },
            { weight: 1, arbitrary: fc.constant(LARGE_NUMERIC_LIST_HISTORY) },
        ),
        runs: 100,
        fixedSeeds: SEEDS,
        states: SORT_STATES,
        constructed: [
            ...constructions<(typeof SORT_STATES)[number]>([
                {
                    name: 'missing key',
                    build: (base) => onFixture(base, { sort: { path: 'rating', direction: 'asc' } }),
                },
                {
                    name: 'tie',
                    build: (base) =>
                        onFixture(base, { endpoint: 'release_dates', sort: { path: 'date', direction: 'desc' } }),
                },
                {
                    name: 'list of numbers',
                    build: (base) => onFixture(base, { sort: { path: 'release_dates.date', direction: 'desc' } }),
                },
                {
                    name: 'booleans',
                    build: (base) => onFixture(base, { sort: { path: 'featured', direction: 'asc' } }),
                },
                { name: 'strings', build: (base) => onFixture(base, { sort: { path: 'name', direction: 'asc' } }) },
                {
                    name: 'non-finite number',
                    build: (base) => onFixture(base, { sort: { path: 'rating', direction: 'desc' } }),
                },
                {
                    name: 'descending',
                    build: (base) => onFixture(base, { sort: { path: 'platforms', direction: 'desc' } }),
                },
                {
                    name: 'search with sort refused',
                    build: (base) => onFixture(base, { search: 'nova', sort: { path: 'cover', direction: 'asc' } }),
                },
                {
                    // Keys 'b' (a list of strings keyed by its first), 7 (a list of numbers) and 'co-op': 7, 'b', 'co-op'.
                    name: 'keys of different types',
                    build: (base) =>
                        onFixture(
                            base,
                            { sort: { path: 'tags', direction: 'asc' } },
                            {
                                games: FIXTURE.games.map((game) =>
                                    game.id === 1
                                        ? { ...game, tags: ['a'] }
                                        : game.id === 2
                                          ? { ...game, tags: [7, 'co-op'] }
                                          : game.id === 3
                                            ? { ...game, tags: ['b', 2] }
                                            : game,
                                ),
                            },
                        ),
                },
            ]),
            {
                name: 'filtered sort',
                enters: ['missing key'],
                build: (base) =>
                    onFixture(base, {
                        where: { kind: 'order', op: 'gte', path: 'rating', value: 60 },
                        sort: { path: 'rating', direction: 'asc' },
                    }),
            },
            {
                // A numeric list larger than JS call-stack argument limits still sorts iteratively by its minimum.
                name: 'large numeric list',
                enters: ['large numeric list'],
                build: () => LARGE_NUMERIC_LIST_HISTORY,
            },
            {
                name: 'string tie asc',
                enters: ['tie', 'strings'],
                build: (base) =>
                    onFixture(
                        base,
                        { sort: { path: 'name', direction: 'asc' } },
                        {
                            games: [
                                { id: 1, name: 'Nova' },
                                { id: 2, name: 'Nova' },
                            ],
                        },
                    ),
            },
            {
                name: 'string tie desc',
                enters: ['tie', 'strings', 'descending'],
                build: (base) =>
                    onFixture(
                        base,
                        { sort: { path: 'name', direction: 'desc' } },
                        {
                            games: [
                                { id: 1, name: 'Nova' },
                                { id: 2, name: 'Nova' },
                            ],
                        },
                    ),
            },
        ],
    },
    reached: (plan) => {
        const order = plan.query.sort
        if (order === null) return []
        const tables = loadTables(plan)
        const rows = [...(tables.get(plan.query.endpoint)?.values() ?? [])]
        const keys = rows.map((row) => sortKey({ row, endpoint: plan.query.endpoint }, order, tables))
        const present = keys.filter((key) => key !== undefined)
        const leaves = rows.map((row) => leavesOf({ row, endpoint: plan.query.endpoint }, order.path, tables))
        return [
            ...(present.length < keys.length && present.length > 0 ? ['missing key'] : []),
            ...(new Set(present).size < present.length ? ['tie'] : []),
            ...(leaves.some((values) => values.filter((value) => typeof value === 'number').length > 1)
                ? ['list of numbers']
                : []),
            ...(present.some((key) => typeof key === 'boolean') ? ['booleans'] : []),
            ...(present.filter((key) => typeof key === 'string').length > 1 ? ['strings'] : []),
            ...(leaves.some((values) => values.some((value) => typeof value === 'number' && !Number.isFinite(value)))
                ? ['non-finite number']
                : []),
            ...(order.direction === 'desc' && present.length > 1 ? ['descending'] : []),
            ...(refusesSort(plan.query) ? ['search with sort refused'] : []),
            ...(new Set(present.map((key) => typeof key)).size > 1 ? ['keys of different types'] : []),
            ...(leaves.some((values) => values.length >= 130_000) ? ['large numeric list'] : []),
        ]
    },
    model: emulatorModel,
    driver: runOrder,
    check: keep('emulator/sort', ['order']),
    calibrations: [
        {
            name: 'search ranked, then sorted',
            law: 'emulator/sort',
            history: { constructed: 'search with sort refused' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [2, 3, 4]),
        },
        {
            name: 'missing keys first',
            law: 'emulator/sort',
            history: { constructed: 'missing key' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [4, 3, 2, 1]),
        },
        {
            name: 'unstable tie',
            law: 'emulator/sort',
            history: { constructed: 'tie' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [102, 103, 101, 100]),
        },
        {
            name: 'list keyed by its first value',
            law: 'emulator/sort',
            history: { constructed: 'list of numbers' },
            corrupt: (trace) => replaceAt(trace, 'order', () => [2, 1, 3, 4]),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Pages and rows.

const anyQuery = queryOf({ where: optional(tree), search: optional(searchText), sort: optional(sortChoice) })
const PAGE_STATES = ['default limit', 'offset past the end', 'limit and offset'] as const
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'emulator/pagination',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            'For every dataset and query, the page holds the matching records in their order from position offset (default 0), at most limit of them (default 10), and nothing when offset is past the last match.',
        authority:
            'tests/emulator.test.ts "sorts stably with null/undefined last and defaults pagination to offset 0, limit 10", "handles lazy where pagination and deep offsets".',
        limits: 'Limits above 500 cannot be expressed through the query builder.',
    },
    histories: {
        arbitrary: historyOf(anyQuery),
        runs: 100,
        fixedSeeds: SEEDS,
        states: PAGE_STATES,
        constructed: constructions<(typeof PAGE_STATES)[number]>([
            { name: 'default limit', build: (base) => ({ ...onFixture(base, {}), mode: 'merge' }) },
            {
                name: 'offset past the end',
                build: (base) =>
                    onFixture(base, { where: { kind: 'order', op: 'gt', path: 'rating', value: 75 }, offset: 2 }),
            },
            {
                name: 'limit and offset',
                build: (base) =>
                    onFixture(base, {
                        where: { kind: 'null', op: 'isNotNull', path: 'rating' },
                        limit: 2,
                        offset: 1,
                    }),
            },
        ]),
    },
    reached: (plan) => [
        ...(plan.query.limit === null ? ['default limit'] : []),
        ...(plan.query.offset !== null && plan.query.offset >= orderedRows(plan, loadTables(plan)).length
            ? ['offset past the end']
            : []),
        ...(plan.query.limit !== null && plan.query.limit < 500 && plan.query.offset !== null && plan.query.offset > 0
            ? ['limit and offset']
            : []),
    ],
    model: emulatorModel,
    driver: runPage,
    check: keep('emulator/pagination', ['page ids']),
    calibrations: [
        {
            name: 'offset counted from one',
            law: 'emulator/pagination',
            history: { constructed: 'limit and offset' },
            corrupt: (trace) => replaceAt(trace, 'page ids', () => [3, 4]),
        },
    ],
})

const PROJECTION_STATES = [
    'wildcard',
    'expanded relation',
    'embedded relation',
    'dangling id',
    'nested expansion',
    'collapsed relation',
    'inherited name',
    'expansion of a plain value',
    'wildcard beside an expansion',
    'list inside a relation',
    'null field',
    'JSON __proto__ key',
    'excluded field',
    'excluded id',
    'excluded nested field',
] as const
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'emulator/projection',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            "For every dataset and query, each row of the page is { id, ...requested fields } built from the record's own fields: a field that the record does not hold is absent; a relation (an embedded record with a numeric id, or a list of them) is collapsed to its id (or ids) unless a deeper path or `.*` expands it; an expanded relation is the related record (embedded, or found by id in the related table) projected the same way, a list keeps only the items it can resolve, and a relation it cannot resolve is absent; a field holding null is absent like a missing one; `*` requests every own field except a JSON `__proto__` key; and exclude(paths) then removes each path from the row: a top-level field (`id` too), or a field inside an expanded relation or embedded record (inside each item of a list), while a path through a collapsed id or a plain value removes nothing.",
        authority:
            'tests/emulator.test.ts "projects fields with implicit id, wildcards, relation expansion, and omitted undefined fields", "runs queries without credentials" (cover.image_id expanded), "omits top-level, nested, and id fields specified in exclude()", "distinguishes empty arrays from missing/null fields ... and omits null in projection"; src/schema.ts for which table each relation names; maintainer decisions C5 and C6 (2026-12-08: `*` ignores a JSON __proto__ key; inherited names are no fields).',
        limits: 'Which paths exclude() can name is the rule of query/invalid-arguments.',
    },
    histories: {
        arbitrary: historyOf(anyQuery),
        runs: 100,
        fixedSeeds: SEEDS,
        states: PROJECTION_STATES,
        constructed: [
            ...constructions<(typeof PROJECTION_STATES)[number]>([
                { name: 'wildcard', build: (base) => onFixture(base, { fields: ['*'] }) },
                {
                    name: 'expanded relation',
                    build: (base) => onFixture(base, { fields: ['cover.image_id', 'platforms.name'] }),
                },
                {
                    name: 'embedded relation',
                    build: (base) =>
                        onFixture(base, {
                            fields: ['platforms.*'],
                            where: { kind: 'equal', op: 'eq', path: 'id', value: 2 },
                        }),
                },
                {
                    name: 'dangling id',
                    build: (base) =>
                        onFixture(base, {
                            fields: ['platforms.name', 'cover.image_id'],
                            where: { kind: 'order', op: 'gt', path: 'id', value: 2 },
                        }),
                },
                {
                    name: 'nested expansion',
                    build: (base) => onFixture(base, { fields: ['release_dates.platform.name'] }),
                },
                {
                    name: 'collapsed relation',
                    build: (base) => onFixture(base, { fields: ['cover', 'platforms', 'tags'] }),
                },
                { name: 'inherited name', build: (base) => onFixture(base, { fields: ['constructor', 'name'] }) },
                {
                    name: 'expansion of a plain value',
                    build: (base) => onFixture(base, { fields: ['name.*', 'genre.name', 'category.*'] }),
                },
                // Game 4's cover is a dangling id: expanded, it is absent, even though `*` lists every field.
                {
                    name: 'wildcard beside an expansion',
                    build: (base) => onFixture(base, { fields: ['*', 'cover.image_id'] }),
                },
                {
                    name: 'null field',
                    build: (base) =>
                        onFixture(
                            base,
                            { fields: ['cover', 'rating', 'name'] },
                            { games: [...FIXTURE.games, { id: 5, name: 'Alpha', rating: null, cover: null }] },
                        ),
                },
                {
                    name: 'JSON __proto__ key',
                    build: (base) => ({ ...onFixture(base, { fields: ['*'] }), data: { ...FIXTURE, protoKey: true } }),
                },
                {
                    name: 'excluded field',
                    build: (base) => onFixture(base, { fields: ['*'], exclude: ['tags', 'rating'] }),
                },
                {
                    name: 'excluded id',
                    build: (base) => onFixture(base, { fields: ['name', 'slug'], exclude: ['id'] }),
                },
                {
                    // Game 3's cover is embedded and expanded: its image_id goes; game 1's platforms 6 and 48 resolve.
                    name: 'excluded nested field',
                    build: (base) =>
                        onFixture(base, {
                            fields: ['cover.*', 'platforms.*'],
                            exclude: ['cover.image_id', 'platforms.name'],
                        }),
                },
                {
                    name: 'list inside a relation',
                    build: (base) =>
                        onFixture(
                            base,
                            { fields: ['platforms.name', 'name'] },
                            { games: [...FIXTURE.games, { id: 5, name: 'Nova', platforms: [[48], 6] }] },
                        ),
                },
            ]),
            {
                name: 'sibling excluded nested fields',
                enters: ['excluded nested field'],
                build: (base) =>
                    onFixture(base, {
                        fields: ['cover.*', 'platforms.*'],
                        exclude: ['cover.image_id', 'cover.game', 'platforms.name'],
                    }),
            },
            {
                name: 'excluded nested path on collapsed field',
                enters: ['collapsed relation'],
                build: (base) =>
                    onFixture(base, {
                        fields: ['cover', 'platforms'],
                        exclude: ['cover.image_id', 'platforms.name'],
                    }),
            },
        ],
    },
    reached: (plan) => {
        const { fields } = plan.query
        const games = plan.data.games
        return [
            ...(fields.includes('*') && fields.some((field) => field.includes('.') && !field.startsWith('name.'))
                ? ['wildcard beside an expansion']
                : []),
            ...(fields.some((field) => field.startsWith('platforms.')) &&
            games.some((game) => game.platforms?.some((item) => Array.isArray(item)))
                ? ['list inside a relation']
                : []),
            ...(fields.includes('*') ? ['wildcard'] : []),
            ...(fields.some((field) => field.includes('.') && !field.startsWith('name.')) ? ['expanded relation'] : []),
            ...(fields.some((field) => /^(cover|platforms)\./u.test(field)) &&
            games.some((game) => isRecord(game.cover) || game.platforms?.some(isRecord))
                ? ['embedded relation']
                : []),
            ...(fields.some((field) => /^(cover|platforms)\./u.test(field)) &&
            games.some((game) => game.cover === 13 || game.platforms?.includes(999))
                ? ['dangling id']
                : []),
            ...(fields.includes('release_dates.platform.name') ? ['nested expansion'] : []),
            ...(fields.some((field) => field === 'cover' || field === 'platforms' || field === '*')
                ? ['collapsed relation']
                : []),
            ...(fields.includes('constructor') ? ['inherited name'] : []),
            ...(fields.includes('name.*') ? ['expansion of a plain value'] : []),
            ...(plan.query.endpoint === 'games' &&
            games.some((game) => game.rating === null || game.cover === null) &&
            fields.some((field) => ['*', 'rating', 'cover'].includes(field))
                ? ['null field']
                : []),
            ...(plan.data.protoKey && plan.query.endpoint === 'games' && fields.includes('*')
                ? ['JSON __proto__ key']
                : []),
            ...(plan.query.exclude.some((excludedPath) => !excludedPath.includes('.') && excludedPath !== 'id')
                ? ['excluded field']
                : []),
            ...(plan.query.exclude.includes('id') ? ['excluded id'] : []),
            ...(plan.query.exclude.some(
                (excludedPath) =>
                    excludedPath.includes('.') &&
                    fields.some((field) => field.startsWith(`${excludedPath.split('.')[0]}.`)),
            )
                ? ['excluded nested field']
                : []),
        ]
    },
    model: emulatorModel,
    driver: runPage,
    check: keep('emulator/projection', ['page rows']),
    calibrations: [
        {
            name: 'dangling platform kept',
            law: 'emulator/projection',
            history: { constructed: 'dangling id' },
            corrupt: (trace) =>
                replaceAt(trace, 'page rows', (value) =>
                    rowsOf(value).map((row) =>
                        row.id === 3 ? { ...row, platforms: [{ id: 999 }, { id: 48, name: 'Embedded PS4' }] } : row,
                    ),
                ),
        },
        {
            name: 'embedded relation not collapsed',
            law: 'emulator/projection',
            history: { constructed: 'collapsed relation' },
            corrupt: (trace) =>
                replaceAt(trace, 'page rows', (value) =>
                    rowsOf(value).map((row) => (row.id === 3 ? { ...row, cover: { id: 11, image_id: 'emb1' } } : row)),
                ),
        },
        {
            name: 'null field kept',
            law: 'emulator/projection',
            history: { constructed: 'null field' },
            corrupt: (trace) =>
                replaceAt(trace, 'page rows', (value) =>
                    rowsOf(value).map((row) => (row.id === 5 ? { ...row, rating: null } : row)),
                ),
        },
        {
            name: 'JSON __proto__ key listed',
            law: 'emulator/projection',
            history: { constructed: 'JSON __proto__ key' },
            corrupt: (trace) =>
                replaceAt(trace, 'page rows', (value) =>
                    rowsOf(value).map((row) => (row.id === 8 ? { ...row, rating: 90 } : row)),
                ),
        },
        {
            name: 'excluded id kept',
            law: 'emulator/projection',
            history: { constructed: 'excluded id' },
            corrupt: (trace) =>
                replaceAt(trace, 'page rows', (value) =>
                    rowsOf(value).map((row, index) => ({ id: index + 1, ...row })),
                ),
        },
        {
            name: 'inherited constructor projected',
            law: 'emulator/projection',
            history: { constructed: 'inherited name' },
            corrupt: (trace) =>
                replaceAt(trace, 'page rows', (value) =>
                    rowsOf(value).map((row) => ({ ...row, constructor: 'Object' })),
                ),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Counting.

const COUNT_STATES = ['filtered count', 'searched count', 'count beside a refused sort', 'missing table'] as const
oracleProperty<EmulatorHistory, readonly Entry[]>({
    id: 'emulator/count',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts'],
    law: {
        statement:
            'For every dataset and query, query(endpoint).count() resolves to the number of records that its filter and search match, whatever its fields, sort, limit and offset: 0 when the table is absent; a sort does not take part, so a count beside a search and a sort is not refused.',
        authority:
            'tests/emulator.test.ts "evaluates count() against filtered and searched records ignoring limit/offset"; JSDoc of IgdbQuery.count ("Uses only the configured where and search clauses").',
        limits: 'Counting the search endpoint is refused by the query builder (query/count).',
    },
    histories: {
        arbitrary: historyOf(anyQuery),
        runs: 60,
        fixedSeeds: SEEDS,
        states: COUNT_STATES,
        constructed: constructions<(typeof COUNT_STATES)[number]>([
            {
                name: 'filtered count',
                build: (base) =>
                    onFixture(base, { where: { kind: 'order', op: 'gte', path: 'rating', value: 60 }, limit: 1 }),
            },
            { name: 'searched count', build: (base) => onFixture(base, { search: 'nova', offset: 2 }) },
            {
                name: 'count beside a refused sort',
                build: (base) => onFixture(base, { search: 'nova', sort: { path: 'rating', direction: 'asc' } }),
            },
            { name: 'missing table', build: (base) => onFixture(base, { endpoint: 'themes' }) },
        ]),
    },
    reached: (plan) => [
        ...(plan.query.where !== null && (plan.query.limit !== null || plan.query.offset !== null)
            ? ['filtered count']
            : []),
        ...(searches(plan.query) ? ['searched count'] : []),
        ...(refusesSort(plan.query) ? ['count beside a refused sort'] : []),
        ...(loadTables(plan).has(plan.query.endpoint) ? [] : ['missing table']),
    ],
    model: emulatorModel,
    driver: runCount,
    check: keep('emulator/count', ['count']),
    calibrations: [
        {
            name: 'page counted',
            law: 'emulator/count',
            history: { constructed: 'filtered count' },
            corrupt: (trace) => replaceAt(trace, 'count', () => 1),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Relations: every relation the schema declares, one dataset each.

type RelationWorld = {
    // The source record holds the related record itself, not its id.
    readonly embedded: boolean
    // Relation values are lists of one item.
    readonly lists: boolean
    // The table the relation names exists and holds the related record.
    readonly targets: boolean
    // The table one relation further exists and holds that record.
    readonly nextTargets: boolean
    // Every other table, and every table a field's name suggests, holds records with the same ids.
    readonly decoys: boolean
}
const HIT = 7
const NEXT = 8
const MARKS = ['hit', 'next'] as const
// One relation further: the first relation the schema declares on the related record's endpoint, preferring one into
// another table, so that the table of the first step can be absent while the second one is present.
const nextOf = (reference: Reference): Reference | undefined =>
    REFERENCES.find((next) => next.endpoint === reference.target && next.target !== reference.target) ??
    REFERENCES.find((next) => next.endpoint === reference.target)
const relationPaths = (reference: Reference): string[] => {
    const next = nextOf(reference)
    return [`${reference.field}.mark`, ...(next ? [`${reference.field}.${next.field}.mark`] : [])]
}
function relationData(world: RelationWorld, reference: Reference): Record<string, Row[]> {
    const next = nextOf(reference)
    const tables = new Map<string, Row[]>()
    const put = (name: string, row: Row) => tables.set(name, [...(tables.get(name) ?? []), row])
    const hold = (value: unknown) => (world.lists ? [value] : value)
    if (world.decoys) {
        const names = [
            ...ENDPOINT_NAMES,
            ...inferredTables(reference.field),
            ...(next ? inferredTables(next.field) : []),
        ]
        // A table the world leaves absent stays absent: decoys fill only the other tables.
        const absent = new Set([
            ...(world.targets ? [] : [reference.target]),
            ...(next && !world.nextTargets ? [next.target] : []),
        ])
        for (const name of new Set(names)) {
            if (absent.has(name)) continue
            put(name, { id: HIT, mark: `decoy ${name}` })
            put(name, { id: NEXT, mark: `decoy ${name}` })
        }
    }
    const related: Row = { id: HIT, mark: MARKS[0], ...(next ? { [next.field]: hold(NEXT) } : {}) }
    if (world.targets) put(reference.target, related)
    if (next && world.nextTargets) put(next.target, { id: NEXT, mark: MARKS[1] })
    put(reference.endpoint, { id: 1, [reference.field]: hold(world.embedded ? related : HIT) })
    return Object.fromEntries(tables)
}
const relationName = (reference: Reference) => `${reference.endpoint}.${reference.field}`

function relationsModel(world: RelationWorld): readonly Entry[] {
    return REFERENCES.flatMap((reference): Entry[] => {
        const tables = tablesFrom([relationData(world, reference)])
        const rows = [...(tables.get(reference.endpoint)?.values() ?? [])]
        const paths = relationPaths(reference)
        const projection = projectionOf(paths)
        const located = (row: Row): Located => ({ row, endpoint: reference.endpoint })
        return [
            [
                `${relationName(reference)} rows`,
                rows.map((row) => project(row, projection, reference.endpoint, tables)),
            ],
            ...paths.map((fieldPath, index): Entry => {
                const marked: Tree = { kind: 'equal', op: 'eq', path: fieldPath, value: MARKS[index]! }
                return [
                    `${relationName(reference)} matches ${fieldPath}`,
                    rows.filter((row) => accepts(marked, located(row), tables)).map((row) => own(row, 'id')),
                ]
            }),
        ]
    })
}

async function runRelations(world: RelationWorld, observe: Observe): Promise<void> {
    for (const reference of REFERENCES) {
        const over = clientOver({ mode: 'replace', data: relationData(world, reference) })
        const paths = relationPaths(reference)
        await answer(observe, [`${relationName(reference)} rows`], async () => [
            asData(await over(reference.endpoint).fields!(...paths).limit!(500)),
        ])
        for (const [index, fieldPath] of paths.entries()) {
            await answer(observe, [`${relationName(reference)} matches ${fieldPath}`], async () => {
                const matching = over(reference.endpoint).fields!('id').where!((fields: unknown) =>
                    HELPERS.eq!(fieldAt(fields, fieldPath), MARKS[index]),
                ).limit!(500)
                return [((await matching) as Row[]).map((row) => row.id)]
            })
        }
    }
}

const RELATION_STATES = [
    'ids through present tables',
    'embedded records through absent tables',
    'decoy tables',
    'lists',
    'decoys beside absent tables',
] as const
const relationWorld = fc.record({
    embedded: fc.boolean(),
    lists: fc.boolean(),
    targets: fc.boolean(),
    nextTargets: fc.boolean(),
    decoys: fc.boolean(),
})
const WORLD: RelationWorld = { embedded: false, lists: false, targets: true, nextTargets: true, decoys: false }
oracleProperty<RelationWorld, readonly Entry[]>({
    id: 'emulator/relations',
    owns: ['src/emulator.ts', 'src/emulator-bridge.ts', 'src/relations.ts'],
    law: {
        statement:
            'For every relation that src/schema.ts declares on an endpoint (`field?: number | Entity` or `number[] | Entity[]`) and every dataset, a path through that field reaches the records of the table that EndpointMap names for Entity (an id through that table, an embedded record as it is, and either one as an Entity whose own declared relations lead on), whichever other tables exist; in projection and in where alike.',
        authority:
            'src/schema.ts, generated from the official igdbapi.proto ("Relations are IDs unless explicitly expanded"); tests/emulator.test.ts "projects fields with ... relation expansion" and "evaluates ... dotted relation filters".',
        limits: 'Which table a field names on an endpoint whose schema does not declare it (a custom field) is undecided; these histories hold declared relations only.',
    },
    histories: {
        arbitrary: relationWorld,
        runs: 24,
        fixedSeeds: SEEDS,
        states: RELATION_STATES,
        constructed: constructions<(typeof RELATION_STATES)[number], RelationWorld>([
            { name: 'ids through present tables', build: () => WORLD },
            {
                name: 'embedded records through absent tables',
                build: () => ({ ...WORLD, embedded: true, targets: false }),
            },
            { name: 'decoy tables', build: () => ({ ...WORLD, decoys: true }) },
            {
                name: 'decoys beside absent tables',
                build: () => ({ ...WORLD, decoys: true, targets: false, nextTargets: false }),
            },
            { name: 'lists', build: () => ({ ...WORLD, lists: true, embedded: true }) },
        ]),
    },
    reached: (world) => [
        ...(!world.embedded && world.targets && world.nextTargets ? ['ids through present tables'] : []),
        ...(world.embedded && !world.targets && world.nextTargets ? ['embedded records through absent tables'] : []),
        ...(world.decoys ? ['decoy tables'] : []),
        ...(world.lists ? ['lists'] : []),
        ...(world.decoys && (!world.targets || !world.nextTargets) ? ['decoys beside absent tables'] : []),
    ],
    model: relationsModel,
    driver: runRelations,
    check: (_world, observations, expected) => compareTrace('emulator/relations', observations, expected),
    calibrations: [
        {
            name: "a company's websites read from the games' websites table",
            law: 'emulator/relations',
            history: { constructed: 'decoy tables' },
            corrupt: (trace) =>
                replaceAt(trace, 'companies.websites rows', (value) =>
                    rowsOf(value).map((row) =>
                        row.id === 1 ? { ...row, websites: [{ id: HIT, mark: 'decoy websites' }] } : row,
                    ),
                ),
        },
        {
            name: 'an embedded event logo loses its event type',
            law: 'emulator/relations',
            history: { constructed: 'embedded records through absent tables' },
            corrupt: (trace) => replaceAt(trace, 'event_logos.event matches event.event_logo.mark', () => []),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The built-in fixtures cannot be changed.

type FixtureTarget = 'dataset' | 'table' | 'record' | 'list in a record' | 'aliases' | 'alias list'
type FixtureAttempt = {
    readonly target: FixtureTarget
    readonly index: number
    readonly change: 'set' | 'delete' | 'add'
}
const FIXTURES_BEFORE = structuredClone({ dataset: defaultEmulatorDataset, aliases: defaultEmulatorAliases })
const FIXTURE_TARGETS = ['dataset', 'table', 'record', 'list in a record', 'aliases', 'alias list'] as const
const fixtureAttempt: fc.Arbitrary<FixtureAttempt> = fc.record({
    target: fc.constantFrom(...FIXTURE_TARGETS),
    index: fc.nat({ max: 40 }),
    change: fc.constantFrom('set' as const, 'delete' as const, 'add' as const),
})
const pickFrom = <T>(items: readonly T[], index: number): T => items[index % items.length]!
const nonEmpty = (value: unknown): value is readonly unknown[] => Array.isArray(value) && value.length > 0
function fixtureTarget(attempt: FixtureAttempt): object {
    const tables = Object.values(defaultEmulatorDataset as unknown as Readonly<Record<string, readonly Row[]>>)
    switch (attempt.target) {
        case 'dataset':
            return defaultEmulatorDataset
        case 'table':
            return pickFrom(tables, attempt.index)
        case 'record':
            return pickFrom(pickFrom(tables, attempt.index), attempt.index)
        case 'list in a record':
            return pickFrom(
                tables.flat().flatMap((row) => Object.values(row).filter(nonEmpty)),
                attempt.index,
            )
        case 'aliases':
            return defaultEmulatorAliases
        default:
            return pickFrom(Object.values(defaultEmulatorAliases).filter(nonEmpty), attempt.index)
    }
}
// Each change goes through Reflect, which reports whether it took effect instead of throwing.
function tryChange(target: object, change: FixtureAttempt['change']): boolean {
    const key = Object.keys(target)[0]!
    if (change === 'set') return Reflect.set(target, key, 'changed')
    if (change === 'delete') return Reflect.deleteProperty(target, key)
    return Reflect.set(target, Array.isArray(target) ? String(target.length) : 'added', 'added')
}
const FIXTURE_STATES = ['nested record', 'list in a record', 'alias list'] as const
oracleProperty<readonly FixtureAttempt[], readonly Entry[]>({
    id: 'emulator/fixtures-frozen',
    owns: ['src/emulator.ts'],
    law: {
        statement:
            "For every attempt to set, delete or add a field of defaultEmulatorDataset, one of its tables, a record in one, a list inside such a record, defaultEmulatorAliases, or one of its alias lists, the attempt is refused and the built-in fixtures stay as they were, so every 'merge' mode emulator reads the same fixtures.",
        authority:
            'tests/emulator.test.ts "ships 15 built-in titles with valid covers and missing-cover fixtures" (Object.isFrozen(defaultEmulatorDataset), Object.isFrozen(defaultEmulatorAliases)); the Readonly types of both exports in src/emulator.ts.',
        limits: 'That the tables, records and lists inside are frozen too, not only the two exports, is the current design.',
    },
    histories: {
        arbitrary: fc.array(fixtureAttempt, { minLength: 1, maxLength: 4 }),
        runs: 40,
        fixedSeeds: SEEDS,
        states: FIXTURE_STATES,
        constructed: [
            {
                name: 'nested record',
                enters: ['nested record'],
                build: () => [{ target: 'record', index: 3, change: 'set' }],
            },
            {
                name: 'list in a record',
                enters: ['list in a record'],
                build: () => [{ target: 'list in a record', index: 1, change: 'add' }],
            },
            {
                name: 'alias list',
                enters: ['alias list'],
                build: () => [{ target: 'alias list', index: 0, change: 'delete' }],
            },
        ],
    },
    reached: (history) => [
        ...(history.some((attempt) => attempt.target === 'record') ? ['nested record'] : []),
        ...(history.some((attempt) => attempt.target === 'list in a record') ? ['list in a record'] : []),
        ...(history.some((attempt) => attempt.target === 'alias list') ? ['alias list'] : []),
    ],
    model: (history) => [
        ...history.map((_, index): Entry => [`attempt ${index}`, 'refused']),
        ['fixtures', 'unchanged'],
    ],
    driver: (history, observe) => {
        for (const [index, attempt] of history.entries()) {
            // A fixture that is missing or not an object is observed as the error the attempt meets.
            let outcome: unknown
            try {
                outcome = tryChange(fixtureTarget(attempt), attempt.change) ? 'changed' : 'refused'
            } catch (error) {
                outcome = { threw: errorClass(error) }
            }
            observe(`attempt ${index}`, outcome)
        }
        const now = { dataset: defaultEmulatorDataset, aliases: defaultEmulatorAliases }
        observe('fixtures', isDeepStrictEqual(now, FIXTURES_BEFORE) ? 'unchanged' : 'changed')
    },
    check: (_history, observations, expected) => compareTrace('emulator/fixtures-frozen', observations, expected),
    calibrations: [
        {
            name: 'a nested record changed',
            law: 'emulator/fixtures-frozen',
            history: { constructed: 'nested record' },
            corrupt: (trace) =>
                replaceAt(
                    replaceAt(trace, 'attempt 0', () => 'changed'),
                    'fixtures',
                    () => 'changed',
                ),
        },
    ],
})
