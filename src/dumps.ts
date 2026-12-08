import type { Endpoint, IgdbClient, RequestOptions } from './index.js'
import type { Transport } from './transport.js'

/** Summary entry returned by `GET /v4/dumps` (IGDB Data Partner exclusive). */
export interface IgdbDataDumpSummary {
    /** IGDB endpoint name (for example `'games'`). */
    readonly endpoint: string
    /** Dump filename (for example `'1700000000_games.csv'`). */
    readonly file_name: string
    /** Unix timestamp (seconds) when the dump was last generated. */
    readonly updated_at: number
}

/** Detailed dump metadata returned by `GET /v4/dumps/{endpoint}` (IGDB Data Partner exclusive). */
export interface IgdbDataDumpDetail extends IgdbDataDumpSummary {
    /** Temporary pre-signed HTTPS S3 URL to download the CSV dump. */
    readonly s3_url: string
    /** File size in bytes when provided by IGDB. */
    readonly size_bytes?: number | undefined
    /** Schema version identifier for the CSV columns. */
    readonly schema_version: string
    /** Column name to data type mapping for the CSV file. */
    readonly schema: Readonly<Record<string, string>>
}

/**
 * Client for IGDB Data Dumps API (`createIgdbDumps(client)`).
 *
 * Note: Data Dumps are exclusively available to IGDB Data Partners; standard
 * accounts receive HTTP 403 (`IgdbError` with `code: 'HTTP_ERROR', status: 403`).
 *
 * @see https://api-docs.igdb.com/#data-dumps
 */
export interface IgdbDumpsClient {
    /**
     * List all available daily CSV data dumps (`GET /v4/dumps`).
     *
     * @param options - Optional per-request `signal`, `timeout`, or retry overrides.
     * @returns Array of available dump summaries.
     * @throws {IgdbError} When authentication, transport, HTTP status (including 403 for non-partners), or response validation fails.
     * @see https://api-docs.igdb.com/#data-dumps
     */
    list(options?: RequestOptions): Promise<IgdbDataDumpSummary[]>

    /**
     * Fetch download metadata and pre-signed S3 URL for a specific endpoint's CSV dump (`GET /v4/dumps/{endpoint}`).
     *
     * @param endpoint - Target IGDB v4 endpoint (for example `'games'`).
     * @param options - Optional per-request `signal`, `timeout`, or retry overrides.
     * @returns Dump metadata including temporary `s3_url` and CSV `schema`.
     * @throws {TypeError} When `endpoint` is unknown or unsupported (`'search'`).
     * @throws {IgdbError} When authentication, transport, HTTP status, or response validation fails.
     * @see https://api-docs.igdb.com/#data-dumps
     */
    get(endpoint: Endpoint, options?: RequestOptions): Promise<IgdbDataDumpDetail>
}

interface ClientInternals {
    readonly transport: Transport
    readonly isKnownEndpoint: (endpoint: unknown) => endpoint is Endpoint
    readonly invalidResponse: () => never
}

const CLIENT_INTERNALS: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/client-internals')

function resolveClientInternals(client: IgdbClient): ClientInternals {
    const internals: unknown =
        typeof client === 'object' && client !== null ? Reflect.get(client, CLIENT_INTERNALS) : undefined
    if (typeof internals !== 'object' || internals === null) {
        throw new TypeError('Expected an IgdbClient created by createIgdbClient().')
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Attached only by createIgdbClient().
    return internals as ClientInternals
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0
}

function isNonNegSafeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isSafeFileName(value: unknown): value is string {
    return isNonEmptyString(value) && !value.includes('/') && !value.includes('\\') && !value.includes('..')
}

function isHttpsUrl(value: unknown): value is string {
    if (!isNonEmptyString(value)) return false
    try {
        const parsed = new URL(value)
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password
    } catch {
        return false
    }
}

function isDumpSummary(value: unknown): value is IgdbDataDumpSummary {
    return (
        isRecord(value) &&
        Object.hasOwn(value, 'endpoint') &&
        Object.hasOwn(value, 'file_name') &&
        Object.hasOwn(value, 'updated_at') &&
        isNonEmptyString(value.endpoint) &&
        isSafeFileName(value.file_name) &&
        isNonNegSafeInt(value.updated_at)
    )
}

function isDumpDetail(value: unknown): value is IgdbDataDumpDetail {
    if (
        !isDumpSummary(value) ||
        !Object.hasOwn(value, 's3_url') ||
        !Object.hasOwn(value, 'schema_version') ||
        !Object.hasOwn(value, 'schema')
    ) {
        return false
    }
    const schema: unknown = Reflect.get(value, 'schema')
    return (
        isHttpsUrl(Reflect.get(value, 's3_url')) &&
        (Reflect.get(value, 'size_bytes') === undefined || isNonNegSafeInt(Reflect.get(value, 'size_bytes'))) &&
        isNonEmptyString(Reflect.get(value, 'schema_version')) &&
        isRecord(schema) &&
        Object.values(schema).every((v) => typeof v === 'string')
    )
}

/**
 * Create a client for the IGDB Data Dumps API backed by an existing `IgdbClient`.
 *
 * @param client - An `IgdbClient` created by `createIgdbClient()`.
 * @returns An `IgdbDumpsClient` exposing `list()` and `get()`.
 * @throws {TypeError} When `client` was not created by `createIgdbClient()`.
 * @example
 * ```ts
 * import { createIgdbClient } from '@liry24/igdb'
 * import { createIgdbDumps } from '@liry24/igdb/dumps'
 *
 * const igdb = createIgdbClient({ clientId, clientSecret })
 * const dumps = createIgdbDumps(igdb)
 * const gamesDump = await dumps.get('games')
 * ```
 * @see https://api-docs.igdb.com/#data-dumps
 */
export function createIgdbDumps(client: IgdbClient): IgdbDumpsClient {
    const { transport, isKnownEndpoint, invalidResponse } = resolveClientInternals(client)

    return {
        async list(options) {
            const result = await transport.requestHttp('GET', 'dumps', {}, options)
            if (!Array.isArray(result) || !result.every(isDumpSummary)) {
                return invalidResponse()
            }
            return result
        },

        async get(endpoint, options) {
            if (endpoint === 'search' || !isKnownEndpoint(endpoint)) {
                throw new TypeError('Unknown or unsupported IGDB dump endpoint.')
            }
            const result = await transport.requestHttp('GET', `dumps/${endpoint}`, {}, options)
            if (!isDumpDetail(result)) {
                return invalidResponse()
            }
            return result
        },
    }
}
