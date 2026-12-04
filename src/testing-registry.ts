import type { IgdbEmulator } from './emulator-bridge.js'

const TESTING_EMULATOR_KEY: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/testing-emulator')
const EMULATOR_TRANSPORT: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/emulator-transport')

/** @internal Type guard for `IgdbEmulator` instances created by `createIgdbEmulator()`. */
export function isIgdbEmulator(value: unknown): value is IgdbEmulator {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        typeof Reflect.get(value, EMULATOR_TRANSPORT) === 'function'
    )
}

/** @internal Read the emulator installed by `setIgdbEmulator()`, if any. */
export function getTestingEmulator(): IgdbEmulator | undefined {
    const value: unknown = Reflect.get(globalThis, TESTING_EMULATOR_KEY)
    return isIgdbEmulator(value) ? value : undefined
}

/** @internal Install an emulator into the global testing registry slot. */
export function setTestingEmulator(emulator: IgdbEmulator): void {
    Reflect.set(globalThis, TESTING_EMULATOR_KEY, emulator)
}

/** @internal Clear the emulator installed in the global testing registry slot. */
export function clearTestingEmulator(): void {
    Reflect.deleteProperty(globalThis, TESTING_EMULATOR_KEY)
}
