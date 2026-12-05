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

Options include `timeoutMs` (default `10_000`), `fetch`, and `tokenCache` (`createMemoryTokenCache()` or a custom store). On Cloudflare Workers, tokens are shared within the isolate automatically without sharing in-flight I/O across requests. Never expose Twitch credentials in browser code.

### Emulator

Use `@liry24/igdb/emulator` to run queries in memory with built-in fixtures and no Twitch credentials or network requests:

```ts
import { createIgdbClient } from '@liry24/igdb'
import { createIgdbEmulator } from '@liry24/igdb/emulator'

const igdb = createIgdbClient({ emulator: createIgdbEmulator() })
const games = await igdb.query('games').fields('id', 'slug', 'name', 'cover.image_id').search('sf6').limit(10)
```

Pass `{ data, mode: 'merge' | 'replace', aliases, delayMs, onQuery }` to customize fixtures or inject `IgdbError` failures, or use `await import('@liry24/igdb/emulator')` to load it on demand.

### Image URLs

`@liry24/igdb/images` builds IGDB image CDN URLs with zero imports, making it safe for browser code:

```ts
import { igdbImageUrl } from '@liry24/igdb/images'

igdbImageUrl(game.cover?.image_id, 'cover_big') // https://images.igdb.com/igdb/image/upload/t_cover_big/co1wyy.jpg
igdbImageUrl(game.cover?.image_id, 'cover_big_2x', { format: 'webp' })
igdbImageUrl('//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg', 'screenshot_med') // replaces the size
```

Pass an `image_id` or existing IGDB image URL (returns `undefined` for missing or invalid inputs). Supports all IGDB size presets (including `_2x` variants and `'original'`) and `'jpg' | 'png' | 'webp'` formats; invalid sizes or formats throw `TypeError`.

### ViteHub

`@liry24/igdb/vitehub` integrates with `vite-hub` (`>=0.7.0`) for server env secrets (`SecretEnv`), `vite-hub/kv` token caching, emulator fallback, and `[error, data]` `Result` tuples:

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

When credentials are missing, `useIgdb()` returns `IGDB_CONFIG_MISSING`; other Server Env errors (such as `ENV_REQUIRED_MISSING`) are thrown as-is. Pass `emulator: 'fallback'` from your app's own flag to fall back to the emulator, or opt into `IGDB_USE_EMULATOR` via `igdbEnv({ emulator: true })`:

```ts
const igdb = useIgdb({ emulator: import.meta.dev ? 'fallback' : undefined })
```

Use `igdb.mode()` inside a request to inspect the resolved source (`'live'`, `'emulator'`, or `'unconfigured'`), or `createKvTokenCache()` directly with `createIgdbClient()`.

Chain `.cache()` to cache live results with `vite-hub/cache` (requires a Nitro server):

```ts
const [error, games] = await useIgdb()
    .query('games')
    .fields('id', 'slug', 'name')
    .search(q)
    .limit(10)
    .cache({ maxAge: 3600, staleIfError: 86_400, tags: ['igdb:games'] })
```

Caching shares in-flight requests, serves stored rows on upstream errors within `staleIfError`, supports `tags` (array or `({ endpoint, query }) => ...`) for `invalidateTag()`, and can be cleared on derived queries with `.cache(false)`. Emulator and unconfigured calls bypass the cache.

#### Testing

`@liry24/igdb/testing` installs an emulator used by all `useIgdb()` calls (bypassing `.cache()`) until reset—no `vi.mock()` needed:

```ts
import { resetIgdbEmulator, setIgdbEmulator } from '@liry24/igdb/testing'
import { afterEach, beforeEach } from 'vitest'

beforeEach(() => setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 1, slug: 'my-game', name: 'My Game' }] } }))
afterEach(() => resetIgdbEmulator())
```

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

Helpers: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `inArray`, `notInArray`, `isNull`, `isNotNull`, `arrayContains`, `arrayOverlaps`, `asc`, and `desc`. Failures throw `IgdbError` with `code`, `phase`, `status`, and `retryAfter`. See the [IGDB API documentation](https://api-docs.igdb.com/) for endpoints and fields.

## Development

```sh
upm install --frozen-lockfile
upm run check
```

Refresh the committed IGDB v4 schema snapshot and generated types with `upm run schema:update`.

Releases are automated with [uppt](https://github.com/danielroe/uppt): pushes to `main` open a draft release PR, and squash-merging it tags, verifies CI and the packed tarball, and stages an npm OIDC publish. If a breaking change targets IGDB v4, edit `version` in `package.json` on the `release/v*` branch to keep major `4`.

## License

[MIT](./LICENSE)
