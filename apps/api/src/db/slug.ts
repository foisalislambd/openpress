import slugify from 'slugify';

/**
 * One slug policy for content, taxonomy, menus and modeling terms.
 * Latin text is transliterated; other scripts (Bangla, Arabic, CJK, ...)
 * keep their own letters instead of collapsing to "untitled".
 */

export const RESERVED_SLUGS = new Set([
  'admin',
  'api',
  'author',
  'blocks',
  'category',
  'comments',
  'content',
  'cron',
  'feed',
  'graphql',
  'health',
  'i18n',
  'login',
  'media',
  'menus',
  'modeling',
  'page',
  'permalinks',
  'post',
  'register',
  'rest',
  'rewrite',
  'search',
  'sitemap.xml',
  'tag',
  'taxonomy',
  'uploads',
  'widgets',
  'wp-admin',
  'wp-json',
  'wp-login',
  '_next',
  'robots.txt',
  'favicon.ico',
]);

export function isReservedSlug(slug: string) {
  return RESERVED_SLUGS.has(slug.toLowerCase());
}

const MAX_SLUG_LENGTH = 80;

export function slugBase(source: string, fallback = 'untitled'): string {
  const raw = String(source ?? '').normalize('NFKC').trim();
  const hasNonLatinLetters = /[^\u0000-\u024F]/.test(raw) && /\p{L}/u.test(raw);
  let slug: string;
  if (hasNonLatinLetters) {
    slug = raw
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
      .replace(/^-+|-+$/g, '');
  } else {
    slug = slugify(raw, { lower: true, strict: true });
  }
  slug = slug.slice(0, MAX_SLUG_LENGTH).replace(/-+$/g, '');
  return slug || fallback;
}

/** Next free candidate: base, base-2, base-3, ... Reserved bases are suffixed, never returned bare. */
export function slugCandidate(base: string, attempt: number): string {
  if (attempt <= 1) return isReservedSlug(base) ? `${base}-2` : base;
  const suffix = `-${attempt}`;
  return `${base.slice(0, MAX_SLUG_LENGTH - suffix.length).replace(/-+$/g, '')}${suffix}`;
}

export async function findUniqueSlug(
  source: string,
  fallback: string,
  exists: (slug: string) => Promise<boolean>,
): Promise<string> {
  const base = slugBase(source, fallback);
  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const candidate = slugCandidate(base, attempt);
    if (!(await exists(candidate))) return candidate;
  }
  // Practically unreachable; a timestamp suffix beats an unbounded loop.
  return `${base}-${Date.now().toString(36)}`;
}
