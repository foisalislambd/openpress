/**
 * Per-user UI preferences, stored as one `user_meta` row (`ui_prefs`).
 *
 * Pure helpers: the service owns persistence, this file owns shape.
 * - Top-level keys are whitelisted; unknown keys are dropped, not stored.
 * - Values must be plain JSON data (no functions, no class instances),
 *   nesting is depth-capped, and `__proto__` / `constructor` /
 *   `prototype` keys are rejected at any depth so merging can never
 *   pollute prototypes.
 * - The stored JSON is size-capped at 16 KB.
 * - Merge semantics: plain objects merge recursively, arrays and scalars
 *   replace, and an explicit `null` deletes the key.
 */

export const USER_PREFS_META_KEY = 'ui_prefs';
export const USER_PREFS_MAX_BYTES = 16 * 1024;
export const USER_PREFS_KEYS = [
  'screenOptions',
  'colorScheme',
  'adminTheme',
  'editor',
  'dashboard',
  'sidebar',
  'listPerPage',
  'locale',
  'timezone',
  'mediaLibrary',
  'accessibility',
  // Keys the admin shell actually sends (theme + per-screen options).
  'theme',
  'screens',
] as const;

const ALLOWED = new Set<string>(USER_PREFS_KEYS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 6;
const MAX_KEY_LENGTH = 64;

export class UserPrefsError extends Error {}

type Prefs = Record<string, unknown>;

function isPlainObject(value: unknown): value is Prefs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new UserPrefsError('Preferences must be JSON data');
    return value;
  }
  if (depth > MAX_DEPTH) throw new UserPrefsError('Preferences are nested too deeply');
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (isPlainObject(value)) {
    const out: Prefs = {};
    for (const [key, item] of Object.entries(value)) {
      if (key.length > MAX_KEY_LENGTH || FORBIDDEN_KEYS.has(key)) {
        throw new UserPrefsError(`Invalid preference key: ${key.slice(0, 32)}`);
      }
      if (item === undefined) continue;
      out[key] = sanitizeValue(item, depth + 1);
    }
    return out;
  }
  throw new UserPrefsError('Preferences must be JSON data');
}

function assertSize(prefs: Prefs) {
  if (Buffer.byteLength(JSON.stringify(prefs), 'utf8') > USER_PREFS_MAX_BYTES) {
    throw new UserPrefsError('Preferences are too large (16 KB max)');
  }
}

/**
 * Validate an incoming prefs patch: must be a plain object; only
 * whitelisted top-level keys survive. Throws UserPrefsError otherwise.
 */
export function sanitizePrefsPatch(input: unknown): Prefs {
  if (!isPlainObject(input)) throw new UserPrefsError('Preferences must be an object');
  const patch: Prefs = {};
  for (const [key, value] of Object.entries(input)) {
    if (!ALLOWED.has(key) || value === undefined) continue;
    patch[key] = sanitizeValue(value, 1);
  }
  assertSize(patch);
  return patch;
}

/** Stored value -> safe prefs object (anything malformed becomes {}). */
export function sanitizeStoredPrefs(input: unknown): Prefs {
  try {
    return sanitizePrefsPatch(input);
  } catch {
    return {};
  }
}

function mergeInto(target: Prefs, patch: Prefs): Prefs {
  const out: Prefs = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key];
    } else if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = mergeInto(out[key] as Prefs, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Merge a validated patch into the current prefs. The merged result is
 * size-capped too, so repeated small patches cannot grow past 16 KB.
 */
export function mergeUserPrefs(current: unknown, patch: unknown): Prefs {
  const merged = mergeInto(sanitizeStoredPrefs(current), sanitizePrefsPatch(patch));
  assertSize(merged);
  return merged;
}
