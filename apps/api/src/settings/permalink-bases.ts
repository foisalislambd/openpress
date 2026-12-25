/**
 * Category/tag permalink bases (WordPress Settings > Permalinks).
 * Empty setting = the built-in base ('category' / 'tag'). A custom base
 * is a single lowercase slug segment; reserved first segments (admin,
 * api, feed, ...) and a base colliding with the other taxonomy's base
 * are rejected at save time so routing can never shadow core routes.
 */
export const RESERVED_BASES = new Set([
  'admin',
  'api',
  'feed',
  'search',
  'author',
  'date',
  'archive',
  'taxonomy',
  'uploads',
  'wp-json',
  'sitemap.xml',
  '_next',
  'login',
  'signup',
  'offline',
]);

const BASE_PATTERN = /^[a-z0-9][a-z0-9-]{0,60}$/;

/** Normalized base or null when invalid (empty string means default). */
export function normalizePermalinkBase(value: unknown): string | null {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return null;
  const base = value.trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  if (!base) return '';
  if (!BASE_PATTERN.test(base) || RESERVED_BASES.has(base)) return null;
  return base;
}

export function effectiveBase(value: unknown, fallback: 'category' | 'tag'): string {
  const normalized = normalizePermalinkBase(value);
  return normalized ? normalized : fallback;
}

/** Public archive path for a term, honoring the configured base. */
export function termArchivePath(
  kind: 'category' | 'tag',
  slug: string,
  bases: { categoryBase?: unknown; tagBase?: unknown },
): string {
  const base = effectiveBase(kind === 'category' ? bases.categoryBase : bases.tagBase, kind);
  return `/${base}/${encodeURIComponent(slug)}`;
}

export type BaseDecision =
  | { action: 'none' }
  | { action: 'rewrite'; slug: string }
  | { action: 'redirect'; to: string; statusCode: 301 };

/**
 * Routing decision for /{base}/{term} paths:
 * - custom base set: /{custom}/{term} rewrites to the built-in archive
 *   route, and the built-in /category/{term} (or /tag/{term}) redirects
 *   to the custom base so one canonical URL exists.
 * - no custom base: no decision (built-in route serves directly).
 */
export function permalinkBaseDecision(
  pathname: string,
  bases: { categoryBase?: unknown; tagBase?: unknown },
): BaseDecision {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length !== 2) return { action: 'none' };
  const [base, term] = segments;
  if (!/^[a-z0-9][a-z0-9-]{0,80}$/i.test(term)) return { action: 'none' };
  for (const kind of ['category', 'tag'] as const) {
    const custom = normalizePermalinkBase(kind === 'category' ? bases.categoryBase : bases.tagBase);
    if (!custom || custom === kind) continue;
    if (base === custom) return { action: 'rewrite', slug: `${kind}/${term}` };
    if (base === kind) {
      return { action: 'redirect', to: `/${custom}/${encodeURIComponent(term)}`, statusCode: 301 };
    }
  }
  return { action: 'none' };
}
