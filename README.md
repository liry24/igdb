# @liry24/igdb

Type-safe, zero-dependency IGDB API client for Node.js and Web runtimes.

## Install

```sh
npm i @liry24/igdb
```

## Usage

Create a client on the server with Twitch credentials (tokens are acquired, cached, and refreshed on `401` automatically) or an existing access token:

```ts
import { createIgdbClient } from '@liry24/igdb'

const igdb = createIgdbClient({ clientId, clientSecret /* or accessToken */ })

const games = await igdb.query('games').fields('id', 'name', 'slug', 'cover.image_id').search('Zelda').limit(10)
```

`createIgdbClient` also accepts `timeoutMs` (default `10_000`) and a custom `fetch` implementation. Never expose Twitch credentials in browser code.

### Cloudflare Workers (`workerd`)

On Cloudflare Workers, `createIgdbClient({ clientId, clientSecret })` automatically shares fetched tokens across clients in the same isolate (scoped per `fetch` function) with `dedupeAuth` disabled by default so no in-flight I/O crosses requests. Overlapping requests on a cold cache may each fetch a token.

```ts
import { createIgdbClient } from '@liry24/igdb'

export async function searchGames(clientId: string, clientSecret: string, q: string) {
    const igdb = createIgdbClient({ clientId, clientSecret, timeoutMs: 5_000 })
    return await igdb.query('games').fields('id', 'slug', 'name', 'cover.image_id').search(q).limit(10)
}
```

Pass `tokenCache` (such as a module-scope `createMemoryTokenCache()`, or a custom store) to control caching explicitly—this is also required if your Worker disables global `navigator`. Supplying `tokenCache` also defaults `dedupeAuth` to `false`.

### Local development and testing (emulator)

Use `@liry24/igdb/emulator` to run queries in memory with built-in fixtures and no Twitch credentials or network requests:

```ts
import { createIgdbClient } from '@liry24/igdb'
import { createIgdbEmulator } from '@liry24/igdb/emulator'

const igdb = createIgdbClient({ emulator: createIgdbEmulator() })
const games = await igdb.query('games').fields('id', 'slug', 'name', 'cover.image_id').search('sf6').limit(10)
```

Pass `{ data, mode: 'merge' | 'replace', aliases, delayMs, onQuery }` to customize fixtures or inject `IgdbError` failures. Loading it with `await import('@liry24/igdb/emulator')` splits the emulator and fixtures into a separate on-demand chunk instead of bundling them into the main entry.

### ViteHub

`@liry24/igdb/vitehub` integrates with `vite-hub` (`>=0.7.0`) for server env secrets (`SecretEnv`), L1+L2 `vite-hub/kv` token caching, emulator fallback, and `[error, data]` `Result` handling:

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

import { useIgdb } from '@liry24/igdb/vitehub'
import { defineEventHandler, getQuery } from 'nitro/h3'
import { toResponse } from 'vite-hub/runtime'

export default defineEventHandler(async (event) => {
    const q = String(getQuery(event).q ?? '').trim()
    const [error, games] = await useIgdb()
        .query('games')
        .fields('id', 'slug', 'name', 'cover.image_id')
        .search(q)
        .limit(10)

    if (error) return toResponse(error)
    return games
})
```

When Twitch credentials are missing, `useIgdb()` returns `IGDB_CONFIG_MISSING`. The library does not guess whether it runs in development, so to answer from `@liry24/igdb/emulator` instead, pass `emulator: 'fallback'` based on your app's own flag:

```ts
const igdb = useIgdb({ emulator: import.meta.dev ? 'fallback' : undefined })
```

To control the emulator from the environment instead, declare `IGDB_USE_EMULATOR` with `igdbEnv({ emulator: true })`; it then forces the emulator on or off wherever it is set, and an `emulator` option in code takes precedence. The default `igdbEnv()` does not declare it, so a stray value is never read.

Call `useIgdb().mode()` inside a request to see which source answers queries: `'live'`, `'emulator'`, or `'unconfigured'`. It uses the same credential checks as query execution, so values that are blank or contain line breaks count as missing. Tokens are stored in KV under `igdb:token:v1:<SHA-256 of the client ID and secret>`, so they stay apart from `vite-hub/cache` entries when both share a store; you do not need a `prefix`. Use `createKvTokenCache()` directly if you prefer the core `createIgdbClient()`.

Add `.cache()` to a query to cache live results with `vite-hub/cache` (requires a Nitro server):

```ts
const [error, games] = await useIgdb()
    .query('games')
    .fields('id', 'slug', 'name', 'cover.image_id')
    .search(q)
    .limit(10)
    .cache({ maxAge: 3600, staleIfError: 86_400, tags: ['igdb:games'] })
```

- Results are stored under the endpoint and a SHA-256 of `.build()`. Queries with the same cache options share in-flight requests.
- Within `staleIfError` seconds after `maxAge`, IGDB errors return the stored result instead of the error. The query still returns `[error, data]`.
- `tags` (an array, or a function of `{ endpoint, query }`) work with `invalidateTag()`. There are no tags by default, because each tag costs one storage read per call.
- Only live results are cached. Emulator and unconfigured executions bypass the cache, and `vite-hub/cache` is imported only on the first cached live execution.
- If the caller's `signal` aborts, that call returns `IGDB_ABORTED`, but the shared request continues and its result is still cached.
- Call `.cache(false)` to remove caching from a derived query.

#### Testing with `useIgdb()`

`@liry24/igdb/testing` installs an emulator that every `useIgdb()` client uses until it is reset, ahead of live credentials, server env, and the `emulator` option. Code under test needs no `vi.mock()`:

```ts
import { resetIgdbEmulator, setIgdbEmulator } from '@liry24/igdb/testing'
import { afterEach, beforeEach } from 'vitest'

beforeEach(() => {
    setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 1, slug: 'my-game', name: 'My Game' }] } })
})
afterEach(() => resetIgdbEmulator())
```

`setIgdbEmulator()` takes an `IgdbEmulator` from `createIgdbEmulator()` or emulator options (default: built-in fixtures) and returns the installed emulator. While it is installed, `mode()` returns `'emulator'` and `.cache()` is bypassed. Use emulator `onQuery` to inject `IgdbError` failures.

### Image URLs

`@liry24/igdb/images` builds IGDB image CDN URLs. It has no imports, so it is safe to use in browser code:

```ts
import { igdbImageUrl } from '@liry24/igdb/images'

igdbImageUrl(game.cover?.image_id, 'cover_big') // https://images.igdb.com/igdb/image/upload/t_cover_big/co1wyy.jpg
igdbImageUrl(game.cover?.image_id, 'cover_big_2x', { format: 'webp' })
igdbImageUrl('//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg', 'screenshot_med') // replaces the size
```

The first argument is an `image_id` or an existing IGDB image URL. For `null`, `undefined`, or a value that is neither a valid `image_id` nor an `images.igdb.com` image URL, it returns `undefined`. Sizes are `cover_small`, `cover_big`, `screenshot_med`, `screenshot_big`, `screenshot_huge`, `logo_med`, `thumb`, `micro`, `720p`, `1080p`, their `_2x` retina variants, and `original`. An unknown size or format throws `TypeError`.

## Filters, sorting, and execution

Queries are immutable and reusable. Awaiting a query executes a fresh request; call `.build()` to inspect the APICalypse string or `.execute()` to pass per-request options:

```ts
import { and, arrayOverlaps, desc, eq, gte } from '@liry24/igdb'

const games = await igdb
    .query('games')
    .fields('name', 'rating', 'cover.image_id')
    .where((g) => and(gte(g.rating, 80), arrayOverlaps(g.platforms, [6])))
    .orderBy((g) => desc(g.rating))
    .limit(20)
    .offset(0)

const controller = new AbortController()
const [game] = await igdb
    .query('games')
    .fields('name', 'slug')
    .where((g) => eq(g.id, gameId))
    .limit(1)
    .execute({ signal: controller.signal, timeoutMs: 5_000 })
```

Available helpers: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `inArray`, `notInArray`, `isNull`, `isNotNull`, `arrayContains`, `arrayOverlaps`, `asc`, and `desc`.

Upstream and network failures throw `IgdbError` with `code` (`HTTP_ERROR`, `NETWORK_ERROR`, `INVALID_RESPONSE`, `TIMEOUT`, `ABORTED`), `phase` (`auth` | `request`), `status`, and `retryAfter` (seconds), without leaking response bodies or credentials.

See the [IGDB API documentation](https://api-docs.igdb.com/) for endpoints and fields.

## Development

```sh
upm install --frozen-lockfile
upm run check
```

Refresh the committed IGDB v4 schema snapshot and generated types with `upm run schema:update`.

Releases are automated with [uppt](https://github.com/danielroe/uppt): pushes to `main` open a draft release PR, and squash-merging it tags, verifies CI and the packed tarball, and stages an npm OIDC publish. If a breaking change targets IGDB v4, edit `version` in `package.json` on the `release/v*` branch to keep major `4`.

## License

[MIT](./LICENSE)
