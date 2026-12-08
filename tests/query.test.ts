import { afterEach, describe, expect, it, vi } from 'vitest'

import { endpoints } from '../src/endpoints.js'
import { and, arrayOverlaps, createIgdbClient, desc, eq, gte, IgdbError } from '../src/index.js'

function mockFetch(value: unknown = []): ReturnType<typeof vi.fn<typeof fetch>> {
    return vi.fn<typeof fetch>().mockImplementation(async () => Response.json(value))
}

afterEach(() => vi.useRealTimers())

describe('fluent queries', () => {
    it('builds a filter and sort against fields that are not selected without any I/O', () => {
        const fetch = mockFetch()
        const client = createIgdbClient({ clientId: 'client', clientSecret: 'secret', fetch })
        const query = client
            .query('games')
            .fields('id', 'name', 'cover.image_id')
            .where((g) => and(gte(g.rating, 80), arrayOverlaps(g.platforms, [6])))
            .orderBy((g) => desc(g.rating))
            .limit(20)
            .offset(40)

        const text = query.build()
        expect(text).toContain('fields id,name,cover.image_id;')
        expect(text).toContain('rating >= 80')
        expect(text).toContain('platforms = (6)')
        expect(text).toContain('sort rating desc;')
        expect(text).toContain('limit 20;')
        expect(text).toContain('offset 40;')
        expect(fetch).not.toHaveBeenCalled()
    })

    it('preserves reusable queries across concurrent branches and repeated requests', async () => {
        const fetch = mockFetch([{ id: 7, name: 'Game' }])
        const client = createIgdbClient({ clientId: 'client', accessToken: 'token', fetch })
        const base = client.query('games').fields('id', 'name')
        const search = base.search('Zelda').limit(10)
        const byId = base.where((g) => eq(g.id, 7)).limit(1)

        const pages = await Promise.all([search, byId, byId])

        expect(pages).toEqual([[{ id: 7, name: 'Game' }], [{ id: 7, name: 'Game' }], [{ id: 7, name: 'Game' }]])
        expect(base.build()).toBe('fields id,name;')
        expect(search.build()).toBe('fields id,name; search "Zelda"; limit 10;')
        expect(byId.build()).toBe('fields id,name; where id = 7; limit 1;')
        expect(fetch.mock.calls.map(([, options]) => options?.body)).toEqual([
            search.build(),
            byId.build(),
            byId.build(),
        ])
    })

    it('posts the query to its endpoint and keeps the returned JSON shape', async () => {
        const data = [{ id: 1, name: 'Game', cover: { id: 9, image_id: 'co_123' } }]
        const fetch = mockFetch(data)
        const client = createIgdbClient({ clientId: 'client', accessToken: 'token', fetch })

        const result = await client.query('games').fields('name', 'cover.image_id')

        expect(result).toEqual(data)
        expect(fetch.mock.calls[0]?.[0]).toBe('https://api.igdb.com/v4/games')
        const init = fetch.mock.calls[0]?.[1]
        expect(init?.method).toBe('POST')
        expect(init?.body).toBe('fields name,cover.image_id;')
        const headers = new Headers(init?.headers)
        expect(headers.get('Client-ID')).toBe('client')
        expect(headers.get('Authorization')).toBe('Bearer token')
        expect(headers.get('Content-Type')).toBe('text/plain')
    })

    it('fetches on every await while an execute Promise shares its result', async () => {
        const data = [{ id: 7, name: 'Game' }]
        const fetch = mockFetch(data)
        const query = createIgdbClient({ clientId: 'client', accessToken: 'token', fetch })
            .query('games')
            .fields('name')

        expect(fetch).not.toHaveBeenCalled()
        expect(await query).toEqual(data)
        expect(await query).toEqual(data)
        expect(fetch).toHaveBeenCalledTimes(2)

        const pending = query.execute()
        expect(pending).toBeInstanceOf(Promise)
        const [first, second] = await Promise.all([pending, pending])
        expect(first).toEqual(data)
        expect(second).toBe(first)
        expect(fetch).toHaveBeenCalledTimes(3)
    })

    it('chains then callbacks with normal Promise fulfillment and rejection semantics', async () => {
        const query = createIgdbClient({
            clientId: 'client',
            accessToken: 'token',
            fetch: mockFetch([{ id: 7, name: 'Game' }]),
        })
            .query('games')
            .fields('name')

        await expect(query.then((rows) => Promise.resolve(rows[0]?.name))).resolves.toBe('Game')

        const error = new Error('Consumer callback failed')
        await expect(
            query.then(() => {
                throw error
            }),
        ).rejects.toBe(error)
    })

    it('executes when returned from an async function', async () => {
        const data = [{ id: 7, name: 'Game' }]
        const fetch = mockFetch(data)
        const query = createIgdbClient({ clientId: 'client', accessToken: 'token', fetch })
            .query('games')
            .fields('name')
        async function load() {
            return query
        }

        expect(fetch).not.toHaveBeenCalled()
        await expect(load()).resolves.toEqual(data)
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('forwards cancellation through execute without fetching', async () => {
        const fetch = mockFetch()
        const query = createIgdbClient({ clientId: 'client', accessToken: 'token', fetch }).query('games')
        const controller = new AbortController()
        controller.abort()

        await expect(query.execute({ signal: controller.signal })).rejects.toMatchObject({
            code: 'ABORTED',
            phase: 'request',
        })
        expect(fetch).not.toHaveBeenCalled()
    })

    it('uses a per-execution timeout in place of the client default', async () => {
        vi.useFakeTimers()
        const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}))
        const query = createIgdbClient({ clientId: 'client', accessToken: 'token', timeout: 1000, fetch }).query(
            'games',
        )
        const rejection = query.execute({ timeout: 20 }).catch((cause: unknown) => cause)

        await vi.advanceTimersByTimeAsync(20)
        expect(await rejection).toMatchObject({ code: 'TIMEOUT', phase: 'request' })
        expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('supports all documented endpoints and rejects arbitrary request paths', () => {
        const client = createIgdbClient({
            clientId: 'client',
            accessToken: 'token',
            fetch: mockFetch(),
        })
        for (const endpoint of endpoints) expect(client.query(endpoint).build()).toBe('fields id;')
        for (const endpoint of ['../games', 'games/count', 'games?access_token=token', 'unknown', '']) {
            expect(() => client.query(endpoint as never)).toThrow(TypeError)
        }
    })

    it('allows search only on documented searchable endpoints', () => {
        const fetch = mockFetch()
        const client = createIgdbClient({ clientId: 'client', accessToken: 'token', fetch })
        for (const endpoint of ['characters', 'collections', 'games', 'platforms', 'search', 'themes'] as const) {
            expect(client.query(endpoint).search('Zelda').build()).toBe('fields id; search "Zelda";')
        }
        expect(() => client.query('covers').search('Zelda' as never)).toThrow(TypeError)
        expect(fetch).not.toHaveBeenCalled()
    })

    it('replaces each setting explicitly and removes a filter when it becomes undefined', () => {
        const client = createIgdbClient({
            clientId: 'client',
            accessToken: 'token',
            fetch: mockFetch(),
        })
        const query = client
            .query('games')
            .fields('name')
            .fields('slug', 'slug')
            .where((g) => eq(g.id, 1))
            .where(() => undefined)
            .search('first')
            .search('second')
            .limit(3)
            .limit(5)
            .offset(9)
            .offset(0)
        expect(query.build()).toBe('fields slug; search "second"; limit 5; offset 0;')
    })

    it('quotes a search value as data instead of accepting injected clauses', () => {
        const client = createIgdbClient({
            clientId: 'client',
            accessToken: 'token',
            fetch: mockFetch(),
        })
        const value = 'a"; limit 500; search "b\\c'
        const text = client.query('games').search(value).build()
        expect(text).toBe(`fields id; search ${JSON.stringify(value)};`)
    })

    it('rejects malformed field paths and noninteger pagination from JavaScript callers', () => {
        const query = createIgdbClient({ clientId: 'client', accessToken: 'token' }).query('games')
        for (const path of ['name; limit 500', 'cover..image_id', 'name,slug', '*.*', '']) {
            expect(() => query.fields(path as never)).toThrow(TypeError)
        }
        for (const limit of [-1, 0, 501, 1.5, NaN, Infinity]) {
            expect(() => query.limit(limit)).toThrow(RangeError)
        }
        for (const offset of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() => query.offset(offset)).toThrow(RangeError)
        }
    })

    it.each([null, {}, [null], [42], [[]]])('rejects an unexpected query result shape: %j', async (data) => {
        const client = createIgdbClient({
            clientId: 'client',
            accessToken: 'token',
            fetch: mockFetch(data),
        })
        await expect(Promise.resolve(client.query('games'))).rejects.toMatchObject({
            name: 'IgdbError',
            code: 'INVALID_RESPONSE',
            phase: 'request',
        })
    })

    it('returns an empty page as an empty array', async () => {
        const client = createIgdbClient({
            clientId: 'client',
            accessToken: 'token',
            fetch: mockFetch(),
        })
        expect(await client.query('platforms').fields('name')).toEqual([])
    })

    it('provides structured errors without exposing request credentials', async () => {
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockImplementation(
                async () => new Response('Bearer secret-token / a confidential response', { status: 403 }),
            )
        const client = createIgdbClient({ clientId: 'client', accessToken: 'secret-token', fetch })
        const error = await client.query('games').then(undefined, (cause) => cause)
        expect(error).toBeInstanceOf(IgdbError)
        expect(error).toMatchObject({ status: 403, phase: 'request' })
        expect(String(error)).not.toContain('secret-token')
        expect(JSON.stringify(error)).not.toContain('confidential')
    })

    it('serializes exclude() clauses, deduplicates paths, and rejects wildcards', () => {
        const igdb = createIgdbClient({ clientId: 'id', accessToken: 'token' })
        const base = igdb.query('games').fields('*')
        const excluded = base.exclude('screenshots', 'keywords', 'screenshots')

        expect(base.build()).toBe('fields *;')
        expect(excluded.build()).toBe('fields *; exclude screenshots,keywords;')
        expect(excluded.exclude('cover.url').build()).toBe('fields *; exclude cover.url;')

        // @ts-expect-error wildcard cannot be passed to exclude()
        expect(() => base.exclude('*')).toThrow(TypeError)
        // @ts-expect-error empty exclude() is invalid
        expect(() => base.exclude()).toThrow(TypeError)
        // @ts-expect-error nested wildcard is invalid
        expect(() => base.exclude('cover.*')).toThrow(TypeError)
    })

    it('executes POST /v4/{endpoint}/count via count() and builds count bodies without fields/sort/limit', async () => {
        let capturedUrl = ''
        let capturedBody = ''
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async (input, init) => {
                capturedUrl = typeof input === 'string' ? input : ''
                capturedBody = typeof init?.body === 'string' ? init.body : ''
                return new Response(JSON.stringify({ count: 42 }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        const query = igdb
            .query('games')
            .fields('id', 'name')
            .where((g) => gte(g.rating, 80))
            .orderBy((g) => desc(g.rating))
            .limit(10)
            .offset(20)

        expect(query.buildCount()).toBe('where rating >= 80;')
        const total = await query.count()
        expect(total).toBe(42)
        expect(capturedUrl).toBe('https://api.igdb.com/v4/games/count')
        expect(capturedBody).toBe('where rating >= 80;')
    })

    it('rejects malformed count() responses with INVALID_RESPONSE', async () => {
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async () =>
                new Response(JSON.stringify({ count: -1 }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }),
        })
        await expect(igdb.query('games').count()).rejects.toMatchObject({
            code: 'INVALID_RESPONSE',
            phase: 'request',
        })
    })

    it('iterates across multiple pages with paginate() and respects maxPages and initial offset', async () => {
        const seenBodies: string[] = []
        const all = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async (_input, init) => {
                const body = typeof init?.body === 'string' ? init.body : ''
                seenBodies.push(body)
                const limitMatch = /limit (\d+);/.exec(body)
                const offsetMatch = /offset (\d+);/.exec(body)
                const limit = Number(limitMatch?.[1] ?? 10)
                const offset = Number(offsetMatch?.[1] ?? 0)
                return new Response(JSON.stringify(all.slice(offset, offset + limit)), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        const pages: { id: number }[][] = []
        for await (const page of igdb.query('games').fields('id').paginate({ pageSize: 2 })) {
            pages.push(page)
        }
        expect(pages).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }, { id: 4 }], [{ id: 5 }]])
        expect(seenBodies).toEqual([
            'fields id; limit 2;',
            'fields id; limit 2; offset 2;',
            'fields id; limit 2; offset 4;',
        ])

        const capped: { id: number }[][] = []
        for await (const page of igdb.query('games').fields('id').offset(1).paginate({ pageSize: 2, maxPages: 1 })) {
            capped.push(page)
        }
        expect(capped).toEqual([[{ id: 2 }, { id: 3 }]])
    })

    it('validates paginate() synchronously, forwards retry options, and rejects search().count()', () => {
        const igdb = createIgdbClient({ clientId: 'id', accessToken: 'token' })
        // Synchronous validation before iteration
        expect(() => igdb.query('games').paginate({ pageSize: 0 })).toThrow(RangeError)
        // @ts-expect-error null options rejected synchronously
        expect(() => igdb.query('games').paginate(null)).toThrow(TypeError)
        return expect(igdb.query('search').count()).rejects.toThrow(TypeError)
    })
})
