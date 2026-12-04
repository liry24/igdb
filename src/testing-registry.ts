/**
 * @internal Global slot for the emulator installed by `setIgdbEmulator()` and read by `useIgdb()`.
 * `Symbol.for` keeps it shared across the separate `testing` and `vitehub` bundles and duplicate package copies.
 */
export const TESTING_EMULATOR_KEY: symbol = /* @__PURE__ */ Symbol.for('@liry24/igdb/testing-emulator')
