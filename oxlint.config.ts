import { defineConfig } from 'oxlint'

export default defineConfig({
    categories: {
        correctness: 'error',
        perf: 'warn',
        suspicious: 'error',
    },
    env: { es2022: true, worker: true },
    ignorePatterns: [
        '**/coverage/**',
        '**/dist/**',
        '**/node_modules/**',
        '.upm-store/**',
        '.package-check/**',
        // This fixture imports built declarations and is checked by typecheck:package after build.
        'scripts/consumer-types.ts',
    ],
    options: {
        typeAware: true,
        typeCheck: true,
    },
    plugins: ['import', 'typescript', 'unicorn', 'vitest'],
    rules: {
        'import/no-cycle': 'error',
        'no-console': 'warn',
        'typescript/no-floating-promises': 'error',
    },
    overrides: [
        {
            files: ['*.config.ts', 'scripts/**/*.ts', 'tests/**/*.ts'],
            env: { node: true },
        },
        {
            files: ['scripts/**/*.ts'],
            rules: { 'no-console': 'off' },
        },
        {
            files: ['src/transport.ts', 'scripts/generate-schema.ts'],
            // Authentication retries and schema-file processing are deliberately ordered.
            rules: { 'no-await-in-loop': 'off' },
        },
        {
            files: ['tests/**/*.ts'],
            rules: {
                'typescript/no-explicit-any': 'off',
                'typescript/no-unsafe-type-assertion': 'off',
                'vitest/valid-expect': ['error', { maxArgs: 2 }],
                'no-await-in-loop': 'off',
            },
        },
        {
            // Stand-in for @tanstack/eslint-plugin-oracles (ESLint is not used here): in an oracle file only
            // oracleProperty() registers tests, and no raw fast-check campaign or precondition may bypass it.
            files: ['tests/oracles/**/*.ts'],
            rules: {
                'vitest/no-disabled-tests': 'error',
                'vitest/no-focused-tests': 'error',
                'no-restricted-imports': [
                    'error',
                    {
                        paths: [
                            {
                                name: 'vitest',
                                importNames: ['bench', 'describe', 'it', 'suite', 'test'],
                                message: 'Oracle files register tests only through oracleProperty().',
                            },
                            {
                                name: '@fast-check/vitest',
                                message: 'Oracle files register tests only through oracleProperty().',
                            },
                        ],
                    },
                ],
                'no-restricted-properties': [
                    'error',
                    {
                        object: 'fc',
                        property: 'assert',
                        message: 'Oracle files run campaigns only through oracleProperty().',
                    },
                    {
                        object: 'fc',
                        property: 'check',
                        message: 'Oracle files run campaigns only through oracleProperty().',
                    },
                    {
                        object: 'fc',
                        property: 'pre',
                        message: 'Put legality in the history grammar or resolve(), not fc.pre().',
                    },
                ],
            },
        },
    ],
})
