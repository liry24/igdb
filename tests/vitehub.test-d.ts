import type { ViteHubOptions } from 'vite-hub'
import { SecretEnv } from 'vite-hub/env'
import { kv } from 'vite-hub/kv'
import { toResponse, type ResultError } from 'vite-hub/runtime'
import { expectTypeOf } from 'vitest'

import { eq, gte, type IgdbTokenCache } from '../src/index.js'
import {
    createKvTokenCache,
    igdbEnv,
    igdbErrors,
    useIgdbMode,
    useIgdbMultiquery,
    useIgdbQuery,
    type IgdbCacheOptions,
    type IgdbCacheTagContext,
    type IgdbMode,
    type IgdbResult,
    type IgdbResultError,
} from '../src/vitehub.js'

// 1. igdbEnv() is directly assignable to ViteHub's vitehub({ env: { server: ... } })
export const envConfig: NonNullable<ViteHubOptions['env']> = {
    server: {
        igdb: igdbEnv(),
        customIgdb: igdbEnv({ optional: false, emulator: false }),
    },
}

// 2. Real vite-hub/kv (`KVStorage`) is directly assignable to createKvTokenCache() and useIgdb()
const kvCache = createKvTokenCache({ kv })
expectTypeOf(kvCache).toMatchTypeOf<IgdbTokenCache>()
export const queryWithRealKv = useIgdbQuery('games', { kv })

// 3. Real SecretEnv from vite-hub/env is directly assignable to clientSecret / accessToken
declare const sealedSecret: SecretEnv
const queryWithSecret = useIgdbQuery('games', { clientId: 'id', clientSecret: sealedSecret })
export const modeWithToken = useIgdbMode({ clientId: 'id', accessToken: sealedSecret })
export const mqWithRealKv = useIgdbMultiquery((q) => ({ total: q('games').count() }), { kv })

// 4. Query projections & Result tuple narrowing match vite-hub/runtime ResultError / toResponse()
const query = queryWithSecret
    .fields('name', 'cover.image_id')
    .where((g) => gte(g.rating, 80))
    .limit(5)

const result = await query
expectTypeOf(result).toEqualTypeOf<
    IgdbResult<{ id: number; name?: string; cover?: { id: number; image_id?: string } }[]>
>()

declare const runtimeRateLimitError: ResultError<
    'IGDB_RATE_LIMITED',
    { readonly status: 429; readonly retryAfter?: number }
>
export const asIgdbError: IgdbResultError<'IGDB_RATE_LIMITED'> = runtimeRateLimitError

const [error, rows] = result
if (error) {
    expectTypeOf(rows).toEqualTypeOf<undefined>()
    const response = toResponse(error)
    expectTypeOf(response).toEqualTypeOf<Response>()

    if (igdbErrors.IGDB_RATE_LIMITED.is(error)) {
        expectTypeOf(error.data).toEqualTypeOf<{ readonly status: 429; readonly retryAfter?: number }>()
    }
    if (error.code === 'IGDB_TIMEOUT') {
        expectTypeOf(error.data).toEqualTypeOf<{ readonly phase: 'auth' | 'request' }>()
    }
} else {
    expectTypeOf(rows).toEqualTypeOf<{ id: number; name?: string; cover?: { id: number; image_id?: string } }[]>()
}

// 5. mode() reports the answering source synchronously
expectTypeOf(useIgdbMode({ clientId: 'id', clientSecret: sealedSecret })).toEqualTypeOf<IgdbMode>()
expectTypeOf<IgdbMode>().toEqualTypeOf<'live' | 'emulator' | 'unconfigured'>()

// 6. cache() keeps the query and Result types
const cacheOptions: IgdbCacheOptions = {
    maxAge: 60,
    staleIfError: 600,
    tags: (context: IgdbCacheTagContext) => [`igdb:${context.endpoint}`, context.query],
}
const cachedQuery = query.cache(cacheOptions)
expectTypeOf(cachedQuery).toEqualTypeOf<typeof query>()
expectTypeOf(await cachedQuery).toEqualTypeOf<typeof result>()
expectTypeOf(query.cache(false)).toEqualTypeOf<typeof query>()

// @ts-expect-error maxAge is required.
query.cache({ staleIfError: 60 })

// @ts-expect-error maxAge is required.
query.cache({})

// @ts-expect-error swr must be a boolean.
query.cache({ maxAge: 60, swr: 'yes' })

// @ts-expect-error The dev option was removed in favor of emulator: 'fallback'.
useIgdbMode({ dev: true })

// @ts-expect-error emulator: 'auto' was removed; omit emulator for the default.
useIgdbMode({ emulator: 'auto' })

// @ts-expect-error plain object rateLimit was replaced by createRateLimiter().
useIgdbMode({ rateLimit: { maxPerSecond: 0 } })

// 7. Compile-time rejections mirror core IgdbQuery
// @ts-expect-error Unknown endpoints are rejected.
useIgdbQuery('not_an_endpoint', { clientId: 'id', clientSecret: sealedSecret })

// @ts-expect-error Unknown nested fields are rejected.
queryWithSecret.fields('cover.not_a_field')

// @ts-expect-error Invalid comparison value types are rejected.
queryWithSecret.where((g) => eq(g.rating, '80'))

// @ts-expect-error Non-searchable endpoints reject search().
useIgdbQuery('covers', { clientId: 'id', clientSecret: sealedSecret }).search('zelda')
