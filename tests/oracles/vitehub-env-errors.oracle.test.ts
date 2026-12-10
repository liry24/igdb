/*
This oracle owns how `@liry24/igdb/vitehub` reads its configuration and reports failures: the Server Env fields that
`igdbEnv()` declares, the credentials and emulator flag that ViteHub resolves from its options and
`useServerEnv()`, and the `[error, data]` Result errors that IGDB failures become. It owns `src/vitehub/env.ts` and
`src/vitehub/errors.ts`.

```ts
vitehub({ env: { server: { igdb: igdbEnv({ emulator: true, sources: { clientId: 'MY_ID' } }) } } })
useIgdbQuery('games', { clientId, clientSecret: secretEnv }) // explicit options over the `igdb` group of useServerEnv()
const [error] = await useIgdbQuery('games') // IgdbError('HTTP_ERROR', 'request', { status: 429 }) → IGDB_RATE_LIMITED
toResponse(error) // 429 { code, why, fix }
```

The laws: `igdbEnv()` declares `clientId` and the secret `clientSecret`, optional unless `optional: false`, read from
the given source names (trimmed) or `TWITCH_*`/`IGDB_*`, and a boolean `emulator` from `IGDB_USE_EMULATOR` with
`emulator: true`, or from a given emulator source unless `emulator: false`; a source that is not a non-empty string or list of non-empty strings throws a TypeError (README
"igdbEnv()", JSDoc of IgdbEnvOptions, tests/vitehub.test.ts "igdbEnv()"). The configuration takes each credential from
the explicit option when one is given and otherwise from the env group (`env` as a function, an object, or the
`useServerEnv()` group named by `env`, default `igdb`), unseals SecretEnv credentials, keeps only non-blank strings without
line breaks, reads a boolean `emulator` flag from the group only, treats a missing Env registry (`ENV_NOT_GENERATED`)
as no group and rethrows any other Server Env error, and does not read Server Env at all when `emulator: false` comes
with a usable explicit client ID and credential (JSDoc of ViteHubIgdbOptions; tests "unseals SecretEnv from
useServerEnv() lazily", "skips useServerEnv() when explicit credentials and emulator: false are supplied", "useIgdb()
Server Env errors"). `mapIgdbError()` turns every IgdbError into the Result error its code, status and phase select,
with the IgdbError as its cause, returns a Result error unchanged, and rethrows anything else; each Result error carries
its code, HTTP status, why, fix, docs and data, and `toResponse()` answers with that status and its code, why and fix
(README "Errors", JSDoc of igdbErrors, tests "maps IGDB failures to igdbErrors Results").

How the oracle knows. The env law compares a summary of each declaration (required, secret, source names). The
configuration law replays a table of precedence rules over generated options and env groups; `useServerEnv()` is
replaced by a stand-in that returns the generated Server Env or throws. The error law compares every field of the
Result error and of its response with a catalog written from the README's error table.

Limits. An `optional` that is not a boolean is not validated. The why and fix texts are the current copy.
*/
import { oracleProperty, pass, violation } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { toResponse } from 'vite-hub/runtime'
import { vi } from 'vitest'

import { IgdbError } from '../../src/errors.ts'
import { igdbEnv, resolveIgdbConfiguration } from '../../src/vitehub/env.ts'
import { igdbErrors, mapIgdbError } from '../../src/vitehub/errors.ts'
import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

const serverEnv = vi.hoisted(() => ({ read: (): unknown => undefined, reads: 0 }))
vi.mock('vite-hub/env', async (importOriginal) => {
    const actual = await importOriginal<typeof import('vite-hub/env')>()
    return {
        ...actual,
        useServerEnv: () => {
            serverEnv.reads += 1
            return serverEnv.read()
        },
    }
})

const ABSENT = Symbol('absent')
const given = <T>(value: T | typeof ABSENT): value is T => value !== ABSENT

// ---------------------------------------------------------------------------------------------------------------
// igdbEnv() declarations.

type Sources = unknown
type EnvOptionsHistory = {
    readonly optional: boolean | typeof ABSENT
    readonly emulator: boolean | typeof ABSENT
    readonly clientId: Sources
    readonly clientSecret: Sources
    readonly emulatorSource: Sources
    readonly sources: boolean
}
// Lists are shared references, so that fc.constantFrom takes a constructed history back.
const TWO_NAMES: readonly string[] = ['A', ' B ']
const BLANK_IN_LIST: readonly string[] = ['A', '']
const SOURCE_CHOICES: readonly unknown[] = [ABSENT, 'MY_ID', ' MY_ID ', TWO_NAMES, [], BLANK_IN_LIST, '  ', 5, ['A', 7]]
const sourceChoice = fc.constantFrom(...SOURCE_CHOICES)
const envOptionsHistory: fc.Arbitrary<EnvOptionsHistory> = fc.record({
    optional: fc.constantFrom(true, false, ABSENT),
    emulator: fc.constantFrom(true, false, ABSENT),
    clientId: sourceChoice,
    clientSecret: sourceChoice,
    emulatorSource: sourceChoice,
    sources: fc.boolean(),
})
// The names a source option gives: the trimmed names, the defaults when absent, or undefined when it is invalid.
function namesOf(value: unknown, defaults: readonly string[]): readonly string[] | undefined {
    if (value === ABSENT) return defaults
    const list = typeof value === 'string' ? [value] : value
    if (!Array.isArray(list) || list.length === 0) return undefined
    if (!list.every((item) => typeof item === 'string' && item.trim() !== '')) return undefined
    return list.map((item: string) => item.trim())
}
function envModel(history: EnvOptionsHistory): readonly Entry[] {
    const sourceOf = (value: unknown) => (history.sources ? value : ABSENT)
    const required = history.optional === false
    // A given emulator source declares the field unless emulator: false says otherwise.
    const emulatorDeclared =
        history.emulator === true || (history.emulator === ABSENT && sourceOf(history.emulatorSource) !== ABSENT)
    const clientId = namesOf(sourceOf(history.clientId), ['TWITCH_CLIENT_ID', 'IGDB_CLIENT_ID'])
    const clientSecret = namesOf(sourceOf(history.clientSecret), ['TWITCH_CLIENT_SECRET', 'IGDB_CLIENT_SECRET'])
    // The emulator source is checked whenever it is given, even when the field is not declared.
    const checksEmulator = emulatorDeclared || sourceOf(history.emulatorSource) !== ABSENT
    const emulator = checksEmulator ? namesOf(sourceOf(history.emulatorSource), ['IGDB_USE_EMULATOR']) : []
    if (clientId === undefined || clientSecret === undefined || emulator === undefined)
        return [['declarations', { threw: 'TypeError' }]]
    return [
        [
            'declarations',
            {
                clientId: { required, secret: false, names: clientId, described: true },
                clientSecret: { required, secret: true, names: clientSecret, described: true },
                ...(emulatorDeclared
                    ? { emulator: { required: false, secret: false, names: emulator, described: true } }
                    : {}),
            },
        ],
    ]
}
type Declaration = {
    readonly required: boolean
    readonly secret: boolean
    readonly description?: unknown
    readonly source?: { readonly name?: string; readonly names?: readonly string[] }
}
// The names a declaration reads: a source with several names lists them all, a source with one names it alone.
function namesRead(source: Declaration['source']): readonly string[] | undefined {
    return source?.names ?? (source?.name === undefined ? undefined : [source.name])
}
async function runEnv(history: EnvOptionsHistory, observe: (checkpoint: string, value: unknown) => void) {
    const sources = Object.fromEntries(
        [
            ['clientId', history.clientId],
            ['clientSecret', history.clientSecret],
            ['emulator', history.emulatorSource],
        ].filter(([, value]) => value !== ABSENT),
    )
    const options = {
        ...(given(history.optional) ? { optional: history.optional } : {}),
        ...(given(history.emulator) ? { emulator: history.emulator } : {}),
        ...(history.sources ? { sources } : {}),
    }
    try {
        const declared = igdbEnv(options) as unknown as Record<string, Declaration>
        observe(
            'declarations',
            Object.fromEntries(
                Object.entries(declared).map(([name, declaration]) => [
                    name,
                    {
                        required: declaration.required,
                        secret: declaration.secret,
                        names: namesRead(declaration.source),
                        described: typeof declaration.description === 'string' && declaration.description.trim() !== '',
                    },
                ]),
            ),
        )
    } catch (error) {
        observe('declarations', { threw: errorClass(error) })
    }
}
oracleProperty<EnvOptionsHistory, readonly Entry[]>({
    id: 'vitehub/env-declarations',
    owns: ['src/vitehub/env.ts'],
    law: {
        statement:
            'For every igdbEnv() options, the declarations are clientId and the secret clientSecret, required only with optional: false, read from the given source names trimmed (a string is one name) or from TWITCH_CLIENT_ID/IGDB_CLIENT_ID and TWITCH_CLIENT_SECRET/IGDB_CLIENT_SECRET, plus, with emulator: true or with an emulator source and no emulator option, an optional emulator field read from the given names or IGDB_USE_EMULATOR; each declaration has a description for the Server Env listing; a given source that is not a non-empty string or a non-empty list of non-empty strings throws a TypeError, the emulator source too when the field is not declared.',
        authority:
            'README "igdbEnv()"; JSDoc of IgdbEnvOptions and IgdbEnvSources in src/vitehub/types.ts; tests/vitehub.test.ts igdbEnv() "declares optional clientId and secret clientSecret, and no emulator flag by default", "declares the boolean IGDB_USE_EMULATOR flag with emulator: true", "supports required credentials, omitting emulator, and custom source names", "rejects empty or non-string source overrides", and "validates baseURL, retry, and rateLimit eagerly in useIgdb() and enables emulator env when sources.emulator is passed".',
        limits: 'Checking an emulator source when the field is not declared is the current design. The JSDoc of IgdbEnvOptions.emulator still says its default is false without naming the emulator source. The description texts are the current copy: only that each declaration has one is compared.',
    },
    // Each option decides its own work: a source left out is not normalized.
    work: { ratio: 1 },
    histories: {
        arbitrary: envOptionsHistory,
        runs: 150,
        fixedSeeds: SEEDS,
        states: ['defaults', 'custom names', 'emulator declared', 'required', 'invalid source'],
        constructed: [
            {
                name: 'defaults',
                enters: ['defaults'],
                build: () => ({
                    optional: ABSENT,
                    emulator: ABSENT,
                    clientId: ABSENT,
                    clientSecret: ABSENT,
                    emulatorSource: ABSENT,
                    sources: false,
                }),
            },
            {
                name: 'custom names',
                enters: ['custom names', 'emulator declared'],
                build: () => ({
                    optional: true,
                    emulator: true,
                    clientId: ' MY_ID ',
                    clientSecret: TWO_NAMES,
                    emulatorSource: 'MY_ID',
                    sources: true,
                }),
            },
            {
                name: 'required',
                enters: ['required'],
                build: () => ({
                    optional: false,
                    emulator: false,
                    clientId: ABSENT,
                    clientSecret: ABSENT,
                    emulatorSource: ABSENT,
                    sources: true,
                }),
            },
            {
                name: 'invalid source',
                enters: ['invalid source'],
                build: () => ({
                    optional: ABSENT,
                    emulator: false,
                    clientId: ABSENT,
                    clientSecret: ABSENT,
                    emulatorSource: BLANK_IN_LIST,
                    sources: true,
                }),
            },
        ],
    },
    reached: (history) => {
        const [[, declared]] = envModel(history) as [Entry]
        const threw = (declared as { threw?: string }).threw !== undefined
        const custom =
            history.sources &&
            [history.clientId, history.clientSecret, history.emulatorSource].some((value) => value !== ABSENT)
        return [
            ...(!history.sources && history.optional === ABSENT && history.emulator === ABSENT ? ['defaults'] : []),
            ...(custom && !threw ? ['custom names'] : []),
            ...((history.emulator === true ||
                (history.emulator === ABSENT && history.sources && history.emulatorSource !== ABSENT)) &&
            !threw
                ? ['emulator declared']
                : []),
            ...(history.optional === false && !threw ? ['required'] : []),
            ...(threw ? ['invalid source'] : []),
        ]
    },
    model: envModel,
    driver: runEnv,
    check: (_history, observations, expected) => compareTrace('vitehub/env-declarations', observations, expected),
    calibrations: [
        {
            name: 'names not trimmed',
            law: 'vitehub/env-declarations',
            history: { constructed: 'custom names' },
            corrupt: (trace) =>
                replaceAt(trace, 'declarations', (value) => ({
                    ...(value as object),
                    clientId: { required: false, secret: false, names: [' MY_ID '], described: true },
                })),
        },
        {
            name: 'emulator declared by default',
            law: 'vitehub/env-declarations',
            history: { constructed: 'defaults' },
            corrupt: (trace) =>
                replaceAt(trace, 'declarations', (value) => ({
                    ...(value as object),
                    emulator: { required: false, secret: false, names: ['IGDB_USE_EMULATOR'], described: true },
                })),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// The configuration ViteHub resolves.

// A credential value as an option or an env field: a usable string, unusable strings, a SecretEnv, or not a string.
type Value = 'id' | 'secret' | 'token' | 'blank' | 'line break' | 'sealed secret' | 'sealed blank' | 'number'
const VALUES: readonly Value[] = [
    'id',
    'secret',
    'token',
    'blank',
    'line break',
    'sealed secret',
    'sealed blank',
    'number',
]
type Group = {
    readonly clientId: Value | typeof ABSENT
    readonly clientSecret: Value | typeof ABSENT
    readonly accessToken: Value | typeof ABSENT
    readonly emulator: boolean | 'true' | typeof ABSENT
}
type EnvChoice = 'default group' | 'named group' | 'function' | 'object' | 'function without a group' | 'array'
type ServerEnv = 'groups' | 'not generated' | 'not generated message only' | 'required missing' | 'not a record'
type ConfigHistory = {
    readonly explicit: {
        readonly clientId: Value | typeof ABSENT
        readonly clientSecret: Value | typeof ABSENT
        readonly accessToken: Value | typeof ABSENT
    }
    readonly emulatorOption: false | true | typeof ABSENT
    readonly env: EnvChoice
    readonly group: Group
    readonly serverEnv: ServerEnv
}
const valueOrAbsent = fc.constantFrom<Value | typeof ABSENT>(ABSENT, ABSENT, ...VALUES)
const groupArbitrary: fc.Arbitrary<Group> = fc.record({
    clientId: valueOrAbsent,
    clientSecret: valueOrAbsent,
    accessToken: valueOrAbsent,
    emulator: fc.constantFrom<boolean | 'true' | typeof ABSENT>(true, false, 'true', ABSENT),
})
const configHistory: fc.Arbitrary<ConfigHistory> = fc.record({
    explicit: fc.record({ clientId: valueOrAbsent, clientSecret: valueOrAbsent, accessToken: valueOrAbsent }),
    emulatorOption: fc.constantFrom<false | true | typeof ABSENT>(false, true, ABSENT),
    env: fc.constantFrom<EnvChoice>(
        'default group',
        'named group',
        'function',
        'object',
        'function without a group',
        'array',
    ),
    group: groupArbitrary,
    serverEnv: fc.oneof(
        { weight: 6, arbitrary: fc.constant<ServerEnv>('groups') },
        {
            weight: 1,
            arbitrary: fc.constantFrom<ServerEnv>(
                'not generated',
                'not generated message only',
                'required missing',
                'not a record',
            ),
        },
    ),
})
const TEXT: Record<Value, unknown> = {
    id: 'client-id',
    secret: 'client-secret',
    token: 'access-token',
    blank: '  ',
    'line break': 'a\nb',
    'sealed secret': 'sealed:client-secret',
    'sealed blank': 'sealed: ',
    number: 7,
}
// A value as the options or env hold it: sealed values are SecretEnv stand-ins.
const asInput = (value: Value): unknown => {
    const text = TEXT[value]
    if (typeof text !== 'string' || !text.startsWith('sealed:')) return text
    const inner = text.slice('sealed:'.length)
    return { unseal: () => inner }
}
// The string a value yields, only when it is non-blank without line breaks. The credentials are unsealed; the client ID
// is not a secret, and a SecretEnv in its place yields nothing.
function usable(value: Value | typeof ABSENT | undefined, unseal: boolean): string | undefined {
    if (value === undefined || value === ABSENT) return undefined
    const text = TEXT[value]
    if (typeof text !== 'string') return undefined
    const sealed = text.startsWith('sealed:')
    if (sealed && !unseal) return undefined
    const plain = sealed ? text.slice('sealed:'.length) : text
    return plain.trim() !== '' && !/[\r\n]/u.test(plain) ? plain : undefined
}
const groupFields = (group: Group) =>
    Object.fromEntries(
        Object.entries(group)
            .filter(([, value]) => value !== ABSENT)
            .map(([name, value]) => [name, name === 'emulator' ? value : asInput(value as Value)]),
    )
const KEY = { 'default group': 'igdb', 'named group': 'games' } as const

function configModel(history: ConfigHistory): readonly Entry[] {
    const { explicit } = history
    // emulator: false with a usable explicit client ID and credential needs no Server Env.
    if (
        history.emulatorOption === false &&
        explicit.clientId !== ABSENT &&
        (explicit.clientSecret !== ABSENT || explicit.accessToken !== ABSENT)
    ) {
        const id = usable(explicit.clientId, false)
        const secret = usable(explicit.clientSecret, true)
        const token = usable(explicit.accessToken, true)
        if (id !== undefined && (secret !== undefined || token !== undefined))
            return [
                ['configuration', { clientId: id, clientSecret: secret, accessToken: token }],
                ['server env reads', 0],
            ]
    }
    let group: Group | undefined
    let envKey: string | undefined
    let reads = 0
    if (history.env === 'function' || history.env === 'object') group = history.group
    else if (history.env === 'function without a group' || history.env === 'array') group = undefined
    else {
        envKey = KEY[history.env]
        reads = 1
        if (history.serverEnv === 'required missing') return [['configuration', { threw: 'ENV_REQUIRED_MISSING' }]]
        if (history.serverEnv === 'not generated message only') return [['configuration', { threw: 'Error' }]]
        // The groups Server Env holds: the generated one under its key, and an empty one under the other key.
        group = history.serverEnv === 'groups' ? history.group : undefined
    }
    const pick = (name: 'clientId' | 'clientSecret' | 'accessToken') =>
        usable(explicit[name] !== ABSENT ? explicit[name] : group?.[name], name !== 'clientId')
    const flag = group?.emulator
    return [
        [
            'configuration',
            {
                clientId: pick('clientId'),
                clientSecret: pick('clientSecret'),
                accessToken: pick('accessToken'),
                emulatorFlag: typeof flag === 'boolean' ? flag : undefined,
                envKey,
            },
        ],
        ['server env reads', reads],
    ]
}
async function runConfig(history: ConfigHistory, observe: (checkpoint: string, value: unknown) => void) {
    const fields = groupFields(history.group)
    serverEnv.reads = 0
    serverEnv.read = () => {
        if (history.serverEnv === 'not generated')
            throw Object.assign(new Error('ENV_NOT_GENERATED'), { code: 'ENV_NOT_GENERATED' })
        if (history.serverEnv === 'not generated message only') throw new Error('ENV_NOT_GENERATED')
        if (history.serverEnv === 'required missing')
            throw Object.assign(new Error('missing'), { code: 'ENV_REQUIRED_MISSING' })
        if (history.serverEnv === 'not a record') return 'not a record'
        const key = history.env === 'named group' ? 'games' : 'igdb'
        return { [key]: fields, [key === 'igdb' ? 'games' : 'igdb']: {} }
    }
    const env =
        history.env === 'named group'
            ? 'games'
            : history.env === 'function'
              ? () => groupFields(history.group)
              : history.env === 'object'
                ? fields
                : history.env === 'function without a group'
                  ? () => undefined
                  : history.env === 'array'
                    ? Object.assign([] as unknown[], fields)
                    : undefined
    const options = {
        ...Object.fromEntries(
            Object.entries(history.explicit)
                .filter(([, value]) => value !== ABSENT)
                .map(([name, value]) => [name, asInput(value as Value)]),
        ),
        ...(history.emulatorOption === ABSENT ? {} : { emulator: history.emulatorOption }),
        ...(env === undefined ? {} : { env }),
    }
    try {
        const resolved = resolveIgdbConfiguration(options)
        observe('configuration', resolved)
        observe('server env reads', serverEnv.reads)
    } catch (error) {
        observe('configuration', { threw: (error as { code?: string }).code ?? errorClass(error) })
    } finally {
        serverEnv.read = () => undefined
    }
}
// A resolved configuration without the fields the model leaves out on the short path.
const trimmed = (value: unknown): unknown =>
    typeof value === 'object' && value !== null && 'clientId' in value
        ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
        : value
oracleProperty<ConfigHistory, readonly Entry[]>({
    id: 'vitehub/configuration',
    owns: ['src/vitehub/env.ts', 'src/vitehub/shared.ts'],
    law: {
        statement:
            "For every explicit options, env choice and Server Env, the resolved configuration takes clientId, clientSecret and accessToken from the explicit option when it is given and otherwise from the env group, unseals SecretEnv credentials (a SecretEnv client ID yields none), and keeps a value only when it is a non-blank string without line breaks; the group is what an env function returns or an env object, when it is a plain object, and otherwise the useServerEnv() group named by env (default 'igdb'), which also reports its envKey; the emulator flag is a boolean emulator field of the group; a Server Env that is not generated (ENV_NOT_GENERATED) or not an object is no group, and any other Server Env error is rethrown; with emulator: false, a usable explicit clientId and a usable explicit credential are used without reading Server Env.",
        authority:
            'JSDoc of ViteHubIgdbOptions (clientId/clientSecret/accessToken "overrides server env", env) in src/vitehub/types.ts; tests/vitehub.test.ts "unseals SecretEnv from useServerEnv() lazily per execution without leaking secrets", "skips useServerEnv() when explicit credentials and emulator: false are supplied", "treats the real ENV_NOT_GENERATED diagnostic as an unconfigured Server Env", "rethrows ENV_REQUIRED_MISSING from execution and mode()".',
        limits: 'An explicit option that is given but unusable (blank) hides the env value instead of falling back to it, and a SecretEnv client ID is not unsealed: the current design.',
    },
    // A plain value is told from a record without more work than the check itself.
    work: { ratio: 1 },
    histories: {
        arbitrary: configHistory,
        runs: 200,
        fixedSeeds: SEEDS,
        states: [
            'explicit over env',
            'sealed secret',
            'skips Server Env',
            'not generated',
            'other Server Env error',
            'env function',
        ],
        constructed: [
            {
                name: 'explicit over env',
                enters: ['explicit over env', 'sealed secret'],
                build: () => ({
                    explicit: { clientId: 'id', clientSecret: ABSENT, accessToken: ABSENT },
                    emulatorOption: ABSENT,
                    env: 'default group',
                    group: { clientId: 'token', clientSecret: 'sealed secret', accessToken: ABSENT, emulator: true },
                    serverEnv: 'groups',
                }),
            },
            {
                name: 'skips Server Env',
                enters: ['skips Server Env'],
                build: () => ({
                    explicit: { clientId: 'id', clientSecret: 'sealed secret', accessToken: ABSENT },
                    emulatorOption: false,
                    env: 'default group',
                    group: { clientId: ABSENT, clientSecret: ABSENT, accessToken: ABSENT, emulator: ABSENT },
                    serverEnv: 'required missing',
                }),
            },
            {
                name: 'skips Server Env with an access token',
                enters: ['skips Server Env'],
                build: () => ({
                    explicit: { clientId: 'id', clientSecret: ABSENT, accessToken: 'token' },
                    emulatorOption: false,
                    env: 'named group',
                    group: { clientId: ABSENT, clientSecret: ABSENT, accessToken: ABSENT, emulator: true },
                    serverEnv: 'required missing',
                }),
            },
            {
                name: 'not generated',
                enters: ['not generated'],
                build: () => ({
                    explicit: { clientId: 'id', clientSecret: 'blank', accessToken: ABSENT },
                    emulatorOption: false,
                    env: 'named group',
                    group: { clientId: ABSENT, clientSecret: 'secret', accessToken: ABSENT, emulator: ABSENT },
                    serverEnv: 'not generated',
                }),
            },
            {
                name: 'other Server Env error',
                enters: ['other Server Env error'],
                build: () => ({
                    explicit: { clientId: ABSENT, clientSecret: ABSENT, accessToken: ABSENT },
                    emulatorOption: ABSENT,
                    env: 'default group',
                    group: { clientId: ABSENT, clientSecret: ABSENT, accessToken: ABSENT, emulator: ABSENT },
                    serverEnv: 'required missing',
                }),
            },
            {
                name: 'lookalike not generated',
                enters: ['other Server Env error'],
                build: () => ({
                    explicit: { clientId: ABSENT, clientSecret: ABSENT, accessToken: ABSENT },
                    emulatorOption: ABSENT,
                    env: 'default group',
                    group: { clientId: ABSENT, clientSecret: ABSENT, accessToken: ABSENT, emulator: ABSENT },
                    serverEnv: 'not generated message only',
                }),
            },
            {
                name: 'env function',
                enters: ['env function'],
                build: () => ({
                    explicit: { clientId: ABSENT, clientSecret: ABSENT, accessToken: 'line break' },
                    emulatorOption: true,
                    env: 'function',
                    group: { clientId: 'id', clientSecret: ABSENT, accessToken: 'token', emulator: 'true' },
                    serverEnv: 'groups',
                }),
            },
            {
                name: 'array env ignored',
                enters: [],
                build: () => ({
                    explicit: { clientId: ABSENT, clientSecret: ABSENT, accessToken: ABSENT },
                    emulatorOption: ABSENT,
                    env: 'array',
                    group: { clientId: 'id', clientSecret: 'secret', accessToken: ABSENT, emulator: true },
                    serverEnv: 'groups',
                }),
            },
        ],
    },
    reached: (history) => {
        const [[, configuration], reads] = configModel(history) as [Entry, Entry?]
        const usesEnv = history.env === 'default group' || history.env === 'named group'
        return [
            ...(Object.values(history.explicit).some((value) => value !== ABSENT) &&
            [history.group.clientId, history.group.clientSecret, history.group.accessToken].some(
                (value) => value !== ABSENT,
            )
                ? ['explicit over env']
                : []),
            ...([...Object.values(history.explicit), history.group.clientSecret, history.group.accessToken].some(
                (value) => value === 'sealed secret' || value === 'sealed blank',
            )
                ? ['sealed secret']
                : []),
            ...(usesEnv && reads?.[1] === 0 ? ['skips Server Env'] : []),
            ...(usesEnv && history.serverEnv === 'not generated' && reads?.[1] === 1 ? ['not generated'] : []),
            ...((configuration as { threw?: string }).threw !== undefined ? ['other Server Env error'] : []),
            ...(history.env === 'function' ? ['env function'] : []),
        ]
    },
    model: configModel,
    driver: runConfig,
    check: (_history, observations, expected) =>
        compareTrace(
            'vitehub/configuration',
            observations.map((observation) => ({ ...observation, value: trimmed(observation.value) })),
            expected.map(([checkpoint, value]) => [checkpoint, trimmed(value)] as const),
        ),
    calibrations: [
        {
            name: 'env over explicit',
            law: 'vitehub/configuration',
            history: { constructed: 'explicit over env' },
            corrupt: (trace) =>
                replaceAt(trace, 'configuration', (value) => ({ ...(value as object), clientId: 'access-token' })),
        },
        {
            name: 'Server Env read despite explicit credentials',
            law: 'vitehub/configuration',
            history: { constructed: 'skips Server Env' },
            corrupt: (trace) => replaceAt(trace, 'server env reads', () => 1),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// Result errors.

type Failure =
    | {
          readonly kind: 'igdb'
          readonly code: 'HTTP_ERROR' | 'TIMEOUT' | 'ABORTED' | 'NETWORK_ERROR' | 'INVALID_RESPONSE' | 'UNKNOWN_CODE'
          readonly phase: 'auth' | 'request'
          readonly status: number | typeof ABSENT
          readonly retryAfter: number | typeof ABSENT
      }
    | { readonly kind: 'result'; readonly code: 'IGDB_TIMEOUT' | 'IGDB_CONFIG_MISSING' }
    | { readonly kind: 'other'; readonly value: 'TypeError' | 'string' | 'object' }
const failure: fc.Arbitrary<Failure> = fc.oneof(
    {
        weight: 8,
        arbitrary: fc.record({
            kind: fc.constant('igdb' as const),
            code: fc.constantFrom(
                'HTTP_ERROR' as const,
                'HTTP_ERROR' as const,
                'TIMEOUT' as const,
                'ABORTED' as const,
                'NETWORK_ERROR' as const,
                'INVALID_RESPONSE' as const,
                'UNKNOWN_CODE' as const,
            ),
            phase: fc.constantFrom('auth' as const, 'request' as const),
            status: fc.constantFrom<number | typeof ABSENT>(ABSENT, 400, 401, 429, 500, 503),
            retryAfter: fc.constantFrom<number | typeof ABSENT>(ABSENT, 0, 2.5, 120),
        }),
    },
    {
        weight: 1,
        arbitrary: fc.record({
            kind: fc.constant('result' as const),
            code: fc.constantFrom('IGDB_TIMEOUT' as const, 'IGDB_CONFIG_MISSING' as const),
        }),
    },
    {
        weight: 1,
        arbitrary: fc.record({
            kind: fc.constant('other' as const),
            value: fc.constantFrom('TypeError' as const, 'string' as const, 'object' as const),
        }),
    },
)
// The README's error table: the Result error each IgdbError becomes.
const STATUS: Record<string, number> = {
    IGDB_CONFIG_MISSING: 503,
    IGDB_AUTH_FAILED: 502,
    IGDB_RATE_LIMITED: 429,
    IGDB_UPSTREAM_ERROR: 502,
    IGDB_NETWORK_ERROR: 502,
    IGDB_TIMEOUT: 504,
    IGDB_ABORTED: 499,
}
const FIX: Record<string, string> = {
    IGDB_CONFIG_MISSING:
        'Register igdbEnv() in vitehub({ env: { server: { igdb: igdbEnv() } } }) and set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (create a Confidential app at https://dev.twitch.tv/console/apps/create with Redirect URL http://localhost), or provide clientId/clientSecret to useIgdbQuery().',
    IGDB_AUTH_FAILED:
        'Verify TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (ensure Client Type is Confidential and the secret has not been rotated) and check Twitch authentication status.',
    IGDB_RATE_LIMITED: 'Cache IGDB responses with query.cache({ maxAge }) and respect error.data.retryAfter.',
    IGDB_UPSTREAM_ERROR:
        'Retry transient 5xx responses or serve stored results with query.cache({ maxAge, staleIfError }).',
    IGDB_NETWORK_ERROR: 'Check outbound network connectivity and retry.',
    IGDB_TIMEOUT: 'Increase timeout or cache frequent IGDB queries with query.cache({ maxAge }).',
    IGDB_ABORTED: 'Ensure the caller AbortSignal was not aborted before completion.',
}
type Mapped = { readonly code: string; readonly why: string; readonly data: Record<string, unknown> }
function mapped(input: Extract<Failure, { kind: 'igdb' }>): Mapped {
    const auth = input.phase === 'auth'
    const status = given(input.status) ? input.status : undefined
    const phase = { phase: input.phase }
    switch (input.code) {
        case 'TIMEOUT':
            return {
                code: 'IGDB_TIMEOUT',
                why: auth ? 'Twitch authentication request timed out.' : 'IGDB API request timed out.',
                data: phase,
            }
        case 'ABORTED':
            return {
                code: 'IGDB_ABORTED',
                why: auth ? 'Twitch authentication request was aborted.' : 'IGDB API request was aborted.',
                data: phase,
            }
        case 'NETWORK_ERROR':
            return {
                code: 'IGDB_NETWORK_ERROR',
                why: auth
                    ? 'Network error while contacting Twitch authentication.'
                    : 'Network error while contacting IGDB API.',
                data: phase,
            }
        case 'HTTP_ERROR':
            if (status === 429) {
                const retryAfter = given(input.retryAfter) ? input.retryAfter : undefined
                return {
                    code: 'IGDB_RATE_LIMITED',
                    why:
                        retryAfter === undefined
                            ? 'IGDB API rate limit exceeded.'
                            : `IGDB API rate limit exceeded; retry after ${Math.ceil(retryAfter)}s.`,
                    data: retryAfter === undefined ? { status: 429 } : { status: 429, retryAfter },
                }
            }
            if (auth)
                return {
                    code: 'IGDB_AUTH_FAILED',
                    why:
                        status === undefined
                            ? 'Twitch OAuth authentication failed.'
                            : `Twitch OAuth authentication failed with HTTP ${status}.`,
                    data: status === undefined ? {} : { status },
                }
            return {
                code: 'IGDB_UPSTREAM_ERROR',
                why:
                    status === undefined
                        ? 'IGDB API returned an upstream error response.'
                        : `IGDB API returned HTTP ${status}.`,
                data: status === undefined ? {} : { status },
            }
        default:
            // An invalid response, or any other code, is an authentication failure in the auth phase and else upstream.
            return auth
                ? { code: 'IGDB_AUTH_FAILED', why: 'Twitch OAuth authentication failed.', data: {} }
                : { code: 'IGDB_UPSTREAM_ERROR', why: 'IGDB API returned an upstream error response.', data: {} }
    }
}
const RESULT_INPUTS: Record<'IGDB_TIMEOUT' | 'IGDB_CONFIG_MISSING', Mapped> = {
    IGDB_TIMEOUT: { code: 'IGDB_TIMEOUT', why: 'IGDB API request timed out.', data: { phase: 'request' } },
    IGDB_CONFIG_MISSING: {
        code: 'IGDB_CONFIG_MISSING',
        why: 'IGDB credentials are missing from server env group "igdb".',
        data: { envKey: 'igdb' },
    },
}
const describeResult = (result: Mapped, cause: string) => ({
    name: result.code,
    code: result.code,
    status: STATUS[result.code],
    why: result.why,
    fix: FIX[result.code],
    docs: `https://github.com/liry24/igdb#vitehub/${result.code.toLowerCase()}`,
    data: result.data,
    cause,
    is: true,
    isOwnCode: true,
    json: {
        name: result.code,
        code: result.code,
        why: result.why,
        fix: FIX[result.code],
        docs: `https://github.com/liry24/igdb#vitehub/${result.code.toLowerCase()}`,
        data: result.data,
    },
    response: { status: STATUS[result.code], body: { code: result.code, why: result.why, fix: FIX[result.code] } },
})
function errorsModel(history: readonly Failure[]): readonly Entry[] {
    return history.flatMap((input, index): Entry[] => {
        if (input.kind === 'other') return [[`mapped ${index}`, { rethrown: true }]]
        if (input.kind === 'result')
            return [[`mapped ${index}`, { unchanged: true, ...describeResult(RESULT_INPUTS[input.code], 'none') }]]
        return [[`mapped ${index}`, describeResult(mapped(input), 'the IgdbError')]]
    })
}
const OTHERS = { TypeError: () => new TypeError('bug'), string: () => 'text', object: () => ({ code: 'HTTP_ERROR' }) }
async function runErrors(history: readonly Failure[], observe: (checkpoint: string, value: unknown) => void) {
    for (const [index, input] of history.entries()) {
        const thrown =
            input.kind === 'igdb'
                ? new IgdbError(input.code as 'HTTP_ERROR', input.phase, {
                      ...(given(input.status) ? { status: input.status } : {}),
                      ...(given(input.retryAfter) ? { retryAfter: input.retryAfter } : {}),
                  })
                : input.kind === 'result'
                  ? input.code === 'IGDB_TIMEOUT'
                      ? igdbErrors.IGDB_TIMEOUT({ phase: 'request' })
                      : igdbErrors.IGDB_CONFIG_MISSING({ envKey: 'igdb' })
                  : OTHERS[input.value]()
        let result: ReturnType<typeof mapIgdbError>
        try {
            result = mapIgdbError(thrown)
        } catch (error) {
            observe(`mapped ${index}`, error === thrown ? { rethrown: true } : { threw: errorClass(error) })
            continue
        }
        try {
            observe(`mapped ${index}`, await describeMapped(input, thrown, result))
        } catch (error) {
            observe(`mapped ${index}`, { threw: errorClass(error) })
        }
    }
}
// What a mapped error shows: its fields, how it is recognized, its JSON and its response.
async function describeMapped(input: Failure, thrown: unknown, result: ReturnType<typeof mapIgdbError>) {
    const response = toResponse(result)
    const handle = (igdbErrors as unknown as Record<string, { is: (value: unknown) => boolean }>)[result.code]
    return {
        ...(input.kind === 'result' ? { unchanged: result === thrown } : {}),
        name: result.name,
        code: result.code,
        status: result.status,
        why: result.why,
        fix: result.fix,
        docs: result.docs,
        data: result.data,
        cause:
            result.cause === thrown && input.kind === 'igdb'
                ? 'the IgdbError'
                : result.cause === undefined
                  ? 'none'
                  : 'other',
        is: igdbErrors.is(result),
        isOwnCode: handle?.is(result) === true,
        json: result.toJSON(),
        response: { status: response.status, body: JSON.parse(await response.text()) as unknown },
    }
}
oracleProperty<readonly Failure[], readonly Entry[]>({
    id: 'vitehub/result-errors',
    owns: ['src/vitehub/errors.ts'],
    law: {
        statement:
            "For every failure, mapIgdbError() returns a Result error whose cause is the IgdbError: TIMEOUT, ABORTED and NETWORK_ERROR become IGDB_TIMEOUT (504), IGDB_ABORTED (499) and IGDB_NETWORK_ERROR (502) with data { phase }; HTTP_ERROR 429 becomes IGDB_RATE_LIMITED (429) with data { status: 429, retryAfter? }; another HTTP_ERROR becomes IGDB_AUTH_FAILED in the auth phase and IGDB_UPSTREAM_ERROR otherwise (502, data { status? }); any other code becomes IGDB_AUTH_FAILED in the auth phase and IGDB_UPSTREAM_ERROR otherwise, with no data; a Result error is returned unchanged and anything else is rethrown. Each Result error has its code as name, its why and fix texts, docs at https://github.com/liry24/igdb#vitehub/<code>, is recognized by igdbErrors.is and its own code's is, serializes to { name, code, why, fix, docs, data }, and toResponse() answers with its status and { code, why, fix }.",
        authority:
            'README "Errors" table (codes, statuses, data); JSDoc of igdbErrors and mapIgdbError in src/vitehub/errors.ts; IgdbErrorDataMap and IgdbResultErrorJSON (which declares data) in src/vitehub/types.ts; maintainer decision E1 (JSON carries data); tests/vitehub.test.ts "maps IGDB failures to igdbErrors Results compatible with vite-hub/runtime toResponse() and outer cache wrappers", "rethrows emulator onQuery non-IgdbError errors instead of swallowing programming bugs".',
        limits: 'The why and fix texts are the current copy.',
    },
    histories: {
        arbitrary: fc.array(failure, { minLength: 1, maxLength: 6 }),
        runs: 150,
        fixedSeeds: SEEDS,
        states: ['rate limited', 'auth failure', 'upstream', 'phase errors', 'passed through', 'rethrown'],
        constructed: [
            {
                name: 'rate limited',
                enters: ['rate limited'],
                build: () => [{ kind: 'igdb', code: 'HTTP_ERROR', phase: 'request', status: 429, retryAfter: 2.5 }],
            },
            {
                name: 'auth failure',
                enters: ['auth failure'],
                build: () => [
                    { kind: 'igdb', code: 'HTTP_ERROR', phase: 'auth', status: 401, retryAfter: ABSENT },
                    { kind: 'igdb', code: 'INVALID_RESPONSE', phase: 'auth', status: ABSENT, retryAfter: ABSENT },
                ],
            },
            {
                name: 'upstream',
                enters: ['upstream'],
                build: () => [
                    { kind: 'igdb', code: 'HTTP_ERROR', phase: 'request', status: ABSENT, retryAfter: ABSENT },
                ],
            },
            {
                name: 'phase errors',
                enters: ['phase errors'],
                build: () => [
                    { kind: 'igdb', code: 'TIMEOUT', phase: 'auth', status: ABSENT, retryAfter: ABSENT },
                    { kind: 'igdb', code: 'ABORTED', phase: 'request', status: ABSENT, retryAfter: ABSENT },
                    { kind: 'igdb', code: 'NETWORK_ERROR', phase: 'auth', status: ABSENT, retryAfter: ABSENT },
                ],
            },
            {
                name: 'passed through',
                enters: ['passed through'],
                build: () => [{ kind: 'result', code: 'IGDB_CONFIG_MISSING' }],
            },
            { name: 'rethrown', enters: ['rethrown'], build: () => [{ kind: 'other', value: 'object' }] },
        ],
    },
    reached: (history) => {
        const states = new Set<string>()
        for (const input of history) {
            if (input.kind === 'result') states.add('passed through')
            else if (input.kind === 'other') states.add('rethrown')
            else {
                const { code } = mapped(input)
                if (code === 'IGDB_RATE_LIMITED') states.add('rate limited')
                if (code === 'IGDB_AUTH_FAILED') states.add('auth failure')
                if (code === 'IGDB_UPSTREAM_ERROR') states.add('upstream')
                if (['IGDB_TIMEOUT', 'IGDB_ABORTED', 'IGDB_NETWORK_ERROR'].includes(code)) states.add('phase errors')
            }
        }
        return [...states]
    },
    model: errorsModel,
    driver: runErrors,
    check: (_history, observations, expected) => compareTrace('vitehub/result-errors', observations, expected),
    calibrations: [
        {
            name: 'rate limit without its retry time',
            law: 'vitehub/result-errors',
            history: { constructed: 'rate limited' },
            corrupt: (trace) =>
                replaceAt(trace, 'mapped 0', (value) => ({ ...(value as object), data: { status: 429 } })),
        },
        {
            name: 'auth failure reported as upstream',
            law: 'vitehub/result-errors',
            history: { constructed: 'auth failure' },
            corrupt: (trace) =>
                replaceAt(trace, 'mapped 0', (value) => ({ ...(value as object), code: 'IGDB_UPSTREAM_ERROR' })),
        },
        {
            name: 'JSON without its data',
            law: 'vitehub/result-errors',
            history: { constructed: 'rate limited' },
            corrupt: (trace) =>
                replaceAt(trace, 'mapped 0', (value) => {
                    const { data: _data, ...json } = (value as { json: Record<string, unknown> }).json
                    return { ...(value as object), json }
                }),
        },
    ],
})

// The parts of a Result error that the same input must reproduce.
const viewOf = (result: ReturnType<typeof mapIgdbError>) => [
    result.code,
    result.status,
    result.why,
    result.fix,
    result.docs,
    result.data,
    result.toJSON(),
]
// The same failure always maps to equal Result errors: nothing but the input decides the outcome.
oracleProperty<readonly Failure[], readonly Entry[]>({
    id: 'vitehub/result-errors-deterministic',
    owns: ['src/vitehub/errors.ts'],
    law: {
        statement:
            'For every failure, mapping two equal IgdbErrors gives Result errors with equal code, status, why, fix, docs, data and JSON.',
        authority: 'JSDoc of mapIgdbError ("Convert IgdbError into a ResultError"): a pure conversion.',
        limits: 'Stack traces differ and are not compared.',
    },
    histories: {
        arbitrary: fc.array(failure, { minLength: 1, maxLength: 4 }),
        runs: 60,
        fixedSeeds: SEEDS,
        states: ['igdb error'],
        constructed: [
            {
                name: 'igdb error',
                enters: ['igdb error'],
                build: () => [{ kind: 'igdb', code: 'HTTP_ERROR', phase: 'request', status: 503, retryAfter: ABSENT }],
            },
        ],
    },
    reached: (history) => (history.some((input) => input.kind === 'igdb') ? ['igdb error'] : []),
    model: (history) =>
        history.flatMap((input, index): Entry[] => (input.kind === 'igdb' ? [[`same ${index}`, true]] : [])),
    driver: async (history, observe) => {
        for (const [index, input] of history.entries()) {
            if (input.kind !== 'igdb') continue
            const make = () =>
                mapIgdbError(
                    new IgdbError(input.code as 'HTTP_ERROR', input.phase, {
                        ...(given(input.status) ? { status: input.status } : {}),
                        ...(given(input.retryAfter) ? { retryAfter: input.retryAfter } : {}),
                    }),
                )
            try {
                observe(`same ${index}`, JSON.stringify(viewOf(make())) === JSON.stringify(viewOf(make())))
            } catch (error) {
                observe(`same ${index}`, { threw: errorClass(error) })
            }
        }
    },
    check: (_history, observations, expected) =>
        observations.length === expected.length && observations.every((observation) => observation.value === true)
            ? pass
            : violation('same', 'two equal failures mapped differently', 'vitehub/result-errors-deterministic'),
    calibrations: [
        {
            name: 'mapping depends on the call',
            law: 'vitehub/result-errors-deterministic',
            history: { constructed: 'igdb error' },
            corrupt: (trace) => replaceAt(trace, 'same 0', () => false),
        },
    ],
})
