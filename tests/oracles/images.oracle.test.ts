/*
This oracle owns `igdbImageUrl`'s promise that an image reference becomes exactly one image URL at the requested
size and format, under the IGDB CDN or the `baseURL` option, that missing or untrusted references become `undefined`,
and that an unknown size, format or base URL throws. It checks the value each call returns or throws, and owns
`src/images.ts`.

```ts
igdbImageUrl('co1wyy', 'cover_big') // → 'https://images.igdb.com/igdb/image/upload/t_cover_big/co1wyy.jpg'
igdbImageUrl('//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.png', 'thumb_2x', { format: 'webp' })
// → 'https://images.igdb.com/igdb/image/upload/t_thumb_2x/co1wyy.webp': the size and format are replaced
igdbImageUrl('co1wyy', 'thumb', { baseURL: 'https://CDN.example.com:443/img/' })
// → 'https://cdn.example.com/img/t_thumb/co1wyy.jpg'
igdbImageUrl('https://images.igdb.com/igdb/image/upload/t_thumb/\nco1wyy.jpg', 'thumb') // → undefined
igdbImageUrl(undefined, 't_thumb') // → throws TypeError, although there is no image
```

An existing URL already carries a size and an extension, and both are replaced: a `.png` thumbnail asked for at
`cover_big` with no format comes back as a `.jpg`, because the format default applies to the result, not to the
source. The reference is one of three things. An `image_id` is 1 to 64 ASCII letters and digits. An IGDB image URL is
`https:`, `http:` or protocol-relative `//images.igdb.com/igdb/image/upload/t_<size>/<image_id>.<jpg|png|webp>` with
nothing after it, where the scheme, the host and the extension may be written in any letter case and the host may
carry its scheme's default port. With a `baseURL`, a URL written as that base followed by `/t_<size>/<image_id>.<ext>`
is one too: same scheme (protocol-relative counts as `https:`), same host in any letter case, same port, same path.
Anything else is untrusted and yields `undefined`: `null`, `undefined`, a non-string, whitespace or a control
character anywhere, a path or a dot segment, a query string or fragment, an extension on a bare id, a 65-character
id, another host or scheme, and any text that a URL parser would have to repair before it reads as one of the URLs
above (missing or extra slashes, a percent-encoded or full-width host, credentials, a port with a leading zero).
The size table is the public `IgdbImageSize` type: ten base presets, each with a `_2x` variant, and `'original'` with
none. The base of the result is the CDN, or the `baseURL` as a URL parser writes its origin and path (scheme and host
in lower case, a default port dropped), without trailing slashes.

The laws. For every valid id, documented size, format option and base URL option, the result is the URL built from
them, with `jpg` when the format is omitted or `undefined` (README "Image URLs"; JSDoc of `igdbImageUrl` and
`IgdbImageUrlOptions`; tests/images.test.ts). For every IGDB image URL or URL under the base, the result equals the
result for the id it holds (README: "replaces the size"; tests/images.test.ts "normalizes uppercase host, default port,
and uppercase extensions"). For every missing or untrusted reference, the result is `undefined` (JSDoc: "missing or
untrusted values never produce a URL"; tests/images.test.ts). For every size outside the table, format outside
`jpg | png | webp`, or base URL that is not a non-empty http(s) URL string without credentials, query or fragment, the
call throws `TypeError`, whatever the reference (README; tests/images.test.ts: "Size is validated even when the image
is missing"). A preset is a string: `undefined`, a number, an array, or an object that answers every string method as
`'thumb'` would, is not one, and throws.

How the oracle knows. Each history is a record of primitive parts (an id, a scheme, letter cases, a port, a source
size, an extension, a base URL, a corruption), and small helpers assemble the reference, the size and the options from
them in the driver, so the model reads the kind of reference from the history instead of parsing the string the way
production does. The model writes the expected URL from the id, size, format and base parts, or predicts `undefined` or
a thrown `TypeError`. The driver calls `igdbImageUrl` once and records what it returned, or the name of what it threw.
The check compares that one observation exactly.

Limits. A `.jpeg` extension, a `t_` segment that is not a documented size or is written `T_`, ids containing `-`, `_`
or non-ASCII letters, base URLs whose path holds anything but ASCII letters, digits, `-` and `_` segments, base URLs
with surrounding whitespace or a non-ASCII host, and a `null` format or base URL are not generated: no documentation or
test decides them.
*/
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import * as fc from 'fast-check'

import { igdbImageUrl } from '../../src/images.ts'

// The documented size table: the public IgdbImageSize type and README "Image URLs".
const BASE_SIZES = [
    'cover_small',
    'cover_big',
    'screenshot_med',
    'screenshot_big',
    'screenshot_huge',
    'logo_med',
    'thumb',
    'micro',
    '720p',
    '1080p',
] as const
const SIZES: readonly string[] = [...BASE_SIZES, ...BASE_SIZES.map((size) => `${size}_2x`), 'original']
const FORMATS: readonly string[] = ['jpg', 'png', 'webp']
const CDN_HOST = 'images.igdb.com'
const CDN_PATH = '/igdb/image/upload'
const CDN = `https://${CDN_HOST}${CDN_PATH}`
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.split('')
const SEEDS = [20261208, 7]
const DEFAULT_PORTS: Record<string, string> = { 'https:': ':443', 'http:': ':80', '': ':443' }

type FormatChoice = 'absent' | 'undefined' | 'jpg' | 'png' | 'webp'
type Outcome = { readonly returned: string | undefined } | { readonly threw: string }
type Scheme = 'https:' | 'http:'

// A base URL option, as parts. `spelling` says whether the option is absent, set to undefined, or set to the base
// written from the other parts; `emptyObject` passes `{}` when neither option is set.
type BaseParts = {
    readonly spelling: 'absent' | 'undefined' | 'custom'
    readonly scheme: Scheme
    readonly upperScheme: boolean
    readonly host: string
    readonly hostCase: number
    readonly port: 'none' | 'default' | 'other'
    readonly path: string
    readonly trailing: number
    readonly emptyObject: boolean
}

// A reference URL, as parts: under the CDN, or under the custom base when the history sets one.
type RefParts = {
    readonly under: 'cdn' | 'base'
    readonly scheme: '' | Scheme
    readonly upperScheme: boolean
    readonly hostCase: number
    readonly defaultPort: boolean
    readonly sourceSize: string
    readonly id: string
    readonly extension: string
    readonly upperExtension: boolean
}

// Writes `text` with the letters the mask picks in upper case.
function cased(text: string, mask: number): string {
    return text.replace(/./gu, (char, index: number) => ((mask >> (index % 20)) & 1 ? char.toUpperCase() : char))
}

function writtenBase(base: BaseParts): string {
    const scheme = base.upperScheme ? base.scheme.toUpperCase() : base.scheme
    const port = base.port === 'default' ? DEFAULT_PORTS[base.scheme] : base.port === 'other' ? ':8443' : ''
    return `${scheme}//${cased(base.host, base.hostCase)}${port}${base.path}${'/'.repeat(base.trailing)}`
}

const isCustom = (base: BaseParts): boolean => base.spelling === 'custom'

// Model-only: the base of every result, written from the parts the history chose, never parsed back out of a string.
function expectedBase(base: BaseParts): string {
    if (!isCustom(base)) return CDN
    return `${base.scheme}//${base.host}${base.port === 'other' ? ':8443' : ''}${base.path}`
}
function chosenFormat(format: FormatChoice): string {
    return format === 'absent' || format === 'undefined' ? 'jpg' : format
}
function expectedUrl(base: BaseParts, size: string, id: string, format: FormatChoice): string {
    return `${expectedBase(base)}/t_${size}/${id}.${chosenFormat(format)}`
}

// Writes a reference URL. `host` replaces the host text for the corruptions that spell it differently.
function writtenRef(ref: RefParts, base: BaseParts, host?: string): string {
    const underBase = ref.under === 'base' && isCustom(base)
    const scheme = underBase ? (ref.scheme === '' && base.scheme === 'https:' ? '' : base.scheme) : ref.scheme
    const port = underBase && base.port === 'other' ? ':8443' : ref.defaultPort ? (DEFAULT_PORTS[scheme] ?? ':443') : ''
    const hostText = host ?? cased(underBase ? base.host : CDN_HOST, ref.hostCase)
    const path = underBase ? base.path : CDN_PATH
    const extension = ref.upperExtension ? ref.extension.toUpperCase() : ref.extension
    return `${ref.upperScheme ? scheme.toUpperCase() : scheme}//${hostText}${port}${path}/t_${ref.sourceSize}/${ref.id}.${extension}`
}

// The histories deliberately pass references, sizes and options outside the declared parameter types, as untyped
// callers do, so the driver sees `igdbImageUrl` through its runtime signature.
const imageUrlAtRuntime = igdbImageUrl as (
    input: unknown,
    size: unknown,
    ...options: [] | [Record<string, unknown>]
) => string | undefined

const ABSENT: unique symbol = Symbol('absent')
type Spelled = unknown

// The driver: one public call, recorded as data. An absent option has no key; when no key is set the options
// argument is left out, or passed as `{}`.
function call(
    input: unknown,
    size: unknown,
    format: Spelled,
    baseURL: Spelled,
    emptyObject: boolean,
    observe: (checkpoint: string, value: unknown) => void,
): void {
    const options: Record<string, unknown> = {}
    if (format !== ABSENT) options.format = format
    if (baseURL !== ABSENT) options.baseURL = baseURL
    const rest: [] | [Record<string, unknown>] = Object.keys(options).length === 0 && !emptyObject ? [] : [options]
    try {
        observe('result', { returned: imageUrlAtRuntime(input, size, ...rest) } satisfies Outcome)
    } catch (error) {
        observe('result', { threw: error instanceof Error ? error.name : typeof error } satisfies Outcome)
    }
}

const spelledFormatChoice = (format: FormatChoice): Spelled =>
    format === 'absent' ? ABSENT : format === 'undefined' ? undefined : format
const spelledBaseChoice = (base: BaseParts): Spelled =>
    base.spelling === 'absent' ? ABSENT : base.spelling === 'undefined' ? undefined : writtenBase(base)

// The check: exactly one `result` observation, equal to the model's.
function checkResult(law: string) {
    return (_plan: unknown, observations: ReadonlyArray<Observation>, expected: Outcome) =>
        differs(
            'result',
            law,
            observations.filter((entry) => entry.checkpoint === 'result').map((entry) => entry.value),
            [expected],
        ) ?? pass
}

function replaceResult(trace: ReadonlyArray<Observation>, value: Outcome): ReadonlyArray<Observation> {
    return trace.map((entry) => (entry.checkpoint === 'result' ? { checkpoint: 'result', value } : entry))
}

const imageId = fc.string({ unit: fc.constantFrom(...ALNUM), minLength: 1, maxLength: 64 })
const documentedSize = fc.constantFrom(...SIZES)
const validFormat = fc.constantFrom<FormatChoice>('absent', 'undefined', 'jpg', 'png', 'webp')
const BASE_HOSTS = ['cdn.example.com', 'img.example.org', 'localhost', CDN_HOST]
const BASE_PATHS = ['', CDN_PATH, '/img', '/Img/v1', '/x-y/a_b/c9']
const baseParts = (hosts: readonly string[]) =>
    fc.record({
        spelling: fc.constantFrom<BaseParts['spelling']>('absent', 'undefined', 'custom'),
        scheme: fc.constantFrom<Scheme>('https:', 'http:'),
        upperScheme: fc.boolean(),
        host: fc.constantFrom(...hosts),
        hostCase: fc.nat({ max: 0xfffff }),
        port: fc.constantFrom<BaseParts['port']>('none', 'default', 'other'),
        path: fc.constantFrom(...BASE_PATHS),
        trailing: fc.nat({ max: 2 }),
        emptyObject: fc.boolean(),
    })
const refParts = fc.record({
    under: fc.constantFrom<RefParts['under']>('cdn', 'base'),
    scheme: fc.constantFrom<RefParts['scheme']>('https:', 'http:', ''),
    upperScheme: fc.boolean(),
    hostCase: fc.nat({ max: 0xfffff }),
    defaultPort: fc.boolean(),
    sourceSize: documentedSize,
    id: imageId,
    extension: fc.constantFrom(...FORMATS),
    upperExtension: fc.boolean(),
})

const hasUpper = (text: string): boolean => text !== text.toLowerCase()

// ---------------------------------------------------------------------------------------------------------------
// L1: an image_id becomes the URL for the requested size, format and base.

type IdHistory = {
    readonly id: string
    readonly size: string
    readonly format: FormatChoice
    readonly base: BaseParts
}

oracleProperty<IdHistory, Outcome>({
    id: 'images/id-url',
    owns: ['src/images.ts'],
    law: {
        statement:
            "For every image_id of 1 to 64 ASCII letters and digits, every documented size, a format that is omitted, undefined or one of 'jpg', 'png' and 'webp', and a baseURL that is omitted, undefined or an http(s) URL, igdbImageUrl(id, size, { format, baseURL }) returns `<base>/t_<size>/<id>.<format>`, with 'jpg' when no format is given and `https://images.igdb.com/igdb/image/upload` when no base is given; a given base is written as a URL parser writes its origin and path (scheme and host in lower case, a default port dropped), without trailing slashes.",
        authority:
            'README.md "Image URLs" (examples, size/format list and baseURL); JSDoc of igdbImageUrl, IgdbImageUrlOptions.format ("Default: \'jpg\'") and IgdbImageUrlOptions.baseURL in src/images.ts; tests/images.test.ts "builds a URL from an image_id" and "supports a custom baseURL" (trailing slash removed).',
        limits: 'Ids containing characters other than ASCII letters and digits are judged by images/untrusted-undefined only for the characters it generates. Base paths are ASCII letters, digits, `-` and `_` segments; dot segments, percent escapes, empty segments, surrounding whitespace and non-ASCII hosts in a base are not generated.',
    },
    histories: {
        arbitrary: fc.record({ id: imageId, size: documentedSize, format: validFormat, base: baseParts(BASE_HOSTS) }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: [
            'retina size',
            'original size',
            'default format',
            'explicit format',
            'longest id',
            'shortest id',
            'custom base',
            'base written in upper case',
            'base with a default port',
            'base with another port',
            'base with trailing slashes',
            'base without a path',
            'empty options object',
        ],
        constructed: [
            {
                name: 'retina size',
                enters: ['retina size'],
                build: (base: IdHistory): IdHistory => ({ ...base, size: 'cover_big_2x' }),
            },
            {
                name: 'original size',
                enters: ['original size'],
                build: (base: IdHistory): IdHistory => ({ ...base, size: 'original' }),
            },
            {
                name: 'default format',
                enters: ['default format'],
                build: (base: IdHistory): IdHistory => ({ ...base, format: 'absent' }),
            },
            {
                name: 'explicit format',
                enters: ['explicit format'],
                build: (base: IdHistory): IdHistory => ({ ...base, format: 'webp' }),
            },
            {
                name: 'longest id',
                enters: ['longest id'],
                build: (base: IdHistory): IdHistory => ({ ...base, id: base.id.padEnd(64, 'Z').slice(0, 64) }),
            },
            {
                name: 'shortest id',
                enters: ['shortest id'],
                build: (base: IdHistory): IdHistory => ({ ...base, id: base.id.slice(0, 1) }),
            },
            {
                name: 'base written in upper case',
                enters: ['custom base', 'base written in upper case'],
                build: (history: IdHistory): IdHistory => ({
                    ...history,
                    base: {
                        ...history.base,
                        spelling: 'custom',
                        host: 'cdn.example.com',
                        upperScheme: true,
                        hostCase: 0xfffff,
                    },
                }),
            },
            {
                name: 'base with a default port',
                enters: ['custom base', 'base with a default port'],
                build: (history: IdHistory): IdHistory => ({
                    ...history,
                    base: { ...history.base, spelling: 'custom', port: 'default' },
                }),
            },
            {
                name: 'base with another port',
                enters: ['custom base', 'base with another port'],
                build: (history: IdHistory): IdHistory => ({
                    ...history,
                    base: { ...history.base, spelling: 'custom', port: 'other' },
                }),
            },
            {
                name: 'base with trailing slashes',
                enters: ['custom base', 'base with trailing slashes'],
                build: (history: IdHistory): IdHistory => ({
                    ...history,
                    base: { ...history.base, spelling: 'custom', path: '/Img/v1', trailing: 2 },
                }),
            },
            {
                name: 'base without a path',
                enters: ['custom base', 'base without a path'],
                build: (history: IdHistory): IdHistory => ({
                    ...history,
                    base: { ...history.base, spelling: 'custom', path: '', trailing: 1 },
                }),
            },
            {
                name: 'empty options object',
                enters: ['default format', 'empty options object'],
                build: (history: IdHistory): IdHistory => ({
                    ...history,
                    format: 'absent',
                    base: { ...history.base, spelling: 'absent', emptyObject: true },
                }),
            },
        ],
    },
    reached: (plan) => {
        const custom = isCustom(plan.base)
        return [
            ...(plan.size.endsWith('_2x') ? ['retina size'] : []),
            ...(plan.size === 'original' ? ['original size'] : []),
            ...(FORMATS.includes(plan.format) ? ['explicit format'] : ['default format']),
            ...(plan.id.length === 64 ? ['longest id'] : []),
            ...(plan.id.length === 1 ? ['shortest id'] : []),
            ...(custom ? ['custom base'] : []),
            ...(custom && (plan.base.upperScheme || hasUpper(cased(plan.base.host, plan.base.hostCase)))
                ? ['base written in upper case']
                : []),
            ...(custom && plan.base.port === 'default' ? ['base with a default port'] : []),
            ...(custom && plan.base.port === 'other' ? ['base with another port'] : []),
            ...(custom && plan.base.trailing > 0 && plan.base.path !== '' ? ['base with trailing slashes'] : []),
            ...(custom && plan.base.path === '' ? ['base without a path'] : []),
            ...(plan.format === 'absent' && plan.base.spelling === 'absent' && plan.base.emptyObject
                ? ['empty options object']
                : []),
        ]
    },
    // The model: the documented URL template filled with the id, size, format and base the history chose.
    model: (plan): Outcome => ({ returned: expectedUrl(plan.base, plan.size, plan.id, plan.format) }),
    driver: (plan, observe) =>
        call(
            plan.id,
            plan.size,
            spelledFormatChoice(plan.format),
            spelledBaseChoice(plan.base),
            plan.base.emptyObject,
            observe,
        ),
    check: checkResult('images/id-url'),
    calibrations: [
        {
            // A wrong default: an explicit format must survive into the URL.
            name: 'format ignored',
            law: 'images/id-url',
            history: { constructed: 'explicit format' },
            corrupt: (trace, plan) =>
                replaceResult(trace, { returned: expectedUrl(plan.base, plan.size, plan.id, 'absent') }),
        },
        {
            name: 'retina suffix dropped',
            law: 'images/id-url',
            history: { constructed: 'retina size' },
            corrupt: (trace, plan) =>
                replaceResult(trace, {
                    returned: expectedUrl(plan.base, plan.size.slice(0, -3), plan.id, plan.format),
                }),
        },
        {
            // The base copied as written, trailing slashes and all.
            name: 'base used as written',
            law: 'images/id-url',
            history: { constructed: 'base with trailing slashes' },
            corrupt: (trace, plan) =>
                replaceResult(trace, {
                    returned: `${writtenBase(plan.base)}/t_${plan.size}/${plan.id}.${chosenFormat(plan.format)}`,
                }),
        },
        {
            name: 'base ignored',
            law: 'images/id-url',
            history: { constructed: 'base with another port' },
            corrupt: (trace, plan) =>
                replaceResult(trace, { returned: `${CDN}/t_${plan.size}/${plan.id}.${chosenFormat(plan.format)}` }),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// L2: an existing image URL gives the same result as the id it holds.

type UrlHistory = {
    readonly ref: RefParts
    readonly base: BaseParts
    readonly size: string
    readonly format: FormatChoice
}

const isUnderBase = (plan: { readonly ref: RefParts; readonly base: BaseParts }): boolean =>
    plan.ref.under === 'base' && isCustom(plan.base)

oracleProperty<UrlHistory, Outcome>({
    id: 'images/url-replaces-size',
    owns: ['src/images.ts'],
    law: {
        statement:
            "For every IGDB image URL `<https:|http:|>//images.igdb.com/igdb/image/upload/t_<documented size>/<image_id>.<jpg|png|webp>` (scheme, host and extension in any letter case, the host optionally with its scheme's default port), for every URL written as a custom baseURL followed by `/t_<documented size>/<image_id>.<ext>` (the base's scheme, protocol-relative when it is https:, its host in any letter case, its port, its path), every documented size and every valid format option, igdbImageUrl(url, size, { format, baseURL }) returns the same URL as igdbImageUrl(image_id, size, { format, baseURL }): the source URL's size and extension are both replaced.",
        authority:
            'README.md "Image URLs" ("replaces the size"); JSDoc of igdbImageUrl ("an existing IGDB image URL ... or a URL matching options.baseURL, whose size is replaced"); tests/images.test.ts "replaces the size of an existing IGDB image URL", "supports a custom baseURL" and "normalizes uppercase host, default port, and uppercase extensions".',
        limits: "Source URLs whose t_ segment is not a documented size or is written `T_`, and source URLs with a '.jpeg' extension, are not generated: no documentation or test decides them.",
    },
    histories: {
        arbitrary: fc.record({
            ref: refParts,
            base: baseParts(BASE_HOSTS),
            size: documentedSize,
            format: validFormat,
        }),
        runs: 100,
        fixedSeeds: SEEDS,
        states: [
            'protocol-relative URL',
            'https URL',
            'http URL',
            'extension replaced by default',
            'size kept',
            'written in upper case',
            'default port',
            'IGDB URL with a custom base',
            'URL under the custom base',
        ],
        constructed: [
            {
                name: 'protocol-relative URL',
                enters: ['protocol-relative URL'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: { ...history.ref, under: 'cdn', scheme: '' },
                }),
            },
            {
                name: 'https URL',
                enters: ['https URL'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: { ...history.ref, under: 'cdn', scheme: 'https:' },
                }),
            },
            {
                name: 'http URL',
                enters: ['http URL'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: { ...history.ref, under: 'cdn', scheme: 'http:' },
                }),
            },
            {
                name: 'extension replaced by default',
                enters: ['extension replaced by default'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: { ...history.ref, extension: 'png' },
                    format: 'absent',
                }),
            },
            {
                name: 'size kept',
                enters: ['size kept'],
                build: (history: UrlHistory): UrlHistory => ({ ...history, size: history.ref.sourceSize }),
            },
            {
                name: 'written in upper case',
                enters: ['written in upper case'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: {
                        ...history.ref,
                        upperScheme: true,
                        hostCase: 0xfffff,
                        upperExtension: true,
                        scheme: 'https:',
                    },
                }),
            },
            {
                name: 'default port',
                enters: ['default port'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: { ...history.ref, under: 'cdn', defaultPort: true },
                }),
            },
            {
                name: 'IGDB URL with a custom base',
                enters: ['IGDB URL with a custom base'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: { ...history.ref, under: 'cdn' },
                    base: { ...history.base, spelling: 'custom', host: 'cdn.example.com' },
                }),
            },
            {
                name: 'URL under the custom base',
                enters: ['URL under the custom base'],
                build: (history: UrlHistory): UrlHistory => ({
                    ...history,
                    ref: { ...history.ref, under: 'base' },
                    base: { ...history.base, spelling: 'custom', host: 'cdn.example.com', path: '/Img/v1' },
                }),
            },
        ],
    },
    reached: (plan) => {
        const underBase = isUnderBase(plan)
        const written = writtenRef(plan.ref, plan.base)
        const scheme = written.startsWith('//') ? '' : written.slice(0, written.indexOf('//')).toLowerCase()
        return [
            scheme === '' ? 'protocol-relative URL' : scheme === 'https:' ? 'https URL' : 'http URL',
            ...(plan.ref.extension !== 'jpg' && plan.format === 'absent' ? ['extension replaced by default'] : []),
            ...(plan.size === plan.ref.sourceSize ? ['size kept'] : []),
            ...(hasUpper(written.slice(0, written.indexOf('/t_'))) && plan.ref.upperExtension
                ? ['written in upper case']
                : []),
            ...(plan.ref.defaultPort && !(underBase && plan.base.port === 'other') ? ['default port'] : []),
            ...(!underBase && isCustom(plan.base) ? ['IGDB URL with a custom base'] : []),
            ...(underBase ? ['URL under the custom base'] : []),
        ]
    },
    // The model: the URL for the id the source URL holds, under the base the call gives; the source's own size,
    // extension and spelling play no part.
    model: (plan): Outcome => ({ returned: expectedUrl(plan.base, plan.size, plan.ref.id, plan.format) }),
    driver: (plan, observe) =>
        call(
            writtenRef(plan.ref, plan.base),
            plan.size,
            spelledFormatChoice(plan.format),
            spelledBaseChoice(plan.base),
            plan.base.emptyObject,
            observe,
        ),
    check: checkResult('images/url-replaces-size'),
    calibrations: [
        {
            // The source extension leaking through instead of the default format.
            name: 'source extension kept',
            law: 'images/url-replaces-size',
            history: { constructed: 'extension replaced by default' },
            corrupt: (trace, plan) =>
                replaceResult(trace, {
                    returned: expectedUrl(plan.base, plan.size, plan.ref.id, plan.ref.extension as FormatChoice),
                }),
        },
        {
            name: 'protocol-relative URL rejected',
            law: 'images/url-replaces-size',
            history: { constructed: 'protocol-relative URL' },
            corrupt: (trace) => replaceResult(trace, { returned: undefined }),
        },
        {
            name: 'letter case not normalized',
            law: 'images/url-replaces-size',
            history: { constructed: 'written in upper case' },
            corrupt: (trace) => replaceResult(trace, { returned: undefined }),
        },
        {
            name: 'URL under the base rejected',
            law: 'images/url-replaces-size',
            history: { constructed: 'URL under the custom base' },
            corrupt: (trace) => replaceResult(trace, { returned: undefined }),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// L3: missing and untrusted references never produce a URL.

const CORRUPTIONS = [
    'null',
    'undefined',
    'number',
    'empty',
    'inserted character',
    'too long',
    'query string',
    'foreign host',
    'dot segment',
    'slashes',
    'foreign scheme',
    'bare extension',
    'other scheme under the base',
    'outside the base path',
    'base not given',
] as const
type Corruption = (typeof CORRUPTIONS)[number]

// Characters that never belong at any position of a reference: whitespace and control characters a URL parser
// would strip, characters it would reinterpret, and the separators the tests name.
const INSERTED = [' ', '\t', '\n', '\r', '\0', '\u001f', ' ', '　', '.', '/', '?', '#', '\\', '%', '@', ':']
const QUERIES = ['?x=1', '?', '#', '#x']
const DOT_SEGMENTS = ['..', '.', '%2e', '%2e%2e', '%2E.', '.%2E', 'x/..', 'x/%2e%2e']
const SCHEME_SLASHES = ['/', '', '///', '\\\\', '/\\']
const FOREIGN_SCHEMES = ['javascript:', 'ftp:', 'file:', 'data:']
// Other spellings of a host: other hosts, and text a URL parser would turn into the same host.
const FOREIGN_HOSTS: ReadonlyArray<(host: string) => string> = [
    (host) => `${host}.evil.test`,
    () => 'evil.test',
    (host) => `${host}.`,
    (host) => host.slice(0, -1),
    (host) => `%${host.charCodeAt(0).toString(16)}${host.slice(1)}`,
    (host) => host.replace(/[a-z]/gu, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0)),
    (host) => `user@${host}`,
    (host) => `@${host}`,
    (host) => `${host}:0443`,
    (host) => `${host}:1`,
]

type UntrustedHistory = {
    readonly corruption: Corruption
    readonly onUrl: boolean
    readonly ref: RefParts
    readonly base: BaseParts
    readonly character: string
    readonly position: number
    readonly choice: number
    readonly size: string
    readonly format: FormatChoice
}

const pick = <T>(list: readonly T[], choice: number): T => list[choice % list.length] as T
const insertAt = (text: string, position: number, inserted: string): string => {
    const at = position % (text.length + 1)
    return `${text.slice(0, at)}${inserted}${text.slice(at)}`
}
// The base the call passes: corruptions about the base need one, and 'base not given' writes under one but passes none.
const NEEDS_BASE: ReadonlySet<Corruption> = new Set([
    'other scheme under the base',
    'outside the base path',
    'base not given',
])
function callBase(history: UntrustedHistory): BaseParts {
    if (history.corruption === 'base not given') return { ...history.base, spelling: 'absent' }
    return NEEDS_BASE.has(history.corruption) ? { ...history.base, spelling: 'custom' } : history.base
}
const writingBase = (history: UntrustedHistory): BaseParts =>
    NEEDS_BASE.has(history.corruption) ? { ...history.base, spelling: 'custom' } : history.base
const writingRef = (history: UntrustedHistory): RefParts =>
    NEEDS_BASE.has(history.corruption) ? { ...history.ref, under: 'base' } : history.ref
const plainUrl = (history: UntrustedHistory, id = history.ref.id): string =>
    writtenRef({ ...writingRef(history), id }, writingBase(history))
const wrapId = (history: UntrustedHistory, idPart: string): string =>
    history.onUrl ? plainUrl(history, idPart) : idPart

// Assemble the untrusted reference from its parts. The corruptions of the tests (whitespace, a path, a query string,
// an extension on a bare id, 65 characters, a foreign host or scheme) and the spellings a URL parser would repair.
const UNTRUSTED_REFERENCES: Record<Corruption, (history: UntrustedHistory) => unknown> = {
    null: () => null,
    undefined: () => undefined,
    number: (history) => history.position,
    empty: () => '',
    'inserted character': (history) =>
        insertAt(history.onUrl ? plainUrl(history) : history.ref.id, history.position, history.character),
    'too long': (history) => wrapId(history, history.ref.id.padEnd(65 + (history.position % 16), 'a')),
    'query string': (history) => `${wrapId(history, history.ref.id)}${pick(QUERIES, history.choice)}`,
    'foreign host': (history) => {
        const ref = writingRef(history)
        const base = writingBase(history)
        const host = ref.under === 'base' && isCustom(base) ? base.host : CDN_HOST
        return writtenRef(ref, base, pick(FOREIGN_HOSTS, history.choice)(host))
    },
    'dot segment': (history) => {
        const segment = pick(DOT_SEGMENTS, history.choice)
        if (!history.onUrl) return `${segment}/${history.ref.id}`
        const url = plainUrl(history)
        const pathStart = url.indexOf('/', url.indexOf('//') + 2)
        const slashes = Array.from(url.slice(pathStart).matchAll(/\//gu), (match) => pathStart + match.index)
        const at = pick(slashes, history.position) + 1
        return `${url.slice(0, at)}${segment}/${url.slice(at)}`
    },
    slashes: (history) => {
        const url = plainUrl(history)
        const separator = url.indexOf('//')
        const replaced = pick(SCHEME_SLASHES, history.choice)
        return `${url.slice(0, separator)}${separator === 0 && replaced === '' ? '/' : replaced}${url.slice(separator + 2)}`
    },
    'foreign scheme': (history) => {
        const url = plainUrl(history)
        return `${pick(FOREIGN_SCHEMES, history.choice)}${url.slice(url.indexOf('//'))}`
    },
    'bare extension': (history) => `${history.ref.id}.${history.ref.extension}`,
    'other scheme under the base': (history) => {
        const base = writingBase(history)
        const url = plainUrl(history)
        const other = base.scheme === 'https:' ? 'http:' : history.choice % 2 === 0 ? 'https:' : ''
        return `${other}${url.slice(url.indexOf('//'))}`
    },
    'outside the base path': (history) => {
        const base = writingBase(history)
        const path =
            base.path === ''
                ? '/x'
                : history.choice % 2 === 0
                  ? base.path.slice(0, base.path.lastIndexOf('/'))
                  : base.path.toUpperCase() === base.path
                    ? base.path.toLowerCase()
                    : base.path.toUpperCase()
        return writtenRef(writingRef(history), { ...base, path })
    },
    'base not given': (history) => plainUrl(history),
}
const untrustedReference = (history: UntrustedHistory): unknown => UNTRUSTED_REFERENCES[history.corruption](history)
const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\0', '\u001f', ' ', '　'])

oracleProperty<UntrustedHistory, Outcome>({
    id: 'images/untrusted-undefined',
    owns: ['src/images.ts'],
    law: {
        statement:
            'For every documented size, valid format and base URL option, igdbImageUrl returns undefined when the reference is null, undefined, not a string, empty, or a string that is neither a 1-64 character ASCII alphanumeric image_id nor, exactly as written, an IGDB image URL or a URL under the given base with nothing after its extension: one with whitespace or a control character anywhere, a path or a dot segment, a query string or fragment, an extension on a bare id, 65 or more characters, another host or scheme, a URL under a base the call does not give or under the base with another scheme or path, or text that a URL parser would have to repair (missing or extra slashes, a percent-encoded or full-width host, credentials, a port with a leading zero).',
        authority:
            'JSDoc of igdbImageUrl in src/images.ts ("Returns undefined for null, undefined, and values that are not a valid image_id or matching image URL, so missing or untrusted values never produce a URL"); README.md "Image URLs" ("Returns undefined for ... unrecognized inputs"); tests/images.test.ts "returns undefined for missing, malformed, or foreign values" (\' co1wyy\', \'co1wyy\\n\', \'../co1wyy\', a `..` segment, a query string, a foreign host or scheme); the maintainer approved this law with whitespace in it (2026-12-08).',
        limits: 'The inserted characters are the listed whitespace, control and separator characters; ids with -, _ or non-ASCII letters are not generated because nothing decides them.',
    },
    histories: {
        arbitrary: fc.record({
            corruption: fc.constantFrom(...CORRUPTIONS),
            onUrl: fc.boolean(),
            ref: refParts,
            base: baseParts(BASE_HOSTS.filter((host) => host !== CDN_HOST)),
            character: fc.constantFrom(...INSERTED),
            position: fc.nat({ max: 1000 }),
            choice: fc.nat({ max: 1000 }),
            size: documentedSize,
            format: validFormat,
        }),
        runs: 150,
        fixedSeeds: SEEDS,
        states: [...CORRUPTIONS, 'whitespace inside a URL', 'parent segment', 'under a custom base'],
        constructed: [
            ...CORRUPTIONS.map((corruption) => ({
                name: corruption,
                enters: [corruption],
                build: (history: UntrustedHistory): UntrustedHistory => ({ ...history, corruption }),
            })),
            {
                name: 'whitespace inside a URL',
                enters: ['inserted character', 'whitespace inside a URL'],
                build: (history: UntrustedHistory): UntrustedHistory => ({
                    ...history,
                    corruption: 'inserted character',
                    onUrl: true,
                    character: '\n',
                    position: 60,
                }),
            },
            {
                name: 'parent segment',
                enters: ['dot segment', 'parent segment'],
                build: (history: UntrustedHistory): UntrustedHistory => ({
                    ...history,
                    corruption: 'dot segment',
                    onUrl: true,
                    choice: DOT_SEGMENTS.indexOf('x/%2e%2e'),
                }),
            },
            {
                name: 'under a custom base',
                enters: ['inserted character', 'under a custom base'],
                build: (history: UntrustedHistory): UntrustedHistory => ({
                    ...history,
                    corruption: 'inserted character',
                    onUrl: true,
                    ref: { ...history.ref, under: 'base' },
                    base: { ...history.base, spelling: 'custom' },
                }),
            },
        ],
    },
    reached: (plan) => [
        plan.corruption,
        ...(plan.corruption === 'inserted character' && plan.onUrl && WHITESPACE.has(plan.character)
            ? ['whitespace inside a URL']
            : []),
        ...(plan.corruption === 'dot segment' && plan.onUrl && pick(DOT_SEGMENTS, plan.choice).startsWith('x/')
            ? ['parent segment']
            : []),
        ...(isUnderBase({ ref: writingRef(plan), base: callBase(plan) }) ? ['under a custom base'] : []),
    ],
    model: (): Outcome => ({ returned: undefined }),
    driver: (plan, observe) => {
        const base = callBase(plan)
        call(
            untrustedReference(plan),
            plan.size,
            spelledFormatChoice(plan.format),
            spelledBaseChoice(base),
            base.emptyObject,
            observe,
        )
    },
    check: checkResult('images/untrusted-undefined'),
    calibrations: [
        {
            // A guard that lets a URL parser strip whitespace would turn the URL into a result.
            name: 'whitespace accepted',
            law: 'images/untrusted-undefined',
            history: { constructed: 'whitespace inside a URL' },
            corrupt: (trace, plan) =>
                replaceResult(trace, { returned: expectedUrl(callBase(plan), plan.size, plan.ref.id, plan.format) }),
        },
        {
            name: 'parent segment resolved',
            law: 'images/untrusted-undefined',
            history: { constructed: 'parent segment' },
            corrupt: (trace, plan) =>
                replaceResult(trace, { returned: expectedUrl(callBase(plan), plan.size, plan.ref.id, plan.format) }),
        },
    ],
})

// ---------------------------------------------------------------------------------------------------------------
// L4: an unknown size, format or base URL throws TypeError, whatever the reference.

const INPUT_KINDS = ['id', 'url', 'missing', 'untrusted'] as const
const SIZE_SPELLINGS = [
    'documented',
    'unknown word',
    'double retina',
    'original retina',
    't_ prefix',
    'upper case',
    'trailing space',
    'empty',
    'bare retina',
    'prototype key',
    'not a string',
    'string impersonator',
] as const
const FORMAT_SPELLINGS = ['valid', 'gif', 'jpeg', 'upper case', 'empty', 'prototype key'] as const
const BASE_SPELLINGS = [
    'valid',
    'empty',
    'blank',
    'not a string',
    'String object',
    'other scheme',
    'credentials',
    'user only',
    'query',
    'empty query',
    'fragment',
    'empty fragment',
    'unparsable',
    'no host',
    'protocol-relative',
] as const
const VALID_BASE_SPELLINGS: ReadonlySet<string> = new Set(['valid'])
const mostlyValid = <T extends string>(valid: T, spellings: readonly T[]): fc.Arbitrary<T> =>
    fc.oneof({ weight: 2, arbitrary: fc.constant(valid) }, { weight: 1, arbitrary: fc.constantFrom(...spellings) })

type ValidationHistory = {
    readonly input: (typeof INPUT_KINDS)[number]
    readonly id: string
    readonly sizeSpelling: (typeof SIZE_SPELLINGS)[number]
    readonly size: string
    readonly word: string
    readonly formatSpelling: (typeof FORMAT_SPELLINGS)[number]
    readonly format: FormatChoice
    readonly baseSpelling: (typeof BASE_SPELLINGS)[number]
    readonly base: BaseParts
}

// A string-like object that answers every string method as the documented size would. It is still not a preset:
// presets are strings.
function impersonate(text: string): object {
    return new Proxy(Object.create(null) as object, {
        get: (_target, key) => {
            const value: unknown = Reflect.get(Object(text), key)
            return typeof value === 'function' ? value.bind(text) : value
        },
    })
}

const SPELLED_SIZES: Record<(typeof SIZE_SPELLINGS)[number], (history: ValidationHistory) => unknown> = {
    documented: (history) => history.size,
    'unknown word': (history) => `zz${history.word}`,
    'double retina': (history) => `${history.size.replace(/_2x$/u, '')}_2x_2x`,
    'original retina': () => 'original_2x',
    't_ prefix': (history) => `t_${history.size}`,
    'upper case': (history) => history.size.toUpperCase(),
    'trailing space': (history) => `${history.size} `,
    empty: () => '',
    'bare retina': () => '_2x',
    'prototype key': (history) => (history.word.length % 2 === 0 ? 'toString' : '__proto__'),
    'not a string': (history) => [undefined, null, 720, ['thumb']][history.word.length % 4],
    'string impersonator': (history) => impersonate(history.size),
}
const spelledSize = (history: ValidationHistory): unknown => SPELLED_SIZES[history.sizeSpelling](history)

const isDocumentedSize = (size: unknown): boolean => typeof size === 'string' && SIZES.includes(size)

const SPELLED_FORMATS: Record<(typeof FORMAT_SPELLINGS)[number], (history: ValidationHistory) => Spelled> = {
    valid: (history) => spelledFormatChoice(history.format),
    gif: () => 'gif',
    jpeg: () => 'jpeg',
    'upper case': (history) => chosenFormat(history.format).toUpperCase(),
    empty: () => '',
    'prototype key': () => 'toString',
}
const spelledFormat = (history: ValidationHistory): Spelled => SPELLED_FORMATS[history.formatSpelling](history)
const isValidFormat = (format: Spelled): boolean =>
    format === ABSENT || format === undefined || (typeof format === 'string' && FORMATS.includes(format))

const SPELLED_BASES: Record<(typeof BASE_SPELLINGS)[number], (history: ValidationHistory) => Spelled> = {
    valid: (history) => spelledBaseChoice(history.base),
    empty: () => '',
    blank: () => ' \t ',
    'not a string': (history) => [42, true, { href: writtenBase(history.base) }][history.word.length % 3],
    // A String object passes every string method but is not a string.
    'String object': (history) => new String(writtenBase(history.base)),
    'other scheme': (history) =>
        writtenBase({ ...history.base, scheme: 'https:', upperScheme: false }).replace(
            /^https:/u,
            history.word.length % 2 === 0 ? 'ftp:' : 'javascript:',
        ),
    credentials: (history) => writtenBase(history.base).replace('//', '//user:pass@'),
    'user only': (history) => writtenBase(history.base).replace('//', '//user@'),
    query: (history) => `${writtenBase(history.base)}?x=1`,
    'empty query': (history) => `${writtenBase(history.base)}?`,
    fragment: (history) => `${writtenBase(history.base)}#x`,
    'empty fragment': (history) => `${writtenBase(history.base)}#`,
    unparsable: (history) => (history.word.length % 2 === 0 ? 'not a url' : `${history.base.host}${history.base.path}`),
    'no host': (history) => `${history.base.scheme}//`,
    'protocol-relative': (history) => writtenBase(history.base).slice(writtenBase(history.base).indexOf('//')),
}
const spelledBase = (history: ValidationHistory): Spelled => SPELLED_BASES[history.baseSpelling](history)

const VALIDATION_INPUTS: Record<(typeof INPUT_KINDS)[number], (history: ValidationHistory) => unknown> = {
    id: (history) => history.id,
    url: (history) => `//${CDN_HOST}${CDN_PATH}/t_thumb/${history.id}.jpg`,
    missing: () => undefined,
    untrusted: (history) => ` ${history.id}`,
}
const validationInput = (history: ValidationHistory): unknown => VALIDATION_INPUTS[history.input](history)
const throwsFor = (history: ValidationHistory): boolean =>
    !isDocumentedSize(spelledSize(history)) ||
    !isValidFormat(spelledFormat(history)) ||
    !VALID_BASE_SPELLINGS.has(history.baseSpelling)

oracleProperty<ValidationHistory, { readonly throws: boolean }>({
    id: 'images/invalid-options-throw',
    owns: ['src/images.ts'],
    law: {
        statement:
            "For every reference (an image_id, an IGDB image URL, a missing value or an untrusted string), igdbImageUrl(reference, size, { format, baseURL }) throws TypeError exactly when size is not one of the documented preset strings (ten base sizes, their '_2x' variants, and 'original'; a non-string or a string-like object is never a preset), a format is given that is not 'jpg', 'png' or 'webp', or a baseURL is given that is not a non-empty absolute http: or https: URL string without credentials, query or fragment; otherwise it does not throw.",
        authority:
            'README.md "Image URLs" ("invalid sizes, formats, or baseURL values throw TypeError"); JSDoc of igdbImageUrl ("@throws {TypeError} When size, format, or baseURL is invalid"); the public IgdbImageSize and IgdbImageFormat types in src/images.ts; tests/images.test.ts "throws TypeError for an unknown size or format" ("Size is validated even when the image is missing"), "supports a custom baseURL and rejects invalid baseURL values" and "rejects trailing ?/# in baseURL".',
        limits: 'A null format or baseURL is outside IgdbImageUrlOptions and is not generated. Which rule a call with several broken options reports, and the message text, are not part of the law.',
    },
    histories: {
        arbitrary: fc.record({
            input: fc.constantFrom(...INPUT_KINDS),
            id: imageId,
            // Valid spellings weigh more, so a broken option is often the only broken one.
            sizeSpelling: mostlyValid('documented', SIZE_SPELLINGS),
            size: documentedSize,
            word: fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'.split('')), maxLength: 12 }),
            formatSpelling: mostlyValid('valid', FORMAT_SPELLINGS),
            format: validFormat,
            baseSpelling: mostlyValid('valid', BASE_SPELLINGS),
            base: baseParts(BASE_HOSTS),
        }),
        runs: 150,
        fixedSeeds: SEEDS,
        states: [
            'unknown size, missing reference',
            'unknown format',
            'invalid base, missing reference',
            'invalid base only',
            'prototype-named size',
            'non-string size',
            'string-like size',
            'String object base',
            'valid size, format and base',
        ],
        constructed: [
            {
                name: 'unknown size, missing reference',
                enters: ['unknown size, missing reference'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    input: 'missing',
                    sizeSpelling: 't_ prefix',
                    formatSpelling: 'valid',
                    baseSpelling: 'valid',
                }),
            },
            {
                name: 'unknown format',
                enters: ['unknown format'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    sizeSpelling: 'documented',
                    formatSpelling: 'jpeg',
                    baseSpelling: 'valid',
                }),
            },
            {
                name: 'invalid base, missing reference',
                enters: ['invalid base, missing reference', 'invalid base only'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    input: 'missing',
                    sizeSpelling: 'documented',
                    formatSpelling: 'valid',
                    baseSpelling: 'empty query',
                }),
            },
            {
                name: 'invalid base only',
                enters: ['invalid base only'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    input: 'id',
                    sizeSpelling: 'documented',
                    formatSpelling: 'valid',
                    baseSpelling: 'user only',
                }),
            },
            {
                name: 'prototype-named size',
                enters: ['prototype-named size'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    sizeSpelling: 'prototype key',
                }),
            },
            {
                name: 'non-string size',
                enters: ['non-string size'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    sizeSpelling: 'not a string',
                }),
            },
            {
                name: 'string-like size',
                enters: ['string-like size'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    sizeSpelling: 'string impersonator',
                    formatSpelling: 'valid',
                    baseSpelling: 'valid',
                }),
            },
            {
                name: 'String object base',
                enters: ['invalid base only', 'String object base'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    sizeSpelling: 'documented',
                    formatSpelling: 'valid',
                    baseSpelling: 'String object',
                }),
            },
            {
                name: 'valid size, format and base',
                enters: ['valid size, format and base'],
                build: (history: ValidationHistory): ValidationHistory => ({
                    ...history,
                    sizeSpelling: 'documented',
                    formatSpelling: 'valid',
                    baseSpelling: 'valid',
                }),
            },
        ],
    },
    reached: (plan) => {
        const sizeKnown = isDocumentedSize(spelledSize(plan))
        const formatKnown = isValidFormat(spelledFormat(plan))
        const baseKnown = VALID_BASE_SPELLINGS.has(plan.baseSpelling)
        return [
            ...(!sizeKnown && plan.input === 'missing' ? ['unknown size, missing reference'] : []),
            ...(sizeKnown && !formatKnown ? ['unknown format'] : []),
            ...(!baseKnown && plan.input === 'missing' ? ['invalid base, missing reference'] : []),
            ...(sizeKnown && formatKnown && !baseKnown ? ['invalid base only'] : []),
            ...(plan.sizeSpelling === 'prototype key' ? ['prototype-named size'] : []),
            ...(plan.sizeSpelling === 'not a string' ? ['non-string size'] : []),
            ...(plan.sizeSpelling === 'string impersonator' ? ['string-like size'] : []),
            ...(sizeKnown && formatKnown && plan.baseSpelling === 'String object' ? ['String object base'] : []),
            ...(sizeKnown && formatKnown && baseKnown ? ['valid size, format and base'] : []),
        ]
    },
    // The model: membership in the documented tables and the base URL rule decide the throw; the reference plays no
    // part. A call that does not throw is judged here only as "not a throw"; its value is the other laws' business.
    model: (plan): { readonly throws: boolean } => ({ throws: throwsFor(plan) }),
    driver: (plan, observe) =>
        call(
            validationInput(plan),
            spelledSize(plan),
            spelledFormat(plan),
            spelledBase(plan),
            plan.base.emptyObject,
            observe,
        ),
    check: (_plan, observations, expected) => {
        const outcomes = observations
            .filter((entry) => entry.checkpoint === 'result')
            .map((entry) => entry.value as Outcome)
        return (
            differs(
                'result',
                'images/invalid-options-throw',
                outcomes.map((outcome) => ('threw' in outcome ? outcome.threw : 'returned')),
                [expected.throws ? 'TypeError' : 'returned'],
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'size checked only when there is an image',
            law: 'images/invalid-options-throw',
            history: { constructed: 'unknown size, missing reference' },
            corrupt: (trace) => replaceResult(trace, { returned: undefined }),
        },
        {
            // A guard that only asks whether the value behaves like a preset string.
            name: 'string-like size accepted',
            law: 'images/invalid-options-throw',
            history: { constructed: 'string-like size' },
            corrupt: (trace) => replaceResult(trace, { returned: undefined }),
        },
        {
            name: 'base checked only when there is an image',
            law: 'images/invalid-options-throw',
            history: { constructed: 'invalid base, missing reference' },
            corrupt: (trace) => replaceResult(trace, { returned: undefined }),
        },
        {
            // A guard that only asks whether the base behaves like a URL string.
            name: 'String object base accepted',
            law: 'images/invalid-options-throw',
            history: { constructed: 'String object base' },
            corrupt: (trace) => replaceResult(trace, { returned: undefined }),
        },
        {
            name: 'wrong error class',
            law: 'images/invalid-options-throw',
            history: { constructed: 'unknown format' },
            corrupt: (trace) => replaceResult(trace, { threw: 'RangeError' }),
        },
    ],
})
