import { defineErrors } from 'vite-hub/runtime'

import { IgdbError, type IgdbErrorPhase } from '../index.js'
import type { IgdbErrorDataMap, IgdbResultError, IgdbViteHubErrorCode } from './types.js'

export interface IgdbErrorHandle<TArgs extends unknown[], TCode extends IgdbViteHubErrorCode> {
    (...args: TArgs): IgdbResultError<TCode>
    readonly is: (error: unknown) => error is IgdbResultError<TCode>
}

export interface IgdbErrorCatalog {
    readonly is: (error: unknown) => error is IgdbResultError
    readonly IGDB_CONFIG_MISSING: IgdbErrorHandle<
        [params?: { readonly envKey?: string; readonly cause?: unknown }],
        'IGDB_CONFIG_MISSING'
    >
    readonly IGDB_AUTH_FAILED: IgdbErrorHandle<
        [params?: { readonly status?: number; readonly cause?: unknown }],
        'IGDB_AUTH_FAILED'
    >
    readonly IGDB_RATE_LIMITED: IgdbErrorHandle<
        [params?: { readonly retryAfter?: number; readonly cause?: unknown }],
        'IGDB_RATE_LIMITED'
    >
    readonly IGDB_UPSTREAM_ERROR: IgdbErrorHandle<
        [params?: { readonly status?: number; readonly cause?: unknown }],
        'IGDB_UPSTREAM_ERROR'
    >
    readonly IGDB_NETWORK_ERROR: IgdbErrorHandle<
        [params: { readonly phase: IgdbErrorPhase; readonly cause?: unknown }],
        'IGDB_NETWORK_ERROR'
    >
    readonly IGDB_TIMEOUT: IgdbErrorHandle<
        [params: { readonly phase: IgdbErrorPhase; readonly cause?: unknown }],
        'IGDB_TIMEOUT'
    >
    readonly IGDB_ABORTED: IgdbErrorHandle<
        [params: { readonly phase: IgdbErrorPhase; readonly cause?: unknown }],
        'IGDB_ABORTED'
    >
}

// vite-hub gives each ResultError a JSON without its data; IgdbResultErrorJSON carries it.
function withJsonData<TArgs extends unknown[], TCode extends IgdbViteHubErrorCode>(
    handle: IgdbErrorHandle<TArgs, TCode>,
): IgdbErrorHandle<TArgs, TCode> {
    const make = (...args: TArgs): IgdbResultError<TCode> => {
        const error = handle(...args)
        const json = error.toJSON()
        Object.defineProperty(error, 'toJSON', { value: () => ({ ...json, data: error.data }) })
        return error
    }
    return Object.assign(make, { is: handle.is })
}

function createIgdbErrors(): IgdbErrorCatalog {
    const catalog: IgdbErrorCatalog = defineErrors({
        docs: 'https://github.com/liry24/igdb#vitehub',
        codes: {
            IGDB_CONFIG_MISSING: {
                status: 503,
                why: (params: { readonly envKey?: string }): string =>
                    params.envKey
                        ? `IGDB credentials are missing from server env group "${params.envKey}".`
                        : 'IGDB credentials are missing.',
                fix: 'Register igdbEnv() in vitehub({ env: { server: { igdb: igdbEnv() } } }) and set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (create a Confidential app at https://dev.twitch.tv/console/apps/create with Redirect URL http://localhost), or provide clientId/clientSecret to useIgdbQuery().',
                data: (params: { readonly envKey?: string }): IgdbErrorDataMap['IGDB_CONFIG_MISSING'] =>
                    params.envKey === undefined ? {} : { envKey: params.envKey },
            },
            IGDB_AUTH_FAILED: {
                status: 502,
                why: (params: { readonly status?: number }): string =>
                    params.status === undefined
                        ? 'Twitch OAuth authentication failed.'
                        : `Twitch OAuth authentication failed with HTTP ${params.status}.`,
                fix: 'Verify TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (ensure Client Type is Confidential and the secret has not been rotated) and check Twitch authentication status.',
                data: (params: { readonly status?: number }): IgdbErrorDataMap['IGDB_AUTH_FAILED'] =>
                    params.status === undefined ? {} : { status: params.status },
            },
            IGDB_RATE_LIMITED: {
                status: 429,
                why: (params: { readonly retryAfter?: number }): string =>
                    params.retryAfter === undefined
                        ? 'IGDB API rate limit exceeded.'
                        : `IGDB API rate limit exceeded; retry after ${Math.ceil(params.retryAfter)}s.`,
                fix: 'Cache IGDB responses with query.cache({ maxAge }) and respect error.data.retryAfter.',
                data: (params: { readonly retryAfter?: number }): IgdbErrorDataMap['IGDB_RATE_LIMITED'] =>
                    params.retryAfter === undefined ? { status: 429 } : { status: 429, retryAfter: params.retryAfter },
            },
            IGDB_UPSTREAM_ERROR: {
                status: 502,
                why: (params: { readonly status?: number }): string =>
                    params.status === undefined
                        ? 'IGDB API returned an upstream error response.'
                        : `IGDB API returned HTTP ${params.status}.`,
                fix: 'Retry transient 5xx responses or serve stored results with query.cache({ maxAge, staleIfError }).',
                data: (params: { readonly status?: number }): IgdbErrorDataMap['IGDB_UPSTREAM_ERROR'] =>
                    params.status === undefined ? {} : { status: params.status },
            },
            IGDB_NETWORK_ERROR: {
                status: 502,
                why: (params: { readonly phase: IgdbErrorPhase }): string =>
                    params.phase === 'auth'
                        ? 'Network error while contacting Twitch authentication.'
                        : 'Network error while contacting IGDB API.',
                fix: 'Check outbound network connectivity and retry.',
                data: (params: { readonly phase: IgdbErrorPhase }): IgdbErrorDataMap['IGDB_NETWORK_ERROR'] => ({
                    phase: params.phase,
                }),
            },
            IGDB_TIMEOUT: {
                status: 504,
                why: (params: { readonly phase: IgdbErrorPhase }): string =>
                    params.phase === 'auth'
                        ? 'Twitch authentication request timed out.'
                        : 'IGDB API request timed out.',
                fix: 'Increase timeout or cache frequent IGDB queries with query.cache({ maxAge }).',
                data: (params: { readonly phase: IgdbErrorPhase }): IgdbErrorDataMap['IGDB_TIMEOUT'] => ({
                    phase: params.phase,
                }),
            },
            IGDB_ABORTED: {
                status: 499,
                why: (params: { readonly phase: IgdbErrorPhase }): string =>
                    params.phase === 'auth'
                        ? 'Twitch authentication request was aborted.'
                        : 'IGDB API request was aborted.',
                fix: 'Ensure the caller AbortSignal was not aborted before completion.',
                data: (params: { readonly phase: IgdbErrorPhase }): IgdbErrorDataMap['IGDB_ABORTED'] => ({
                    phase: params.phase,
                }),
            },
        },
    })
    return {
        is: catalog.is,
        IGDB_CONFIG_MISSING: withJsonData(catalog.IGDB_CONFIG_MISSING),
        IGDB_AUTH_FAILED: withJsonData(catalog.IGDB_AUTH_FAILED),
        IGDB_RATE_LIMITED: withJsonData(catalog.IGDB_RATE_LIMITED),
        IGDB_UPSTREAM_ERROR: withJsonData(catalog.IGDB_UPSTREAM_ERROR),
        IGDB_NETWORK_ERROR: withJsonData(catalog.IGDB_NETWORK_ERROR),
        IGDB_TIMEOUT: withJsonData(catalog.IGDB_TIMEOUT),
        IGDB_ABORTED: withJsonData(catalog.IGDB_ABORTED),
    }
}

/** ViteHub error catalog for IGDB operations, compatible with `vite-hub/runtime` `toResponse()`. */
export const igdbErrors: IgdbErrorCatalog = /* @__PURE__ */ createIgdbErrors()

/** @internal Convert `IgdbError` into a `ResultError`; rethrow programming errors (e.g. `TypeError`, `RangeError`). */
export function mapIgdbError(error: unknown): IgdbResultError {
    if (igdbErrors.is(error)) return error
    if (!(error instanceof IgdbError)) throw error

    switch (error.code) {
        case 'TIMEOUT':
            return igdbErrors.IGDB_TIMEOUT({ phase: error.phase, cause: error })
        case 'ABORTED':
            return igdbErrors.IGDB_ABORTED({ phase: error.phase, cause: error })
        case 'NETWORK_ERROR':
            return igdbErrors.IGDB_NETWORK_ERROR({ phase: error.phase, cause: error })
        case 'HTTP_ERROR':
            if (error.status === 429) {
                return igdbErrors.IGDB_RATE_LIMITED({
                    ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
                    cause: error,
                })
            }
            if (error.phase === 'auth') {
                return igdbErrors.IGDB_AUTH_FAILED({
                    ...(error.status === undefined ? {} : { status: error.status }),
                    cause: error,
                })
            }
            return igdbErrors.IGDB_UPSTREAM_ERROR({
                ...(error.status === undefined ? {} : { status: error.status }),
                cause: error,
            })
        default:
            if (error.phase === 'auth') {
                return igdbErrors.IGDB_AUTH_FAILED({ cause: error })
            }
            return igdbErrors.IGDB_UPSTREAM_ERROR({ cause: error })
    }
}
