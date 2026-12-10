/*
This oracle owns `@liry24/igdb/testing`: `setIgdbEmulator()` installs an emulator that every `@liry24/igdb/vitehub`
query and multiquery answers from, ahead of live credentials, until `resetIgdbEmulator()`. It owns `src/testing.ts` and `src/testing-registry.ts`.

```ts
const games = useIgdbQuery('games', { clientId, accessToken, emulator: false }) // made at module scope, before any test
setIgdbEmulator({ mode: 'replace', data: { games: [{ id: 1, name: 'Injected' }] } })
useIgdbMode({ clientId, accessToken, emulator: false }) // 'emulator'; games answers from it, query.cache() bypassed
resetIgdbEmulator() // games answers live again
```

The law: for every sequence of installs and resets, made through either of two copies of the package (as a bundle
and a test may load it twice), and queries and multiqueries of either copy made before the first install with live
credentials, each answers from the emulator installed last, with useIgdbMode() 'emulator' and without the cache, until
a reset, and live again after it; `setIgdbEmulator()` installs and returns the very emulator it is given, a new
emulator from the options it is given, or one over the built-in fixtures when given nothing, and throws a TypeError for
a value that is no object, leaving the installed emulator in place (JSDoc of setIgdbEmulator and resetIgdbEmulator;
tests/testing.test.ts).

How the oracle knows. The model keeps the emulator installed last, by the rows it answers with. A fetch stand-in
answers live with its own marker row, and a stand-in for `vite-hub/cache` counts the runners defined.

Limits. A value that is not an emulator, written into the shared global slot by something else, counts as no emulator:
the current design, which no document decides.
*/
import { oracleProperty, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import * as emulatorCopy from '../../src/emulator.ts'
import * as testingCopy from '../../src/testing.ts'
import * as vitehubCopy from '../../src/vitehub.ts'
import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

const doubles = vi.hoisted(() => ({ definitions: 0 }))
// A cache that runs every call: what this law needs to see is whether a runner is defined at all.
vi.mock('vite-hub/cache', () => ({
    defineCachedFunction(fn: (...args: unknown[]) => Promise<unknown>) {
        doubles.definitions += 1
        return (...args: unknown[]) => fn(...args)
    },
}))

type Package = {
    readonly emulator: typeof emulatorCopy
    readonly testing: typeof testingCopy
    readonly vitehub: typeof vitehubCopy
}
const FIRST: Package = { emulator: emulatorCopy, testing: testingCopy, vitehub: vitehubCopy }
// A second copy of the package, as a bundle and a test that load it separately each hold one.
let second: Promise<Package> | undefined
function secondCopy(): Promise<Package> {
    second ??= (async () => {
        vi.resetModules()
        return {
            emulator: await import('../../src/emulator.ts'),
            testing: await import('../../src/testing.ts'),
            vitehub: await import('../../src/vitehub.ts'),
        }
    })()
    return second
}
const SLOT = Symbol.for('@liry24/igdb/testing-emulator')
const TRANSPORT = Symbol.for('@liry24/igdb/emulator-transport')
// An emulator, by the executor every emulator carries under the shared transport symbol.
const isEmulator = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && typeof Reflect.get(value, TRANSPORT) === 'function'

type Copy = 0 | 1
type Installed = 'instance A' | 'instance B' | 'options' | 'nothing'
type Invalid = 'string' | 'null' | 'array' | 'function'
// A value something else wrote into the shared slot, none of them an emulator.
type Foreign = 'object' | 'string' | 'null' | 'number' | 'array'
type TestingStep =
    | { readonly op: 'set'; readonly copy: Copy; readonly value: Installed | Invalid }
    | { readonly op: 'reset'; readonly copy: Copy }
    | { readonly op: 'foreign value'; readonly value: Foreign }
    | { readonly op: 'query'; readonly copy: Copy; readonly cached: boolean; readonly kind: 'query' | 'multiquery' }
const copy = fc.constantFrom<Copy>(0, 1)
const testingStep: fc.Arbitrary<TestingStep> = fc.oneof(
    {
        weight: 3,
        arbitrary: fc.record({
            op: fc.constant('set' as const),
            copy,
            value: fc.oneof(
                {
                    weight: 3,
                    arbitrary: fc.constantFrom<Installed>('instance A', 'instance B', 'options', 'nothing'),
                },
                { weight: 1, arbitrary: fc.constantFrom<Invalid>('string', 'null', 'array', 'function') },
            ),
        }),
    },
    { weight: 2, arbitrary: fc.record({ op: fc.constant('reset' as const), copy }) },
    {
        weight: 1,
        arbitrary: fc.record({
            op: fc.constant('foreign value' as const),
            value: fc.constantFrom<Foreign>('object', 'string', 'null', 'number', 'array'),
        }),
    },
    {
        weight: 4,
        arbitrary: fc.record({
            op: fc.constant('query' as const),
            copy,
            cached: fc.boolean(),
            kind: fc.constantFrom('query' as const, 'multiquery' as const),
        }),
    },
)

// The rows each source answers `fields id; limit 1;` with.
const ROW_OF: Readonly<Record<Installed, unknown>> = {
    'instance A': 1,
    'instance B': 2,
    options: 3,
    nothing: emulatorCopy.defaultEmulatorDataset.games?.[0]?.id,
}
const LIVE_ROW = 99
const FOREIGN: Readonly<Record<Foreign, unknown>> = {
    object: { notAnEmulator: true },
    string: 'emulator',
    null: null,
    number: 7,
    array: [],
}
const INVALID: Readonly<Record<Invalid, unknown>> = {
    string: 'fixtures',
    null: null,
    array: [],
    function: () => undefined,
}

function testingModel(steps: readonly TestingStep[]): readonly Entry[] {
    let installed: Installed | undefined
    const trace = steps.flatMap((step, index): Entry[] => {
        switch (step.op) {
            case 'set':
                if (step.value in INVALID) return [[`step ${index}`, { threw: 'TypeError' }]]
                installed = step.value as Installed
                return [
                    [
                        `step ${index}`,
                        {
                            returned:
                                installed === 'instance A' || installed === 'instance B' ? installed : 'a new emulator',
                        },
                    ],
                ]
            case 'reset':
            case 'foreign value':
                installed = undefined
                return [[`step ${index}`, 'done']]
            default:
                return [
                    [
                        `step ${index}`,
                        installed === undefined
                            ? { mode: 'live', rows: [LIVE_ROW], requests: 1, cacheRunners: step.cached ? 1 : 0 }
                            : { mode: 'emulator', rows: [ROW_OF[installed]], requests: 0, cacheRunners: 0 },
                    ],
                ]
        }
    })
    return [['clients', ['made', 'made']], ...trace]
}

let cacheNumber = 0
async function runTesting(steps: readonly TestingStep[], observe: (checkpoint: string, value: unknown) => void) {
    const packages = [FIRST, await secondCopy()] as const
    let requests = 0
    // IGDB answers live with its marker row, to a multiquery as the result of its one query.
    const fetch = async (input: string | URL | Request): Promise<Response> => {
        const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input
        requests += 1
        const rows = [{ id: LIVE_ROW }]
        return Response.json(url.endsWith('/multiquery') ? [{ name: 'page', result: rows }] : rows)
    }
    // Queries made before any install, as module-scope application code makes them.
    const options = { clientId: 'cid', accessToken: 'tok', emulator: false, env: {}, fetch } as const
    const made = packages.map((pkg) => {
        try {
            return {
                query: pkg.vitehub.useIgdbQuery('games', options).fields('id').limit(1),
                multiquery: pkg.vitehub.useIgdbMultiquery((q) => ({ page: q('games').fields('id').limit(1) }), options),
                mode: () => pkg.vitehub.useIgdbMode(options),
            }
        } catch (error) {
            return { threw: errorClass(error) }
        }
    })
    observe(
        'clients',
        made.map((client) => ('threw' in client ? client : 'made')),
    )
    const clients = made.flatMap((client) => ('threw' in client ? [] : [client]))
    // A client that could not be made has been seen; the steps need both.
    if (clients.length < packages.length) return
    // Emulators made by the first copy: an emulator from either copy is one emulator to the other.
    const instances = {
        'instance A': FIRST.emulator.createIgdbEmulator({ mode: 'replace', data: { games: [{ id: 1 }] } }),
        'instance B': packages[1].emulator.createIgdbEmulator({ mode: 'replace', data: { games: [{ id: 2 }] } }),
    }
    try {
        for (const [index, step] of steps.entries()) {
            if (step.op === 'set') {
                const value =
                    step.value === 'instance A' || step.value === 'instance B'
                        ? instances[step.value]
                        : step.value === 'options'
                          ? { mode: 'replace', data: { games: [{ id: 3 }] } }
                          : step.value === 'nothing'
                            ? undefined
                            : INVALID[step.value]
                try {
                    const returned = packages[step.copy].testing.setIgdbEmulator(value as never)
                    observe(`step ${index}`, {
                        returned:
                            returned === instances['instance A']
                                ? 'instance A'
                                : returned === instances['instance B']
                                  ? 'instance B'
                                  : isEmulator(returned)
                                    ? 'a new emulator'
                                    : { notAnEmulator: typeof returned },
                    })
                } catch (error) {
                    observe(`step ${index}`, { threw: errorClass(error) })
                }
            } else if (step.op === 'reset') {
                packages[step.copy].testing.resetIgdbEmulator()
                observe(`step ${index}`, 'done')
            } else if (step.op === 'foreign value') {
                Reflect.set(globalThis, SLOT, FOREIGN[step.value])
                observe(`step ${index}`, 'done')
            } else {
                const client = clients[step.copy]!
                const before = { requests, definitions: doubles.definitions }
                cacheNumber += 1
                try {
                    const cache = { maxAge: 60, name: `testing-${cacheNumber}` }
                    const mode = client.mode()
                    const [error, rows] =
                        step.kind === 'query'
                            ? await (step.cached ? client.query.cache(cache) : client.query)
                            : await (step.cached ? client.multiquery.cache(cache) : client.multiquery).then(
                                  ([failure, data]) => [failure, data?.page] as const,
                              )
                    observe(`step ${index}`, {
                        mode,
                        ...(error === undefined
                            ? { rows: (rows as readonly { id: number }[]).map((row) => row.id) }
                            : { error: error.code }),
                        requests: requests - before.requests,
                        cacheRunners: doubles.definitions - before.definitions,
                    })
                } catch (error) {
                    observe(`step ${index}`, { threw: errorClass(error) })
                }
            }
        }
    } finally {
        Reflect.deleteProperty(globalThis, SLOT)
    }
}

const TESTING_STATES = [
    'installed then reset',
    'replaced',
    'other copy',
    'invalid value kept the installed one',
    'foreign value',
    'cache bypassed',
    'multiquery from the emulator',
] as const

oracleProperty<readonly TestingStep[], readonly Entry[]>({
    id: 'testing/installed-emulator',
    owns: ['src/testing.ts', 'src/testing-registry.ts'],
    law: {
        statement:
            "For every sequence of setIgdbEmulator() and resetIgdbEmulator() calls, through either of two copies of the package, and useIgdbQuery() queries and useIgdbMultiquery() multiqueries of either copy made beforehand with live credentials (which are made without error), each answers from the emulator installed last, with useIgdbMode() 'emulator' and no cache runner, until resetIgdbEmulator(), and live after it; setIgdbEmulator() installs and returns the very emulator it is given, a new one made from the options it is given, or one over the built-in fixtures when given nothing, and throws a TypeError for a value that is no object, leaving the installed emulator in place.",
        authority:
            'JSDoc of setIgdbEmulator ("answer from an emulator until resetIgdbEmulator()", "takes precedence over live credentials", "query.cache() is bypassed", "Returns the installed emulator") and resetIgdbEmulator; JSDoc of resolveExecution in src/vitehub/client.ts ("An emulator installed by @liry24/igdb/testing overrides everything else", shared by useIgdbMode() and execution); tests/testing.test.ts.',
        limits: 'A value that is not an emulator in the shared global slot counts as no emulator: the current design.',
    },
    histories: {
        arbitrary: fc.array(testingStep, { minLength: 1, maxLength: 8 }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: TESTING_STATES,
        constructed: [
            {
                name: 'installed then reset',
                enters: ['installed then reset', 'cache bypassed', 'multiquery from the emulator'],
                build: () => [
                    { op: 'set', copy: 0, value: 'options' },
                    { op: 'query', copy: 0, cached: true, kind: 'multiquery' },
                    { op: 'reset', copy: 0 },
                    { op: 'query', copy: 0, cached: true, kind: 'multiquery' },
                ],
            },
            {
                name: 'replaced',
                enters: ['replaced', 'other copy'],
                build: () => [
                    { op: 'set', copy: 1, value: 'instance A' },
                    { op: 'set', copy: 0, value: 'nothing' },
                    { op: 'query', copy: 1, cached: false, kind: 'query' },
                    { op: 'reset', copy: 1 },
                    { op: 'query', copy: 0, cached: false, kind: 'query' },
                ],
            },
            {
                name: 'invalid value kept the installed one',
                enters: ['invalid value kept the installed one'],
                build: () => [
                    { op: 'set', copy: 0, value: 'instance B' },
                    { op: 'set', copy: 0, value: 'null' },
                    { op: 'query', copy: 0, cached: false, kind: 'query' },
                ],
            },
            {
                name: 'foreign value',
                enters: ['foreign value'],
                build: () => [
                    { op: 'foreign value', value: 'string' },
                    { op: 'query', copy: 1, cached: false, kind: 'query' },
                    { op: 'foreign value', value: 'null' },
                    { op: 'query', copy: 0, cached: true, kind: 'query' },
                    { op: 'foreign value', value: 'array' },
                    { op: 'query', copy: 1, cached: false, kind: 'query' },
                ],
            },
        ],
    },
    reached: (steps) => {
        const states = new Set<string>()
        let installed = false
        let installedBy: Copy | undefined
        for (const step of steps) {
            if (step.op === 'set' && !(step.value in INVALID)) {
                if (installed) states.add('replaced')
                installed = true
                installedBy = step.copy
            } else if (step.op === 'set' && installed) states.add('invalid value kept the installed one')
            else if (step.op === 'reset') {
                if (installed) states.add('installed then reset')
                if (installed && installedBy !== step.copy) states.add('other copy')
                installed = false
            } else if (step.op === 'foreign value') {
                states.add('foreign value')
                installed = false
            } else if (step.op === 'query') {
                if (installed && installedBy !== step.copy) states.add('other copy')
                if (installed && step.cached) states.add('cache bypassed')
                if (installed && step.kind === 'multiquery') states.add('multiquery from the emulator')
            }
        }
        return [...states]
    },
    model: testingModel,
    driver: runTesting,
    check: (_steps, observations: ReadonlyArray<Observation>, expected) =>
        compareTrace('testing/installed-emulator', observations, expected),
    calibrations: [
        {
            name: 'the emulator kept after a reset',
            law: 'testing/installed-emulator',
            history: { constructed: 'installed then reset' },
            corrupt: (trace) =>
                replaceAt(trace, 'step 3', () => ({ mode: 'emulator', rows: [3], requests: 0, cacheRunners: 0 })),
        },
        {
            name: 'an invalid value uninstalled the emulator',
            law: 'testing/installed-emulator',
            history: { constructed: 'invalid value kept the installed one' },
            corrupt: (trace) =>
                replaceAt(trace, 'step 2', () => ({ mode: 'live', rows: [LIVE_ROW], requests: 1, cacheRunners: 0 })),
        },
    ],
})
