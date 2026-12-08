import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { IgdbError } from '../src/errors.js'
import { createIgdbClient, createRateLimiter, getIgdbAccessToken } from '../src/index.js'
import {
    createMemoryTokenCache,
    createTransport,
    type IgdbClientOptions,
    type IgdbTokenCache,
} from '../src/transport.js'

const tokenUrl = 'https://id.twitch.tv/oauth2/token'
const secret = 'synthetic-private-secret'
const tokenResponse = (value = 'token', seconds = 3600) =>
    Response.json({ access_token: value, expires_in: seconds, token_type: 'bearer' })

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

describe('transport authentication', () => {
    it('uses a supplied access token without fetching or refreshing credentials', async () => {
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(Response.json([{ id: 1 }]))
            .mockResolvedValueOnce(new Response(secret, { status: 401 }))
        const transport = createTransport({ clientId: 'client', accessToken: 'external-token', fetch })
        expect(await transport.request('games', 'fields id;')).toEqual([{ id: 1 }])
        expect(fetch.mock.calls[0]?.[0]).toBe('https://api.igdb.com/v4/games')
        const init = fetch.mock.calls[0]?.[1]
        expect(init).toMatchObject({ method: 'POST', body: 'fields id;', redirect: 'manual' })
        expect(new Headers(init?.headers).get('Client-ID')).toBe('client')
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer external-token')
        await expect(transport.request('games', 'fields id;')).rejects.toMatchObject({
            code: 'HTTP_ERROR',
            phase: 'request',
            status: 401,
        })
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('acquires tokens lazily with a single shared request and caches the result', async () => {
        const authentication = deferred<Response>()
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
            url === tokenUrl ? authentication.promise : Response.json([{ id: 1 }]),
        )
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        expect(fetch).not.toHaveBeenCalled()
        const first = transport.request('games', 'first')
        const second = transport.request('games', 'second')
        expect(fetch).toHaveBeenCalledTimes(1)
        const init = fetch.mock.calls[0]?.[1]
        expect(init).toMatchObject({ method: 'POST', redirect: 'manual' })
        expect(init?.body).toBeInstanceOf(URLSearchParams)
        const body = init!.body as URLSearchParams
        expect(body.get('client_secret')).toBe(secret)
        expect(body.get('grant_type')).toBe('client_credentials')
        expect(fetch.mock.calls[0]?.[0]).toBe(tokenUrl)
        authentication.resolve(tokenResponse())
        await Promise.all([first, second])
        await transport.request('games', 'third')
        expect(fetch.mock.calls.filter(([url]) => url === tokenUrl)).toHaveLength(1)
    })

    it('refreshes before expiry without discarding short-lived tokens immediately', async () => {
        vi.useFakeTimers()
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
            url === tokenUrl ? tokenResponse('short-lived', 2) : Response.json([]),
        )
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        await transport.request('games', 'first')
        await vi.advanceTimersByTimeAsync(1700)
        await transport.request('games', 'second')
        expect(fetch.mock.calls.filter(([url]) => url === tokenUrl)).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(101)
        await transport.request('games', 'third')
        expect(fetch.mock.calls.filter(([url]) => url === tokenUrl)).toHaveLength(2)
    })

    it('clears a failed shared authentication promise so a later request can recover', async () => {
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(new Response(secret, { status: 503 }))
            .mockResolvedValueOnce(tokenResponse())
            .mockResolvedValueOnce(Response.json([]))
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        await expect(transport.request('games', 'first')).rejects.toMatchObject({
            code: 'HTTP_ERROR',
            phase: 'auth',
            status: 503,
        })
        expect(await transport.request('games', 'second')).toEqual([])
        expect(fetch).toHaveBeenCalledTimes(3)
    })

    it('does not evict a refreshed token when an older concurrent request returns a late 401', async () => {
        const slow = deferred<Response>()
        let authentications = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url === tokenUrl) return tokenResponse(++authentications === 1 ? 'old' : 'new')
            if (new Headers(init?.headers).get('Authorization') === 'Bearer old') {
                return init?.body === 'slow' ? slow.promise : new Response(null, { status: 401 })
            }
            return Response.json([{ id: 1 }])
        })
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        const fastRequest = transport.request('games', 'fast')
        const slowRequest = transport.request('games', 'slow')
        await fastRequest
        expect(authentications).toBe(2)
        slow.resolve(new Response(null, { status: 401 }))
        expect(await slowRequest).toEqual([{ id: 1 }])
        expect(authentications).toBe(2)
    })

    it('retries an unauthorized IGDB request only once in secret mode', async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
            url === tokenUrl ? tokenResponse() : new Response(secret, { status: 401 }),
        )
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        await expect(transport.request('games', 'fields id;')).rejects.toMatchObject({
            code: 'HTTP_ERROR',
            phase: 'request',
            status: 401,
        })
        expect(fetch.mock.calls.filter(([url]) => url === tokenUrl)).toHaveLength(2)
        expect(fetch.mock.calls.filter(([url]) => url !== tokenUrl)).toHaveLength(2)
    })
})

describe('request budgets', () => {
    it('does not let one caller abort shared authentication needed by another', async () => {
        const authentication = deferred<Response>()
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
            url === tokenUrl ? authentication.promise : Response.json([]),
        )
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        const controller = new AbortController()
        const cancelled = transport.request('games', 'cancelled', { signal: controller.signal })
        const rejection = cancelled.catch((cause: unknown) => cause)
        const surviving = transport.request('games', 'surviving')
        controller.abort(new Error(secret))
        expect(await rejection).toMatchObject({ code: 'ABORTED', phase: 'auth' })
        expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
        authentication.resolve(tokenResponse())
        expect(await surviving).toEqual([])
        expect(fetch.mock.calls.map(([, init]) => init?.body)).not.toContain('cancelled')
    })

    it('keeps authentication, IGDB work and the 401 retry inside a single request deadline', async () => {
        vi.useFakeTimers()
        let authentications = 0
        const fetch = vi.fn<typeof globalThis.fetch>((url, init) => {
            if (url === tokenUrl) {
                const first = ++authentications === 1
                return new Promise((resolve) =>
                    setTimeout(() => resolve(tokenResponse(first ? 'old' : 'new')), first ? 30 : 60),
                )
            }
            if (new Headers(init?.headers).get('Authorization') === 'Bearer old') {
                return new Promise((resolve) => setTimeout(() => resolve(new Response(null, { status: 401 })), 30))
            }
            return Promise.resolve(Response.json([]))
        })
        const transport = createTransport({
            clientId: 'client',
            clientSecret: secret,
            fetch,
            timeout: 1000,
        })
        const request = transport.request('games', 'fields id;', { timeout: 100 })
        const rejection = request.catch((cause: unknown) => cause)
        await vi.advanceTimersByTimeAsync(100)
        expect(await rejection).toMatchObject({ code: 'TIMEOUT', phase: 'auth' })
        expect(authentications).toBe(2)
        expect(fetch.mock.calls.filter(([url]) => url !== tokenUrl)).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(20)
        expect(await transport.request('games', 'next')).toEqual([])
        expect(authentications).toBe(2)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('bounds shared authentication independently even when custom fetch ignores its signal', async () => {
        vi.useFakeTimers()
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockImplementationOnce(() => new Promise(() => {}))
            .mockResolvedValueOnce(tokenResponse())
            .mockResolvedValueOnce(Response.json([]))
        const transport = createTransport({
            clientId: 'client',
            clientSecret: secret,
            fetch,
            timeout: 50,
        })
        const request = transport.request('games', 'first', { timeout: 1000 })
        const rejection = request.catch((cause: unknown) => cause)
        await vi.advanceTimersByTimeAsync(50)
        expect(await rejection).toMatchObject({ code: 'TIMEOUT', phase: 'auth' })
        expect(await transport.request('games', 'second')).toEqual([])
        expect(fetch).toHaveBeenCalledTimes(3)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('includes reading the response body in the deadline', async () => {
        vi.useFakeTimers()
        const response = new Response('[]')
        vi.spyOn(response, 'json').mockImplementation(() => new Promise(() => {}))
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response)
        const transport = createTransport({
            clientId: 'client',
            accessToken: 'token',
            fetch,
            timeout: 20,
        })
        const rejection = transport.request('games', 'fields id;').catch((cause: unknown) => cause)
        await vi.advanceTimersByTimeAsync(20)
        expect(await rejection).toMatchObject({ code: 'TIMEOUT', phase: 'request' })
        expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
    })

    it('does not make network calls for an already aborted request or expose its abort reason', async () => {
        const fetch = vi.fn<typeof globalThis.fetch>()
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        const controller = new AbortController()
        controller.abort(new Error(secret))
        const error = await transport
            .request('games', 'fields id;', { signal: controller.signal })
            .catch((cause: unknown) => cause)
        expect(error).toBeInstanceOf(IgdbError)
        expect(error).toMatchObject({ code: 'ABORTED', phase: 'auth' })
        expect(String(error) + JSON.stringify(error)).not.toContain(secret)
        expect(fetch).not.toHaveBeenCalled()
    })
})

describe('sanitized errors', () => {
    it.each([
        { code: 'NETWORK_ERROR', response: () => Promise.reject(new Error(secret)) },
        { code: 'INVALID_RESPONSE', response: async () => new Response(`{"${secret}"`) },
        {
            code: 'HTTP_ERROR',
            response: async () => new Response(secret, { status: 429, headers: { 'retry-after': '12' } }),
        },
    ])('redacts upstream details for $code without retrying', async ({ code, response }) => {
        const fetch = vi.fn<typeof globalThis.fetch>(response)
        const transport = createTransport({ clientId: 'client', accessToken: secret, fetch })
        const error = await transport.request('games', secret).catch((cause: unknown) => cause)
        expect(error).toBeInstanceOf(IgdbError)
        expect(error).toMatchObject({
            code,
            phase: 'request',
            ...(code === 'HTTP_ERROR' ? { status: 429, retryAfter: 12 } : {}),
        })
        expect(String(error) + JSON.stringify(error)).not.toContain(secret)
        expect(error).not.toHaveProperty('cause')
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('normalizes Retry-After HTTP dates without echoing arbitrary header content', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-10-21T00:00:00Z'))
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
            new Response(null, {
                status: 503,
                headers: { 'retry-after': 'Wed, 21 Oct 2026 00:00:10 GMT' },
            }),
        )
        const transport = createTransport({ clientId: 'client', accessToken: 'token', fetch })
        await expect(transport.request('games', 'fields id;')).rejects.toMatchObject({
            code: 'HTTP_ERROR',
            status: 503,
            retryAfter: 10,
        })
    })

    it('classifies malformed credential responses as authentication failures', async () => {
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
            Response.json({
                access_token: secret,
                expires_in: '3600',
            }),
        )
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        const error = await transport.request('games', 'fields id;').catch((cause: unknown) => cause)
        expect(error).toMatchObject({ code: 'INVALID_RESPONSE', phase: 'auth' })
        expect(String(error) + JSON.stringify(error)).not.toContain(secret)
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('rejects ambiguous authentication and unsafe endpoint paths before sending credentials', async () => {
        expect(() =>
            createTransport({
                clientId: 'client',
                clientSecret: secret,
                accessToken: secret,
            } as unknown as IgdbClientOptions),
        ).toThrow(TypeError)
        const fetch = vi.fn<typeof globalThis.fetch>()
        const transport = createTransport({ clientId: 'client', accessToken: 'token', fetch })
        await expect(transport.request('//example.com', '')).rejects.toThrow(TypeError)
        await expect(transport.request('games?redirect=example.com', '')).rejects.toThrow(TypeError)
        expect(fetch).not.toHaveBeenCalled()
    })
})

function makeOpaqueRedirect() {
    const cancel = vi.fn<() => Promise<undefined>>(async () => undefined)
    const response = {
        type: 'opaqueredirect',
        status: 0,
        ok: false,
        headers: new Headers(),
        body: { cancel },
    } as unknown as Response
    return { response, cancel }
}

describe('workerd redirect handling', () => {
    it('succeeds against a workerd-like fetch that rejects redirect: error', async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (init?.redirect === 'error') {
                throw new TypeError("redirect: 'error' is not supported in workerd")
            }
            expect(init?.redirect).toBe('manual')
            return url === tokenUrl ? tokenResponse('workerd-token') : Response.json([{ id: 42 }])
        })
        const transport = createTransport({ clientId: 'client', clientSecret: secret, fetch })
        expect(await transport.request('games', 'fields id;')).toEqual([{ id: 42 }])
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it.each([301, 302, 303, 307, 308])(
        'rejects HTTP %i redirects in both auth and request phases and cancels the body',
        async (status) => {
            const makeRedirect = () => {
                const response = new Response('redirect-body', {
                    status,
                    headers: { location: 'https://evil.example/' },
                })
                const cancel = vi.spyOn(response.body!, 'cancel')
                return { response, cancel }
            }

            const authRedirect = makeRedirect()
            const authTransport = createTransport({
                clientId: 'client',
                clientSecret: secret,
                fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(authRedirect.response),
            })
            await expect(authTransport.request('games', 'fields id;')).rejects.toMatchObject({
                code: 'NETWORK_ERROR',
                phase: 'auth',
            })
            expect(authRedirect.cancel).toHaveBeenCalledTimes(1)

            const requestRedirect = makeRedirect()
            const requestTransport = createTransport({
                clientId: 'client',
                accessToken: 'token',
                fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(requestRedirect.response),
            })
            await expect(requestTransport.request('games', 'fields id;')).rejects.toMatchObject({
                code: 'NETWORK_ERROR',
                phase: 'request',
            })
            expect(requestRedirect.cancel).toHaveBeenCalledTimes(1)
        },
    )

    it('rejects opaqueredirect responses in both auth and request phases and cancels the body', async () => {
        const authOpaque = makeOpaqueRedirect()
        const authTransport = createTransport({
            clientId: 'client',
            clientSecret: secret,
            fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(authOpaque.response),
        })
        await expect(authTransport.request('games', 'fields id;')).rejects.toMatchObject({
            code: 'NETWORK_ERROR',
            phase: 'auth',
        })
        expect(authOpaque.cancel).toHaveBeenCalledTimes(1)

        const reqOpaque = makeOpaqueRedirect()
        const reqTransport = createTransport({
            clientId: 'client',
            accessToken: 'token',
            fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(reqOpaque.response),
        })
        await expect(reqTransport.request('games', 'fields id;')).rejects.toMatchObject({
            code: 'NETWORK_ERROR',
            phase: 'request',
        })
        expect(reqOpaque.cancel).toHaveBeenCalledTimes(1)
    })
})

describe('automatic workerd token cache', () => {
    beforeEach(() => vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' }))

    it('reuses completed tokens across clients and separates credential pairs', async () => {
        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url === tokenUrl) return tokenResponse(`token-${++authCalls}`)
            return Response.json(new Headers(init?.headers).get('Authorization'))
        })
        vi.stubGlobal('fetch', fetch)
        const options = { clientId: 'client', clientSecret: secret }
        const request = (credentials: IgdbClientOptions = options) =>
            createTransport(credentials).request('games', 'fields id;')

        expect(await request()).toBe('Bearer token-1')
        expect(await request()).toBe('Bearer token-1')
        expect(await request({ ...options, fetch: globalThis.fetch })).toBe('Bearer token-1')
        expect(await request({ ...options, clientSecret: 'rotated' })).toBe('Bearer token-2')
        expect(await request({ ...options, clientId: 'other-client' })).toBe('Bearer token-3')
        expect(await request()).toBe('Bearer token-1')
        expect(authCalls).toBe(3)
    })

    it('does not auto-share tokens outside Cloudflare Workers', async () => {
        vi.stubGlobal('navigator', undefined)
        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url === tokenUrl) return tokenResponse(`token-${++authCalls}`)
            return Response.json(new Headers(init?.headers).get('Authorization'))
        })
        const options = { clientId: 'client', clientSecret: secret, fetch }

        expect(await createTransport(options).request('games', 'fields id;')).toBe('Bearer token-1')
        expect(await createTransport(options).request('games', 'fields id;')).toBe('Bearer token-2')
        expect(authCalls).toBe(2)
    })

    it('isolates custom fetch functions and honors an explicit cache', async () => {
        let authCalls = 0
        const oauthFetch: typeof globalThis.fetch = async (url, init) => {
            if (url === tokenUrl) return tokenResponse(`token-${++authCalls}`)
            return Response.json(new Headers(init?.headers).get('Authorization'))
        }
        const fetch1 = vi.fn<typeof globalThis.fetch>(oauthFetch)
        const fetch2 = vi.fn<typeof globalThis.fetch>(oauthFetch)
        const tokenCache = createMemoryTokenCache()
        const options = { clientId: 'client', clientSecret: secret }
        const request = (fetch: typeof globalThis.fetch, cache?: IgdbTokenCache) =>
            createTransport({ ...options, fetch, ...(cache && { tokenCache: cache }) }).request('games', 'fields id;')

        expect(await request(fetch1)).toBe('Bearer token-1')
        expect(await request(fetch2)).toBe('Bearer token-2')
        expect(await request(fetch1, tokenCache)).toBe('Bearer token-3')
        expect(await request(fetch2, tokenCache)).toBe('Bearer token-3')
        expect(await request(fetch1)).toBe('Bearer token-1')
        expect(authCalls).toBe(3)
    })

    it('keeps concurrent authentication and cancellation local to each request', async () => {
        const authStarted = deferred<AbortSignal | null | undefined>()
        const hangingAuth = deferred<Response>()
        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url !== tokenUrl) return Response.json([{ id: 1 }])
            if (++authCalls > 1) return tokenResponse('fresh')
            authStarted.resolve(init?.signal)
            return hangingAuth.promise
        })
        const options = { clientId: 'client', clientSecret: secret, fetch, timeout: 2_000 }
        const transport = createTransport(options)
        const controller = new AbortController()
        const first = Promise.allSettled([transport.request('games', 'first', { signal: controller.signal })])
        const authSignal = await authStarted.promise

        expect(await transport.request('games', 'second')).toEqual([{ id: 1 }])
        controller.abort()
        const [firstResult] = await first
        expect(firstResult).toMatchObject({ status: 'rejected', reason: { code: 'ABORTED', phase: 'auth' } })
        expect(authSignal?.aborted).toBe(true)
        hangingAuth.resolve(tokenResponse('cancelled'))
        expect(await createTransport(options).request('games', 'third')).toEqual([{ id: 1 }])
        expect(authCalls).toBe(2)
    })

    it.each([false, true])('keeps a newer token after a delayed 401 (after retry: %s)', async (afterRetry) => {
        const delayedResponse = deferred<Response>()
        const delayedRequestStarted = deferred<void>()
        const slowToken = afterRetry ? 'Bearer token-2' : 'Bearer token-1'
        const newestToken = afterRetry ? 'Bearer token-3' : 'Bearer token-2'
        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url === tokenUrl) return tokenResponse(`token-${++authCalls}`)
            const authorization = new Headers(init?.headers).get('Authorization')
            if (init?.body === 'slow' && authorization === slowToken) {
                delayedRequestStarted.resolve()
                return delayedResponse.promise
            }
            if (
                (afterRetry && init?.body === 'slow' && authorization === 'Bearer token-1') ||
                (init?.body === 'refresh' && authorization === slowToken)
            ) {
                return new Response(null, { status: 401 })
            }
            return Response.json(authorization)
        })
        const options = { clientId: 'client', clientSecret: secret, fetch }
        const transport = createTransport(options)
        const other = createTransport(options)
        expect(await transport.request('games', 'seed')).toBe('Bearer token-1')
        const slow = Promise.allSettled([transport.request('games', 'slow')])
        await delayedRequestStarted.promise

        expect(await other.request('games', 'refresh')).toBe(newestToken)
        delayedResponse.resolve(new Response(null, { status: 401 }))
        const [slowResult] = await slow
        expect(slowResult).toMatchObject(
            afterRetry
                ? { status: 'rejected', reason: { code: 'HTTP_ERROR', phase: 'request', status: 401 } }
                : { status: 'fulfilled', value: newestToken },
        )
        expect(await other.request('games', 'cached')).toBe(newestToken)
        expect(authCalls).toBe(afterRetry ? 3 : 2)
    })
})

describe('workerd-safe token cache and auth isolation', () => {
    it('reuses tokens across per-request transports, hashes cache keys, and rotates when clientSecret changes', async () => {
        const inner = createMemoryTokenCache()
        const seenKeys: string[] = []
        const tokenCache: IgdbTokenCache = {
            get: (key) => {
                seenKeys.push(key)
                return inner.get(key)
            },
            set: (key, token) => {
                seenKeys.push(key)
                return inner.set(key, token)
            },
            delete: (key) => inner.delete(key),
        }

        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url === tokenUrl) {
                authCalls += 1
                return tokenResponse(`token-${authCalls}`)
            }
            return Response.json([{ id: authCalls, auth: new Headers(init?.headers).get('Authorization') }])
        })

        const first = createTransport({ clientId: 'client', clientSecret: secret, tokenCache, fetch })
        const second = createTransport({ clientId: 'client', clientSecret: secret, tokenCache, fetch })
        expect(await first.request('games', 'fields id;')).toEqual([{ id: 1, auth: 'Bearer token-1' }])
        expect(await second.request('games', 'fields id;')).toEqual([{ id: 1, auth: 'Bearer token-1' }])
        expect(authCalls).toBe(1)

        const rotated = createTransport({ clientId: 'client', clientSecret: 'rotated-secret', tokenCache, fetch })
        expect(await rotated.request('games', 'fields id;')).toEqual([{ id: 2, auth: 'Bearer token-2' }])
        expect(authCalls).toBe(2)

        expect(seenKeys.length).toBeGreaterThan(0)
        for (const key of seenKeys) {
            expect(key).toMatch(/^igdb:token:v1:[0-9a-f]{64}$/u)
            expect(key).not.toContain(secret)
            expect(key).not.toContain('rotated-secret')
        }
    })

    it('deletes a cached token on 401 and retries once with a fresh token', async () => {
        const inner = createMemoryTokenCache()
        const deleteSpy = vi.fn<(key: string) => void | Promise<void>>((key) => inner.delete(key))
        const tokenCache: IgdbTokenCache = {
            get: (key) => inner.get(key),
            set: (key, token) => inner.set(key, token),
            delete: deleteSpy,
        }

        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url === tokenUrl) {
                authCalls += 1
                return tokenResponse(`token-${authCalls}`)
            }
            if (new Headers(init?.headers).get('Authorization') === 'Bearer token-1') {
                return new Response(null, { status: 401 })
            }
            return Response.json([{ id: 9 }])
        })

        const t1 = createTransport({ clientId: 'client', clientSecret: secret, tokenCache, fetch })
        expect(await t1.request('games', 'fields id;')).toEqual([{ id: 9 }])
        expect(deleteSpy).toHaveBeenCalledTimes(1)
        expect(authCalls).toBe(2)

        // Subsequent transport reuses the refreshed token without another OAuth call.
        const t2 = createTransport({ clientId: 'client', clientSecret: secret, tokenCache, fetch })
        expect(await t2.request('games', 'fields id;')).toEqual([{ id: 9 }])
        expect(authCalls).toBe(2)
    })

    it('keeps auth isolated when dedupeAuth defaults to false with tokenCache', async () => {
        const tokenCache = createMemoryTokenCache()
        const hangingAuth = deferred<Response>()
        let authAttempts = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
            if (url === tokenUrl) {
                authAttempts += 1
                return authAttempts === 1 ? hangingAuth.promise : tokenResponse('fresh')
            }
            return Response.json([{ id: 1 }])
        })

        const transport = createTransport({ clientId: 'client', clientSecret: secret, tokenCache, fetch })
        const controller = new AbortController()
        const first = transport.request('games', 'first', { signal: controller.signal })
        const second = transport.request('games', 'second')

        expect(await second).toEqual([{ id: 1 }])
        expect(authAttempts).toBe(2)

        controller.abort()
        await expect(first).rejects.toMatchObject({ code: 'ABORTED', phase: 'auth' })
        expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    })

    it('supports async tokenCache implementations and evicts oldest entries above 64 in memory cache', async () => {
        const memory = createMemoryTokenCache()
        const future = Date.now() + 60_000
        for (let i = 0; i < 65; i += 1) {
            void memory.set(`k-${i}`, { accessToken: `t-${i}`, expiresAt: future })
        }
        expect(memory.get('k-0')).toBeUndefined()
        expect(memory.get('k-1')).toEqual({ accessToken: 't-1', expiresAt: future })
        expect(memory.get('k-64')).toEqual({ accessToken: 't-64', expiresAt: future })

        const store = new Map<string, { readonly accessToken: string; readonly expiresAt: number }>()
        const asyncCache: IgdbTokenCache = {
            get: async (key) => store.get(key),
            set: async (key, token) => {
                store.set(key, token)
            },
            delete: async (key) => {
                store.delete(key)
            },
        }
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
            url === tokenUrl ? tokenResponse('async-token') : Response.json([{ id: 3 }]),
        )
        const t1 = createTransport({ clientId: 'client', clientSecret: secret, tokenCache: asyncCache, fetch })
        const t2 = createTransport({ clientId: 'client', clientSecret: secret, tokenCache: asyncCache, fetch })
        expect(await t1.request('games', 'fields id;')).toEqual([{ id: 3 }])
        expect(await t2.request('games', 'fields id;')).toEqual([{ id: 3 }])
        expect(fetch.mock.calls.filter(([url]) => url === tokenUrl)).toHaveLength(1)
    })

    it('deduplicates key derivation, cache reads, OAuth, and cache saves across 16 concurrent dedupeAuth calls', async () => {
        const store = new Map<string, { readonly accessToken: string; readonly expiresAt: number }>()
        const saveGate = deferred<void>()
        const digestSpy = vi.spyOn(globalThis.crypto.subtle, 'digest')
        const getSpy = vi.fn<IgdbTokenCache['get']>(async (key) => store.get(key))
        const setSpy = vi.fn<IgdbTokenCache['set']>(async (key, token) => {
            await saveGate.promise
            store.set(key, token)
        })
        const deleteSpy = vi.fn<IgdbTokenCache['delete']>(async (key) => {
            store.delete(key)
        })
        const tokenCache: IgdbTokenCache = { get: getSpy, set: setSpy, delete: deleteSpy }

        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
            if (url === tokenUrl) {
                authCalls += 1
                return tokenResponse(`shared-${authCalls}`)
            }
            return Response.json([{ id: authCalls }])
        })

        const transport = createTransport({
            clientId: 'client',
            clientSecret: secret,
            tokenCache,
            dedupeAuth: true,
            fetch,
        })

        // Launch 16 concurrent initial calls while cache.set is still pending.
        const initial = Array.from({ length: 16 }, (_, index) => transport.request('games', `q-${index}`))
        await vi.waitFor(() => expect(setSpy).toHaveBeenCalledTimes(1))

        // A 17th caller entering while set() is still in flight must reuse the shared operation without re-authenticating.
        const reentrant = transport.request('games', 'q-reentrant')
        saveGate.resolve()

        const results = await Promise.all([...initial, reentrant])
        expect(results).toHaveLength(17)
        expect(digestSpy).toHaveBeenCalledTimes(1)
        expect(getSpy).toHaveBeenCalledTimes(1)
        expect(authCalls).toBe(1)
        expect(setSpy).toHaveBeenCalledTimes(1)
    })

    it('recovers after a failed shared tokenCache.set and keeps caller cancellation isolated under dedupeAuth', async () => {
        const store = new Map<string, { readonly accessToken: string; readonly expiresAt: number }>()
        let shouldFailSet = true
        const saveGate = deferred<void>()
        const tokenCache: IgdbTokenCache = {
            get: async (key) => store.get(key),
            set: async (key, token) => {
                if (shouldFailSet) {
                    shouldFailSet = false
                    throw new Error('cache write failed')
                }
                await saveGate.promise
                store.set(key, token)
            },
            delete: async (key) => {
                store.delete(key)
            },
        }

        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
            if (url === tokenUrl) {
                authCalls += 1
                return tokenResponse(`token-${authCalls}`)
            }
            return Response.json([{ id: authCalls }])
        })

        const transport = createTransport({
            clientId: 'client',
            clientSecret: secret,
            tokenCache,
            dedupeAuth: true,
            fetch,
        })

        await expect(transport.request('games', 'fail-save')).rejects.toThrow('cache write failed')
        expect(authCalls).toBe(1)

        // Next call recovers; cancelling one caller does not abort the shared save for the other caller.
        const controller = new AbortController()
        const cancelled = transport
            .request('games', 'cancelled', { signal: controller.signal })
            .catch((cause: unknown) => cause)
        const surviving = transport.request('games', 'surviving')
        await vi.waitFor(() => expect(authCalls).toBe(2))
        controller.abort()
        expect(await cancelled).toMatchObject({ code: 'ABORTED', phase: 'auth' })
        saveGate.resolve()
        expect(await surviving).toEqual([{ id: 2 }])
        expect(authCalls).toBe(2)
        expect(store.size).toBe(1)
    })

    it('does not evict a refreshed cached token when a late 401 arrives under dedupeAuth', async () => {
        const inner = createMemoryTokenCache()
        const deleteSpy = vi.fn<IgdbTokenCache['delete']>((key) => inner.delete(key))
        const tokenCache: IgdbTokenCache = {
            get: (key) => inner.get(key),
            set: (key, token) => inner.set(key, token),
            delete: deleteSpy,
        }
        const slow = deferred<Response>()
        let authCalls = 0
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (url === tokenUrl) {
                authCalls += 1
                return tokenResponse(authCalls === 1 ? 'old' : 'new')
            }
            if (new Headers(init?.headers).get('Authorization') === 'Bearer old') {
                return init?.body === 'slow' ? slow.promise : new Response(null, { status: 401 })
            }
            return Response.json([{ id: 1 }])
        })

        const transport = createTransport({
            clientId: 'client',
            clientSecret: secret,
            tokenCache,
            dedupeAuth: true,
            fetch,
        })

        const fastReq = transport.request('games', 'fast')
        const slowReq = transport.request('games', 'slow')
        expect(await fastReq).toEqual([{ id: 1 }])
        expect(authCalls).toBe(2)
        expect(deleteSpy).toHaveBeenCalledTimes(1)

        slow.resolve(new Response(null, { status: 401 }))
        expect(await slowReq).toEqual([{ id: 1 }])
        expect(authCalls).toBe(2)
        expect(deleteSpy).toHaveBeenCalledTimes(1)
    })
})

describe('ofetch-compatible transport options and rateLimit', () => {
    it('routes requests through a validated custom baseURL', async () => {
        let capturedUrl = ''
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            baseURL: 'https://proxy.example.com/v4/',
            fetch: async (input) => {
                capturedUrl = typeof input === 'string' ? input : ''
                return new Response(JSON.stringify([{ id: 1 }]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        expect(await igdb.query('games')).toEqual([{ id: 1 }])
        expect(capturedUrl).toBe('https://proxy.example.com/v4/games')

        expect(() => createIgdbClient({ clientId: 'id', accessToken: 'token', baseURL: 'ftp://example.com' })).toThrow(
            TypeError,
        )
        expect(() =>
            createIgdbClient({ clientId: 'id', accessToken: 'token', baseURL: 'https://example.com/v4?foo=1' }),
        ).toThrow(TypeError)
    })

    it('retries configured HTTP status codes with retryDelay and honors Retry-After on 429', async () => {
        let calls = 0
        const attempts: number[] = []
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            retry: 2,
            retryDelay: (ctx) => {
                attempts.push(ctx.attempt)
                return 5
            },
            fetch: async () => {
                calls += 1
                if (calls === 1) {
                    return new Response('rate limited', { status: 429, headers: { 'retry-after': '0.01' } })
                }
                if (calls === 2) {
                    return new Response('unavailable', { status: 503 })
                }
                return new Response(JSON.stringify([{ id: 9 }]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        expect(await igdb.query('games')).toEqual([{ id: 9 }])
        expect(calls).toBe(3)
        expect(attempts).toEqual([1, 2])
    })

    it('enforces maxConcurrent when rateLimit is enabled', async () => {
        let current = 0
        let peak = 0
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            rateLimit: createRateLimiter({ maxPerSecond: 100, maxConcurrent: 2 }),
            fetch: async () => {
                current += 1
                peak = Math.max(peak, current)
                await new Promise((resolve) => setTimeout(resolve, 15))
                current -= 1
                return new Response(JSON.stringify([{ id: 1 }]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        await Promise.all([
            igdb.query('games').execute(),
            igdb.query('games').execute(),
            igdb.query('games').execute(),
            igdb.query('games').execute(),
        ])
        expect(peak).toBeLessThanOrEqual(2)
    })
})

describe('getIgdbAccessToken()', () => {
    it('fetches a Twitch OAuth2 client_credentials token and supports custom tokenURL', async () => {
        let capturedUrl = ''
        let capturedBody = ''
        const token = await getIgdbAccessToken({
            clientId: 'cid',
            clientSecret: 'csec',
            tokenURL: 'https://auth.example.com/oauth2/token/',
            fetch: async (input, init) => {
                capturedUrl = typeof input === 'string' ? input : ''
                capturedBody = init?.body instanceof URLSearchParams ? init.body.toString() : ''
                return new Response(JSON.stringify({ access_token: 'sample-token', expires_in: 3600 }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        expect(capturedUrl).toBe('https://auth.example.com/oauth2/token/')
        expect(capturedBody).toBe('client_id=cid&client_secret=csec&grant_type=client_credentials')
        expect(token.accessToken).toBe('sample-token')
        expect(token.expiresAt).toBeGreaterThan(Date.now())
    })

    it('validates credentials and rejects malformed OAuth responses', async () => {
        await expect(getIgdbAccessToken({ clientId: '', clientSecret: 'csec' })).rejects.toThrow(TypeError)
        await expect(getIgdbAccessToken({ clientId: 'cid', clientSecret: 'bad\nvalue' })).rejects.toThrow(TypeError)
        await expect(
            getIgdbAccessToken({
                clientId: 'cid',
                clientSecret: 'csec',
                tokenURL: 'ftp://auth.example.com/token',
            }),
        ).rejects.toThrow(TypeError)
        await expect(
            getIgdbAccessToken({
                clientId: 'cid',
                clientSecret: 'csec',
                fetch: async () =>
                    new Response(JSON.stringify({ access_token: '', expires_in: 0 }), {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    }),
            }),
        ).rejects.toMatchObject({ code: 'INVALID_RESPONSE', phase: 'auth' })
    })
})

describe('rateLimiter and retry edge cases', () => {
    it('does not deadlock queued waiters when an awakened waiter aborts during window sleep', async () => {
        let calls = 0
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            rateLimit: createRateLimiter({ maxPerSecond: 1, maxConcurrent: 1 }),
            fetch: async () => {
                calls += 1
                await new Promise((resolve) => setTimeout(resolve, 10))
                return new Response(JSON.stringify([{ id: calls }]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        const req1 = igdb.query('games').execute()
        const req2Controller = new AbortController()
        const req2 = igdb.query('games').execute({ signal: req2Controller.signal })
        const req3 = igdb.query('games').execute({ timeout: 2_500 })

        await req1
        setTimeout(() => req2Controller.abort(), 20)
        await expect(req2).rejects.toMatchObject({ code: 'ABORTED', phase: 'request' })
        expect(await req3).toEqual([{ id: 2 }])
    })

    it('releases rateLimit concurrency slots before sleeping for retry backoff', async () => {
        let calls = 0
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            rateLimit: createRateLimiter({ maxPerSecond: 10, maxConcurrent: 1 }),
            retry: 1,
            retryDelay: 80,
            fetch: async () => {
                calls += 1
                if (calls === 1) return new Response('retry', { status: 503 })
                return new Response(JSON.stringify([{ id: calls }]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        const p1 = igdb.query('games').execute()
        await new Promise((resolve) => setTimeout(resolve, 15))
        // p2 must complete while p1 is still in its 80ms retry backoff (slot released)
        const r2 = await igdb.query('games').execute()
        expect(r2).toEqual([{ id: 2 }])
        expect(await p1).toEqual([{ id: 3 }])
    })

    it('preserves original 429 error instead of timing out when Retry-After exceeds remaining budget or overflows', async () => {
        let calls = 0
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            timeout: 200,
            retry: 2,
            fetch: async () => {
                calls += 1
                return new Response('limited', { status: 429, headers: { 'retry-after': '60' } })
            },
        })

        await expect(igdb.query('games')).rejects.toMatchObject({
            code: 'HTTP_ERROR',
            status: 429,
            retryAfter: 60,
        })
        expect(calls).toBe(1)

        const igdbOverflow = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            retry: 2,
            retryDelay: () => Number.POSITIVE_INFINITY,
            fetch: async () => new Response('down', { status: 503 }),
        })
        await expect(igdbOverflow.query('games')).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 503 })
    })

    it('rejects non-integer maxPerSecond and non-object rateLimit values', () => {
        expect(() => createRateLimiter({ maxPerSecond: 0.5 })).toThrow(TypeError)
        expect(() =>
            createIgdbClient({
                clientId: 'id',
                accessToken: 'token',
                // @ts-expect-error invalid rateLimit type
                rateLimit: 'true',
            }),
        ).toThrow(TypeError)
    })
})

describe('transport auth and URL security hardening', () => {
    it('rejects trailing ?/# in baseURL, non-loopback http:, and control/whitespace in credentials', () => {
        expect(() =>
            createIgdbClient({ clientId: 'id', accessToken: 'token', baseURL: 'https://proxy.example.com/v4?' }),
        ).toThrow(TypeError)
        expect(() =>
            createIgdbClient({ clientId: 'id', accessToken: 'token', baseURL: 'https://proxy.example.com/v4#' }),
        ).toThrow(TypeError)
        expect(() =>
            createIgdbClient({ clientId: 'id', accessToken: 'token', baseURL: 'http://proxy.example.com/v4' }),
        ).toThrow(TypeError)
        // Loopback http: is allowed for local dev/testing
        expect(() =>
            createIgdbClient({ clientId: 'id', accessToken: 'token', baseURL: 'http://127.0.0.1:8787/v4' }),
        ).not.toThrow()
        expect(() => createIgdbClient({ clientId: 'a\0b', accessToken: 'token' })).toThrow(TypeError)
        expect(() => createIgdbClient({ clientId: ' id ', accessToken: 'token' })).toThrow(TypeError)
        // @ts-expect-error invalid null options
        expect(() => createIgdbClient(null)).toThrow(TypeError)
    })

    it('does not double-retry 401 when retryStatusCodes includes 401', async () => {
        let authCalls = 0
        let apiCalls = 0
        const igdb = createIgdbClient({
            clientId: 'cid',
            clientSecret: 'csec',
            retry: 3,
            retryStatusCodes: [401, 503],
            fetch: async (input) => {
                const url = typeof input === 'string' ? input : ''
                if (url.includes('oauth2/token')) {
                    authCalls += 1
                    return new Response(JSON.stringify({ access_token: `tok-${authCalls}`, expires_in: 3600 }), {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    })
                }
                apiCalls += 1
                return new Response('unauthorized', { status: 401 })
            },
        })

        await expect(igdb.query('games')).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 401 })
        expect(authCalls).toBe(2)
        expect(apiCalls).toBe(2)
    })
})
