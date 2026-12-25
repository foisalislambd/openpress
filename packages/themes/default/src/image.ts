// Responsive-image helpers for the default theme. Pure and dependency-free:
// callers pass the shared safeMediaUrl-based sanitizer for srcset candidates.
//
// Derivative naming mirrors the API media pipeline: for an uploaded
// /uploads/photo.jpg it writes photo-thumbnail.jpg (150w), photo-medium.jpg
// (300w) and photo-large.jpg (1024w) — each only when the original is wider
// than that size — plus photo-{size}.webp / photo-{size}.avif. Widths are
// the API defaults; sites that changed thumbnailSize/mediumSize/largeSize
// settings should rely on API-provided srcset fields instead of derivation,
// which is why derivation only happens when no srcset field is present and
// the original width is known (so non-existent variants are never emitted).

export type UrlSanitizer = (url: string) => string | undefined;

export interface ImageSources {
  srcSet?: string;
  webpSrcSet?: string;
  avifSrcSet?: string;
  width?: number;
  height?: number;
}

const VARIANT_SIZES = [
  { name: 'thumbnail', width: 150 },
  { name: 'medium', width: 300 },
  { name: 'large', width: 1024 },
] as const;

const RASTER_EXT = /\.(jpe?g|png|webp|avif)$/i;

/** Sanitize a srcset string candidate by candidate; '' when nothing survives. */
export function cleanSrcSet(value: unknown, sanitize: UrlSanitizer): string {
  if (typeof value !== 'string' || !value) return '';
  return value
    .split(',')
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .map((candidate) => {
      const [url, descriptor] = candidate.split(/\s+/, 2);
      const safe = sanitize(url);
      if (!safe) return '';
      return descriptor && /^[0-9]+(\.[0-9]+)?(w|x)$/.test(descriptor)
        ? `${safe} ${descriptor}`
        : safe;
    })
    .filter(Boolean)
    .join(', ');
}

function positiveInt(value: unknown): number | undefined {
  const num = Math.floor(Number(value));
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

/**
 * Derive variant srcsets from an uploaded-media URL. Returns empty sources
 * unless the URL matches the known /uploads/ pattern, carries no query
 * string (signed URLs must not be rewritten), is not itself a variant, and
 * the original width is known.
 */
export function deriveVariantSrcSets(src: string, width: unknown): ImageSources {
  const originalWidth = positiveInt(width);
  if (!originalWidth || !src || src.includes('?') || src.includes('#')) return {};
  const match = /^(.*\/uploads\/[^/]+?)(\.[a-z0-9]+)$/i.exec(src);
  if (!match || !RASTER_EXT.test(match[2])) return {};
  const [, stem, ext] = match;
  if (/-(thumbnail|medium|large)$/.test(stem)) return {};

  const variants = VARIANT_SIZES.filter((size) => originalWidth > size.width);
  if (!variants.length) return {};
  const build = (suffix: string, includeOriginal: boolean) =>
    [
      ...variants.map((size) => `${stem}-${size.name}${suffix} ${size.width}w`),
      ...(includeOriginal ? [`${src} ${originalWidth}w`] : []),
    ].join(', ');
  return {
    srcSet: build(ext, true),
    // Mirrors the API's buildSrcSet: the original file only joins the
    // original-format srcset, never the webp/avif ones.
    webpSrcSet: build('.webp', false),
    avifSrcSet: build('.avif', false),
  };
}

/**
 * Resolve responsive sources from API/block fields, falling back to derived
 * variants. Recognised field spellings (first present wins):
 * srcset|srcSet, webpSrcset|webp, avifSrcset|avif, width, height — plus the
 * cover-prefixed variants used on content (coverSrcset, coverWebpSrcset,
 * coverAvifSrcset, coverWidth, coverHeight, coverImageSrcset, ...).
 */
export function imageSources(
  src: string,
  fields: Record<string, unknown> | undefined,
  sanitize: UrlSanitizer,
): ImageSources {
  const f = fields ?? {};
  const width = positiveInt(f.width ?? f.coverWidth ?? f.coverImageWidth);
  const height = positiveInt(f.height ?? f.coverHeight ?? f.coverImageHeight);
  const srcSet = cleanSrcSet(
    f.srcset ?? f.srcSet ?? f.coverSrcset ?? f.coverImageSrcset,
    sanitize,
  );
  const webpSrcSet = cleanSrcSet(
    f.webpSrcset ?? f.webp ?? f.coverWebpSrcset ?? f.coverImageWebpSrcset,
    sanitize,
  );
  const avifSrcSet = cleanSrcSet(
    f.avifSrcset ?? f.avif ?? f.coverAvifSrcset ?? f.coverImageAvifSrcset,
    sanitize,
  );
  if (srcSet || webpSrcSet || avifSrcSet) {
    return {
      srcSet: srcSet || undefined,
      webpSrcSet: webpSrcSet || undefined,
      avifSrcSet: avifSrcSet || undefined,
      width,
      height,
    };
  }
  return { ...deriveVariantSrcSets(src, width), width, height };
}

const SIZES_LENGTH = /^\d+(\.\d+)?(px|vw|vh|em|rem|%|ch)$/;
const SIZES_PART =
  /^(\((min|max)-width:\s*\d+(\.\d+)?(px|em|rem)\)\s+)?\d+(\.\d+)?(px|vw|vh|em|rem|%|ch)$/;

/** A sizes attribute from block props when it looks like one, else fallback. */
export function imageSizes(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const sizes = value.trim();
  if (!sizes || sizes.length > 200) return fallback;
  const parts = sizes.split(',').map((part) => part.trim());
  return parts.every((part) => SIZES_PART.test(part) || SIZES_LENGTH.test(part))
    ? sizes
    : fallback;
}
