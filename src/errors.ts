export type IgdbErrorCode = 'HTTP_ERROR' | 'NETWORK_ERROR' | 'INVALID_RESPONSE' | 'TIMEOUT' | 'ABORTED'

export type IgdbErrorPhase = 'auth' | 'request'

/** An upstream failure without response bodies, credentials or unsafe causes. */
export class IgdbError extends Error {
    override readonly name = 'IgdbError'
    readonly code: IgdbErrorCode
    readonly phase: IgdbErrorPhase
    readonly status: number | undefined
    /** Retry-After expressed in seconds, including when the server sent an HTTP date. */
    readonly retryAfter: number | undefined

    constructor(
        code: IgdbErrorCode,
        phase: IgdbErrorPhase,
        details: { status?: number | undefined; retryAfter?: number | undefined } = {},
    ) {
        const subject = phase === 'auth' ? 'Twitch authentication' : 'IGDB request'
        const suffix =
            code === 'HTTP_ERROR'
                ? `failed with HTTP ${details.status ?? 'error'}.`
                : code === 'NETWORK_ERROR'
                  ? 'could not complete the network request.'
                  : code === 'INVALID_RESPONSE'
                    ? 'returned an invalid response.'
                    : code === 'TIMEOUT'
                      ? 'timed out.'
                      : 'was aborted.'
        super(`${subject} ${suffix}`)
        this.code = code
        this.phase = phase
        this.status = details.status
        this.retryAfter = details.retryAfter
    }
}

/** @internal */
export function typeError(message: string): never {
    throw new TypeError(message)
}

/** @internal */
export function rangeError(message: string): never {
    throw new RangeError(message)
}

/** @internal */
export function invalidResponse(phase: IgdbErrorPhase = 'request'): never {
    throw new IgdbError('INVALID_RESPONSE', phase)
}
