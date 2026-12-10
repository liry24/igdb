import { defineConfig } from 'vitest/config'

// Oracle files run only through this config (`upm run test:oracles`, `upm run oracles:gaps`), apart from `upm run test`.
export default defineConfig({
    test: {
        environment: 'node',
        include: ['tests/oracles/**/*.oracle.test.ts'],
        typecheck: { enabled: false },
    },
})
