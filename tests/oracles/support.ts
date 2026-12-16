// Test-free mechanics shared by the oracle files. Nothing here states a law or computes an expected answer: it
// records outcomes as data, manages controlled clocks/timers, and compares traces against model expectations.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { differs, pass, useOracleClock, type Observation, type Verdict } from '@tanstack/oracles'
import * as fc from 'fast-check'
import { vi } from 'vitest'

/** One recorded checkpoint, as the model predicts it. */
export type Entry = readonly [checkpoint: string, value: unknown]

/** Callback provided by `@tanstack/oracles` to record observations inside a driver. */
export type Observe = (checkpoint: string, value: unknown) => void

/** What a call did: the value it returned, or the class name of what it threw. */
export type Outcome = { readonly returned: unknown } | { readonly threw: string }

/** Option choice wrapper when `undefined` differs from omitting a key. */
export type Choice<T> = { readonly given: true; readonly value: T } | { readonly given: false }

export type LooseFields = { readonly [key: string]: unknown }
export type Timer = ReturnType<typeof setTimeout>

export const SEEDS: readonly number[] = [20261208, 7]

/** Build an option `Choice` that marks whether a property should be present. */
export const choice = <T>(given: boolean, value?: T): Choice<T> =>
    given ? { given: true, value: value as T } : { given: false }

/** True when `value` is a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Recursively clone only own enumerable data properties so prototypes never affect deep equality. */
export function ownCopy(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(ownCopy)
    if (typeof value !== 'object' || value === null) return value
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, ownCopy(entry)]))
}

export const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Pick an element by index modulo length (safe on non-empty constant tables). */
export const pick = <T>(items: readonly T[], index: number): T => items[index % items.length]!

/** Extract a request URL string from `string | URL | Request`. */
export const urlOf = (input: unknown): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url

/** Compute lowercase SHA-256 hex digest of UTF-8 text. */
export const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Synchronous WebCrypto `subtle.digest` stand-in returning an `ArrayBuffer`. */
export const sha256Digest = async (algorithm: unknown, data: Uint8Array): Promise<ArrayBuffer> => {
    const name = typeof algorithm === 'string' ? algorithm : isRecord(algorithm) ? algorithm.name : undefined
    if (typeof name !== 'string' || name.toUpperCase() !== 'SHA-256') {
        throw new DOMException('Unrecognized algorithm name', 'NotSupportedError')
    }
    const digest = createHash('sha256').update(data).digest()
    return digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength)
}

/** Traverse a dotted string path or segment array along a loose object tree. */
export function fieldAt(root: unknown, path: string | readonly string[]): unknown {
    const segments = typeof path === 'string' ? path.split('.') : path
    let current = root
    for (const segment of segments) {
        current = (current as LooseFields)[segment]
    }
    return current
}

let cachedSchemaEndpoints: ReadonlySet<string> | undefined

/** Read the declared endpoint keys from `src/schema.ts` `EndpointMap`. */
export function readSchemaEndpointMap(): ReadonlySet<string> {
    if (cachedSchemaEndpoints) return cachedSchemaEndpoints
    const source = readFileSync(new URL('../../src/schema.ts', import.meta.url), 'utf8')
    const block = /export interface EndpointMap \{\r?\n([\s\S]*?)\r?\n\}/u.exec(source)?.[1] ?? ''
    cachedSchemaEndpoints = new Set([...block.matchAll(/^\s+(\w+):/gmu)].map((match) => match[1]!))
    return cachedSchemaEndpoints
}

/** Collapse a set of permitted answers into `{ oneOf }` when more than one distinct answer is allowed (B6). */
export function oneOfChoices(answers: readonly unknown[]): unknown {
    const unique = [...new Map(answers.map((answer) => [JSON.stringify(answer), answer])).values()]
    return unique.length === 1 ? unique[0] : { oneOf: unique }
}

/** Resolve any `{ oneOf: [...] }` expected entry to the observed value when it is one of the allowed choices. */
export function settleChoices(observations: ReadonlyArray<Observation>, expected: readonly Entry[]): readonly Entry[] {
    return expected.map(([checkpoint, value]): Entry => {
        const observed = observations.find((entry) => entry.checkpoint === checkpoint)?.value
        const choices = isRecord(value) && 'oneOf' in value ? (value.oneOf as unknown[]) : undefined
        return choices !== undefined && choices.some((item) => sameJson(item, observed))
            ? [checkpoint, observed]
            : [checkpoint, value]
    })
}

/** The class name of a thrown value, read from its constructor so a renamed `name` property cannot hide it. */
export function errorClass(error: unknown): string {
    if (error instanceof Error) return error.constructor.name
    return typeof error
}

/** Run `run` and describe its outcome as data. */
export function outcome(run: () => unknown): Outcome {
    try {
        return { returned: run() }
    } catch (error) {
        return { threw: errorClass(error) }
    }
}

/** Run an async `run` and describe its outcome as data. */
export async function settled(run: () => Promise<unknown>): Promise<Outcome> {
    try {
        return { returned: await run() }
    } catch (error) {
        return { threw: errorClass(error) }
    }
}

/**
 * Compare the whole trace with the expected entries in order: the same checkpoints, the same count, and deep-equal
 * values. A missing, extra, or reordered observation is a violation at the first checkpoint where they part.
 */
export function compareTrace(
    law: string,
    observations: ReadonlyArray<Observation>,
    expected: readonly Entry[],
): Verdict {
    const length = Math.max(observations.length, expected.length)
    for (let index = 0; index < length; index += 1) {
        const actual = observations[index]
        const owed = expected[index]
        const checkpoint = owed?.[0] ?? actual?.checkpoint ?? 'trace'
        const verdict = differs(
            checkpoint,
            law,
            actual === undefined ? undefined : [actual.checkpoint, actual.value],
            owed === undefined ? undefined : [owed[0], owed[1]],
            actual === undefined
                ? `missing observation ${index}`
                : owed === undefined
                  ? `unexpected observation ${index}`
                  : undefined,
        )
        if (verdict) return verdict
    }
    return pass
}

/** Build a property `check` function comparing the full (or filtered) trace against `expected`. */
export function traceCheck(
    law: string,
    keep?: (checkpoint: string) => boolean,
): (_history: unknown, observations: ReadonlyArray<Observation>, expected: readonly Entry[]) => Verdict {
    return (_history, observations, expected) =>
        compareTrace(
            law,
            keep ? observations.filter((entry) => keep(entry.checkpoint)) : observations,
            keep ? expected.filter(([checkpoint]) => keep(checkpoint)) : expected,
        )
}

/** Filter trace checks to specific checkpoint names (or name prefixes when `byPrefix` is true). */
export function keepCheckpoints(
    law: string,
    checkpoints: readonly string[],
    byPrefix = false,
): (_history: unknown, observations: ReadonlyArray<Observation>, expected: readonly Entry[]) => Verdict {
    return traceCheck(law, (checkpoint) =>
        byPrefix ? checkpoints.some((prefix) => checkpoint.startsWith(prefix)) : checkpoints.includes(checkpoint),
    )
}

/** Build a property `check` function that resolves `{ oneOf }` allowed-answer entries before `compareTrace`. */
export function settledTraceCheck(
    law: string,
): (_history: unknown, observations: ReadonlyArray<Observation>, expected: readonly Entry[]) => Verdict {
    return (_history, observations, expected) => compareTrace(law, observations, settleChoices(observations, expected))
}

/** Replace the value of every observation at `checkpoint`. */
export function replaceAt(
    trace: ReadonlyArray<Observation>,
    checkpoint: string,
    value: (current: unknown) => unknown,
): ReadonlyArray<Observation> {
    return trace.map((entry) => (entry.checkpoint === checkpoint ? { checkpoint, value: value(entry.value) } : entry))
}

/** Run `fn` under a fake `@tanstack/oracles` clock with deterministic WebCrypto SHA-256 and optional epoch / `performance.now` stub. */
export async function withOracleClock(
    options: {
        readonly maxTimers?: number
        readonly epoch?: number
        readonly stubPerformance?: boolean
        readonly stubCrypto?: boolean
    },
    fn: () => Promise<void> | void,
): Promise<void> {
    const clock = useOracleClock(options.maxTimers === undefined ? undefined : { maxTimers: options.maxTimers })
    try {
        if (options.epoch !== undefined) vi.setSystemTime(options.epoch)
        if (options.stubPerformance) vi.stubGlobal('performance', { now: () => Date.now() })
        if (options.stubCrypto !== false) vi.stubGlobal('crypto', { subtle: { digest: sha256Digest } })
        await fn()
    } finally {
        vi.unstubAllGlobals()
        clock.release()
    }
}

/** Track timers owned by a test double separately from timers created by code under test. */
export function createTimerTracker() {
    const own = new Set<Timer>()
    return {
        own,
        later: (run: () => void, ms: number): Timer => {
            const timer = setTimeout(() => {
                own.delete(timer)
                run()
            }, ms)
            own.add(timer)
            return timer
        },
        cancel: (timer: Timer | undefined): void => {
            if (timer === undefined) return
            own.delete(timer)
            clearTimeout(timer)
        },
        clearAll: (): void => {
            for (const timer of own) clearTimeout(timer)
            own.clear()
        },
    }
}

/** Advance fake timers one step at a time until `done()` returns true or `maxSteps` runs out. */
export async function stepTimersUntil(done: () => boolean, maxSteps = 200): Promise<void> {
    for (let step = 0; step < maxSteps && !done(); step += 1) {
        await vi.advanceTimersByTimeAsync(0)
        if (done()) break
        await vi.advanceTimersToNextTimerAsync()
    }
}

/** Flush queued microtasks until `done()` returns true or `maxTurns` runs out. */
export async function drainMicrotasks(done: () => boolean, maxTurns = 200): Promise<void> {
    for (let turn = 0; turn < maxTurns && !done(); turn += 1) {
        await Promise.resolve()
    }
}

/** Build `constructed` entries from compact `[name, build, extraEnters?]` tuples. */
export function constructions<H>(
    entries: ReadonlyArray<readonly [name: string, build: H | ((base: H) => H), extraEnters?: readonly string[]]>,
): { readonly name: string; readonly enters: readonly string[]; readonly build: (generated: H) => H }[] {
    return entries.map(([name, build, extraEnters]) => ({
        name,
        enters: [name, ...(extraEnters ?? [])],
        build: typeof build === 'function' ? (build as (generated: H) => H) : () => build,
    }))
}

/** Build `constructed` entries by merging partial patches onto the generated base history. */
export function patchCases<H extends object>(
    entries: ReadonlyArray<readonly [name: string, patch: Partial<H>, extraEnters?: readonly string[]]>,
): { readonly name: string; readonly enters: readonly string[]; readonly build: (base: H) => H }[] {
    return entries.map(([name, patch, extraEnters]) => ({
        name,
        enters: [name, ...(extraEnters ?? [])],
        build: (base: H) => ({ ...base, ...patch }),
    }))
}

/** Build a weighted `fc.oneof` arbitrary from `[weight, arbitrary]` tuples, inferring the union of branch types. */
export function weighted<Ts extends unknown[]>(
    ...entries: { [K in keyof Ts]: readonly [weight: number, arbitrary: fc.Arbitrary<Ts[K]>] }
): fc.Arbitrary<Ts[number]> {
    return fc.oneof(...entries.map(([weight, arbitrary]) => ({ weight, arbitrary })))
}
