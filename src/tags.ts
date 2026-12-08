// Browser-safe IGDB Tag Number helpers. Keep this module free of imports so it builds as a standalone bundle.

const MAX_OBJECT_ID = (1 << 28) - 1 // 268_435_455

/** Supported IGDB Tag Number entity types and their 4-bit type IDs. */
export const TAG_TYPES = {
    theme: 0,
    genre: 1,
    keyword: 2,
    game: 3,
    player_perspective: 4,
} as const

/** Tag Number entity type name. */
export type IgdbTagType = keyof typeof TAG_TYPES

/** Tag Number 4-bit numeric type ID (`0`–`4`). */
export type IgdbTagTypeId = (typeof TAG_TYPES)[IgdbTagType]

/** Decoded representation of an IGDB 32-bit Tag Number. */
export interface DecodedIgdbTagNumber {
    /** Entity type name (`'theme'`, `'genre'`, `'keyword'`, `'game'`, or `'player_perspective'`). */
    readonly type: IgdbTagType
    /** 4-bit numeric type ID (`0`–`4`). */
    readonly typeId: IgdbTagTypeId
    /** 28-bit IGDB entity ID (`0`–`268_435_455`). */
    readonly id: number
}

const TYPE_BY_ID: Readonly<Record<number, IgdbTagType>> = {
    0: 'theme',
    1: 'genre',
    2: 'keyword',
    3: 'game',
    4: 'player_perspective',
}

/**
 * Encode an IGDB entity type and object ID into a 32-bit Tag Number (`(typeId << 28) | objectId`)
 * for fast filtering on `games.tags`.
 *
 * @param type - Entity type name (`'theme' | 'genre' | 'keyword' | 'game' | 'player_perspective'`) or numeric type ID (`0`–`4`).
 * @param id - Non-negative integer IGDB object ID (`0`–`268_435_455`).
 * @returns The 32-bit IGDB Tag Number.
 * @throws {TypeError} When `type` is unknown or `id` is not an integer.
 * @throws {RangeError} When `id` is outside the 28-bit range (`0`–`268_435_455`).
 * @example
 * ```ts
 * import { encodeTagNumber } from '@liry24/igdb/tags'
 *
 * const shooterTag = encodeTagNumber('genre', 5) // 268435461
 * // Use in a query: igdb.query('games').where((g) => arrayOverlaps(g.tags, [shooterTag]))
 * ```
 * @see https://api-docs.igdb.com/#tag-numbers
 */
export function encodeTagNumber(type: IgdbTagType | IgdbTagTypeId, id: number): number {
    let typeId: number | undefined
    if (typeof type === 'string') {
        typeId = Object.hasOwn(TAG_TYPES, type) ? TAG_TYPES[type] : undefined
    } else if (typeof type === 'number' && Number.isInteger(type) && Object.hasOwn(TYPE_BY_ID, type)) {
        typeId = type
    }
    if (typeId === undefined) {
        throw new TypeError('Unknown IGDB tag type.')
    }
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
        throw new TypeError('IGDB tag object id must be a safe integer.')
    }
    if (id < 0 || id > MAX_OBJECT_ID) {
        throw new RangeError(`IGDB tag object id must be between 0 and ${MAX_OBJECT_ID}.`)
    }
    return ((typeId << 28) | id) >>> 0
}

/**
 * Decode a 32-bit IGDB Tag Number back into its entity type, numeric type ID, and 28-bit object ID.
 *
 * @param tagNumber - 32-bit IGDB Tag Number from `games.tags`.
 * @returns Decoded `{ type, typeId, id }`.
 * @throws {TypeError} When `tagNumber` is not a non-negative 32-bit integer or carries an unknown type ID.
 * @example
 * ```ts
 * import { decodeTagNumber } from '@liry24/igdb/tags'
 *
 * decodeTagNumber(268435461) // { type: 'genre', typeId: 1, id: 5 }
 * ```
 * @see https://api-docs.igdb.com/#tag-numbers
 */
export function decodeTagNumber(tagNumber: number): DecodedIgdbTagNumber {
    if (typeof tagNumber !== 'number' || !Number.isSafeInteger(tagNumber) || tagNumber < 0 || tagNumber > 0xffff_ffff) {
        throw new TypeError('tagNumber must be a non-negative 32-bit integer.')
    }
    const typeId = tagNumber >>> 28
    const type = TYPE_BY_ID[typeId]
    if (type === undefined) {
        throw new TypeError(`Unknown IGDB tag type ID: ${typeId}.`)
    }
    const id = tagNumber & MAX_OBJECT_ID
    return {
        type,
        typeId: TAG_TYPES[type],
        id,
    }
}
