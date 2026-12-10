import type { IgdbEmulatorOptions } from '../emulator.js'
import type {
    Endpoint,
    IgdbEmulator,
    IgdbErrorPhase,
    IgdbRateLimiter,
    IgdbRetryContext,
    IgdbTokenCache,
} from '../index.js'

/** Minimal structural representation of ViteHub's `SecretEnv<T>` so consumers do not require Node/ViteHub ambient types. */
export interface ViteHubSecretLike<T = string> {
    unseal(): T
}

/** A plain string or a ViteHub `SecretEnv<string>`. */
export type MaybeSecretString = string | ViteHubSecretLike

/** Minimal structural KV handle compatible with `vite-hub/kv` (`KVStorage`). */
export interface ViteHubKvLike {
    get<T = unknown>(key: string): Promise<readonly [unknown, T | null | undefined]>
    set(key: string, value: unknown, options?: { ttl?: `${number}s` }): Promise<readonly [unknown, unknown?]>
    delete(key: string): Promise<readonly [unknown, unknown?]>
    store?(name: string): ViteHubKvLike
}

/** Structural equivalent of `@vite-hub/env`'s `EnvSourceContext`. */
export interface IgdbEnvSourceContext {
    build: {
        timestamp: () => string
    }
    env: Record<string, string | undefined>
    git: {
        branch: () => Promise<string>
        commit: (options?: { short?: boolean }) => Promise<string>
        tag: () => Promise<string | undefined>
    }
    mode: 'build' | 'runtime'
    packageJson: () => Promise<Record<string, unknown>>
    rootDir: string
}

/** Structural equivalent of `@vite-hub/env`'s `EnvSource`. */
export type IgdbEnvSource =
    | {
          kind: 'custom'
          label: string
          resolver: (context: IgdbEnvSourceContext) => unknown
          serializable: false
      }
    | {
          kind: 'env'
          label: string
          name: string
          names?: string[]
          canonical?: string | false
          serializable: true
      }
    | {
          kind: 'git-branch'
          label: 'git:branch'
          serializable: true
      }
    | {
          kind: 'git-commit'
          label: 'git:commit'
          serializable: true
          short?: boolean
      }
    | {
          kind: 'git-tag'
          label: 'git:tag'
          serializable: true
      }
    | {
          kind: 'build-timestamp'
          label: 'build:timestamp'
          serializable: true
      }
    | {
          kind: 'package-json'
          label: string
          path: string
          serializable: true
      }
    | {
          key: string
          kind: 'provider'
          label: 'provider'
          provider: string
          serializable: true
      }

/** Structural equivalent of `@vite-hub/env`'s `EnvVariableDeclaration`. */
export interface IgdbEnvVariableDeclaration {
    kind: 'env-variable'
    required: boolean
    secret: boolean
    schema: unknown
    default?: unknown
    description?: string
    source?: IgdbEnvSource
    type?: string
}

/** Env declaration group returned by `igdbEnv()`. */
export interface IgdbEnvDeclarationMap {
    [key: string]: IgdbEnvVariableDeclaration
    clientId: IgdbEnvVariableDeclaration
    clientSecret: IgdbEnvVariableDeclaration
}

/** Custom host environment variable names for `igdbEnv()`. */
export interface IgdbEnvSources {
    readonly clientId?: string | readonly string[] | undefined
    readonly clientSecret?: string | readonly string[] | undefined
    readonly emulator?: string | readonly string[] | undefined
}

/** Options accepted by `igdbEnv()`. */
export interface IgdbEnvOptions {
    /** Make Twitch credentials optional at startup so the app can boot without secrets (for example with the emulator). Default: `true`. */
    readonly optional?: boolean | undefined
    /**
     * Declare the boolean `emulator` field (`IGDB_USE_EMULATOR`). Default: `false`.
     * Without the declaration `useIgdbQuery()`, `useIgdbMultiquery()`, and `useIgdbMode()` never read the variable, so a stray value cannot switch a deployment to
     * fixture data. Once declared, the variable forces the emulator on or off wherever it is set.
     */
    readonly emulator?: boolean | undefined
    /** Override host environment variable names. */
    readonly sources?: IgdbEnvSources | undefined
}

/**
 * Source that answers ViteHub queries, as reported by `useIgdbMode()`:
 * - `'live'`: the IGDB API with the resolved Twitch credentials
 * - `'emulator'`: `@liry24/igdb/emulator`
 * - `'unconfigured'`: no usable credentials, so queries return `IGDB_CONFIG_MISSING`
 */
export type IgdbMode = 'live' | 'emulator' | 'unconfigured'

/** Query details passed to a function form of `IgdbCacheOptions.tags`. */
export interface IgdbCacheTagContext {
    readonly endpoint: Endpoint | 'multiquery'
    /** Execution mode of the cached query (`'query'`, `'count'`, or `'multiquery'`). */
    readonly mode: 'query' | 'count' | 'multiquery'
    /** APICalypse body, the same string as `.build()`. */
    readonly query: string
}

/**
 * Options for `ViteHubIgdbQuery.cache()`, passed to `defineCachedFunction()` from `vite-hub/cache`.
 * Only live IGDB results are cached; emulator and unconfigured executions bypass the cache.
 */
export interface IgdbCacheOptions {
    /** Seconds a stored result stays fresh. */
    readonly maxAge: number
    /** Seconds after `maxAge` that a stale result may be served while it revalidates, or `-1` for no limit. */
    readonly staleMaxAge?: number | undefined
    /** Serve a stale result while revalidating in the background. Default: the `vite-hub/cache` default. */
    readonly swr?: boolean | undefined
    /** Seconds after `maxAge` during which an IGDB error returns the stored result instead of the error. */
    readonly staleIfError?: number | undefined
    /** Tags for `invalidateTag()` from `vite-hub/cache`. None by default; each tag costs one storage read per call. */
    readonly tags?:
        | readonly string[]
        | ((context: IgdbCacheTagContext) => readonly string[] | Promise<readonly string[]>)
        | undefined
    /** Cached function name used in storage keys. Default: `'igdb'`. */
    readonly name?: string | undefined
}

/** Error codes produced by `@liry24/igdb/vitehub`. */
export type IgdbViteHubErrorCode =
    | 'IGDB_CONFIG_MISSING'
    | 'IGDB_AUTH_FAILED'
    | 'IGDB_RATE_LIMITED'
    | 'IGDB_UPSTREAM_ERROR'
    | 'IGDB_NETWORK_ERROR'
    | 'IGDB_TIMEOUT'
    | 'IGDB_ABORTED'

/** In-memory diagnostic payload per IGDB ViteHub error code. */
export interface IgdbErrorDataMap {
    readonly IGDB_CONFIG_MISSING: { readonly envKey?: string }
    readonly IGDB_AUTH_FAILED: { readonly status?: number }
    readonly IGDB_RATE_LIMITED: { readonly status: 429; readonly retryAfter?: number }
    readonly IGDB_UPSTREAM_ERROR: { readonly status?: number }
    readonly IGDB_NETWORK_ERROR: { readonly phase: IgdbErrorPhase }
    readonly IGDB_TIMEOUT: { readonly phase: IgdbErrorPhase }
    readonly IGDB_ABORTED: { readonly phase: IgdbErrorPhase }
}

/** Serializable diagnostic JSON shape matching `nostics`' `DiagnosticJSON`. */
export interface IgdbResultErrorJSON<TCode extends IgdbViteHubErrorCode = IgdbViteHubErrorCode> {
    name: TCode
    code: TCode
    why: string
    fix: string | undefined
    docs: string | undefined
    sources?: string[]
    cause?: unknown
    data: IgdbErrorDataMap[TCode]
    stack?: string
}

/** Result error returned by `@liry24/igdb/vitehub`, compatible with `vite-hub/runtime`'s `ResultError` and `toResponse()`. */
export type IgdbResultError<TCode extends IgdbViteHubErrorCode = IgdbViteHubErrorCode> =
    TCode extends IgdbViteHubErrorCode
        ? Error & {
              readonly code: TCode
              readonly name: TCode
              readonly why: string
              readonly fix?: string
              readonly docs?: string
              readonly status?: number
              readonly data: IgdbErrorDataMap[TCode]
              toJSON(): IgdbResultErrorJSON<TCode>
          }
        : never

/** `[error, data]` tuple returned by `@liry24/igdb/vitehub` queries. */
export type IgdbResult<TData, TCode extends IgdbViteHubErrorCode = IgdbViteHubErrorCode> =
    | [error: IgdbResultError<TCode>, data: undefined]
    | [error: undefined, data: TData]

/** Resolved IGDB credential group read from `useServerEnv()` or custom env selectors. */
export interface IgdbResolvedEnv {
    readonly clientId?: string | undefined
    readonly clientSecret?: MaybeSecretString | undefined
    readonly accessToken?: MaybeSecretString | undefined
    readonly emulator?: boolean | undefined
}

/** Options for `createKvTokenCache()`. */
export interface KvTokenCacheOptions {
    /** Explicit `vite-hub/kv` handle or named KV store string. Defaults to the default `kv` export from `vite-hub/kv`. */
    readonly kv?: ViteHubKvLike | string | undefined
    /**
     * Optional prefix prepended to `@liry24/igdb`'s token cache key. Default: `''`.
     * The key is already namespaced as `igdb:token:v1:<SHA-256 of the client ID and secret>`, so with the default
     * the KV key is `igdb:token:v1:…` and stays apart from `vite-hub/cache` entries in a shared store.
     */
    readonly prefix?: string | undefined
    /**
     * In-memory L1 cache placed in front of KV:
     * - `true` (default): shared bounded L1 cache per KV store and prefix
     * - `false`: read and write KV directly without L1
     * - `IgdbTokenCache`: custom L1 cache
     */
    readonly memory?: boolean | IgdbTokenCache | undefined
    /** Minimum TTL in seconds passed to `kv.set()`. Default: `60` (Cloudflare Workers KV floor). */
    readonly minTtlSeconds?: number | undefined
    /** Fall back to fresh authentication when KV reads/writes fail instead of rejecting. Default: `true`. */
    readonly failOpen?: boolean | undefined
    /** Callback invoked when a KV operation returns an error tuple or throws. */
    readonly onError?: ((error: unknown, operation: 'get' | 'set' | 'delete') => void) | undefined
}

/** Options accepted by `useIgdbQuery()`, `useIgdbMultiquery()`, and `useIgdbMode()`. */
export interface ViteHubIgdbOptions {
    /** Explicit Twitch/IGDB Client ID (overrides server env). */
    readonly clientId?: string | undefined
    /** Explicit Twitch/IGDB Client Secret or `SecretEnv<string>` (overrides server env). */
    readonly clientSecret?: MaybeSecretString | undefined
    /** Explicit Twitch/IGDB Access Token or `SecretEnv<string>` (overrides server env). */
    readonly accessToken?: MaybeSecretString | undefined
    /** Server env group key under `useServerEnv()` (default `'igdb'`), an object, or a selector function. */
    readonly env?: string | IgdbResolvedEnv | (() => IgdbResolvedEnv | undefined) | undefined
    /**
     * KV token cache configuration used in `clientSecret` mode:
     * - `true` / omitted: default `vite-hub/kv` with L1 memory cache
     * - `false`: disable KV (uses `@liry24/igdb`'s built-in memory/workerd cache)
     * - `string`: named KV store (`kv.store(name)`)
     * - `ViteHubKvLike`: explicit KV handle
     * - `KvTokenCacheOptions`: full cache customization
     */
    readonly kv?: boolean | string | ViteHubKvLike | KvTokenCacheOptions | undefined
    /** Explicit `IgdbTokenCache` override (cannot be combined with `kv` other than `false` or `undefined`). */
    readonly tokenCache?: IgdbTokenCache | undefined
    /**
     * Emulator use. The library never guesses the runtime environment; choose a value from your app's own flags.
     * - omitted (default): follow the server env `emulator` flag when it is declared (`igdbEnv({ emulator: true })`);
     *   otherwise use the live API, returning `IGDB_CONFIG_MISSING` when credentials are missing.
     * - `'fallback'`: like the default, but answer from `@liry24/igdb/emulator` instead of returning
     *   `IGDB_CONFIG_MISSING` when credentials are missing (for example `import.meta.dev ? 'fallback' : undefined`).
     * - `true`: always use `@liry24/igdb/emulator` (lazy dynamic import).
     * - `false`: never use the emulator, even when the env flag is set.
     * - `IgdbEmulator`: use the supplied emulator instance.
     * - `IgdbEmulatorOptions`: create an emulator with these options (lazy dynamic import).
     */
    readonly emulator?: boolean | 'fallback' | IgdbEmulator | IgdbEmulatorOptions | undefined
    /** Default request timeout in milliseconds. */
    readonly timeout?: number | undefined
    /** Base URL for IGDB v4 requests (for example a CORS proxy). */
    readonly baseURL?: string | undefined
    /** Maximum retry attempts for transient failures. Default: `false`. */
    readonly retry?: number | false | undefined
    /** Delay between retries in milliseconds, or a function computing it. */
    readonly retryDelay?: number | ((context: IgdbRetryContext) => number) | undefined
    /** HTTP status codes eligible for retry. */
    readonly retryStatusCodes?: readonly number[] | undefined
    /** Opt-in client-side rate limiter created via `createRateLimiter()`. */
    readonly rateLimit?: IgdbRateLimiter | false | undefined
    /** Custom `fetch` implementation. */
    readonly fetch?: typeof globalThis.fetch | undefined
}
