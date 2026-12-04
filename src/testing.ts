import { createIgdbEmulator, type IgdbEmulator, type IgdbEmulatorOptions } from './emulator.js'
import { clearTestingEmulator, isIgdbEmulator, setTestingEmulator } from './testing-registry.js'

/**
 * Make every `useIgdb()` client from `@liry24/igdb/vitehub` answer from an emulator until `resetIgdbEmulator()`.
 * The installed emulator takes precedence over live credentials, server env, and the `emulator` option, so code
 * under test needs no module mocking. `mode()` reports `'emulator'` and `query.cache()` is bypassed.
 *
 * Pass an `IgdbEmulator` from `createIgdbEmulator()` or `IgdbEmulatorOptions` (default: built-in fixtures).
 * Returns the installed emulator. Intended for tests only.
 */
export function setIgdbEmulator(emulator: IgdbEmulator | IgdbEmulatorOptions = {}): IgdbEmulator {
    if (typeof emulator !== 'object' || emulator === null || Array.isArray(emulator)) {
        throw new TypeError('setIgdbEmulator() expects an IgdbEmulator or IgdbEmulatorOptions.')
    }
    const instance = isIgdbEmulator(emulator) ? emulator : createIgdbEmulator(emulator)
    setTestingEmulator(instance)
    return instance
}

/** Remove the emulator installed by `setIgdbEmulator()`, restoring normal `useIgdb()` resolution. */
export function resetIgdbEmulator(): void {
    clearTestingEmulator()
}
