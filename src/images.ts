// Browser-safe IGDB image URL helpers. Keep this module free of imports so it builds as a standalone bundle.

const IMAGE_BASE_URL = 'https://images.igdb.com/igdb/image/upload'
const IMAGE_ID_PATTERN = /^[A-Za-z0-9]{1,64}$/u
const IMAGE_URL_PATTERN =
    /^(?:https?:)?\/\/images\.igdb\.com\/igdb\/image\/upload\/t_[A-Za-z0-9_]+\/([A-Za-z0-9]{1,64})\.(?:jpe?g|png|webp)$/u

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
}

function isValidSize(size: unknown): boolean {
    if (typeof size !== 'string') return false
    return size === 'original' || BASE_SIZES.has(size.endsWith('_2x') ? size.slice(0, -3) : size)
}

function extractImageId(input: unknown): string | undefined {
    return typeof input !== 'string'
        ? undefined
        : IMAGE_ID_PATTERN.test(input)
          ? input
          : IMAGE_URL_PATTERN.exec(input)?.[1]
}

/**
 * Build an `https://images.igdb.com` URL for an image at the given size.
 *
 * `input` is an `image_id` (such as `cover.image_id`) or an existing IGDB image URL (such as `cover.url`,
 * `//images.igdb.com/igdb/image/upload/t_thumb/co1wyy.jpg`), whose size is replaced.
 * Returns `undefined` for `null`, `undefined`, and values that are not a valid `image_id` or IGDB image URL,
 * so missing or untrusted values never produce a URL. Throws `TypeError` for an unknown `size` or `format`.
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
    const imageId = extractImageId(input)
    return imageId === undefined ? undefined : `${IMAGE_BASE_URL}/t_${size}/${imageId}.${format}`
}
