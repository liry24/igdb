/*
This oracle owns the Tag Number helpers of `@liry24/igdb/tags`: `encodeTagNumber(type, id)`, `decodeTagNumber(tagNumber)`
and `TAG_TYPES`. It owns `src/tags.ts`.

```ts
encodeTagNumber('genre', 5) // 268435461
decodeTagNumber(268435461) // { type: 'genre', typeId: 1, id: 5 }
```

The laws. A Tag Number is its type ID times 2^28 plus its object ID, where the type is theme (0), genre (1), keyword (2),
game (3) or player_perspective (4), given by name or by ID, and the object ID is a safe integer from 0 to 268435455 (IGDB
API docs "Tag Numbers"; JSDoc of encodeTagNumber, decodeTagNumber and TAG_TYPES; tests/tags.test.ts).
encodeTagNumber() returns it, and throws a TypeError for a type that is no name or ID of a type (an inherited property
name such as "toString" included) or an object ID that is no safe integer, and a RangeError for an object ID out of
range. TAG_TYPES holds the five types and is frozen. decodeTagNumber() returns the type name, type ID and object ID of an
integer from 0 to 2^32 - 1 whose type ID names a type, which encode back to it by name and by ID, and throws a TypeError
for anything else.

How the oracle knows. The model computes with multiplication, division and remainder, where the code uses bit
operations, over the type table of the IGDB docs. Values that are no number or string (null, undefined, true, an object
whose valueOf() returns 5) are named in the histories and made by the driver. The drivers load the module themselves,
so a module that throws while it loads is a rejected history.

Limits. Which error a call throws when both the type and the object ID are wrong, and the messages, are outside the laws
(maintainer decision B6).
*/
import { oracleProperty, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { compareTrace, errorClass, outcome, replaceAt, SEEDS, type Entry } from './support.ts'

type TagsModule = typeof import('../../src/tags.ts')
// The drivers load the module, so one that fails to load is a rejected history, not a test file that never runs.
async function loadTags(observe: (checkpoint: string, value: unknown) => void): Promise<TagsModule | undefined> {
    try {
        return await import('../../src/tags.ts')
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

// The Tag Number types of the IGDB docs, by name and ID.
const TYPES = { theme: 0, genre: 1, keyword: 2, game: 3, player_perspective: 4 } as const
type TypeName = keyof typeof TYPES
const NAMES = Object.keys(TYPES) as TypeName[]
const TYPE_SPAN = 2 ** 28
const MAX_ID = TYPE_SPAN - 1

// A value that is no number or string, named so that a history stays plain data.
type Odd = 'null' | 'undefined' | 'true' | 'text 5' | 'valueOf 5'
const odd = fc.record({ odd: fc.constantFrom<Odd>('null', 'undefined', 'true', 'text 5', 'valueOf 5') })
type Value<T> = T | { readonly odd: Odd }
function valueOf(value: Value<string | number>): unknown {
    if (typeof value !== 'object') return value
    const made: Record<Odd, unknown> = {
        null: null,
        undefined,
        true: true,
        'text 5': '5',
        'valueOf 5': { valueOf: () => 5 },
    }
    return made[value.odd]
}

// When several rules are broken, any of their errors is the law's answer (B6): settle a choice on the observed one.
function settleChoices(observations: ReadonlyArray<Observation>, expected: readonly Entry[]): readonly Entry[] {
    return expected.map(([checkpoint, value]): Entry => {
        const observed = observations.find((entry) => entry.checkpoint === checkpoint)?.value
        const choices =
            typeof value === 'object' && value !== null && 'oneOf' in value ? (value.oneOf as unknown[]) : undefined
        return choices !== undefined && choices.some((choice) => JSON.stringify(choice) === JSON.stringify(observed))
            ? [checkpoint, observed]
            : [checkpoint, value]
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Encoding.

type EncodeHistory = { readonly type: Value<string | number>; readonly id: Value<number> }
const encodeHistory: fc.Arbitrary<EncodeHistory> = fc.record({
    type: fc.oneof(
        { weight: 4, arbitrary: fc.constantFrom<string | number>(...NAMES) },
        { weight: 3, arbitrary: fc.constantFrom<string | number>(0, 1, 2, 3, 4, -0) },
        {
            weight: 1,
            arbitrary: fc.constantFrom<string | number>(-1, 5, 15, 1.5, Number.NaN, Number.POSITIVE_INFINITY),
        },
        {
            weight: 1,
            arbitrary: fc.constantFrom<string | number>(
                'unknown',
                'Genre',
                ' genre',
                '1',
                '',
                '__proto__',
                'toString',
                'constructor',
            ),
        },
        { weight: 1, arbitrary: odd },
    ),
    id: fc.oneof(
        { weight: 4, arbitrary: fc.integer({ min: 0, max: MAX_ID }) },
        { weight: 2, arbitrary: fc.constantFrom(0, 1, 5, 148, MAX_ID, -0) },
        {
            weight: 1,
            arbitrary: fc.constantFrom(
                -1,
                TYPE_SPAN,
                2 ** 31,
                2 ** 32,
                Number.MAX_SAFE_INTEGER,
                -Number.MAX_SAFE_INTEGER,
            ),
        },
        { weight: 1, arbitrary: fc.maxSafeInteger() },
        {
            weight: 1,
            arbitrary: fc.constantFrom(
                1.5,
                0.1,
                Number.NaN,
                Number.POSITIVE_INFINITY,
                Number.NEGATIVE_INFINITY,
                2 ** 53,
            ),
        },
        { weight: 1, arbitrary: odd },
    ),
})
// The ID of a type given by name (an own name of the table only) or by ID.
function typeIdOf(type: unknown): number | undefined {
    if (typeof type === 'string') return Object.hasOwn(TYPES, type) ? TYPES[type as TypeName] : undefined
    return typeof type === 'number' && Number.isInteger(type) && type >= 0 && type <= 4 ? type + 0 : undefined
}
const isSafeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
const TABLE = { frozen: true, entries: Object.entries(TYPES) }
function encodeModel(history: EncodeHistory): readonly Entry[] {
    const typeId = typeIdOf(valueOf(history.type))
    const id = valueOf(history.id)
    const errors = new Set<string>()
    if (typeId === undefined) errors.add('TypeError')
    if (!isSafeInteger(id)) errors.add('TypeError')
    else if (id < 0 || id > MAX_ID) errors.add('RangeError')
    const encoded =
        errors.size === 0
            ? { returned: (typeId ?? 0) * TYPE_SPAN + (id as number) + 0 }
            : errors.size === 1
              ? { threw: [...errors][0] }
              : { oneOf: [...errors].map((threw) => ({ threw })) }
    return [
        ['encode', encoded],
        ['TAG_TYPES', TABLE],
    ]
}
const ENCODE_STATES = [
    'by name',
    'by ID',
    'largest',
    'type unknown',
    'inherited name',
    'ID not a safe integer',
    'ID out of range',
    'both wrong',
] as const
oracleProperty<EncodeHistory, readonly Entry[]>({
    id: 'tags/encode',
    owns: ['src/tags.ts'],
    law: {
        statement:
            'For every type (a name, a number, another string or no number or string at all) and object ID, encodeTagNumber(type, id) returns the type ID times 2^28 plus the object ID when the type is one of theme (0), genre (1), keyword (2), game (3) or player_perspective (4) by its name or its ID and the object ID is a safe integer from 0 to 268435455; it throws a TypeError when the type is none of them (an inherited property name such as "toString" included) or the object ID is no safe integer, and a RangeError when the object ID is a safe integer out of that range, either one when the type is wrong too. TAG_TYPES maps exactly those five names to their IDs and is frozen.',
        authority:
            'IGDB API docs "Tag Numbers" (https://api-docs.igdb.com/#tag-numbers: type IDs and the 28-bit object ID, "Genre (1) + Shooter (5) = 268435461"); JSDoc of encodeTagNumber (@throws TypeError for an unknown type or an ID that is no integer, RangeError for an ID outside 0–268435455) and TAG_TYPES; tests/tags.test.ts "encodes and decodes official IGDB Tag Number examples", "rejects invalid types, out-of-range IDs, and unknown tag numbers", "freezes TAG_TYPES".',
        limits: 'Which error is thrown when both the type and the object ID are wrong, and the messages, are outside the law (maintainer decision B6).',
    },
    histories: {
        arbitrary: encodeHistory,
        runs: 400,
        fixedSeeds: SEEDS,
        states: ENCODE_STATES,
        constructed: [
            { name: 'genre shooter', enters: ['by name'], build: () => ({ type: 'genre', id: 5 }) },
            { name: 'keyword moba', enters: ['by name'], build: () => ({ type: 'keyword', id: 148 }) },
            { name: 'game by ID', enters: ['by ID'], build: () => ({ type: 3, id: 1942 }) },
            {
                name: 'largest',
                enters: ['largest', 'by name'],
                build: () => ({ type: 'player_perspective', id: MAX_ID }),
            },
            { name: 'type unknown', enters: ['type unknown'], build: () => ({ type: 5, id: 1 }) },
            {
                name: 'inherited name',
                enters: ['inherited name', 'type unknown'],
                build: () => ({ type: 'toString', id: 1 }),
            },
            { name: 'ID not an integer', enters: ['ID not a safe integer'], build: () => ({ type: 'genre', id: 1.5 }) },
            { name: 'ID beyond 28 bits', enters: ['ID out of range'], build: () => ({ type: 'game', id: TYPE_SPAN }) },
            { name: 'negative ID', enters: ['ID out of range'], build: () => ({ type: 0, id: -1 }) },
            {
                name: 'both wrong',
                enters: ['both wrong', 'type unknown', 'ID out of range'],
                build: () => ({ type: 'unknown', id: -1 }),
            },
        ],
    },
    reached: (history) => {
        const type = valueOf(history.type)
        const id = valueOf(history.id)
        const typeId = typeIdOf(type)
        const states = new Set<string>()
        if (typeId !== undefined) states.add(typeof type === 'string' ? 'by name' : 'by ID')
        else states.add('type unknown')
        if (typeof type === 'string' && typeId === undefined && type in {}) states.add('inherited name')
        if (!isSafeInteger(id)) states.add('ID not a safe integer')
        else if (id < 0 || id > MAX_ID) states.add('ID out of range')
        else if (id === MAX_ID) states.add('largest')
        if (typeId === undefined && (!isSafeInteger(id) || id < 0 || id > MAX_ID)) states.add('both wrong')
        return [...states]
    },
    model: encodeModel,
    driver: async (history, observe) => {
        const tags = await loadTags(observe)
        if (!tags) return
        observe(
            'encode',
            outcome(() => tags.encodeTagNumber(valueOf(history.type) as never, valueOf(history.id) as never)),
        )
        observe('TAG_TYPES', { frozen: Object.isFrozen(tags.TAG_TYPES), entries: Object.entries(tags.TAG_TYPES) })
    },
    check: (_history, observations, expected) =>
        compareTrace('tags/encode', observations, settleChoices(observations, expected)),
    calibrations: [
        {
            name: 'the type shifted by 27 bits',
            law: 'tags/encode',
            history: { constructed: 'genre shooter' },
            corrupt: (trace) => replaceAt(trace, 'encode', () => ({ returned: 2 ** 27 + 5 })),
        },
        {
            name: 'an inherited name taken for a type',
            law: 'tags/encode',
            history: { constructed: 'inherited name' },
            corrupt: (trace) => replaceAt(trace, 'encode', () => ({ returned: 1 })),
        },
        {
            name: 'TAG_TYPES left open',
            law: 'tags/encode',
            history: { constructed: 'genre shooter' },
            corrupt: (trace) => replaceAt(trace, 'TAG_TYPES', () => ({ ...TABLE, frozen: false })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Decoding.

type DecodeHistory = { readonly tagNumber: Value<number> }
const decodeHistory: fc.Arbitrary<DecodeHistory> = fc.record({
    tagNumber: fc.oneof(
        { weight: 5, arbitrary: fc.integer({ min: 0, max: 5 * TYPE_SPAN - 1 }) },
        { weight: 2, arbitrary: fc.integer({ min: 5 * TYPE_SPAN, max: 2 ** 31 - 1 }) },
        {
            weight: 2,
            arbitrary: fc.constantFrom(
                268_435_461,
                536_871_060,
                0,
                -0,
                5 * TYPE_SPAN - 1,
                2 ** 31,
                2 ** 32 - 1,
                2 ** 32,
                -1,
                1.5,
                Number.NaN,
                Number.POSITIVE_INFINITY,
                2 ** 53,
            ),
        },
        { weight: 1, arbitrary: fc.integer({ min: -(2 ** 31), max: -1 }) },
        { weight: 1, arbitrary: odd },
    ),
})
function decodeModel(history: DecodeHistory): readonly Entry[] {
    const value = valueOf(history.tagNumber)
    // -0 is the tag number 0.
    const tagNumber =
        typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 2 ** 32 ? value + 0 : undefined
    const typeId = tagNumber === undefined ? undefined : Math.floor(tagNumber / TYPE_SPAN)
    const type = typeId === undefined ? undefined : NAMES[typeId]
    if (tagNumber === undefined || typeId === undefined || type === undefined)
        return [
            ['decode', { threw: 'TypeError' }],
            ['encoded back', []],
        ]
    return [
        ['decode', { returned: { type, typeId, id: tagNumber - typeId * TYPE_SPAN } }],
        ['encoded back', [tagNumber, tagNumber]],
    ]
}
oracleProperty<DecodeHistory, readonly Entry[]>({
    id: 'tags/decode',
    owns: ['src/tags.ts'],
    law: {
        statement:
            'For every value, decodeTagNumber(value) returns { type, typeId, id } with typeId the integer part of value / 2^28, type its name and id the remainder, when the value is an integer from 0 to 2^32 - 1 whose type ID names a type (0 to 4), and that type and object ID encode back to the value by name and by ID; it throws a TypeError for anything else: another type ID, a number out of that range or no integer, or no number at all.',
        authority:
            'IGDB API docs "Tag Numbers" (https://api-docs.igdb.com/#tag-numbers); JSDoc of decodeTagNumber (@throws TypeError when the value is no non-negative 32-bit integer or carries an unknown type ID); tests/tags.test.ts "encodes and decodes official IGDB Tag Number examples", "rejects invalid types, out-of-range IDs, and unknown tag numbers".',
        limits: 'The messages are outside the law (maintainer decision B6).',
    },
    histories: {
        arbitrary: decodeHistory,
        runs: 400,
        fixedSeeds: SEEDS,
        states: ['decoded', 'largest', 'unknown type ID', 'beyond 32 bits', 'negative', 'not an integer', 'no number'],
        constructed: [
            { name: 'genre shooter', enters: ['decoded'], build: () => ({ tagNumber: 268_435_461 }) },
            { name: 'largest', enters: ['decoded', 'largest'], build: () => ({ tagNumber: 5 * TYPE_SPAN - 1 }) },
            { name: 'type ID 5', enters: ['unknown type ID'], build: () => ({ tagNumber: 5 * TYPE_SPAN }) },
            { name: 'top of 32 bits', enters: ['unknown type ID'], build: () => ({ tagNumber: 2 ** 32 - 1 }) },
            { name: 'beyond 32 bits', enters: ['beyond 32 bits'], build: () => ({ tagNumber: 2 ** 32 }) },
            { name: 'negative', enters: ['negative'], build: () => ({ tagNumber: -1 }) },
            { name: 'not an integer', enters: ['not an integer'], build: () => ({ tagNumber: 1.5 }) },
            { name: 'a numeric object', enters: ['no number'], build: () => ({ tagNumber: { odd: 'valueOf 5' } }) },
            { name: 'a numeric string', enters: ['no number'], build: () => ({ tagNumber: { odd: 'text 5' } }) },
        ],
    },
    reached: ({ tagNumber }) => {
        const value = valueOf(tagNumber)
        if (typeof value !== 'number') return ['no number']
        if (!Number.isInteger(value)) return ['not an integer']
        if (value < 0) return ['negative']
        if (value >= 2 ** 32) return ['beyond 32 bits']
        if (value >= 5 * TYPE_SPAN) return ['unknown type ID']
        return value === 5 * TYPE_SPAN - 1 ? ['decoded', 'largest'] : ['decoded']
    },
    model: decodeModel,
    driver: async ({ tagNumber }, observe) => {
        const tags = await loadTags(observe)
        if (!tags) return
        const decoded = outcome(() => tags.decodeTagNumber(valueOf(tagNumber) as never))
        observe('decode', decoded)
        const parts =
            'returned' in decoded ? (decoded.returned as ReturnType<TagsModule['decodeTagNumber']>) : undefined
        observe(
            'encoded back',
            parts === undefined
                ? []
                : [tags.encodeTagNumber(parts.type, parts.id), tags.encodeTagNumber(parts.typeId, parts.id)],
        )
    },
    check: (_history, observations, expected) => compareTrace('tags/decode', observations, expected),
    calibrations: [
        {
            name: 'an unknown type ID decoded',
            law: 'tags/decode',
            history: { constructed: 'type ID 5' },
            corrupt: (trace) => replaceAt(trace, 'decode', () => ({ returned: { type: undefined, typeId: 5, id: 0 } })),
        },
        {
            name: 'the object ID cut to 27 bits',
            law: 'tags/decode',
            history: { constructed: 'largest' },
            corrupt: (trace) =>
                replaceAt(trace, 'decode', () => ({
                    returned: { type: 'player_perspective', typeId: 4, id: 2 ** 27 - 1 },
                })),
        },
    ],
})
