import { describe, expect, it } from 'vitest'

import { igdbImageUrl, type IgdbImageSize } from '../src/images.js'

const base = 'https://images.igdb.com/igdb/image/upload'

describe('igdbImageUrl()', () => {
    it('builds a URL from an image_id', () => {
        expect(igdbImageUrl('co1wyy', 'cover_big')).toBe(`${base}/t_cover_big/co1wyy.jpg`)
        expect(igdbImageUrl('sc6abc', 'screenshot_huge_2x')).toBe(`${base}/t_screenshot_huge_2x/sc6abc.jpg`)
        expect(igdbImageUrl('co1wyy', 'original', { format: 'webp' })).toBe(`${base}/t_original/co1wyy.webp`)
        expect(igdbImageUrl('co1wyy', '1080p', { format: 'png' })).toBe(`${base}/t_1080p/co1wyy.png`)
    })

    it('replaces the size of an existing IGDB image URL', () => {
        expect(igdbImageUrl('//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg', 'cover_big')).toBe(
            `${base}/t_cover_big/co1wyy.jpg`,
        )
        expect(igdbImageUrl('https://images.igdb.com/igdb/image/upload/t_cover_small_2x/co1wyy.png', 'thumb')).toBe(
            `${base}/t_thumb/co1wyy.jpg`,
        )
        expect(igdbImageUrl('http://images.igdb.com/igdb/image/upload/t_720p/sc1.webp', '720p_2x')).toBe(
            `${base}/t_720p_2x/sc1.jpg`,
        )
    })

    it('returns undefined for missing, malformed, or foreign values', () => {
        const rejected: unknown[] = [
            undefined,
            null,
            '',
            ' co1wyy',
            'co1wyy\n',
            '../co1wyy',
            'co1wyy.jpg',
            'co1wyy?x=1',
            'a'.repeat(65),
            42,
            '//images.igdb.com.evil.test/igdb/image/upload/t_thumb/co1wyy.jpg',
            'https://evil.test/igdb/image/upload/t_thumb/co1wyy.jpg',
            '//images.igdb.com/igdb/image/upload/t_thumb/../co1wyy.jpg',
            '//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg?x=1',
            'javascript://images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg',
        ]
        for (const value of rejected) {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Exercise runtime guards with untyped input.
            expect(igdbImageUrl(value as string | undefined, 'thumb'), String(value)).toBeUndefined()
        }
    })

    it('throws TypeError for an unknown size or format', () => {
        // @ts-expect-error Unknown sizes are rejected at compile time.
        expect(() => igdbImageUrl('co1wyy', 'huge')).toThrow(TypeError)
        // @ts-expect-error original has no 2x variant.
        expect(() => igdbImageUrl('co1wyy', 'original_2x')).toThrow(TypeError)
        // @ts-expect-error Double _2x suffixes are rejected.
        expect(() => igdbImageUrl('co1wyy', 'cover_big_2x_2x')).toThrow(TypeError)
        // @ts-expect-error Unknown formats are rejected at compile time.
        expect(() => igdbImageUrl('co1wyy', 'thumb', { format: 'gif' })).toThrow(TypeError)
        // Size is validated even when the image is missing, so typos surface immediately.
        // @ts-expect-error The t_ prefix is added by igdbImageUrl().
        expect(() => igdbImageUrl(undefined, 't_thumb')).toThrow(TypeError)
        const sizes: IgdbImageSize[] = ['thumb', 'thumb_2x', 'original']
        expect(sizes.map((size) => igdbImageUrl('co1', size))).toEqual([
            `${base}/t_thumb/co1.jpg`,
            `${base}/t_thumb_2x/co1.jpg`,
            `${base}/t_original/co1.jpg`,
        ])
    })

    it('supports a custom baseURL and rejects invalid baseURL values', () => {
        expect(igdbImageUrl('co1wyy', 'cover_big', { baseURL: 'https://cdn.example.com/igdb/image/upload/' })).toBe(
            'https://cdn.example.com/igdb/image/upload/t_cover_big/co1wyy.jpg',
        )
        expect(
            igdbImageUrl('//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg', 'screenshot_med', {
                baseURL: 'https://cdn.example.com/igdb/image/upload',
                format: 'webp',
            }),
        ).toBe('https://cdn.example.com/igdb/image/upload/t_screenshot_med/co1wyy.webp')
        expect(
            igdbImageUrl('https://cdn.example.com/igdb/image/upload/t_thumb/co1wyy.jpg', 'cover_big_2x', {
                baseURL: 'https://cdn.example.com/igdb/image/upload',
            }),
        ).toBe('https://cdn.example.com/igdb/image/upload/t_cover_big_2x/co1wyy.jpg')

        expect(() => igdbImageUrl('co1wyy', 'cover_big', { baseURL: 'ftp://cdn.example.com' })).toThrow(TypeError)
        expect(() => igdbImageUrl('co1wyy', 'cover_big', { baseURL: 'https://cdn.example.com/igdb?x=1' })).toThrow(
            TypeError,
        )
        expect(() => igdbImageUrl('co1wyy', 'cover_big', { baseURL: 'https://user:pass@cdn.example.com' })).toThrow(
            TypeError,
        )
        expect(() => igdbImageUrl('co1wyy', 'cover_big', { baseURL: '' })).toThrow(TypeError)
    })

    it('normalizes uppercase host, default port, and uppercase extensions and rejects trailing ?/# in baseURL', () => {
        expect(igdbImageUrl('https://IMAGES.IGDB.COM:443/igdb/image/upload/t_thumb/co1wyy.JPG', 'cover_big')).toBe(
            `${base}/t_cover_big/co1wyy.jpg`,
        )
        expect(
            igdbImageUrl('https://CDN.EXAMPLE.COM:443/igdb/image/upload/t_thumb/co1wyy.WEBP', 'cover_big', {
                baseURL: 'https://cdn.example.com/igdb/image/upload',
            }),
        ).toBe('https://cdn.example.com/igdb/image/upload/t_cover_big/co1wyy.jpg')
        expect(() => igdbImageUrl('co1wyy', 'cover_big', { baseURL: 'https://cdn.example.com/igdb?' })).toThrow(
            TypeError,
        )
        expect(() => igdbImageUrl('co1wyy', 'cover_big', { baseURL: 'https://cdn.example.com/igdb#' })).toThrow(
            TypeError,
        )
    })
})
