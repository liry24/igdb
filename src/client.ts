import { invalidResponse, typeError } from './errors.js'
import {
    createMultiQuery,
    getMultiQueryEntries,
    IgdbMultiQuery,
    type MultiqueryBuilder,
    type MultiQueryEntry,
    type MultiQueryResult,
} from './multiquery.js'
import { isKnownEndpoint } from './query-state.js'
import { createQuery, getQuerySnapshot, IgdbQuery } from './query.js'
import type { Endpoint } from './schema.js'
import { createTransport, type IgdbClientOptions, type RequestOptions } from './transport.js'

export interface IgdbClient {
    /** Choose an IGDB v4 endpoint. This does not perform any network I/O. */
    query<E extends Endpoint>(endpoint: E): IgdbQuery<E>
    /**
     * Batch up to 10 sub-queries (including `.count()`) into a single `POST /v4/multiquery` request.
     *
     * @param callback - Builder callback returning an object of 1 to 10 sub-queries created via `q(endpoint)` or `q.from(query)`.
     * @returns A reusable, immutable `IgdbMultiQuery` resolving to an object keyed by the returned map.
     * @throws {TypeError} When `callback` is not a function or returns invalid/foreign entries.
     * @throws {RangeError} When fewer than 1 or more than 10 sub-queries are returned.
     * @example
     * ```ts
     * const res = await igdb.multiquery((q) => ({
     *   total: q('games').where((g) => gte(g.rating, 80)).count(),
     *   items: q('games').fields('id', 'name', 'rating').where((g) => gte(g.rating, 80)).limit(20),
     * }))
     * ```
     * @see https://api-docs.igdb.com/#multi-query
     */
    multiquery<Entries extends Record<string, MultiQueryEntry>>(
        callback: (q: MultiqueryBuilder) => Entries,
    ): IgdbMultiQuery<MultiQueryResult<Entries>>
}

/**
 * Create a zero-dependency IGDB API v4 client using a Twitch access token, Twitch client secret,
 * or an in-memory `@liry24/igdb/emulator` instance.
 *
 * @param options - Client authentication, transport (`timeout`, `baseURL`, `retry`, `retryDelay`, `retryStatusCodes`), `rateLimit`, or `emulator` configuration.
 * @returns An `IgdbClient` exposing `.query()` and `.multiquery()`.
 * @throws {TypeError} When options are missing, mutually exclusive, or invalid.
 * @example
 * ```ts
 * const igdb = createIgdbClient({ clientId, clientSecret, timeout: 10_000, retry: 2 })
 * const games = await igdb.query('games').fields('id', 'name').search('Zelda').limit(10)
 * ```
 * @see https://api-docs.igdb.com/#getting-started
 */
/* @__NO_SIDE_EFFECTS__ */
export function createIgdbClient(options: IgdbClientOptions): IgdbClient {
    const transport = createTransport(options)
    const client: IgdbClient = {
        query<E extends Endpoint>(endpoint: E): IgdbQuery<E> {
            if (!isKnownEndpoint(endpoint)) {
                typeError('Unknown IGDB endpoint.')
            }
            return createQuery(endpoint, transport)
        },
        multiquery<Entries extends Record<string, MultiQueryEntry>>(
            callback: (q: MultiqueryBuilder) => Entries,
        ): IgdbMultiQuery<MultiQueryResult<Entries>> {
            return createMultiQuery(transport, callback)
        },
    }
    Object.defineProperties(client, {
        [Symbol.for('@liry24/igdb/client-internals')]: {
            value: { transport, isKnownEndpoint, invalidResponse },
        },
        [Symbol.for('@liry24/igdb/query-replay')]: {
            value: (preview: object, mode: 'query' | 'count', requestOptions?: RequestOptions) => {
                const { endpoint, state } = getQuerySnapshot(preview)
                const replayed = new IgdbQuery(endpoint, transport, state)
                return mode === 'count' ? replayed.count(requestOptions) : replayed.execute(requestOptions)
            },
        },
        [Symbol.for('@liry24/igdb/multiquery-replay')]: {
            value: (preview: object, requestOptions?: RequestOptions) =>
                new IgdbMultiQuery(transport, getMultiQueryEntries(preview)).execute(requestOptions),
        },
    })
    return client
}
