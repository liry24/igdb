import { describe, expect, it } from 'vitest'

import { createIgdbClient } from '../src/index.js'
import { verifyWebhookRequest, verifyWebhookSecret } from '../src/webhooks.js'

describe('IGDB Webhooks management and verification', () => {
    it('supports register, list, get, delete, and test via client.webhooks', async () => {
        const calls: { method: string; url: string; contentType: string | null; body: string | null }[] = []
        const sample = {
            id: 42,
            url: 'https://example.com/hook',
            category: 1,
            sub_category: 1,
            active: true,
        }
        const igdb = createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            fetch: async (input, init) => {
                const headers = new Headers(init?.headers)
                calls.push({
                    method: init?.method ?? 'GET',
                    url: typeof input === 'string' ? input : '',
                    contentType: headers.get('content-type'),
                    body: typeof init?.body === 'string' ? init.body : null,
                })
                if (typeof input === 'string' && input.endsWith('/webhooks/')) {
                    return new Response(JSON.stringify(init?.method === 'GET' ? [sample] : [sample]), {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    })
                }
                if (typeof input === 'string' && input.includes('/webhooks/test/')) {
                    return new Response(JSON.stringify({ ok: true }), {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    })
                }
                return new Response(JSON.stringify(sample), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })
            },
        })

        expect(
            await igdb.webhooks.register('games', {
                url: 'https://example.com/hook',
                method: 'update',
                secret: 'top-secret',
            }),
        ).toEqual(sample)
        expect(await igdb.webhooks.list()).toEqual([sample])
        expect(await igdb.webhooks.get(42)).toEqual(sample)
        expect(await igdb.webhooks.delete(42)).toEqual(sample)
        expect(await igdb.webhooks.test('games', 42, 1337)).toEqual({ ok: true })

        expect(calls[0]).toMatchObject({
            method: 'POST',
            url: 'https://api.igdb.com/v4/games/webhooks/',
            contentType: 'application/x-www-form-urlencoded',
            body: 'url=https%3A%2F%2Fexample.com%2Fhook&method=update&secret=top-secret',
        })
        expect(calls[1]).toMatchObject({ method: 'GET', url: 'https://api.igdb.com/v4/webhooks/' })
        expect(calls[2]).toMatchObject({ method: 'GET', url: 'https://api.igdb.com/v4/webhooks/42' })
        expect(calls[3]).toMatchObject({ method: 'DELETE', url: 'https://api.igdb.com/v4/webhooks/42' })
        expect(calls[4]).toMatchObject({
            method: 'POST',
            url: 'https://api.igdb.com/v4/games/webhooks/test/42?entityId=1337',
        })
    })

    it('verifies incoming webhook requests with constant-time secret comparison', async () => {
        expect(verifyWebhookSecret('my-secret', 'my-secret')).toBe(true)
        expect(verifyWebhookSecret('my-secrex', 'my-secret')).toBe(false)
        expect(verifyWebhookSecret(null, 'my-secret')).toBe(false)

        const updateReq = new Request('https://example.com/hook', {
            method: 'POST',
            headers: {
                'x-secret': 'my-secret',
                'user-agent': 'IGDB-Webhook-Bot',
                'x-endpoint': 'games',
                'x-operation': 'update',
                'content-type': 'application/json',
            },
            body: JSON.stringify({ id: 100, name: 'Elden Ring' }),
        })
        expect(await verifyWebhookRequest(updateReq, { secret: 'my-secret' })).toEqual({
            ok: true,
            event: { endpoint: 'games', operation: 'update', payload: { id: 100, name: 'Elden Ring' } },
        })

        const deleteReq = new Request('https://example.com/hook', {
            method: 'POST',
            headers: {
                'x-secret': 'my-secret',
                'user-agent': 'IGDB-Webhook-Bot',
                'x-endpoint': 'games',
                'x-operation': 'delete',
            },
            body: JSON.stringify({ id: 100 }),
        })
        expect(await verifyWebhookRequest(deleteReq, { secret: 'my-secret' })).toEqual({
            ok: true,
            event: { endpoint: 'games', operation: 'delete', payload: { id: 100 } },
        })

        const badSecret = new Request('https://example.com/hook', {
            method: 'POST',
            headers: {
                'x-secret': 'wrong',
                'user-agent': 'IGDB-Webhook-Bot',
                'x-endpoint': 'games',
                'x-operation': 'create',
            },
            body: JSON.stringify({ id: 1 }),
        })
        expect(await verifyWebhookRequest(badSecret, { secret: 'my-secret' })).toEqual({
            ok: false,
            reason: 'INVALID_SECRET',
        })

        const badUa = new Request('https://example.com/hook', {
            method: 'POST',
            headers: {
                'x-secret': 'my-secret',
                'user-agent': 'OtherBot',
                'x-endpoint': 'games',
                'x-operation': 'create',
            },
            body: JSON.stringify({ id: 1 }),
        })
        expect(await verifyWebhookRequest(badUa, { secret: 'my-secret' })).toEqual({
            ok: false,
            reason: 'INVALID_USER_AGENT',
        })
    })
})
