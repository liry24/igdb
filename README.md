# @liry24/igdb

Type-safe, zero-dependency IGDB API v4 client for Node.js, Bun, Deno, Cloudflare Workers, and browsers.

| Entrypoint              | Purpose                                                                                   | Browser-safe                 |
| ----------------------- | ----------------------------------------------------------------------------------------- | ---------------------------- |
| `@liry24/igdb`          | Client, APICalypse query builder, `multiquery`, `createRateLimiter`, `getIgdbAccessToken` | Server only (credentials)    |
| `@liry24/igdb/images`   | IGDB image CDN URL builder (`igdbImageUrl`)                                               | Yes (zero imports)           |
| `@liry24/igdb/tags`     | 32-bit Tag Number encoder/decoder (`encodeTagNumber`, `decodeTagNumber`)                  | Yes (zero imports)           |
| `@liry24/igdb/webhooks` | Webhook management (`createIgdbWebhooks`) & verification (`verifyWebhookRequest`)         | Edge / Server (zero imports) |
| `@liry24/igdb/dumps`    | IGDB Data Partner CSV Dumps API (`createIgdbDumps`)                                       | Server only (zero imports)   |
| `@liry24/igdb/emulator` | In-memory IGDB emulator with built-in fixtures (`createIgdbEmulator`)                     | Yes                          |
| `@liry24/igdb/vitehub`  | ViteHub integration (`igdbEnv`, `useIgdbQuery`, `useIgdbMultiquery`, `useIgdbMode`, KV)   | Server (ViteHub)             |
| `@liry24/igdb/testing`  | Global emulator override for ViteHub tests (`setIgdbEmulator`)                            | Test                         |

## Install

```sh
npm i @liry24/igdb
```

## Quick Start

Create a client on the server with Twitch credentials (OAuth2 tokens are acquired, cached, and refreshed on `401` automatically) or an existing access token:

```ts
import { createIgdbClient } from '@liry24/igdb'

const igdb = createIgdbClient({ clientId, clientSecret /* or accessToken */ })

const games = await igdb.query('games').fields('id', 'name', 'slug', 'cover.image_id').search('Zelda').limit(10)
```

> Never expose Twitch `clientId`, `clientSecret`, or `accessToken` in browser code. To develop without credentials, use the [in-memory emulator](#in-memory-emulator-liry24igdbemulator).

<details>
<summary>Need Twitch credentials? (1-minute setup)</summary>

IGDB API v4 authenticates through Twitch. You only need a free Twitch account:

1. Enable **Two-Factor Authentication (2FA)** in [Twitch Security Settings](https://www.twitch.tv/settings/security) (required by Twitch before registering an app).
2. Open [Register Your Application](https://dev.twitch.tv/console/apps/create) in the Twitch Developer Console:
    - **Name**: any unique application name.
    - **OAuth Redirect URLs**: enter `http://localhost` and click **Add** (not used by IGDB, but required by the form).
    - **Category**: choose any matching category (for example, `Website Integration`).
    - **Client Type**: select **`Confidential`** (`Public` apps cannot generate a Client Secret).
3. Open **Manage** on the created app, copy the **Client ID**, and click **New Secret** to generate a **Client Secret**.
4. Store them in server-only environment variables (never commit `.env`):

```env
TWITCH_CLIENT_ID=your_client_id
TWITCH_CLIENT_SECRET=your_client_secret
# (IGDB_CLIENT_ID / IGDB_CLIENT_SECRET are also recognized by igdbEnv())
```

</details>

## Querying

Queries are immutable and reusable. Awaiting a query sends a fresh request; call `.build()` to inspect the serialized APICalypse string or `.execute(options)` to pass per-request overrides (`signal`, `timeout`, `retry`).

### Fields, Filters, and Sorting

```ts
import { and, arrayOverlaps, desc, eq, gte } from '@liry24/igdb'

const games = await igdb
    .query('games')
    .fields('name', 'rating', 'cover.image_id')
    .where((g) => and(gte(g.rating, 80), arrayOverlaps(g.platforms, [6])))
    .orderBy((g) => desc(g.rating))
    .limit(20)
    .offset(0)

// Exclude fields from wildcard selection
const slim = await igdb.query('games').fields('*').exclude('screenshots', 'keywords').limit(10)

// Per-request AbortSignal and timeout
const controller = new AbortController()
const [game] = await igdb
    .query('games')
    .fields('name', 'slug')
    .where((g) => eq(g.id, gameId))
    .limit(1)
    .execute({ signal: controller.signal, timeout: 5_000 })
```

Available expression helpers:

- **Comparison**: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `isNull`, `isNotNull`
- **String matching**: `ieq`, `startsWith`, `endsWith`, `contains` (support `{ caseSensitive: false }`)
- **Lists & arrays**: `inArray`, `notInArray`, `arrayContains`, `arrayOverlaps`, `arrayEquals`, `arrayNotContains`, `arrayNotOverlaps`
- **Logical & sorting**: `and`, `or`, `asc`, `desc`

### Count, Multi-Query, and Pagination

```ts
// Count matching records via POST /v4/{endpoint}/count
const total = await igdb
    .query('games')
    .where((g) => gte(g.rating, 80))
    .count()

// Batch up to 10 sub-queries (including count) in one POST /v4/multiquery request
const batch = await igdb.multiquery((q) => ({
    total: q('games')
        .where((g) => gte(g.rating, 80))
        .count(),
    items: q('games')
        .fields('id', 'name', 'rating')
        .where((g) => gte(g.rating, 80))
        .limit(20),
}))

// Paginate past IGDB's 500-row limit
for await (const page of igdb.query('games').fields('id', 'name').paginate({ pageSize: 500, maxPages: 5 })) {
    console.log(page.length)
}
```

## Client Configuration & Auth

`createIgdbClient()` options follow `ofetch` conventions:

| Option             | Default                                    | Description                                                                                                  |
| ------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `timeout`          | `10_000`                                   | Total request timeout in ms (including auth and retries).                                                    |
| `baseURL`          | `https://api.igdb.com/v4`                  | Custom IGDB v4 base URL (for example a proxy).                                                               |
| `retry`            | `false`                                    | Retry attempts for transient HTTP errors (`number \| false`).                                                |
| `retryDelay`       | `0`                                        | Delay in ms or `(context) => number` callback.                                                               |
| `retryStatusCodes` | `[408, 409, 425, 429, 500, 502, 503, 504]` | HTTP status codes eligible for retry.                                                                        |
| `rateLimit`        | `false`                                    | Pass `createRateLimiter()` (4 req/s & 8 concurrent) or `createRateLimiter({ maxPerSecond, maxConcurrent })`. |
| `tokenCache`       | built-in                                   | Custom `IgdbTokenCache` or `createMemoryTokenCache()` (`clientSecret` mode).                                 |
| `fetch`            | `globalThis.fetch`                         | Custom `fetch` implementation.                                                                               |

On Cloudflare Workers, tokens are shared within the isolate automatically without sharing in-flight I/O across requests.

To acquire a Twitch OAuth2 app access token outside the client (for example in a CLI or shared auth service):

```ts
import { getIgdbAccessToken } from '@liry24/igdb'

const { accessToken, expiresAt } = await getIgdbAccessToken({ clientId, clientSecret })
```

### Error Handling

Transport, auth, timeout, and response validation failures throw `IgdbError` with `code` (`'HTTP_ERROR' | 'NETWORK_ERROR' | 'INVALID_RESPONSE' | 'TIMEOUT' | 'ABORTED'`), `phase` (`'auth' | 'request'`), `status`, and `retryAfter`. See the [IGDB API documentation](https://api-docs.igdb.com/) for endpoints and fields.

## Additional IGDB APIs & Helpers

### Image URLs (`@liry24/igdb/images`)

Zero-import, browser-safe CDN URL builder supporting all IGDB size presets (including `_2x` variants and `'original'`) and `'jpg' | 'png' | 'webp'` formats:

```ts
import { igdbImageUrl } from '@liry24/igdb/images'

igdbImageUrl(game.cover?.image_id, 'cover_big') // https://images.igdb.com/igdb/image/upload/t_cover_big/co1wyy.jpg
igdbImageUrl(game.cover?.image_id, 'cover_big_2x', {
    format: 'webp',
    baseURL: 'https://cdn.example.com/igdb/image/upload',
})
igdbImageUrl('//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg', 'screenshot_med') // replaces the size
```

Returns `undefined` for `null`, `undefined`, or unrecognized inputs; invalid sizes, formats, or `baseURL` values throw `TypeError`.

### Tag Numbers (`@liry24/igdb/tags`)

Zero-import, browser-safe helpers for encoding/decoding 32-bit IGDB Tag Numbers used in `games.tags`:

```ts
import { decodeTagNumber, encodeTagNumber } from '@liry24/igdb/tags'

const shooterTag = encodeTagNumber('genre', 5) // 268435461
decodeTagNumber(shooterTag) // { type: 'genre', typeId: 1, id: 5 }
```

### Webhooks (`@liry24/igdb/webhooks`)

Manage webhooks with `createIgdbWebhooks(igdb)` (`register`, `list`, `get`, `delete`, `test`) and verify incoming deliveries with `verifyWebhookRequest()` from the zero-import `@liry24/igdb/webhooks` subpath:

```ts
import { createIgdbWebhooks, verifyWebhookRequest } from '@liry24/igdb/webhooks'

const webhooks = createIgdbWebhooks(igdb)
const registered = await webhooks.list()

const result = await verifyWebhookRequest(request, { secret: process.env.IGDB_WEBHOOK_SECRET! })
if (!result.ok) return new Response('Unauthorized', { status: 401 })

console.log(result.event.endpoint, result.event.operation, result.event.payload)
```

### Data Dumps (`@liry24/igdb/dumps`)

Access daily CSV Data Dumps (exclusively available to IGDB Data Partners) from `@liry24/igdb/dumps`:

```ts
import { createIgdbDumps } from '@liry24/igdb/dumps'

const dumps = createIgdbDumps(igdb)
const available = await dumps.list()
const gamesDump = await dumps.get('games')
```

## Emulator & Testing

### In-Memory Emulator (`@liry24/igdb/emulator`)

Run queries in memory with built-in fixtures and no Twitch credentials or network requests:

```ts
import { createIgdbClient } from '@liry24/igdb'
import { createIgdbEmulator } from '@liry24/igdb/emulator'

const igdb = createIgdbClient({ emulator: createIgdbEmulator() })
const games = await igdb.query('games').fields('id', 'slug', 'name', 'cover.image_id').search('sf6').limit(10)
```

Pass `{ data, mode: 'merge' | 'replace', aliases, delayMs, onQuery }` to customize fixtures or inject `IgdbError` failures, or use `await import('@liry24/igdb/emulator')` to load it on demand.

### ViteHub (`@liry24/igdb/vitehub`)

Integrates with `vite-hub` (`>=0.10.0`) for `SecretEnv`, `vite-hub/kv` token caching, emulator fallback, `.cache()`, and `[error, data]` `Result` tuples:

```ts
// vite.config.ts or nuxt.config.ts
import { igdbEnv } from '@liry24/igdb/vitehub'

vitehub({
    kv: true,
    env: { server: { igdb: igdbEnv() } },
})
```

```ts
// server/api/games.get.ts
import { useIgdbQuery } from '@liry24/igdb/vitehub'
import { defineEventHandler, getQuery } from 'nitro/h3'
import { toResponse } from 'vite-hub/runtime'

export default defineEventHandler(async (event) => {
    const q = String(getQuery(event).q ?? '').trim()
    const [error, games] = await useIgdbQuery('games')
        .fields('id', 'slug', 'name', 'cover.image_id')
        .search(q)
        .limit(10)
        .cache({ maxAge: 3600, staleIfError: 86_400, tags: ['igdb:games'] })

    if (error) return toResponse(error)
    return games
})
```

- **Fallback & mode**: missing credentials return `IGDB_CONFIG_MISSING` (other Server Env errors such as `ENV_REQUIRED_MISSING` are thrown as-is). Pass `emulator: import.meta.dev ? 'fallback' : undefined` or opt into `IGDB_USE_EMULATOR` via `igdbEnv({ emulator: true })`. Use `useIgdbMultiquery((q) => ({ ... }))` for batched queries, inspect the active source with `useIgdbMode()` (`'live' | 'emulator' | 'unconfigured'`), or pass `createKvTokenCache()` directly to `createIgdbClient()`.
- **Caching**: `.cache()` requires a Nitro server, shares in-flight requests, serves stored rows on upstream errors within `staleIfError`, supports `tags` (array or `({ endpoint, mode, query }) => ...`), and can be cleared with `.cache(false)`. Emulator and unconfigured calls bypass the cache.
- **Testing (`@liry24/igdb/testing`)**: install an emulator for all `useIgdbQuery()`, `useIgdbMultiquery()`, and `useIgdbMode()` calls (bypassing `.cache()`) without `vi.mock()`:

```ts
import { resetIgdbEmulator, setIgdbEmulator } from '@liry24/igdb/testing'
import { afterEach, beforeEach } from 'vitest'

beforeEach(() => setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 1, slug: 'my-game', name: 'My Game' }] } }))
afterEach(() => resetIgdbEmulator())
```

## Development

```sh
upm install --frozen-lockfile
upm run check
```

Refresh the committed IGDB v4 schema snapshot and generated types with `upm run schema:update`.

Releases are automated with [uppt](https://github.com/danielroe/uppt): pushes to `main` open a draft release PR, and squash-merging it tags, verifies CI and the packed tarball, and stages an npm OIDC publish. If a breaking change targets IGDB v4, edit `version` in `package.json` on the `release/v*` branch to keep major `4`.

## License

[MIT](./LICENSE)
