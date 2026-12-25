import { compareVersions } from './package-signature';

/**
 * Pure package-validation helpers for plugin zip installs. Kept side-effect
 * free so they can be unit-tested without a filesystem or database.
 */

export interface ZipEntryInfo {
  entryName: string;
  isDirectory?: boolean;
  /** Unix file mode from external attributes, when the zip carries it. */
  attr?: number;
  header?: {
    size?: number;
    compressedSize?: number;
  };
}

export const MAX_PLUGIN_ZIP_ENTRIES = 2000;
export const MAX_PLUGIN_ZIP_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_PLUGIN_ZIP_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_PLUGIN_ZIP_RATIO = 100;
export const MAX_PLUGIN_ZIP_PATH_LENGTH = 240;
export const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;

/** Normalize a zip entry name for duplicate/traversal checks. */
export function normalizeZipEntryName(entryName: string) {
  return entryName
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/$/, '');
}

/**
 * Validate a plugin zip's central directory BEFORE anything is extracted:
 * duplicate normalized entries (the review/signature bypass), entry count,
 * per-file and total uncompressed size, compression ratio (zip bombs),
 * traversal/absolute/backslash paths, and symlink entries.
 * Returns an error message, or null when the package shape is acceptable.
 */
export function validatePluginZipEntries(entries: ZipEntryInfo[]): string | null {
  if (!Array.isArray(entries) || entries.length === 0) return 'Zip is empty';
  if (entries.length > MAX_PLUGIN_ZIP_ENTRIES) {
    return `Zip has too many entries (${entries.length} > ${MAX_PLUGIN_ZIP_ENTRIES})`;
  }
  const seen = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    const raw = String(entry?.entryName ?? '');
    if (!raw || raw.includes('\0')) return 'Zip contains an entry with an invalid name';
    if (raw.includes('\\')) return `Zip entry "${raw}" uses backslash separators`;
    if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) return `Zip entry "${raw}" is an absolute path`;
    const normalized = normalizeZipEntryName(raw);
    if (!normalized) continue;
    if (normalized.length > MAX_PLUGIN_ZIP_PATH_LENGTH) return `Zip entry path is too long: "${raw}"`;
    const segments = normalized.split('/');
    if (segments.some((segment) => segment === '..' || segment === '.')) {
      return `Zip entry "${raw}" contains a traversal segment`;
    }
    if (segments.length > 12) return `Zip entry "${raw}" is nested too deeply`;
    // Duplicate normalized names defeat install review: the manifest that
    // was reviewed must be the only one that can be extracted.
    const key = normalized.toLowerCase();
    if (seen.has(key)) return `Zip contains duplicate entry "${normalized}"`;
    seen.add(key);
    // Unix symlink entries (mode 0o120000 in the high attribute bits).
    if (typeof entry.attr === 'number' && ((entry.attr >>> 16) & 0o170000) === 0o120000) {
      return `Zip entry "${raw}" is a symlink`;
    }
    if (entry.isDirectory) continue;
    const size = entry.header?.size;
    const compressed = entry.header?.compressedSize;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
      return `Zip entry "${raw}" has no trustworthy uncompressed size`;
    }
    if (size > MAX_PLUGIN_ZIP_FILE_BYTES) {
      return `Zip entry "${raw}" is too large when extracted (${size} bytes)`;
    }
    total += size;
    if (total > MAX_PLUGIN_ZIP_TOTAL_BYTES) {
      return `Zip extracts to more than ${MAX_PLUGIN_ZIP_TOTAL_BYTES} bytes`;
    }
    if (
      typeof compressed === 'number' &&
      compressed > 0 &&
      size > 1024 * 1024 &&
      size / compressed > MAX_PLUGIN_ZIP_RATIO
    ) {
      return `Zip entry "${raw}" has a suspicious compression ratio`;
    }
  }
  return null;
}

/** Canonical JSON (sorted keys) for deep-equality of reviewed vs on-disk manifests. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function manifestsDeepEqual(left: unknown, right: unknown) {
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * History directory names are `<version>-<timestampMs>`. Order newest first
 * by the numeric timestamp (never lexicographically: 1.9.0 sorts after
 * 1.10.0 as text), breaking ties by semver.
 */
export function sortPluginHistoryNewestFirst(names: string[]) {
  const parse = (name: string) => {
    const match = /^(.*)-(\d+)$/.exec(name);
    return {
      name,
      version: match ? match[1] : name,
      timestamp: match ? Number(match[2]) : 0,
    };
  };
  return [...names].sort((a, b) => {
    const left = parse(a);
    const right = parse(b);
    if (left.timestamp !== right.timestamp) return right.timestamp - left.timestamp;
    return compareVersions(right.version, left.version);
  });
}

export const MAX_PLUGIN_HISTORY = 5;
