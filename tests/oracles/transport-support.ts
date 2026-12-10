// Shared transport constants, types, and test doubles used across `transport-{auth,http,options}.oracle.test.ts`.
import { describeTransportError, fakeResponse } from './client-support.ts'
import { sha256Hex } from './support.ts'

export const EPOCH = Date.UTC(2026, 0, 1)
export const DEFAULT_TIMEOUT = 10_000
export const CLIENT_ID = 'cid'
export const SECRET = 'sec-ret'
export const STATIC_TOKEN = 'static-token'
export const TOKEN_URL = 'https://id.twitch.tv/oauth2/token'
export const API_URL = 'https://api.igdb.com/v4/games'
export const QUERY_TEXT = 'fields id;'
export const TOKEN_FORM = `client_id=${CLIENT_ID}&client_secret=${SECRET}&grant_type=client_credentials`
export const KEY = `igdb:token:v1:${sha256Hex(`${CLIENT_ID.length}:${CLIENT_ID}:${SECRET}`)}`

export type Failure = {
    readonly code: string
    readonly phase: 'auth' | 'request'
    readonly status?: number
    readonly retryAfter?: number
}

export type Settled = { at: number; outcome: unknown } | undefined

export const describeError = describeTransportError

export function described(failure: Failure): Record<string, unknown> {
    return {
        name: 'IgdbError',
        igdb: failure.code,
        phase: failure.phase,
        status: failure.status,
        retryAfter: failure.retryAfter,
    }
}

export const jsonResponse = (body: unknown): Response =>
    fakeResponse({ json: () => Promise.resolve(structuredClone(body)) })

export const asCallable = (fields: object): unknown => Object.assign(() => undefined, fields)
