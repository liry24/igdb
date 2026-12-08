import { describe, expect, it } from 'vitest'

import { createIgdbEmulator } from '../src/emulator.js'
import { createIgdbClient, desc, gte } from '../src/index.js'
import { useIgdbMultiquery } from '../src/vitehub.js'

describe('client.multiquery()', () => {
    it('builds and executes a multiquery combining rows, count, and q.from()', async () => {
        let capturedUrl = ''
        let capturedBody = ''
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async (input, init) => {
                capturedUrl = typeof input === 'string' ? input : ''
                capturedBody = typeof init?.body === 'string' ? init.body : ''
                return new Response(
                    JSON.stringify([
                        { name: 'total', count: 42 },
                        { name: 'items', result: [{ id: 1, name: 'Elden Ring', rating: 96 }] },
                        { name: 'reused', result: [{ id: 2, name: 'Hades' }] },
                    ]),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                )
            },
        })

        const reused = igdb.query('games').fields('id', 'name').limit(1)
        const batch = igdb.multiquery((q) => ({
            total: q('games')
                .where((g) => gte(g.rating, 80))
                .count(),
            items: q('games')
                .fields('id', 'name', 'rating')
                .where((g) => gte(g.rating, 80))
                .orderBy((g) => desc(g.rating))
                .limit(5),
            reused: q.from(reused),
        }))

        expect(batch.build()).toBe(
            [
                'query games/count "total" { where rating >= 80; };',
                'query games "items" { fields id,name,rating; where rating >= 80; sort rating desc; limit 5; };',
                'query games "reused" { fields id,name; limit 1; };',
            ].join('\n'),
        )

        const result = await batch
        expect(capturedUrl).toBe('https://api.igdb.com/v4/multiquery')
        expect(capturedBody).toBe(batch.build())
        expect(result).toEqual({
            total: 42,
            items: [{ id: 1, name: 'Elden Ring', rating: 96 }],
            reused: [{ id: 2, name: 'Hades' }],
        })
    })

    it('rejects empty batches, >10 queries, and foreign sub-queries', () => {
        const igdb = createIgdbClient({ clientId: 'id', accessToken: 'token' })
        expect(() => igdb.multiquery(() => ({}))).toThrow(RangeError)
        expect(() =>
            igdb.multiquery((q) => ({
                q1: q('games'),
                q2: q('games'),
                q3: q('games'),
                q4: q('games'),
                q5: q('games'),
                q6: q('games'),
                q7: q('games'),
                q8: q('games'),
                q9: q('games'),
                q10: q('games'),
                q11: q('games'),
            })),
        ).toThrow(RangeError)

        let leaked: ReturnType<Parameters<typeof igdb.multiquery>[0]>['a'] | undefined
        igdb.multiquery((q) => {
            const sub = q('games')
            leaked = sub
            return { a: sub }
        })
        expect(() => igdb.multiquery(() => ({ a: leaked! }))).toThrow(TypeError)
    })

    it('runs multiquery in the emulator and through ViteHub', async () => {
        const emulator = createIgdbEmulator({
            mode: 'replace',
            data: {
                games: [
                    { id: 1, name: 'Alpha', rating: 95 },
                    { id: 2, name: 'Beta', rating: 70 },
                ],
                platforms: [{ id: 6, name: 'PC' }],
            },
        })

        const igdb = createIgdbClient({ emulator })
        const res = await igdb.multiquery((q) => ({
            topCount: q('games')
                .where((g) => gte(g.rating, 80))
                .count(),
            topGames: q('games')
                .fields('id', 'name')
                .where((g) => gte(g.rating, 80)),
            platforms: q('platforms').fields('id', 'name'),
        }))

        expect(res).toEqual({
            topCount: 1,
            topGames: [{ id: 1, name: 'Alpha' }],
            platforms: [{ id: 6, name: 'PC' }],
        })

        const [error, data] = await useIgdbMultiquery(
            (q) => ({
                total: q('games').count(),
                games: q('games').fields('id', 'name').limit(1),
            }),
            { emulator },
        )
        expect(error).toBeUndefined()
        expect(data).toEqual({
            total: 2,
            games: [{ id: 1, name: 'Alpha' }],
        })
    })

    it('rejects empty, syntax-breaking, and prototype-polluting multiquery keys', () => {
        const igdb = createIgdbClient({ clientId: 'id', accessToken: 'token' })
        expect(() => igdb.multiquery((q) => ({ '': q('games') }))).toThrow(TypeError)
        expect(() => igdb.multiquery((q) => ({ ['__proto__']: q('games') }))).toThrow(TypeError)
        expect(() => igdb.multiquery((q) => ({ 'a}; query games "b': q('games') }))).toThrow(TypeError)
        expect(() => igdb.multiquery((q) => ({ s: q('search').count() }))).toThrow(TypeError)
    })
})
