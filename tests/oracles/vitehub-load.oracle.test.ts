/*
This oracle owns loading `@liry24/igdb/vitehub`: the module builds its error catalog and its query preview client when
it loads, before any credential, Server Env or Nitro server exists. It owns the load-time code of
`src/vitehub/errors.ts` and `src/vitehub/client.ts`.

```ts
import { igdbErrors, useIgdbMode, useIgdbQuery } from '@liry24/igdb/vitehub' // loads anywhere, with no configuration
igdbErrors.IGDB_TIMEOUT({ phase: 'request' }) // one constructor per documented code
useIgdbQuery('games', { emulator: false, env: {} }).fields('name').limit(1).build() // 'fields name; limit 1;'
useIgdbMode({ emulator: false, env: {} }) // 'unconfigured'
```

The law: for every fresh load of the entry, the module loads, exports exactly useIgdbQuery, useIgdbMultiquery,
useIgdbMode, ViteHubIgdbQuery, ViteHubIgdbMultiQuery, igdbEnv, igdbErrors and createKvTokenCache, igdbErrors has a
constructor for every code of the README's error table, a query and a multiquery build their text with no credential,
and the mode with no credential is 'unconfigured' (package.json "./vitehub" export; README's subpath table and
"Errors"; JSDoc of ViteHubIgdbQuery.build, ViteHubIgdbMultiQuery.build and useIgdbMode).

How the oracle knows. This file imports the entry only inside the driver, after `vi.resetModules()`, so a load that
throws is an observation of the law instead of a file that cannot start.

Limits. None beyond the law: the error texts belong to `vitehub/result-errors`.
*/
import { oracleProperty } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

import { compareTrace, errorClass, replaceAt, SEEDS, type Entry } from './support.ts'

const EXPORTS = [
    'ViteHubIgdbMultiQuery',
    'ViteHubIgdbQuery',
    'createKvTokenCache',
    'igdbEnv',
    'igdbErrors',
    'useIgdbMode',
    'useIgdbMultiquery',
    'useIgdbQuery',
]
const NO_CREDENTIAL = { emulator: false, env: {} } as const
// The README's error table.
const CODES = [
    'IGDB_CONFIG_MISSING',
    'IGDB_AUTH_FAILED',
    'IGDB_RATE_LIMITED',
    'IGDB_UPSTREAM_ERROR',
    'IGDB_NETWORK_ERROR',
    'IGDB_TIMEOUT',
    'IGDB_ABORTED',
]

oracleProperty<'fresh load', readonly Entry[]>({
    id: 'vitehub/module-load',
    owns: ['src/vitehub/errors.ts', 'src/vitehub/client.ts'],
    law: {
        statement:
            "For every fresh load of @liry24/igdb/vitehub, with no credential, Server Env or Nitro server, the module loads, exports exactly useIgdbQuery, useIgdbMultiquery, useIgdbMode, ViteHubIgdbQuery, ViteHubIgdbMultiQuery, igdbEnv, igdbErrors and createKvTokenCache, igdbErrors has a constructor for every code of the error table, a query and a multiquery build their text without a credential, useIgdbMode() answers 'unconfigured' (including against the real unmocked useServerEnv() diagnostic), and executing without credentials returns IGDB_CONFIG_MISSING.",
        authority:
            'package.json exports "./vitehub"; README subpath table ("igdbEnv, useIgdbQuery, useIgdbMultiquery, useIgdbMode, KV") and "Errors" table; JSDoc of ViteHubIgdbQuery.build ("Serialize the APICalypse request body synchronously without I/O"), ViteHubIgdbMultiQuery.build and useIgdbMode ("unconfigured: queries return IGDB_CONFIG_MISSING"); tests/vitehub.test.ts "treats the real ENV_NOT_GENERATED diagnostic as an unconfigured Server Env".',
        limits: 'The error texts and data belong to vitehub/result-errors.',
    },
    histories: {
        arbitrary: fc.constant('fresh load' as const),
        runs: 1,
        fixedSeeds: SEEDS,
        states: ['fresh load'],
        constructed: [{ name: 'fresh load', enters: ['fresh load'], build: () => 'fresh load' as const }],
    },
    reached: () => ['fresh load'],
    model: () => [
        [
            'load',
            {
                exports: EXPORTS,
                codes: CODES,
                build: 'fields name; limit 1;',
                multiquery: 'query games "page" { fields name; limit 1; };',
                mode: 'unconfigured',
                realEnvMode: 'unconfigured',
                realEnvQueryCode: 'IGDB_CONFIG_MISSING',
            },
        ],
    ],
    driver: async (_history, observe) => {
        vi.resetModules()
        try {
            const entry = await import('../../src/vitehub.ts')
            // The law speaks of the set of exports; Vitest's module object lists them in definition order.
            const exports = Object.keys(entry)
            exports.sort()
            const [realEnvError] = await entry.useIgdbQuery('games').fields('name').limit(1)
            observe('load', {
                exports,
                codes: CODES.filter((code) => typeof Reflect.get(entry.igdbErrors, code) === 'function'),
                build: entry.useIgdbQuery('games', NO_CREDENTIAL).fields('name').limit(1).build(),
                multiquery: entry
                    .useIgdbMultiquery((q) => ({ page: q('games').fields('name').limit(1) }), NO_CREDENTIAL)
                    .build(),
                mode: entry.useIgdbMode(NO_CREDENTIAL),
                realEnvMode: entry.useIgdbMode(),
                realEnvQueryCode: realEnvError?.code,
            })
        } catch (error) {
            observe('load', { threw: errorClass(error) })
        }
    },
    check: (_history, observations, expected) => compareTrace('vitehub/module-load', observations, expected),
    calibrations: [
        {
            name: 'a code without a constructor',
            law: 'vitehub/module-load',
            history: { constructed: 'fresh load' },
            corrupt: (trace) => replaceAt(trace, 'load', (value) => ({ ...(value as object), codes: CODES.slice(1) })),
        },
    ],
})
