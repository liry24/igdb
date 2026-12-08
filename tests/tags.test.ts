import { describe, expect, it } from 'vitest'

import { decodeTagNumber, encodeTagNumber, TAG_TYPES } from '../src/tags.js'

describe('@liry24/igdb/tags', () => {
    it('encodes and decodes official IGDB Tag Number examples', () => {
        // Official IGDB docs: Genre (1) + Shooter (5) => 268435461
        expect(encodeTagNumber('genre', 5)).toBe(268_435_461)
        expect(encodeTagNumber(TAG_TYPES.genre, 5)).toBe(268_435_461)
        expect(decodeTagNumber(268_435_461)).toEqual({ type: 'genre', typeId: 1, id: 5 })

        // Official IGDB docs: Keyword (2) + moba (148) => 536871060
        expect(encodeTagNumber('keyword', 148)).toBe(536_871_060)
        expect(decodeTagNumber(536_871_060)).toEqual({ type: 'keyword', typeId: 2, id: 148 })

        expect(encodeTagNumber('theme', 1)).toBe(1)
        expect(decodeTagNumber(1)).toEqual({ type: 'theme', typeId: 0, id: 1 })
        expect(encodeTagNumber('game', 1942)).toBe((3 << 28) | 1942)
        expect(encodeTagNumber('player_perspective', 2)).toBe((4 << 28) | 2)
        expect(decodeTagNumber((4 << 28) | 2)).toEqual({ type: 'player_perspective', typeId: 4, id: 2 })
    })

    it('rejects invalid types, out-of-range IDs, and unknown tag numbers', () => {
        // @ts-expect-error invalid tag type string
        expect(() => encodeTagNumber('unknown', 1)).toThrow(TypeError)
        expect(() => encodeTagNumber('genre', -1)).toThrow(RangeError)
        expect(() => encodeTagNumber('genre', 1 << 28)).toThrow(RangeError)
        expect(() => encodeTagNumber('genre', 1.5)).toThrow(TypeError)
        expect(() => decodeTagNumber(-1)).toThrow(TypeError)
        expect(() => decodeTagNumber(5 << 28)).toThrow(TypeError)
    })

    it('freezes TAG_TYPES', () => {
        expect(Object.isFrozen(TAG_TYPES)).toBe(true)
    })
})
