export interface SizeDimension {
  width: number;
  /** 0/undefined = proportional to width. */
  height?: number;
  /** Hard-crop to width x height (WP thumbnail crop). */
  crop?: boolean;
}

export interface SizeSpec {
  thumbnail: number | SizeDimension;
  medium: number | SizeDimension;
  large: number | SizeDimension;
}

export interface PlannedSize {
  name: keyof SizeSpec;
  width: number;
  height?: number;
  crop?: boolean;
}

export function sizeDimension(value: number | SizeDimension | undefined, fallback: number): SizeDimension {
  if (typeof value === 'number') return { width: value > 0 ? value : fallback };
  const width = value && Number.isFinite(value.width) && value.width > 0 ? value.width : fallback;
  const height =
    value && Number.isFinite(value.height) && (value.height ?? 0) > 0
      ? Math.round(value.height as number)
      : undefined;
  return { width: Math.round(width), height, crop: Boolean(value?.crop && height) };
}

/**
 * Build the SizeSpec from stored settings (media settings screen):
 * thumbnailSize/mediumSize/largeSize widths, *Height (0 = proportional)
 * and *Crop flags. Defaults mirror WP (150x150 crop, 300, 1024).
 */
export function sizeSpecFromSettings(stored: Record<string, unknown>): SizeSpec {
  const num = (key: string, fallback: number) => {
    const value = Number(stored[key]);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
  };
  const height = (key: string, fallback: number) => {
    if (!(key in stored)) return fallback || undefined;
    const value = Number(stored[key]);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
  };
  return {
    thumbnail: {
      width: num('thumbnailSize', 150),
      height: height('thumbnailHeight', 150),
      crop: stored.thumbnailCrop !== false,
    },
    medium: {
      width: num('mediumSize', 300),
      height: height('mediumHeight', 0),
      crop: stored.mediumCrop === true,
    },
    large: {
      width: num('largeSize', 1024),
      height: height('largeHeight', 0),
      crop: stored.largeCrop === true,
    },
  };
}

export type DerivativeFormat = 'webp' | 'avif';

export interface SizeDerivative {
  url: string;
  width: number;
  height: number;
  filename: string;
  formats?: Partial<Record<DerivativeFormat, { url: string; filename: string }>>;
}

/**
 * Modern-format derivatives to generate for an upload, based on the
 * sniffed MIME type. Only raster images qualify (never SVG or other
 * types); a format the original already is gets skipped because the
 * resized variants already carry it.
 */
export function derivativeFormatsFor(mimeType: string): DerivativeFormat[] {
  switch (mimeType) {
    case 'image/jpeg':
    case 'image/png':
    case 'image/gif':
      return ['webp', 'avif'];
    case 'image/webp':
      return ['avif'];
    case 'image/avif':
      return ['webp'];
    default:
      return [];
  }
}

/** `<stem>-<size>.<format>`, e.g. `hero-large.webp`, `hero-full.avif`. */
export function derivativeFilename(stem: string, sizeName: string, format: DerivativeFormat) {
  return `${stem}-${sizeName}.${format}`;
}

/** Resized-variant filename; GIF variants are stills, so they become PNG. */
export function sizeVariantFilename(stem: string, sizeName: string, originalExt: string) {
  return `${stem}-${sizeName}${originalExt === '.gif' ? '.png' : originalExt}`;
}

/**
 * Flat derivative list for API responses: one entry per stored size
 * (including `full` when present) with its modern-format URLs, so
 * clients need not dig through the sizes map. Existing response fields
 * are untouched; this is additive.
 */
export function presentDerivatives(sizes: Record<string, SizeDerivative> | null | undefined) {
  return Object.entries(sizes ?? {})
    .filter(([, size]) => size && typeof size.url === 'string')
    .map(([name, size]) => ({
      size: name,
      url: size.url,
      width: size.width,
      height: size.height,
      webp: size.formats?.webp?.url ?? null,
      avif: size.formats?.avif?.url ?? null,
    }))
    .sort((a, b) => a.width - b.width);
}

export function plannedSizes(
  originalWidth: number,
  widths: SizeSpec,
  originalHeight?: number,
): PlannedSize[] {
  const planned: PlannedSize[] = [];
  for (const name of ['thumbnail', 'medium', 'large'] as const) {
    const dimension = sizeDimension(widths[name], 0);
    const { width, height, crop } = dimension;
    if (!Number.isFinite(width) || width <= 0) continue;
    // A cropped size also generates when only the height exceeds the
    // original (wide-but-short images still get their thumbnail).
    const widthFits = originalWidth > width;
    const heightFits = Boolean(
      crop && height && originalHeight && originalHeight > height && originalWidth >= width,
    );
    if (!widthFits && !heightFits) continue;
    planned.push({
      name,
      width,
      ...(height ? { height } : {}),
      ...(crop && height ? { crop: true } : {}),
    });
  }
  return planned;
}

/** sharp resize options for a planned size (crop = cover fit). */
export function resizeOptions(planned: PlannedSize) {
  if (planned.crop && planned.height) {
    return {
      width: planned.width,
      height: planned.height,
      fit: 'cover' as const,
      withoutEnlargement: true,
    };
  }
  if (planned.height) {
    return {
      width: planned.width,
      height: planned.height,
      fit: 'inside' as const,
      withoutEnlargement: true,
    };
  }
  return { width: planned.width, withoutEnlargement: true };
}

export function clampCrop(
  bounds: { width: number; height: number },
  crop: { x: number; y: number; width: number; height: number },
) {
  if (
    crop.width < 1 ||
    crop.height < 1 ||
    crop.x < 0 ||
    crop.y < 0 ||
    crop.x + crop.width > bounds.width ||
    crop.y + crop.height > bounds.height
  ) {
    return null;
  }
  return {
    left: Math.round(crop.x),
    top: Math.round(crop.y),
    width: Math.round(crop.width),
    height: Math.round(crop.height),
  };
}
