import { createIgdbEmulator, type IgdbEmulatorOptions } from './emulator.js'
import type { IgdbEmulator } from './index.js'
import { TESTING_EMULATOR_KEY } from './testing-registry.js'

const EMULATOR_TRANSPORT: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/emulator-transport')

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIgdbEmulator(value: unknown): value is IgdbEmulator {
    return isRecord(value) && typeof Reflect.get(value, EMULATOR_TRANSPORT) === 'function'
}

/**
 * Make every `useIgdb()` client from `@liry24/igdb/vitehub` answer from an emulator until `resetIgdbEmulator()`.
 * The installed emulator takes precedence over live credentials, server env, and the `emulator` option, so code
 * under test needs no module mocking. `mode()` reports `'emulator'` and `query.cache()` is bypassed.
 *
 * Pass an `IgdbEmulator` from `createIgdbEmulator()` or `IgdbEmulatorOptions` (default: built-in fixtures).
 * Returns the installed emulator. Intended for tests only.
 */
export function setIgdbEmulator(emulator: IgdbEmulator | IgdbEmulatorOptions = {}): IgdbEmulator {
    if (!isRecord(emulator)) {
        throw new TypeError('setIgdbEmulator() expects an IgdbEmulator or IgdbEmulatorOptions.')
    }
    const instance = isIgdbEmulator(emulator) ? emulator : createIgdbEmulator(emulator)
    Reflect.set(globalThis, TESTING_EMULATOR_KEY, instance)
    return instance
}

/** Remove the emulator installed by `setIgdbEmulator()`, restoring normal `useIgdb()` resolution. */
export function resetIgdbEmulator(): void {
    Reflect.deleteProperty(globalThis, TESTING_EMULATOR_KEY)
}
