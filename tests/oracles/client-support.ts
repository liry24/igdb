// Shared HTTP / core-client test doubles importing from `src/`. Keeps `support.ts` free of `src/` dependencies.
import { createIgdbEmulator } from '../../src/emulator.ts'
import { createIgdbClient, IgdbError } from '../../src/index.ts'
import { errorClass, urlOf } from './support.ts'

export const TEST_BASE = 'https://api.igdb.com/v4/'
export const TEST_AUTH = { authorization: 'Bearer token', clientId: 'id' } as const

export type ClientKind =
    | 'api'
    | 'proxy'
    | 'emulator'
    | 'null'
    | 'plain object'
    | 'forged internals'
    | 'forged null internals'
    | 'a function'

/** Describe an error with `{ class, code, phase, status }` (used by endpoint wrappers like dumps, webhooks, multiquery). */
export const describeIgdbError = (error: unknown): Record<string, unknown> =>
    error instanceof IgdbError
        ? { class: errorClass(error), code: error.code, phase: error.phase, status: error.status }
        : { class: errorClass(error) }

/** Describe a settled transport/emulator error preserving `IgdbError` name/fields and optional identity check. */
export const describeTransportError = (error: unknown, injected?: unknown): Record<string, unknown> =>
    error instanceof IgdbError
        ? {
              name: error.name,
              igdb: error.code,
              phase: error.phase,
              status: error.status,
              retryAfter: error.retryAfter,
              ...(injected !== undefined ? { injected: error === injected } : {}),
          }
        : { threw: errorClass(error) }

/** Expected `IgdbError` failure payload for endpoint wrapper models. */
export const igdbFailure = (code: string, status?: number, phase: 'auth' | 'request' = 'request') => ({
    class: 'IgdbError',
    code,
    phase,
    status,
})

/** Response subclass whose `.json()` returns the exact constructed JS value without re-parsing. */
export class Handed extends Response {
    readonly #value: unknown
    constructor(value: unknown, bodyText = '{}') {
        super(bodyText, { headers: { 'content-type': 'application/json' } })
        this.#value = value
    }
    override json(): Promise<unknown> {
        return Promise.resolve(this.#value)
    }
}

/** Build a lightweight scripted `Response` double supporting nullable body and custom stream readers. */
export function fakeResponse(options: {
    readonly type?: ResponseType
    readonly status?: number
    readonly ok?: boolean
    readonly headers?: HeadersInit
    readonly body?: { cancel: () => Promise<void> } | null
    readonly json?: () => Promise<unknown>
    readonly text?: () => Promise<string>
}): Response {
    const status = options.status ?? 200
    return {
        type: options.type ?? 'basic',
        status,
        ok: options.ok ?? (status >= 200 && status < 300),
        headers: new Headers(options.headers),
        body: options.body === undefined ? { cancel: () => Promise.resolve() } : options.body,
        json: options.json ?? (() => Promise.resolve([])),
        ...(options.text === undefined ? {} : { text: options.text }),
    } as unknown as Response
}

const noopCleanup = (): void => {}

/** Wire an `AbortSignal` to a Promise callback cleanly without duplicating AbortError wiring. */
export function withAbortSignal<T>(
    signal: AbortSignal | null | undefined,
    setup: (
        resolve: (value: T | PromiseLike<T>) => void,
        reject: (reason?: unknown) => void,
        onAbortCleanup: () => void,
    ) => () => void,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let cleanup = noopCleanup
        const onAbort = () => {
            cleanup()
            reject(new DOMException('aborted', 'AbortError'))
        }
        if (signal?.aborted) {
            reject(new DOMException('aborted', 'AbortError'))
            return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        cleanup = setup(resolve, reject, () => signal?.removeEventListener('abort', onAbort))
    })
}

/** Build a valid, emulator, or forged/invalid client input for endpoint wrappers (`dumps`, `webhooks`, etc.). */
export function createTestClient(kind: ClientKind, fetch?: typeof globalThis.fetch): unknown {
    if (kind === 'api') return createIgdbClient({ clientId: 'id', accessToken: 'token', fetch })
    if (kind === 'proxy')
        return createIgdbClient({
            clientId: 'id',
            accessToken: 'token',
            baseURL: 'https://proxy.example/igdb/v4',
            fetch,
        })
    if (kind === 'emulator') return createIgdbClient({ emulator: createIgdbEmulator() })
    if (kind === 'null') return null
    if (kind === 'plain object') return { query: () => undefined }
    if (kind === 'forged internals') return { [Symbol.for('@liry24/igdb/client-internals')]: 1 }
    if (kind === 'forged null internals') return { [Symbol.for('@liry24/igdb/client-internals')]: null }
    return () => undefined
}

export type RecordedFetchCall = {
    readonly method: string
    readonly url: string
    readonly authorization: string | null
    readonly clientId: string | null
    readonly contentType: string | null
    readonly body: string | undefined
}

/** Wrap a scripted `fetch` responder and record outgoing HTTP requests cleanly. */
export function createRecordingFetch(
    respond: (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>,
) {
    let calls: RecordedFetchCall[] = []
    const fetch: typeof globalThis.fetch = (input, init) => {
        const headers = new Headers(init?.headers)
        const rawBody = init?.body
        calls.push({
            method: init?.method ?? 'GET',
            url: urlOf(input),
            authorization: headers.get('authorization'),
            clientId: headers.get('client-id'),
            contentType: headers.get('content-type'),
            body: typeof rawBody === 'string' ? rawBody : undefined,
        })
        return Promise.resolve(respond(input, init))
    }
    return {
        fetch,
        get calls(): RecordedFetchCall[] {
            return calls
        },
        reset(): void {
            calls = []
        },
    }
}
