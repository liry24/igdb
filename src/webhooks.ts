import { endpoints } from './endpoints.js'
import { IgdbError } from './errors.js'
import type { Endpoint } from './schema.js'
import type { RequestOptions, Transport } from './transport.js'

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

/** Parameters for registering a webhook via `client.webhooks.register()`. */
export interface RegisterWebhookOptions {
    /** Public HTTPS endpoint URL that will receive IGDB webhook POST deliveries (must respond 200 OK within 15s). */
    readonly url: string
    /** Event operation to subscribe to (`'create'`, `'update'`, or `'delete'`). */
    readonly method: IgdbWebhookMethod
    /** Shared secret sent back by IGDB in the `X-Secret` header for request verification. */
    readonly secret: string
}

/** Management interface for IGDB Webhooks (`client.webhooks`). */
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
     * @example
     * ```ts
     * await igdb.webhooks.register('games', {
     *   url: 'https://example.com/api/igdb-webhook',
     *   method: 'update',
     *   secret: process.env.IGDB_WEBHOOK_SECRET!,
     * })
     * ```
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

const VALID_METHODS: ReadonlySet<string> = /* @__PURE__ */ new Set(['create', 'update', 'delete'])

function assertPositiveInt(value: number, name: string): void {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(`${name} must be a positive safe integer.`)
    }
}

function assertValidEndpoint(endpoint: Endpoint): void {
    if (typeof endpoint !== 'string' || !endpoints.includes(endpoint)) {
        throw new TypeError('Unknown IGDB endpoint.')
    }
}

function isWebhookObject(value: unknown): value is IgdbWebhook {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    return (
        typeof Reflect.get(value, 'id') === 'number' &&
        typeof Reflect.get(value, 'url') === 'string' &&
        typeof Reflect.get(value, 'active') === 'boolean'
    )
}

function parseSingleWebhook(value: unknown): IgdbWebhook {
    if (Array.isArray(value) && value.length === 1 && isWebhookObject(value[0])) {
        return value[0]
    }
    if (isWebhookObject(value)) return value
    throw new IgdbError('INVALID_RESPONSE', 'request')
}

/** @internal Create the `client.webhooks` management interface backed by a `Transport`. */
export function createWebhooksClient(transport: Transport): IgdbWebhooksClient {
    return {
        async register(endpoint, params, options) {
            assertValidEndpoint(endpoint)
            if (typeof params !== 'object' || params === null) {
                throw new TypeError('Webhook registration parameters must be an object.')
            }
            if (typeof params.url !== 'string' || !params.url.trim()) {
                throw new TypeError('Webhook url must be a non-empty URL string.')
            }
            let parsedUrl: URL
            try {
                parsedUrl = new URL(params.url)
            } catch {
                throw new TypeError('Webhook url must be a valid HTTP(S) URL.')
            }
            if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
                throw new TypeError('Webhook url must use http: or https:.')
            }
            if (!VALID_METHODS.has(params.method)) {
                throw new TypeError("Webhook method must be 'create', 'update', or 'delete'.")
            }
            if (typeof params.secret !== 'string' || !params.secret.trim() || /[\r\n]/.test(params.secret)) {
                throw new TypeError('Webhook secret must be a non-empty string without line breaks.')
            }
            const form = new URLSearchParams({
                url: params.url,
                method: params.method,
                secret: params.secret,
            })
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
            const result = await transport.requestHttp('GET', 'webhooks/', {}, options)
            if (!Array.isArray(result) || !result.every(isWebhookObject)) {
                throw new IgdbError('INVALID_RESPONSE', 'request')
            }
            return result
        },

        async get(webhookId, options) {
            assertPositiveInt(webhookId, 'webhookId')
            const result = await transport.requestHttp('GET', `webhooks/${webhookId}`, {}, options)
            return parseSingleWebhook(result)
        },

        async delete(webhookId, options) {
            assertPositiveInt(webhookId, 'webhookId')
            const result = await transport.requestHttp('DELETE', `webhooks/${webhookId}`, {}, options)
            return parseSingleWebhook(result)
        },

        async test(endpoint, webhookId, entityId, options) {
            assertValidEndpoint(endpoint)
            assertPositiveInt(webhookId, 'webhookId')
            assertPositiveInt(entityId, 'entityId')
            return transport.requestHttp(
                'POST',
                `${endpoint}/webhooks/test/${webhookId}?entityId=${entityId}`,
                {},
                options,
            )
        },
    }
}

/** Options for `verifyWebhookRequest()`. */
export interface VerifyWebhookOptions {
    /** Expected webhook secret configured during registration (compared in constant time against `X-Secret`). */
    readonly secret: string
    /** Verify that `User-Agent` equals `'IGDB-Webhook-Bot'`. Default: `true`. */
    readonly checkUserAgent?: boolean | undefined
}

/** Verified IGDB webhook delivery payload. */
export type IgdbWebhookEvent =
    | {
          readonly endpoint: string
          readonly operation: 'delete'
          readonly payload: { readonly id: number }
      }
    | {
          readonly endpoint: string
          readonly operation: 'create' | 'update'
          readonly payload: Record<string, unknown>
      }

/** Failure reasons returned by `verifyWebhookRequest()`. */
export type WebhookVerificationFailureReason =
    | 'INVALID_SECRET'
    | 'INVALID_USER_AGENT'
    | 'INVALID_HEADERS'
    | 'INVALID_BODY'

/** Discriminated verification result returned by `verifyWebhookRequest()`. */
export type VerifyWebhookResult =
    | { readonly ok: true; readonly event: IgdbWebhookEvent }
    | { readonly ok: false; readonly reason: WebhookVerificationFailureReason }

const textEncoder: TextEncoder = /* @__PURE__ */ new TextEncoder()

/**
 * Constant-time comparison between the incoming `X-Secret` header and the expected webhook secret.
 * Works across Node.js, Bun, Deno, and Cloudflare Workers without Node-specific imports.
 *
 * @param received - Value from the incoming `X-Secret` header (or `null` / `undefined`).
 * @param expected - Expected non-empty secret string.
 * @returns `true` if both secrets match identically.
 * @see https://api-docs.igdb.com/#webhooks
 */
export function verifyWebhookSecret(received: string | null | undefined, expected: string): boolean {
    if (typeof received !== 'string' || typeof expected !== 'string' || expected.length === 0) {
        return false
    }
    const a = textEncoder.encode(received)
    const b = textEncoder.encode(expected)
    const maxLen = Math.max(a.length, b.length)
    let diff = a.length ^ b.length
    for (let i = 0; i < maxLen; i += 1) {
        diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
    }
    return diff === 0
}

/**
 * Verify and parse an incoming IGDB webhook HTTP `Request`.
 * Validates `X-Secret` (constant-time), `User-Agent: IGDB-Webhook-Bot`, `X-Endpoint`, `X-Operation`,
 * and parses the JSON body (`{ id }` for `delete`, entity record for `create` / `update`).
 *
 * @param request - Web Standard `Request` received by your webhook handler.
 * @param options - Verification options containing the expected `secret`.
 * @returns `{ ok: true, event }` when valid, or `{ ok: false, reason }` otherwise.
 * @example
 * ```ts
 * import { verifyWebhookRequest } from '@liry24/igdb/webhooks'
 *
 * const result = await verifyWebhookRequest(request, { secret: process.env.IGDB_WEBHOOK_SECRET! })
 * if (!result.ok) return new Response('Unauthorized', { status: 401 })
 * console.log(result.event.endpoint, result.event.operation, result.event.payload)
 * ```
 * @see https://api-docs.igdb.com/#webhooks
 */
export async function verifyWebhookRequest(
    request: Request,
    options: VerifyWebhookOptions,
): Promise<VerifyWebhookResult> {
    if (!verifyWebhookSecret(request.headers.get('x-secret'), options.secret)) {
        return { ok: false, reason: 'INVALID_SECRET' }
    }
    if ((options.checkUserAgent ?? true) && request.headers.get('user-agent') !== 'IGDB-Webhook-Bot') {
        return { ok: false, reason: 'INVALID_USER_AGENT' }
    }
    const endpoint = request.headers.get('x-endpoint')?.trim() ?? ''
    const operation = request.headers.get('x-operation')?.trim() ?? ''
    if (!endpoint || (operation !== 'create' && operation !== 'update' && operation !== 'delete')) {
        return { ok: false, reason: 'INVALID_HEADERS' }
    }
    let parsed: unknown
    try {
        parsed = await request.json()
    } catch {
        return { ok: false, reason: 'INVALID_BODY' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: 'INVALID_BODY' }
    }
    if (operation === 'delete') {
        const id: unknown = Reflect.get(parsed, 'id')
        if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
            return { ok: false, reason: 'INVALID_BODY' }
        }
        return { ok: true, event: { endpoint, operation, payload: { id } } }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Non-null, non-array JSON object checked above.
    return { ok: true, event: { endpoint, operation, payload: parsed as Record<string, unknown> } }
}
