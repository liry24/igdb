import { env, useServerEnv } from 'vite-hub/env'

import { isRecord, isValidHeaderString } from './shared.js'
import type { IgdbEnvDeclarationMap, IgdbEnvOptions, ViteHubIgdbOptions, ViteHubSecretLike } from './types.js'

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
    const includeEmulator = options.emulator ?? options.sources?.emulator !== undefined
    const clientIdNames = normalizeSourceNames(options.sources?.clientId, ['TWITCH_CLIENT_ID', 'IGDB_CLIENT_ID'])
    const clientSecretNames = normalizeSourceNames(options.sources?.clientSecret, [
        'TWITCH_CLIENT_SECRET',
        'IGDB_CLIENT_SECRET',
    ])

    const declarations: IgdbEnvDeclarationMap = {
        clientId: env({
            description: 'Twitch / IGDB application Client ID (https://dev.twitch.tv/console/apps/create).',
            ...(optional ? { optional: true } : {}),
            source: env.source(clientIdNames),
        }),
        clientSecret: env({
            description:
                'Twitch / IGDB application Client Secret (Confidential app at https://dev.twitch.tv/console/apps/create).',
            secret: true,
            ...(optional ? { optional: true } : {}),
            source: env.source(clientSecretNames),
        }),
    }

    if (includeEmulator || options.sources?.emulator !== undefined) {
        const emulatorNames = normalizeSourceNames(options.sources?.emulator, ['IGDB_USE_EMULATOR'])
        if (includeEmulator) {
            declarations.emulator = env.boolean({
                description: 'Force the in-memory IGDB emulator on or off.',
                optional: true,
                source: env.source(emulatorNames),
            })
        }
    }

    return declarations
}

function normalizeStringField(value: unknown): string | undefined {
    return isValidHeaderString(value) ? value : undefined
}

function unsealSecret(value: unknown): string | undefined {
    return normalizeStringField(isSecretLike(value) ? value.unseal() : value)
}

function readEnvGroup(options: ViteHubIgdbOptions): {
    readonly group: Record<string, unknown> | undefined
    readonly envKey: string | undefined
} {
    if (typeof options.env === 'function') {
        const resolved: unknown = options.env()
        return { group: isRecord(resolved) ? resolved : undefined, envKey: undefined }
    }
    if (typeof options.env === 'object' && options.env !== null) {
        const raw: unknown = options.env
        return { group: isRecord(raw) ? raw : undefined, envKey: undefined }
    }

    const envKey = typeof options.env === 'string' ? options.env : 'igdb'
    let serverEnv: unknown
    try {
        serverEnv = useServerEnv()
    } catch (error) {
        // Only ENV_NOT_GENERATED (no vitehub() Env registry, e.g. standalone unit tests) counts as unconfigured.
        // Any other Server Env error, such as ENV_REQUIRED_MISSING from another group, is thrown as ViteHub intends.
        if (isRecord(error) && Reflect.get(error, 'code') === 'ENV_NOT_GENERATED') return { group: undefined, envKey }
        throw error
    }
    if (!isRecord(serverEnv)) return { group: undefined, envKey }
    const group: unknown = Reflect.get(serverEnv, envKey)
    return { group: isRecord(group) ? group : undefined, envKey }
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
    if (
        options.emulator === false &&
        options.clientId !== undefined &&
        (options.clientSecret !== undefined || options.accessToken !== undefined)
    ) {
        const explicitClientId = normalizeStringField(options.clientId)
        const explicitClientSecret = unsealSecret(options.clientSecret)
        const explicitAccessToken = unsealSecret(options.accessToken)
        if (
            explicitClientId !== undefined &&
            (explicitClientSecret !== undefined || explicitAccessToken !== undefined)
        ) {
            return {
                clientId: explicitClientId,
                clientSecret: explicitClientSecret,
                accessToken: explicitAccessToken,
                emulatorFlag: undefined,
                envKey: undefined,
            }
        }
    }

    const { group, envKey } = readEnvGroup(options)
    const clientId = normalizeStringField(options.clientId ?? (group ? Reflect.get(group, 'clientId') : undefined))
    const clientSecret = unsealSecret(options.clientSecret ?? (group ? Reflect.get(group, 'clientSecret') : undefined))
    const accessToken = unsealSecret(options.accessToken ?? (group ? Reflect.get(group, 'accessToken') : undefined))
    const rawEmulator: unknown = group ? Reflect.get(group, 'emulator') : undefined
    const emulatorFlag = typeof rawEmulator === 'boolean' ? rawEmulator : undefined

    return {
        clientId,
        clientSecret,
        accessToken,
        emulatorFlag,
        envKey,
    }
}
