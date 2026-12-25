import { createHash } from 'crypto';

/**
 * OpenPress full-site backup format (our own; no WordPress/PHP anything).
 *
 * A backup is one JSON document: a manifest plus one row array per table.
 * It is SENSITIVE: user rows carry password hashes (flagged in the
 * manifest), so every download/restore requires admin step-up. Credential
 * tables that would let a leaked backup mint new sessions are never
 * exported: sessions, API keys, application passwords, TOTP secrets,
 * WebAuthn credentials, OAuth identities/codes, password-reset tokens,
 * webhook secrets and trusted signing keys stay out (documented in the
 * manifest's `excluded` list). After a restore, users keep their
 * passwords; API keys/app passwords must be re-created.
 */
export const BACKUP_FORMAT = 'openpress-backup';
export const BACKUP_FORMAT_VERSION = 1;

/**
 * Tables in foreign-key-safe INSERT order (parents first). Restore
 * deletes in the reverse order. Self-referencing rows (parentId) are
 * depth-sorted at restore time. Tables missing from a given install are
 * skipped on both export and restore.
 */
export const BACKUP_TABLES = [
  'sites',
  'roles',
  'users',
  'user_capabilities',
  'user_meta',
  'site_users',
  'settings',
  'site_options',
  'taxonomies',
  'post_types',
  'categories',
  'tags',
  'terms',
  'term_meta',
  'field_groups',
  'field_definitions',
  'media',
  'contents',
  'content_meta',
  '_ContentCategories',
  '_ContentTags',
  'content_terms',
  'media_terms',
  'revisions',
  'comments',
  'comment_meta',
  'nav_menus',
  'nav_menu_items',
  'menu_locations',
  'widget_instances',
  'patterns',
  'reusable_blocks',
  'redirects',
  'rewrite_rules',
  'cron_events',
  'i18n_strings',
  'gettext_entries',
  'plugin_records',
  'plugin_storage',
] as const;

export const BACKUP_EXCLUDED = [
  'user_sessions',
  'api_keys',
  'application_passwords',
  'user_totp',
  'webauthn_credentials',
  'webauthn_challenges',
  'oauth_identities',
  'oauth_codes',
  'password_reset_tokens',
  'auth_mfa_tickets',
  'auth_login_attempts',
  'webhooks',
  'webhook_deliveries',
  'trusted_keys',
  'audit_log',
  'backups',
] as const;

/** Settings keys that must never leave the server inside a backup. */
const SENSITIVE_SETTING_KEY = /secret|token|password|private|credential|api[-_]?key/i;

/**
 * Shared secret-looking settings-key check (backup redaction list).
 * Hook payloads reuse this so a key stripped from backups is also
 * never handed to a plugin filter.
 */
export function isSensitiveSettingKey(key: string): boolean {
  return SENSITIVE_SETTING_KEY.test(key);
}

export interface BackupDocument {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  createdAt: string;
  openpressVersion: string;
  sensitive: true;
  warnings: string[];
  excluded: string[];
  redactedSettings: string[];
  tables: Record<string, Record<string, unknown>[]>;
  mediaManifest: { id: string; filename: string; url: string; sizeBytes: number | null }[];
  checksum: string;
}

export function backupChecksum(tables: BackupDocument['tables']): string {
  return createHash('sha256').update(JSON.stringify(tables)).digest('hex');
}

/** Strip sensitive settings rows; returns the redacted key names. */
export function redactSettingsRows(
  rows: Record<string, unknown>[],
): { rows: Record<string, unknown>[]; redacted: string[] } {
  const redacted: string[] = [];
  const kept = rows.filter((row) => {
    const key = String(row.key ?? '');
    if (SENSITIVE_SETTING_KEY.test(key)) {
      redacted.push(key);
      return false;
    }
    return true;
  });
  return { rows: kept, redacted };
}

export function buildBackup(input: {
  openpressVersion: string;
  tables: Record<string, Record<string, unknown>[]>;
  createdAt?: Date;
}): BackupDocument {
  const tables: BackupDocument['tables'] = {};
  let redactedSettings: string[] = [];
  for (const table of BACKUP_TABLES) {
    const rows = input.tables[table];
    if (!Array.isArray(rows)) continue;
    if (table === 'settings') {
      const result = redactSettingsRows(rows);
      tables[table] = result.rows;
      redactedSettings = result.redacted;
    } else {
      tables[table] = rows;
    }
  }
  const mediaManifest = (tables.media ?? []).map((row) => ({
    id: String(row.id ?? ''),
    filename: String(row.filename ?? ''),
    url: String(row.url ?? ''),
    sizeBytes: typeof row.size === 'number' ? row.size : null,
  }));
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: (input.createdAt ?? new Date()).toISOString(),
    openpressVersion: input.openpressVersion,
    sensitive: true,
    warnings: [
      'Contains user password hashes. Store like a credential; anyone with this file can attack passwords offline.',
      'Sessions, API keys, application passwords, TOTP/passkey credentials and webhook secrets are not included and must be re-created after a restore.',
    ],
    excluded: [...BACKUP_EXCLUDED],
    redactedSettings,
    tables,
    mediaManifest,
    checksum: backupChecksum(tables),
  };
}

export interface BackupSummary {
  createdAt: string;
  openpressVersion: string;
  tables: { table: string; rows: number }[];
  totalRows: number;
  mediaFiles: number;
  checksumOk: boolean;
  warnings: string[];
}

/** Validate an untrusted backup document; throws Error with a plain reason. */
export function parseBackup(value: unknown): BackupDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Backup must be a JSON object');
  }
  const doc = value as Partial<BackupDocument>;
  if (doc.format !== BACKUP_FORMAT) throw new Error('Not an OpenPress backup file');
  if (doc.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(`Unsupported backup format version ${String(doc.formatVersion)}`);
  }
  if (!doc.tables || typeof doc.tables !== 'object' || Array.isArray(doc.tables)) {
    throw new Error('Backup has no tables');
  }
  for (const [table, rows] of Object.entries(doc.tables)) {
    if (!(BACKUP_TABLES as readonly string[]).includes(table)) {
      throw new Error(`Backup contains unknown table ${table}`);
    }
    if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw new Error(`Backup table ${table} is malformed`);
    }
  }
  if (typeof doc.checksum !== 'string' || doc.checksum !== backupChecksum(doc.tables)) {
    throw new Error('Backup checksum does not match its contents (file is corrupt or was edited)');
  }
  return doc as BackupDocument;
}

export function summarizeBackup(doc: BackupDocument): BackupSummary {
  const tables = BACKUP_TABLES.filter((table) => Array.isArray(doc.tables[table])).map((table) => ({
    table,
    rows: doc.tables[table].length,
  }));
  return {
    createdAt: doc.createdAt,
    openpressVersion: doc.openpressVersion,
    tables,
    totalRows: tables.reduce((sum, item) => sum + item.rows, 0),
    mediaFiles: doc.mediaManifest?.length ?? 0,
    checksumOk: doc.checksum === backupChecksum(doc.tables),
    warnings: doc.warnings ?? [],
  };
}

/**
 * Order rows so a self-referencing parentId always precedes its children
 * (categories, comments, menu items). Rows whose parent is absent or
 * cyclic keep their relative order at the end; the database FK (SET NULL
 * on those tables) tolerates a missing parent only via cascade rules, so
 * cycles surface as a restore error inside the transaction, not silent
 * data loss.
 */
export function sortByParentDepth(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (!rows.some((row) => 'parentId' in row)) return rows;
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const depth = (row: Record<string, unknown>, seen: Set<string>): number => {
    const parentId = row.parentId == null ? '' : String(row.parentId);
    if (!parentId || !byId.has(parentId) || seen.has(parentId)) return 0;
    seen.add(parentId);
    return 1 + depth(byId.get(parentId)!, seen);
  };
  return [...rows].sort((a, b) => depth(a, new Set()) - depth(b, new Set()));
}

/** Safe identity image URL: http(s) or a same-site absolute path. */
export function isSafeIdentityUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const url = value.trim();
  if (!url) return true; // empty clears the setting
  if (url.length > 2000 || /[\s"'()\\<>]/.test(url)) return false;
  if (url.startsWith('/') && !url.startsWith('//')) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}
