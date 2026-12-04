import { env, useServerEnv } from 'vite-hub/env'

import type {
    IgdbEnvDeclarationMap,
    IgdbEnvOptions,
    IgdbResolvedEnv,
    ViteHubIgdbOptions,
    ViteHubSecretLike,
} from './types.js'

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSecretLike(value: unknown): value is ViteHubSecretLike {
    return isRecord(value) && typeof Reflect.get(value, 'unseal') === 'function'
}

function normalizeSourceNames(value: string | readonly string[] | undefined, fallback: readonly string[]): string[] {
    if (value === undefined) return [...fallback]
    const rawList = typeof value === 'string' ? [value] : value
    if (!Array.isArray(rawList) || rawList.length === 0) {
        throw new TypeError('igdbEnv() sources must be a non-empty string or array of strings.')
    }
    const normalized: string[] = []
    for (const item of rawList) {
        if (typeof item !== 'string' || !item.trim()) {
            throw new TypeError('igdbEnv() sources must only contain non-empty strings.')
        }
        normalized.push(item.trim())
    }
    return normalized
}

/**
 * Declare IGDB Server Env fields for `vitehub({ env: { server: { igdb: igdbEnv() } } })`.
 * Compatible with both `vite.config.ts` and `nuxt.config.ts`.
 */
export function igdbEnv(options: IgdbEnvOptions = {}): IgdbEnvDeclarationMap {
    const optional = options.optional ?? true
    const includeEmulator = options.emulator ?? true
    const clientIdNames = normalizeSourceNames(options.sources?.clientId, ['TWITCH_CLIENT_ID', 'IGDB_CLIENT_ID'])
    const clientSecretNames = normalizeSourceNames(options.sources?.clientSecret, [
        'TWITCH_CLIENT_SECRET',
        'IGDB_CLIENT_SECRET',
    ])
    const emulatorNames = normalizeSourceNames(options.sources?.emulator, ['IGDB_USE_EMULATOR'])

    const declarations: IgdbEnvDeclarationMap = {
        clientId: env({
            description: 'Twitch / IGDB application Client ID.',
            ...(optional ? { optional: true } : {}),
            source: env.source(clientIdNames),
        }),
        clientSecret: env({
            description: 'Twitch / IGDB application Client Secret.',
            secret: true,
            ...(optional ? { optional: true } : {}),
            source: env.source(clientSecretNames),
        }),
    }

    if (includeEmulator) {
        declarations.emulator = env.boolean({
            description:
                'Force the in-memory IGDB emulator on or off. On is honored only in dev/test unless useIgdb({ allowEmulatorInProduction: true }).',
            optional: true,
            source: env.source(emulatorNames),
        })
    }

    return declarations
}

/** @internal */
export function unsealSecret(value: unknown): string | undefined {
    if (typeof value === 'string') {
        return value.trim() && !/[\r\n]/.test(value) ? value : undefined
    }
    if (isSecretLike(value)) {
        const unsealed = value.unseal()
        return typeof unsealed === 'string' && unsealed.trim() && !/[\r\n]/.test(unsealed) ? unsealed : undefined
    }
    return undefined
}

function normalizeStringField(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() && !/[\r\n]/.test(value) ? value : undefined
}

function toResolvedEnv(value: unknown): IgdbResolvedEnv | undefined {
    if (!isRecord(value)) return undefined
    const clientId = Reflect.get(value, 'clientId')
    const clientSecret = Reflect.get(value, 'clientSecret')
    const accessToken = Reflect.get(value, 'accessToken')
    const emulator = Reflect.get(value, 'emulator')
    return {
        clientId: typeof clientId === 'string' ? clientId : undefined,
        clientSecret: typeof clientSecret === 'string' || isSecretLike(clientSecret) ? clientSecret : undefined,
        accessToken: typeof accessToken === 'string' || isSecretLike(accessToken) ? accessToken : undefined,
        emulator: typeof emulator === 'boolean' ? emulator : undefined,
    }
}

function readEnvGroup(options: ViteHubIgdbOptions): {
    readonly group: IgdbResolvedEnv | undefined
    readonly envKey: string | undefined
} {
    if (typeof options.env === 'function') {
        return { group: toResolvedEnv(options.env()), envKey: undefined }
    }
    if (typeof options.env === 'object' && options.env !== null) {
        return { group: options.env, envKey: undefined }
    }

    const envKey = typeof options.env === 'string' ? options.env : 'igdb'
    let serverEnv: unknown
    try {
        serverEnv = useServerEnv()
    } catch {
        // Server env may not be initialized in standalone unit tests or dev emulator-only usage.
        return { group: undefined, envKey }
    }
    if (!isRecord(serverEnv)) return { group: undefined, envKey }
    return { group: toResolvedEnv(Reflect.get(serverEnv, envKey)), envKey }
}

/** @internal */
export interface ResolvedIgdbConfiguration {
    readonly clientId: string | undefined
    readonly clientSecret: string | undefined
    readonly accessToken: string | undefined
    readonly emulatorFlag: boolean | undefined
    readonly envKey: string | undefined
}

/** @internal */
export function resolveIgdbConfiguration(options: ViteHubIgdbOptions): ResolvedIgdbConfiguration {
    const { group, envKey } = readEnvGroup(options)
    const clientId = normalizeStringField(options.clientId ?? group?.clientId)
    const clientSecret = unsealSecret(options.clientSecret ?? group?.clientSecret)
    const accessToken = unsealSecret(options.accessToken ?? group?.accessToken)
    const emulatorFlag = typeof group?.emulator === 'boolean' ? group.emulator : undefined

    return {
        clientId,
        clientSecret,
        accessToken,
        emulatorFlag,
        envKey,
    }
}
