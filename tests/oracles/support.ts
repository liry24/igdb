// Test-free mechanics shared by the oracle files. Nothing here states a law or computes an expected answer: it
// records outcomes as data and compares a trace with a model's expected trace, checkpoint by checkpoint.
import { differs, pass, type Observation, type Verdict } from '@tanstack/oracles'

/** One recorded checkpoint, as the model predicts it. */
export type Entry = readonly [checkpoint: string, value: unknown]

/** What a call did: the value it returned, or the class name of what it threw. */
export type Outcome = { readonly returned: unknown } | { readonly threw: string }

export const SEEDS: readonly number[] = [20261208, 7]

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

/** Replace the value of every observation at `checkpoint`. */
export function replaceAt(
    trace: ReadonlyArray<Observation>,
    checkpoint: string,
    value: (current: unknown) => unknown,
): ReadonlyArray<Observation> {
    return trace.map((entry) => (entry.checkpoint === checkpoint ? { checkpoint, value: value(entry.value) } : entry))
}
