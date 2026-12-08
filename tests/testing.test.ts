import { afterEach, describe, expect, it, vi } from 'vitest'

import { createIgdbEmulator } from '../src/emulator.js'
import { IgdbError } from '../src/index.js'
import { resetIgdbEmulator, setIgdbEmulator } from '../src/testing.js'
import { igdbErrors, useIgdbMode, useIgdbQuery } from '../src/vitehub.js'

const { defineCachedFunction } = vi.hoisted(() => ({
    defineCachedFunction: vi.fn<(...args: unknown[]) => never>(() => {
        throw new Error('vite-hub/cache must not be used while a testing emulator is installed')
    }),
}))

vi.mock('vite-hub/cache', () => ({ defineCachedFunction }))

afterEach(() => {
    resetIgdbEmulator()
})

describe('setIgdbEmulator()', () => {
    it('routes useIgdb() clients to the installed emulator ahead of live credentials', async () => {
        const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json([{ id: 99 }]))
        // Created before the emulator is installed, as module-scope app code would be.
        const opts = { clientId: 'cid', accessToken: 'tok', emulator: false, env: {}, fetch: fetchMock } as const
        expect(useIgdbMode(opts)).toBe('live')

        setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 1, name: 'Injected' }] } })
        expect(useIgdbMode(opts)).toBe('emulator')
        expect(await useIgdbQuery('games', opts).fields('name').limit(1)).toEqual([
            undefined,
            [{ id: 1, name: 'Injected' }],
        ])
        expect(fetchMock).not.toHaveBeenCalled()

        resetIgdbEmulator()
        expect(useIgdbMode(opts)).toBe('live')
        expect(await useIgdbQuery('games', opts).limit(1)).toEqual([undefined, [{ id: 99 }]])
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('accepts an emulator instance, returns it, and lets a later call replace it', async () => {
        const first = createIgdbEmulator({ mode: 'replace', data: { games: [{ id: 2, name: 'First' }] } })
        expect(setIgdbEmulator(first)).toBe(first)
        const envOpts = { env: {} } as const
        expect(await useIgdbQuery('games', envOpts).fields('name').limit(1)).toEqual([
            undefined,
            [{ id: 2, name: 'First' }],
        ])

        setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 3, name: 'Second' }] } })
        expect(await useIgdbQuery('games', envOpts).fields('name').limit(1)).toEqual([
            undefined,
            [{ id: 3, name: 'Second' }],
        ])
    })

    it('defaults to built-in fixtures and bypasses query.cache()', async () => {
        setIgdbEmulator()
        const [error, rows] = await useIgdbQuery('games', { clientId: 'cid', accessToken: 'tok', env: {} })
            .fields('slug')
            .search('sf6')
            .limit(1)
            .cache({ maxAge: 60 })
        expect(error).toBeUndefined()
        expect(rows?.[0]?.slug).toBe('street-fighter-6')
        expect(defineCachedFunction).not.toHaveBeenCalled()
    })

    it('surfaces injected IgdbError failures as Result errors', async () => {
        setIgdbEmulator({
            onQuery: () => {
                throw new IgdbError('HTTP_ERROR', 'request', { status: 429, retryAfter: 5 })
            },
        })
        const [error, rows] = await useIgdbQuery('games', { env: {} }).limit(1)
        expect(rows).toBeUndefined()
        expect(igdbErrors.IGDB_RATE_LIMITED.is(error)).toBe(true)
        expect(error?.data).toEqual({ status: 429, retryAfter: 5 })
    })

    it('rejects values that are neither an emulator nor emulator options', () => {
        // @ts-expect-error A string is not an emulator.
        expect(() => setIgdbEmulator('fixtures')).toThrow(TypeError)
        // @ts-expect-error null is not an emulator.
        expect(() => setIgdbEmulator(null)).toThrow(TypeError)
    })
})
