import { createIgdbEmulator, type IgdbEmulator, type IgdbEmulatorOptions } from './emulator.js'
import { clearTestingEmulator, isIgdbEmulator, setTestingEmulator } from './testing-registry.js'

/**
 * Make every `useIgdbQuery()` and `useIgdbMultiquery()` query from `@liry24/igdb/vitehub` answer from an emulator until
 * `resetIgdbEmulator()`. The installed emulator takes precedence over live credentials, server env, and the `emulator`
 * option, so code under test needs no module mocking. `useIgdbMode()` reports `'emulator'` and `query.cache()` is bypassed.
 *
 * Pass an `IgdbEmulator` from `createIgdbEmulator()` or `IgdbEmulatorOptions` (default: built-in fixtures).
 * Returns the installed emulator. Intended for tests only.
 */
export function setIgdbEmulator(emulator: IgdbEmulator | IgdbEmulatorOptions = {}): IgdbEmulator {
    const instance = isIgdbEmulator(emulator) ? emulator : createIgdbEmulator(emulator)
    setTestingEmulator(instance)
    return instance
}

/** Remove the emulator installed by `setIgdbEmulator()`, restoring normal `@liry24/igdb/vitehub` resolution. */
export function resetIgdbEmulator(): void {
    clearTestingEmulator()
}
