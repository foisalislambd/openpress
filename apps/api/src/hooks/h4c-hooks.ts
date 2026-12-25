import { compareVersions } from '../extensions/package-signature';

/**
 * Pure validation helpers for hooks wave H4 slice C
 * (theme / plugin-updates / import-export / site / privacy / i18n).
 *
 * Semantics, uniform across the slice:
 * - List filters (`themes.allowed`, `updates.plugins`, `updates.themes`)
 *   are subset-only: returned entries are intersected against the core
 *   list by id and the CORE objects are what survive, so a plugin can
 *   narrow/reorder a notice list but never invent an entry, a version,
 *   or a download URL.
 * - `updates.core` can only null out or downgrade the core notice: a
 *   returned version newer than the one core found falls back to core.
 * - `site.initialized` is deny-only: false is honoured, true is only
 *   honoured when core already says true (no faking an installed site).
 * - Locale / translated-string results are validated and fall back to
 *   the core value on garbage.
 * - Action payloads carry ids and counts only — never export/import
 *   payload data, emails, or file contents.
 */

const LOCALE_RE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Strict locale tag check: normalized tag, or null when invalid. */
export function validLocaleTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value.trim().toLowerCase().replace(/_/g, '-').slice(0, 35);
  return LOCALE_RE.test(tag) ? tag : null;
}

/** Validated locale tag (lowercase, `-` separated) or the fallback. */
export function validateLocaleTag(value: unknown, fallback = 'en'): string {
  return validLocaleTag(value) ?? validLocaleTag(fallback) ?? 'en';
}

/** Translated string result: non-empty string, capped, else core text. */
export function validateTranslated(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = value.slice(0, 5000);
  return text.trim() ? text : fallback;
}

/**
 * Subset-only id list: keep ids that exist in `original` (deduped, in
 * the order the filter returned them). Non-array results fall back to
 * the full core list.
 */
export function subsetIds(filtered: unknown, original: readonly string[]): string[] {
  if (!Array.isArray(filtered)) return [...original];
  const allowed = new Set(original);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of filtered.slice(0, original.length)) {
    const id =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? (entry as { id?: unknown }).id
          : undefined;
    if (typeof id !== 'string' || seen.has(id) || !allowed.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Subset-only update list. The full installed list stays visible (an
 * updates screen must not lose rows); entries the filter dropped keep
 * their row but lose their `available` notice. Entries are matched by
 * id against core objects, so returned versions/URLs are ignored.
 */
export function suppressDroppedUpdates<T extends { id: string; available: unknown }>(
  filtered: unknown,
  original: readonly T[],
): T[] {
  if (!Array.isArray(filtered)) return [...original];
  const kept = new Set(subsetIds(filtered, original.map((entry) => entry.id)));
  return original.map((entry) =>
    kept.has(entry.id) || entry.available == null ? entry : { ...entry, available: null },
  );
}

export interface CoreUpdateNotice {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  [key: string]: unknown;
}

/**
 * `updates.core` result validation. A plugin may:
 * - return null/false to suppress the notice entirely, or
 * - return an object whose `latestVersion` is a valid version no newer
 *   than the one core found (downgrade the notice; the release URL is
 *   dropped unless the version is unchanged, since core cannot vouch
 *   for a URL for a version it did not find).
 * Anything else (including inventing a newer version) falls back to
 * the core notice untouched.
 */
export function validateCoreUpdate<T extends CoreUpdateNotice>(filtered: unknown, core: T): T {
  if (filtered === null || filtered === false) {
    return { ...core, latestVersion: null, updateAvailable: false, releaseUrl: null };
  }
  if (!filtered || typeof filtered !== 'object' || Array.isArray(filtered)) return core;
  const latest = (filtered as { latestVersion?: unknown }).latestVersion;
  if (latest === null) {
    return { ...core, latestVersion: null, updateAvailable: false, releaseUrl: null };
  }
  if (typeof latest !== 'string' || !VERSION_RE.test(latest)) return core;
  if (!core.latestVersion) return core; // core found nothing: cannot invent an update
  if (compareVersions(latest, core.latestVersion) > 0) return core;
  return {
    ...core,
    latestVersion: latest,
    updateAvailable: compareVersions(core.currentVersion, latest) < 0,
    releaseUrl: latest === core.latestVersion ? core.releaseUrl : null,
  };
}

/** `updates.before_auto` veto: only an explicit false-ish result vetoes. */
export function autoUpdateVetoed(filtered: unknown): boolean {
  if (filtered === false) return true;
  if (filtered && typeof filtered === 'object' && !Array.isArray(filtered)) {
    const row = filtered as { ok?: unknown; allow?: unknown };
    return row.ok === false || row.allow === false;
  }
  return false;
}

/**
 * Deny-only boolean (`site.initialized`): false is honoured, true is
 * honoured only when core already says true, garbage falls back to core.
 */
export function denyOnlyBoolean(filtered: unknown, core: boolean): boolean {
  if (filtered === false) return false;
  if (filtered === true) return core;
  return core;
}

/** Counts-only payload shaping: finite non-negative integers, capped keys. */
export function sanitizeCounts(input: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(input).slice(0, 32)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key)) continue;
    const count = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(count) || count < 0) continue;
    out[key] = Math.min(Math.floor(count), Number.MAX_SAFE_INTEGER);
  }
  return out;
}
