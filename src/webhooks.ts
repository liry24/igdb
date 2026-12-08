/** Minimal structural request interface accepted by `verifyWebhookRequest()` (compatible with Web Standard `Request`). */
export interface WebhookRequest {
    readonly method?: string | undefined
    readonly headers: { get(name: string): string | null }
    readonly body?: ReadableStream<Uint8Array> | null | undefined
    json(): Promise<unknown>
    text?(): Promise<string>
}

/** Options for `verifyWebhookRequest()`. */
export interface VerifyWebhookOptions {
    /** Expected webhook secret configured during registration (compared in constant time against `X-Secret`). */
    readonly secret: string
    /** Verify that `User-Agent` equals `'IGDB-Webhook-Bot'`. Default: `true`. */
    readonly checkUserAgent?: boolean | undefined
    /** Maximum allowed request body size in bytes before rejecting with `INVALID_BODY`. Default: `1_048_576` (1 MiB). */
    readonly maxBodyBytes?: number | undefined
    /** Optional allowlist of expected IGDB endpoints (lowercase, for example `['games']`). */
    readonly allowedEndpoints?: readonly string[] | undefined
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

const DEFAULT_MAX_BODY_BYTES = 1_048_576
const ENDPOINT_PATTERN = /^[a-z][a-z0-9_]*$/
const POSITIVE_INT_STRING = /^[1-9]\d*$/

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
    if (typeof received !== 'string' || typeof expected !== 'string' || expected.trim().length === 0) {
        return false
    }
    let diff = received.length ^ expected.length
    const receivedLen = received.length
    for (let i = 0; i < expected.length; i += 1) {
        const a = receivedLen > 0 ? received.charCodeAt(i % receivedLen) : 0
        diff |= a ^ expected.charCodeAt(i)
    }
    return diff === 0
}

async function readBoundedJson(request: WebhookRequest, maxBodyBytes: number): Promise<unknown> {
    const contentLength = request.headers.get('content-length')
    if (contentLength !== null) {
        const parsedLength = Number(contentLength.trim())
        if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes) {
            void request.body?.cancel().catch(() => {})
            throw new RangeError('Webhook body exceeds maxBodyBytes.')
        }
    }

    if (request.body && typeof request.body.getReader === 'function') {
        const reader = request.body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        try {
            for (;;) {
                // oxlint-disable-next-line no-await-in-loop -- Streaming body chunks sequentially to enforce byte cap.
                const { done, value } = await reader.read()
                if (done) break
                total += value.byteLength
                if (total > maxBodyBytes) {
                    void reader.cancel().catch(() => {})
                    throw new RangeError('Webhook body exceeds maxBodyBytes.')
                }
                chunks.push(value)
            }
        } finally {
            reader.releaseLock()
        }
        const merged = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
            merged.set(chunk, offset)
            offset += chunk.byteLength
        }
        return JSON.parse(new TextDecoder().decode(merged))
    }

    if (typeof request.text === 'function') {
        const text = await request.text()
        if (new TextEncoder().encode(text).byteLength > maxBodyBytes) {
            throw new RangeError('Webhook body exceeds maxBodyBytes.')
        }
        return JSON.parse(text)
    }

    return await request.json()
}

function parseDeleteId(value: unknown): number | undefined {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 1 ? value : undefined
    }
    if (typeof value === 'string' && POSITIVE_INT_STRING.test(value)) {
        const parsed = Number(value)
        return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
    }
    return undefined
}

/**
 * Verify and parse an incoming IGDB webhook HTTP `Request`.
 * Validates HTTP method (`POST`), `X-Secret` (constant-time), `User-Agent: IGDB-Webhook-Bot`, `X-Endpoint`, `X-Operation`,
 * and parses the bounded JSON body (`{ id }` for `delete`, entity record for `create` / `update`).
 *
 * @param request - Web Standard `Request` (or compatible object) received by your webhook handler.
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
    request: WebhookRequest,
    options: VerifyWebhookOptions,
): Promise<VerifyWebhookResult> {
    if (typeof options !== 'object' || options === null) {
        throw new TypeError('verifyWebhookRequest() requires an options object.')
    }
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    if (typeof maxBodyBytes !== 'number' || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
        throw new TypeError('maxBodyBytes must be a positive safe integer.')
    }
    if (
        typeof request !== 'object' ||
        request === null ||
        typeof request.headers !== 'object' ||
        request.headers === null ||
        typeof request.headers.get !== 'function'
    ) {
        return { ok: false, reason: 'INVALID_HEADERS' }
    }
    if (request.method !== undefined && request.method.toUpperCase() !== 'POST') {
        return { ok: false, reason: 'INVALID_HEADERS' }
    }
    if (!verifyWebhookSecret(request.headers.get('x-secret'), options.secret)) {
        return { ok: false, reason: 'INVALID_SECRET' }
    }
    if ((options.checkUserAgent ?? true) && request.headers.get('user-agent') !== 'IGDB-Webhook-Bot') {
        return { ok: false, reason: 'INVALID_USER_AGENT' }
    }
    const endpoint = request.headers.get('x-endpoint')?.trim().toLowerCase() ?? ''
    const operation = request.headers.get('x-operation')?.trim().toLowerCase() ?? ''
    if (
        !ENDPOINT_PATTERN.test(endpoint) ||
        (options.allowedEndpoints !== undefined && !options.allowedEndpoints.includes(endpoint)) ||
        (operation !== 'create' && operation !== 'update' && operation !== 'delete')
    ) {
        return { ok: false, reason: 'INVALID_HEADERS' }
    }
    let parsed: unknown
    try {
        parsed = await readBoundedJson(request, maxBodyBytes)
    } catch {
        return { ok: false, reason: 'INVALID_BODY' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: 'INVALID_BODY' }
    }
    if (operation === 'delete') {
        const id = Object.hasOwn(parsed, 'id') ? parseDeleteId(Reflect.get(parsed, 'id')) : undefined
        if (id === undefined) {
            return { ok: false, reason: 'INVALID_BODY' }
        }
        return { ok: true, event: { endpoint, operation, payload: { id } } }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Non-null, non-array JSON object checked above.
    return { ok: true, event: { endpoint, operation, payload: parsed as Record<string, unknown> } }
}

export {
    createIgdbWebhooks,
    type IgdbWebhook,
    type IgdbWebhookMethod,
    type IgdbWebhooksClient,
    type RegisterWebhookOptions,
} from './webhooks-client.js'
