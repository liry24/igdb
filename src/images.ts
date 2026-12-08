// Browser-safe IGDB image URL helpers. Keep this module free of imports so it builds as a standalone bundle.

const DEFAULT_IMAGE_BASE_URL = 'https://images.igdb.com/igdb/image/upload'
const IMAGE_ID_PATTERN = /^[A-Za-z0-9]{1,64}$/u
const IMAGE_URL_PATTERN =
    /^(?:https?:)?\/\/images\.igdb\.com\/igdb\/image\/upload\/t_[A-Za-z0-9_]+\/([A-Za-z0-9]{1,64})\.(?:jpe?g|png|webp)$/u
const IMAGE_TAIL_PATTERN = /^\/t_[A-Za-z0-9_]+\/([A-Za-z0-9]{1,64})\.(?:jpe?g|png|webp)$/u

const BASE_SIZES: ReadonlySet<string> = /* @__PURE__ */ new Set([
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
])
const FORMATS: ReadonlySet<string> = /* @__PURE__ */ new Set(['jpg', 'png', 'webp'])

/** IGDB image size presets that also have a `_2x` (retina) variant. */
export type IgdbImageBaseSize =
    | 'cover_small'
    | 'cover_big'
    | 'screenshot_med'
    | 'screenshot_big'
    | 'screenshot_huge'
    | 'logo_med'
    | 'thumb'
    | 'micro'
    | '720p'
    | '1080p'

/** IGDB image size preset, a `_2x` retina variant, or `'original'`. */
export type IgdbImageSize = IgdbImageBaseSize | `${IgdbImageBaseSize}_2x` | 'original'

/** Image file format served by the IGDB image CDN. */
export type IgdbImageFormat = 'jpg' | 'png' | 'webp'

/** Options accepted by `igdbImageUrl()`. */
export interface IgdbImageUrlOptions {
    /** File format. Default: `'jpg'`. */
    readonly format?: IgdbImageFormat | undefined
    /** Base URL for IGDB image assets (for example an image proxy or custom CDN). Default: `'https://images.igdb.com/igdb/image/upload'`. */
    readonly baseURL?: string | undefined
}

function isValidSize(size: unknown): boolean {
    if (typeof size !== 'string') return false
    return size === 'original' || BASE_SIZES.has(size.endsWith('_2x') ? size.slice(0, -3) : size)
}

function normalizeBaseURL(value: string | undefined): string {
    if (value === undefined) return DEFAULT_IMAGE_BASE_URL
    if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError('baseURL must be a non-empty HTTP(S) URL string.')
    }
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        throw new TypeError('baseURL must be a valid HTTP(S) URL.')
    }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        throw new TypeError('baseURL must use http: or https: without embedded credentials.')
    }
    if (parsed.search || parsed.hash) {
        throw new TypeError('baseURL must not include query parameters or a hash fragment.')
    }
    return parsed.toString().replace(/\/+$/, '')
}

function extractImageId(input: unknown, baseURL: string): string | undefined {
    if (typeof input !== 'string') return undefined
    if (IMAGE_ID_PATTERN.test(input)) return input
    const standardMatch = IMAGE_URL_PATTERN.exec(input)
    if (standardMatch) return standardMatch[1]
    if (baseURL !== DEFAULT_IMAGE_BASE_URL && input.startsWith(baseURL)) {
        const tailMatch = IMAGE_TAIL_PATTERN.exec(input.slice(baseURL.length))
        if (tailMatch) return tailMatch[1]
    }
    return undefined
}

/**
 * Build an IGDB image CDN URL (or custom `baseURL` proxy URL) for an image at the given size.
 *
 * `input` is an `image_id` (such as `cover.image_id`), an existing IGDB image URL (such as `cover.url`,
 * `//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg`), or a URL matching `options.baseURL`,
 * whose size is replaced. Returns `undefined` for `null`, `undefined`, and values that are not a valid
 * `image_id` or matching image URL, so missing or untrusted values never produce a URL.
 *
 * @param input - IGDB `image_id` or existing image URL.
 * @param size - Target IGDB image size preset (including `_2x` variants and `'original'`).
 * @param options - Optional `format` (`'jpg' | 'png' | 'webp'`) and `baseURL` override.
 * @returns The constructed image URL, or `undefined` when `input` is missing or unrecognized.
 * @throws {TypeError} When `size`, `format`, or `baseURL` is invalid.
 * @example
 * ```ts
 * igdbImageUrl(game.cover?.image_id, 'cover_big_2x', {
 *   format: 'webp',
 *   baseURL: 'https://cdn.example.com/igdb/image/upload',
 * })
 * ```
 * @see https://api-docs.igdb.com/#images
 */
export function igdbImageUrl(
    input: string | null | undefined,
    size: IgdbImageSize,
    options?: IgdbImageUrlOptions,
): string | undefined {
    if (!isValidSize(size)) {
        throw new TypeError(`Unknown IGDB image size: ${size}.`)
    }
    const format = options?.format ?? 'jpg'
    if (!FORMATS.has(format)) {
        throw new TypeError(`Unknown IGDB image format: ${format}.`)
    }
    const baseURL = normalizeBaseURL(options?.baseURL)
    const imageId = extractImageId(input, baseURL)
    return imageId === undefined ? undefined : `${baseURL}/t_${size}/${imageId}.${format}`
}
