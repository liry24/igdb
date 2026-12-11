import type { Endpoint, IgdbClient, RequestOptions } from './index.js'
import type { Transport } from './transport.js'

/** IGDB webhook event operation type. */
export type IgdbWebhookMethod = 'create' | 'update' | 'delete'

/** Registered IGDB webhook object returned by the Webhooks API. */
export interface IgdbWebhook {
    readonly id: number
    readonly url: string
    readonly category?: number
    readonly sub_category?: number
    readonly active: boolean
    readonly api_key?: string
    readonly secret?: string
    readonly created_at?: string
    readonly updated_at?: string
    readonly number_of_retries?: number
}

/** Parameters for registering a webhook via `createIgdbWebhooks(client).register()`. */
export interface RegisterWebhookOptions {
    /** Public HTTPS endpoint URL that will receive IGDB webhook POST deliveries (must respond 200 OK within 15s). */
    readonly url: string
    /** Event operation to subscribe to (`'create'`, `'update'`, or `'delete'`). */
    readonly method: IgdbWebhookMethod
    /** Shared secret sent back by IGDB in the `X-Secret` header for request verification. */
    readonly secret: string
}

/** Management interface for IGDB Webhooks (`createIgdbWebhooks(client)`). */
export interface IgdbWebhooksClient {
    /**
     * Register (or reactivate) a webhook on an IGDB endpoint via `POST /v4/{endpoint}/webhooks/`.
     *
     * @param endpoint - Target IGDB v4 endpoint (for example `'games'`).
     * @param params - Webhook `url`, `method`, and `secret`.
     * @param options - Optional per-request `signal`, `timeout`, or retry overrides.
     * @returns The registered webhook metadata.
     * @throws {TypeError} When `endpoint`, `url`, `method`, or `secret` is invalid.
     * @throws {IgdbError} When authentication or the IGDB API request fails.
     * @see https://api-docs.igdb.com/#webhooks
     */
    register(endpoint: Endpoint, params: RegisterWebhookOptions, options?: RequestOptions): Promise<IgdbWebhook>
    /**
     * List all registered webhooks via `GET /v4/webhooks/`.
     *
     * @param options - Optional per-request overrides.
     * @returns Array of registered webhooks.
     * @see https://api-docs.igdb.com/#webhooks
     */
    list(options?: RequestOptions): Promise<IgdbWebhook[]>
    /**
     * Fetch a single registered webhook by ID via `GET /v4/webhooks/{id}`.
     *
     * @param webhookId - Positive integer webhook ID.
     * @param options - Optional per-request overrides.
     * @returns The matching webhook metadata.
     * @see https://api-docs.igdb.com/#webhooks
     */
    get(webhookId: number, options?: RequestOptions): Promise<IgdbWebhook>
    /**
     * Delete a registered webhook by ID via `DELETE /v4/webhooks/{id}`.
     *
     * @param webhookId - Positive integer webhook ID.
     * @param options - Optional per-request overrides.
     * @returns The deleted webhook confirmation object.
     * @see https://api-docs.igdb.com/#webhooks
     */
    delete(webhookId: number, options?: RequestOptions): Promise<IgdbWebhook>
    /**
     * Trigger a test webhook delivery via `POST /v4/{endpoint}/webhooks/test/{webhookId}?entityId={entityId}`.
     *
     * @param endpoint - Target IGDB endpoint matching the registered webhook.
     * @param webhookId - Positive integer webhook ID.
     * @param entityId - Positive integer IGDB entity ID to deliver as a test payload.
     * @param options - Optional per-request overrides.
     * @returns Response payload returned by IGDB's test endpoint.
     * @see https://api-docs.igdb.com/#webhooks
     */
    test(endpoint: Endpoint, webhookId: number, entityId: number, options?: RequestOptions): Promise<unknown>
}

interface ClientInternals {
    readonly transport: Transport
    readonly isKnownEndpoint: (endpoint: unknown) => endpoint is Endpoint
    readonly invalidResponse: () => never
}

const CLIENT_INTERNALS: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/client-internals')
const EMPTY_INIT = {} as const
// oxlint-disable-next-line no-control-regex -- Intentionally rejecting C0 control characters and DEL in webhook URLs and secrets.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/

function isSafeInt(value: unknown): value is number {
    return Number.isSafeInteger(value)
}

function typeError(message: string): never {
    throw new TypeError(message)
}

// createIgdbClient() attaches its internals under a global symbol, so copies of the package bundled apart share clients.
// Object() takes any value, so everything that carries no internals reaches the one TypeError below.
function resolveClientInternals(client: IgdbClient): ClientInternals {
    const internals: unknown = Reflect.get(Object(client), CLIENT_INTERNALS)
    if (typeof internals !== 'object' || internals === null) {
        typeError('Expected an IgdbClient created by createIgdbClient().')
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Attached only by createIgdbClient().
    return internals as ClientInternals
}

function isWebhookMethod(value: unknown): value is IgdbWebhookMethod {
    return value === 'create' || value === 'update' || value === 'delete'
}

function assertPositiveInt(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value < 1) {
        typeError(`${name} must be a positive safe integer.`)
    }
}

// A field of a reply record: its own property only, so an inherited one counts as absent.
function own(value: object, key: string): unknown {
    return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined
}

// Object() takes any value, so a reply that is no object has no fields and fails like one that lacks them.
function isWebhookObject(value: unknown): value is IgdbWebhook {
    const record: object = Object(value)
    const id = own(record, 'id')
    return (
        isSafeInt(id) && id >= 1 && typeof own(record, 'url') === 'string' && typeof own(record, 'active') === 'boolean'
    )
}

/**
 * Create a management client for the IGDB Webhooks API backed by an existing `IgdbClient`.
 *
 * @param client - An `IgdbClient` created by `createIgdbClient()`.
 * @returns An `IgdbWebhooksClient` exposing `register`, `list`, `get`, `delete`, and `test`.
 * @throws {TypeError} When `client` was not created by `createIgdbClient()`.
 * @example
 * ```ts
 * import { createIgdbClient } from '@liry24/igdb'
 * import { createIgdbWebhooks } from '@liry24/igdb/webhooks'
 *
 * const igdb = createIgdbClient({ clientId, clientSecret })
 * const webhooks = createIgdbWebhooks(igdb)
 * const list = await webhooks.list()
 * ```
 * @see https://api-docs.igdb.com/#webhooks
 */
/* @__NO_SIDE_EFFECTS__ */
export function createIgdbWebhooks(client: IgdbClient): IgdbWebhooksClient {
    const internals: ClientInternals = resolveClientInternals(client)
    const { transport, isKnownEndpoint } = internals

    function assertWebhookEndpoint(endpoint: Endpoint): void {
        if (endpoint === 'search' || !isKnownEndpoint(endpoint)) {
            typeError('Unknown or unsupported IGDB webhook endpoint.')
        }
    }

    // One webhook, or an array of exactly one.
    function parseSingleWebhook(value: unknown): IgdbWebhook {
        const webhook: unknown = Array.isArray(value) && value.length === 1 ? value[0] : value
        if (!isWebhookObject(webhook)) internals.invalidResponse()
        return webhook
    }

    return {
        async register(endpoint, params, options) {
            assertWebhookEndpoint(endpoint)
            // Object() takes any value, so params that are no object fail the field checks below.
            const { url, method, secret }: Partial<RegisterWebhookOptions> = Object(params)
            if (typeof url !== 'string' || CONTROL_CHAR_PATTERN.test(url)) {
                typeError('Webhook url must be an HTTPS URL string without control characters.')
            }
            const parsedUrl = new URL(url)
            if (parsedUrl.protocol !== 'https:') {
                typeError('Webhook url must be a valid HTTPS URL.')
            }
            if (parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
                typeError('Webhook url must not contain embedded credentials or a hash fragment.')
            }
            if (!isWebhookMethod(method)) {
                typeError("Webhook method must be 'create', 'update', or 'delete'.")
            }
            if (typeof secret !== 'string' || !secret.trim() || CONTROL_CHAR_PATTERN.test(secret)) {
                typeError('Webhook secret must be a non-empty string without control characters.')
            }
            const form = new URLSearchParams({ url: parsedUrl.toString(), method, secret })
            const result = await transport.requestHttp(
                'POST',
                `${endpoint}/webhooks/`,
                {
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: form.toString(),
                },
                options,
            )
            return parseSingleWebhook(result)
        },

        async list(options) {
            const result = await transport.requestHttp('GET', 'webhooks/', EMPTY_INIT, options)
            if (!Array.isArray(result) || !result.every(isWebhookObject)) internals.invalidResponse()
            return result
        },

        async get(webhookId, options) {
            assertPositiveInt(webhookId, 'webhookId')
            const result = await transport.requestHttp('GET', `webhooks/${webhookId}`, EMPTY_INIT, options)
            return parseSingleWebhook(result)
        },

        async delete(webhookId, options) {
            assertPositiveInt(webhookId, 'webhookId')
            const result = await transport.requestHttp('DELETE', `webhooks/${webhookId}`, EMPTY_INIT, options)
            return parseSingleWebhook(result)
        },

        async test(endpoint, webhookId, entityId, options) {
            assertWebhookEndpoint(endpoint)
            assertPositiveInt(webhookId, 'webhookId')
            assertPositiveInt(entityId, 'entityId')
            return transport.requestHttp(
                'POST',
                `${endpoint}/webhooks/test/${webhookId}?entityId=${entityId}`,
                { allowText: true },
                options,
            )
        },
    }
}
