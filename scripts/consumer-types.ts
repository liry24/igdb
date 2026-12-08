// Compiled against package.json exports and dist/index.d.ts + dist/emulator.d.ts + dist/vitehub.d.ts, never src/*.
// This file is checked in both NodeNext and Bundler mode without @types/node.
import {
    and,
    arrayEquals,
    arrayNotContains,
    arrayNotOverlaps,
    arrayOverlaps,
    contains,
    createIgdbClient,
    createMemoryTokenCache,
    createRateLimiter,
    desc,
    eq,
    getIgdbAccessToken,
    gte,
    startsWith,
} from '@liry24/igdb'
import type { Endpoint, Game, IgdbEmulator, IgdbRateLimiter, IgdbToken, IgdbTokenCache } from '@liry24/igdb'
import { createIgdbDumps } from '@liry24/igdb/dumps'
import { createIgdbEmulator, defaultEmulatorAliases, defaultEmulatorDataset } from '@liry24/igdb/emulator'
import type { EmulatorDataset, IgdbEmulatorOptions, IgdbEmulatorQueryContext } from '@liry24/igdb/emulator'
import { igdbImageUrl } from '@liry24/igdb/images'
import type { IgdbImageFormat, IgdbImageSize, IgdbImageUrlOptions } from '@liry24/igdb/images'
import { decodeTagNumber, encodeTagNumber, TAG_TYPES } from '@liry24/igdb/tags'
import type { DecodedIgdbTagNumber, IgdbTagType, IgdbTagTypeId } from '@liry24/igdb/tags'
import { resetIgdbEmulator, setIgdbEmulator } from '@liry24/igdb/testing'
import {
    createKvTokenCache,
    igdbEnv,
    igdbErrors,
    useIgdbMode,
    useIgdbMultiquery,
    useIgdbQuery,
} from '@liry24/igdb/vitehub'
import type {
    IgdbCacheOptions,
    IgdbCacheTagContext,
    IgdbEnvDeclarationMap,
    IgdbMode,
    IgdbResult,
    IgdbResultError,
    ViteHubKvLike,
} from '@liry24/igdb/vitehub'
import { createIgdbWebhooks, verifyWebhookRequest, verifyWebhookSecret } from '@liry24/igdb/webhooks'
import type { IgdbWebhookEvent, VerifyWebhookOptions, VerifyWebhookResult, WebhookRequest } from '@liry24/igdb/webhooks'

const fetchMock: typeof fetch = async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } })

const client = createIgdbClient({
    clientId: 'consumer-check',
    accessToken: 'consumer-token',
    fetch: fetchMock,
})

const endpoint: Endpoint = 'games'
const query = client
    .query(endpoint)
    .fields('name', 'cover.image_id')
    .where((game) => and(gte(game.rating, 80), arrayOverlaps(game.platforms, [6])))
    .orderBy((game) => desc(game.rating))
    .limit(1)
const rows = await query
const pending = query.execute({ signal: new AbortController().signal })
const mapped = query.then((page) => page.map((game) => game.name))

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Exact type equality requires two independent generic signatures.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T
type Row = Awaited<typeof query>[number]

export type DirectAwait = Expect<Equal<typeof rows, Row[]>>
export type ExplicitExecution = Expect<Equal<Awaited<typeof pending>, Row[]>>
export type ThenMapping = Expect<Equal<typeof mapped, Promise<(string | undefined)[]>>>
export type ImplicitId = Expect<Equal<Row['id'], number>>
export type SelectedName = Expect<Equal<Row['name'], string | undefined>>
export type PublicEntityId = Expect<Equal<Game['id'], number>>

declare const row: Row
const imageId: string | undefined = row.cover?.image_id
void imageId

// @ts-expect-error Unselected fields are not promised by the result type.
void row.rating

// @ts-expect-error Unknown endpoints are rejected.
client.query('not_an_endpoint')

// @ts-expect-error Nested field names are checked against the endpoint.
client.query('games').fields('cover.not_a_field')

// @ts-expect-error The comparison value cannot widen a numeric column to string.
client.query('games').where((game) => eq(game.rating, '80'))

// @ts-expect-error An absent response field does not make undefined a comparison value.
client.query('games').where((game) => gte(game.rating, undefined))

// @ts-expect-error Relation collection filters compare numeric IDs.
client.query('games').where((game) => arrayOverlaps(game.platforms, ['6']))

const tokenCache: IgdbTokenCache = createMemoryTokenCache()
const sampleToken: IgdbToken = { accessToken: 'token', expiresAt: Date.now() + 60_000 }
void tokenCache.set('key', sampleToken)

createIgdbClient({
    clientId: 'consumer-check',
    clientSecret: 'consumer-secret',
    tokenCache,
    dedupeAuth: false,
    fetch: fetchMock,
})

// @ts-expect-error Exactly one credential mode is required.
createIgdbClient({ clientId: 'consumer-check' })

// @ts-expect-error Credential modes are mutually exclusive.
createIgdbClient({ clientId: 'consumer-check', accessToken: 'token', clientSecret: 'secret' })

// @ts-expect-error tokenCache is only available with clientSecret.
createIgdbClient({ clientId: 'consumer-check', accessToken: 'token', tokenCache })

// @ts-expect-error dedupeAuth is only available with clientSecret.
createIgdbClient({ clientId: 'consumer-check', accessToken: 'token', dedupeAuth: false })

const dataset: EmulatorDataset = defaultEmulatorDataset
const aliases: Readonly<Record<number, readonly string[]>> = defaultEmulatorAliases
const emulatorOptions: IgdbEmulatorOptions = {
    data: dataset,
    aliases,
    mode: 'merge',
    delayMs: 0,
    onQuery: (_ctx: IgdbEmulatorQueryContext) => undefined,
}
const emulator: IgdbEmulator = createIgdbEmulator(emulatorOptions)
const emulatedClient = createIgdbClient({ emulator, timeout: 5_000 })
const emulatedRows = await emulatedClient.query('games').fields('id', 'slug', 'name', 'cover.image_id').search('sf6')
type EmulatedRow = (typeof emulatedRows)[number]
export type EmulatedSlug = Expect<Equal<EmulatedRow['slug'], string | undefined>>
export type EmulatedCoverImageId = Expect<Equal<NonNullable<EmulatedRow['cover']>['image_id'], string | undefined>>

// @ts-expect-error emulator cannot be combined with clientId.
createIgdbClient({ emulator, clientId: 'consumer-check' })

// @ts-expect-error emulator cannot be combined with clientSecret.
createIgdbClient({ emulator, clientSecret: 'consumer-secret' })

// @ts-expect-error emulator cannot be combined with accessToken.
createIgdbClient({ emulator, accessToken: 'consumer-token' })

// @ts-expect-error emulator cannot be combined with fetch.
createIgdbClient({ emulator, fetch: fetchMock })

// @liry24/igdb/images consumer checks
const imageSize: IgdbImageSize = 'cover_big_2x'
const imageFormat: IgdbImageFormat = 'webp'
const imageOptions: IgdbImageUrlOptions = { format: imageFormat }
const coverUrl = igdbImageUrl(row.cover?.image_id, imageSize, imageOptions)
export type CoverUrlType = Expect<Equal<typeof coverUrl, string | undefined>>
igdbImageUrl(null, 'original')

// @ts-expect-error Unknown image sizes are rejected.
igdbImageUrl('co1wyy', 'huge')

// @ts-expect-error original has no retina variant.
igdbImageUrl('co1wyy', 'original_2x')

// @ts-expect-error Unknown image formats are rejected.
igdbImageUrl('co1wyy', 'thumb', { format: 'gif' })

// @liry24/igdb/testing consumer checks
const installedEmulator: IgdbEmulator = setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 1 }] } })
setIgdbEmulator(installedEmulator)
setIgdbEmulator()
resetIgdbEmulator()

// @ts-expect-error setIgdbEmulator() takes an emulator or emulator options.
setIgdbEmulator('fixtures')

// @liry24/igdb/vitehub consumer checks
const declaredEnv: IgdbEnvDeclarationMap = igdbEnv({ optional: true })
void declaredEnv

const mockKvHandle: ViteHubKvLike = {
    get: async () => [undefined, null],
    set: async () => [undefined, undefined],
    delete: async () => [undefined, undefined],
}
const kvTokenCache: IgdbTokenCache = createKvTokenCache({ kv: mockKvHandle, prefix: 'consumer:' })
const hubQuery = useIgdbQuery('games', { emulator: true, tokenCache: undefined, kv: false })
    .fields('name', 'cover.image_id')
    .where((game) => eq(game.id, 191692))
    .limit(1)
const hubResult = await hubQuery
const [hubError, hubRows] = hubResult
if (hubError) {
    const checked: IgdbResultError = hubError
    if (igdbErrors.IGDB_RATE_LIMITED.is(checked)) {
        const delay: number | undefined = checked.data.retryAfter
        void delay
    }
} else {
    type HubRow = (typeof hubRows)[number]
    const firstHubRow: HubRow | undefined = hubRows[0]
    const coverId: string | undefined = firstHubRow?.cover?.image_id
    void coverId
}
export type HubResultType = Expect<
    Equal<typeof hubResult, IgdbResult<{ id: number; name?: string; cover?: { id: number; image_id?: string } }[]>>
>
void kvTokenCache

const hubCacheOptions: IgdbCacheOptions = {
    maxAge: 60,
    staleIfError: 600,
    tags: (context: IgdbCacheTagContext) => [`igdb:${context.endpoint}`],
}
const cachedHubQuery = hubQuery.cache(hubCacheOptions)
export type CachedHubQueryType = Expect<Equal<typeof cachedHubQuery, typeof hubQuery>>
void hubQuery.cache(false)

// @ts-expect-error cache() requires maxAge.
hubQuery.cache({ staleIfError: 60 })

useIgdbMode({ emulator: 'fallback' })

// @ts-expect-error The dev option was removed in favor of emulator: 'fallback'.
useIgdbMode({ dev: true })

// @ts-expect-error emulator: 'auto' was removed; omit emulator for the default.
useIgdbMode({ emulator: 'auto' })

const hubMode: IgdbMode = useIgdbMode({ emulator: true })
void hubMode
export type HubModeType = Expect<Equal<ReturnType<typeof useIgdbMode>, 'live' | 'emulator' | 'unconfigured'>>
const hubMq = useIgdbMultiquery((q) => ({ total: q('games').count() }), { emulator: true })
void hubMq

// @ts-expect-error Unknown endpoints are rejected on useIgdb().
useIgdbQuery('not_an_endpoint')

// @ts-expect-error Nested field names are checked against the endpoint on useIgdb().
useIgdbQuery('games').fields('cover.not_a_field')

// @ts-expect-error Search is rejected on non-searchable endpoints in useIgdb().
useIgdbQuery('covers').search('zelda')

// New core API consumer checks (exclude, count, multiquery, paginate, getIgdbAccessToken, webhooks, dumps)
const excludedRows = await emulatedClient.query('games').fields('*').exclude('summary').limit(1)
type ExcludedRow = (typeof excludedRows)[number]
// @ts-expect-error Excluded field is omitted from the projected result type.
void (excludedRows[0] as ExcludedRow).summary
const gameCount: number = await emulatedClient
    .query('games')
    .where((g) =>
        and(
            startsWith(g.name, 'E'),
            contains(g.name, 'Ring', { caseSensitive: false }),
            arrayEquals(g.platforms, [6]),
            arrayNotContains(g.platforms, [48]),
            arrayNotOverlaps(g.themes, [42]),
        ),
    )
    .count()
void gameCount

const mqRes = await emulatedClient.multiquery((q) => ({
    total: q('games').count(),
    items: q('games').fields('id', 'name').limit(2),
}))
export type MultiQueryTotal = Expect<Equal<typeof mqRes.total, number>>

for await (const page of emulatedClient.query('games').fields('id').paginate({ pageSize: 5, maxPages: 1 })) {
    const firstId: number | undefined = page[0]?.id
    void firstId
}

const tokenPromise: Promise<IgdbToken> = getIgdbAccessToken({
    clientId: 'consumer-check',
    clientSecret: 'consumer-secret',
    fetch: fetchMock,
})
void tokenPromise
const rateLimiter: IgdbRateLimiter = createRateLimiter({ maxPerSecond: 4, maxConcurrent: 8 })
createIgdbClient({
    clientId: 'consumer-check',
    accessToken: 'consumer-token',
    rateLimit: rateLimiter,
    fetch: fetchMock,
})
void createIgdbWebhooks(client).list()
void createIgdbDumps(client).list()

// @liry24/igdb/tags consumer checks
const tagType: IgdbTagType = 'genre'
const tagTypeId: IgdbTagTypeId = TAG_TYPES.genre
const encodedTag: number = encodeTagNumber(tagType, 5)
const decodedTag: DecodedIgdbTagNumber = decodeTagNumber(encodeTagNumber(tagTypeId, 5))
void encodedTag
void decodedTag

// @liry24/igdb/webhooks consumer checks
const secretOk: boolean = verifyWebhookSecret('a', 'a')
const verifyOpts: VerifyWebhookOptions = { secret: 'secret', maxBodyBytes: 1024, allowedEndpoints: ['games'] }
const webhookReq: WebhookRequest = new Request('https://example.com/hook', { method: 'POST', body: '{}' })
const verified: VerifyWebhookResult = await verifyWebhookRequest(webhookReq, verifyOpts)
if (verified.ok) {
    const event: IgdbWebhookEvent = verified.event
    void event
}
void secretOk
