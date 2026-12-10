import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        environment: 'node',
        include: ['tests/**/*.test.ts'],
        // Oracle files run through vitest.oracle.config.ts (`upm run test:oracles`).
        exclude: ['tests/**/*.test-d.ts', 'tests/oracles/**'],
        typecheck: { enabled: false },
    },
})
