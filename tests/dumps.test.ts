import { describe, expect, it } from 'vitest'

import { createIgdbDumps } from '../src/dumps.js'
import { createIgdbClient } from '../src/index.js'

describe('client.dumps (Data Partner API)', () => {
    it('fetches available dumps via GET /v4/dumps and endpoint metadata via GET /v4/dumps/{endpoint}', async () => {
        const urls: string[] = []
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async (input) => {
                const url = typeof input === 'string' ? input : ''
                urls.push(url)
                if (url.endsWith('/dumps')) {
                    return new Response(
                        JSON.stringify([
                            { endpoint: 'games', file_name: '1700000000_games.csv', updated_at: 1_700_000_000 },
                        ]),
                        { status: 200, headers: { 'content-type': 'application/json' } },
                    )
                }
                return new Response(
                    JSON.stringify({
                        s3_url: 'https://s3.amazonaws.com/igdb-dumps/games.csv?sig=abc',
                        endpoint: 'games',
                        file_name: '1700000000_games.csv',
                        size_bytes: 123_456,
                        updated_at: 1_700_000_000,
                        schema_version: '2026-10-01',
                        schema: { id: 'bigint', name: 'string' },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                )
            },
        })

        const list = await createIgdbDumps(igdb).list()
        expect(list).toEqual([{ endpoint: 'games', file_name: '1700000000_games.csv', updated_at: 1_700_000_000 }])

        const detail = await createIgdbDumps(igdb).get('games')
        expect(detail.s3_url).toBe('https://s3.amazonaws.com/igdb-dumps/games.csv?sig=abc')
        expect(detail.schema_version).toBe('2026-10-01')
        expect(urls).toEqual(['https://api.igdb.com/v4/dumps', 'https://api.igdb.com/v4/dumps/games'])

        // @ts-expect-error invalid endpoint name
        await expect(createIgdbDumps(igdb).get('not_an_endpoint')).rejects.toThrow(TypeError)
    })

    it('rejects search endpoint and validates dump payload fields strictly', async () => {
        const igdbBadS3 = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async () =>
                new Response(
                    JSON.stringify({
                        s3_url: 'http://insecure.example.com/dump.csv',
                        endpoint: 'games',
                        file_name: 'games.csv',
                        updated_at: 1_700_000_000,
                        schema_version: '1',
                        schema: { id: 'bigint' },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                ),
        })
        await expect(createIgdbDumps(igdbBadS3).get('search')).rejects.toThrow(TypeError)
        await expect(createIgdbDumps(igdbBadS3).get('games')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })

        const igdbBadFile = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async () =>
                new Response(JSON.stringify([{ endpoint: 'games', file_name: '../etc/passwd', updated_at: 1 }]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }),
        })
        await expect(createIgdbDumps(igdbBadFile).list()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    })
})
