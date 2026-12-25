/**
 * Pure profile helpers: author slug derivation and website validation.
 * Kept dependency-free so the rules are unit-testable without a database.
 */

/** Slug base from a name or email local part (Bangla/unicode kept readable). */
export function authorSlugBase(value: string): string {
  const base = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return base || 'author';
}

/**
 * Pick the first free slug: base, base-2, base-3, ... The caller supplies
 * the taken set (or checks each candidate against the database).
 */
export function uniqueAuthorSlug(base: string, taken: ReadonlySet<string>): string {
  const root = authorSlugBase(base);
  if (!taken.has(root)) return root;
  for (let suffix = 2; suffix <= 1000; suffix += 1) {
    const candidate = `${root}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${root}-${Date.now().toString(36)}`;
}

/**
 * A profile website must be an absolute http(s) URL. Returns the
 * normalized URL, or null when empty/invalid (javascript:, data:, and
 * protocol-relative values are rejected).
 */
export function normalizeWebsite(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  if (raw.length > 500) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname.includes('.') && url.hostname !== 'localhost') return null;
  return url.toString();
}

/** Display name precedence: explicit display name, nickname, then name. */
export function publicDisplayName(user: {
  displayName?: string | null;
  nickname?: string | null;
  name: string;
}): string {
  return user.displayName?.trim() || user.nickname?.trim() || user.name;
}
