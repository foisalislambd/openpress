import { isSensitiveSettingKey } from '../ops/backup-format';

/**
 * Pure helpers for the H4 settings/ops hooks (settings.before_update,
 * settings.value, settings.default, siteinfo, siteinfo_url, home_url,
 * site_url, admin_url, maintenance.active).
 *
 * Safety model, mirroring the H1/H2 waves: plugin filter results are
 * untrusted. Every result is validated against the core value and any
 * invalid result falls back to core. Secret-looking keys never carry
 * their value into a hook payload.
 */

/** Placeholder sent instead of a secret value in hook payloads. */
export const REDACTED_SETTING_VALUE = '[redacted]';

/** Settings keys the unauthenticated endpoint must never expose. */
export const PRIVATE_SETTING_KEYS = [
  'adminEmail',
  'require2faRoles',
  'require2faGraceDays',
  'backupSchedule',
  'backupRetention',
  'updateFeedUrl',
  'autoUpdateCore',
  'autoUpdatePlugins',
  'autoUpdateThemes',
  'smtpHost',
  'smtpPort',
  'smtpUser',
  'smtpSecure',
  'debugMode',
  'recoverySafeMode',
] as const;

/**
 * A key whose value must never reach a plugin: the backup redaction
 * list (secret/token/password/private/credential/api-key looking
 * names, from ops/backup-format) plus the private-settings list above
 * (SMTP identity, admin email, 2FA policy, ...). This is a superset
 * of the backup list on purpose: settings.value skips these keys
 * entirely, and settings.before_update only ever sees them redacted
 * (a plugin may still veto the write by key).
 */
export function isSecretSettingKey(key: string): boolean {
  return (
    isSensitiveSettingKey(key) ||
    (PRIVATE_SETTING_KEYS as readonly string[]).includes(key)
  );
}

/** Deep-clone a settings value before handing it to a filter. */
export function cloneSettingValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/**
 * Filters receive a `{ key, value }` payload and may return either the
 * replacement value directly or the payload object with a new `value`.
 * The payload form is required to set a boolean setting to `false`
 * through settings.before_update, where a bare `false` means veto.
 * An object only counts as the payload form when its `key` matches, so
 * a legitimate object value that happens to have a `value` field is
 * not unwrapped by mistake.
 */
export function unwrapSettingHookResult(
  result: unknown,
  key: string,
): { matched: boolean; value: unknown } {
  if (
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    (result as { key?: unknown }).key === key &&
    'value' in (result as Record<string, unknown>)
  ) {
    return { matched: true, value: (result as { value: unknown }).value };
  }
  return { matched: false, value: result };
}

/**
 * Interpret a settings.before_update result. A bare `false` vetoes the
 * write; anything else is the proposed replacement value (validated
 * by the caller, and ignored entirely for secret keys).
 */
export function interpretBeforeUpdate(
  result: unknown,
  key: string,
): { vetoed: boolean; value: unknown } {
  if (result === false) return { vetoed: true, value: undefined };
  return { vetoed: false, value: unwrapSettingHookResult(result, key).value };
}

/**
 * Validate a plugin-proposed settings value against the core value.
 * The replacement must keep the core value's kind (string/number/
 * boolean/array/object; a null core value accepts a primitive or
 * null, e.g. homepageId), stay within the size caps the option
 * registry enforces, and keep siteUrl/homeUrl empty-or-absolute
 * http(s) so a filter cannot point the site at a javascript: or
 * protocol-relative URL.
 */
export function isValidSettingValue(
  key: string,
  original: unknown,
  candidate: unknown,
): boolean {
  if (candidate === undefined) return false;
  if (typeof candidate === 'number' && !Number.isFinite(candidate)) return false;
  if (typeof candidate === 'string') {
    const cap = key === 'additionalCss' ? 100_000 : 20_000;
    if (candidate.length > cap) return false;
    if ((key === 'siteUrl' || key === 'homeUrl') && candidate.trim()) {
      if (!isAbsoluteHttpUrl(candidate.trim())) return false;
    }
  }
  if (original === null) {
    return (
      candidate === null ||
      typeof candidate === 'string' ||
      typeof candidate === 'number' ||
      typeof candidate === 'boolean'
    );
  }
  if (Array.isArray(original)) {
    if (!Array.isArray(candidate)) return false;
  } else if (typeof original === 'object') {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return false;
    }
  } else if (typeof candidate !== typeof original) {
    return false;
  }
  if (candidate !== null && typeof candidate === 'object') {
    try {
      if (JSON.stringify(candidate).length > 100_000) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * URL filter result check (siteinfo_url/home_url/site_url/admin_url):
 * an absolute http(s) URL or a same-site relative path. Protocol-
 * relative (//host), other schemes (javascript:, data:, ...),
 * whitespace/control characters and quote/backslash breakouts are
 * rejected; the caller falls back to the core URL.
 */
export function isValidHookUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const url = value.trim();
  if (!url || url.length > 2000) return false;
  if (/[\s"'<>\\]/.test(url) || /[\u0000-\u001f\u007f]/.test(url)) return false;
  if (url.startsWith('//')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) return isAbsoluteHttpUrl(url);
  return true; // relative path
}

/** Join a base URL and a path with exactly one slash. */
export function joinHookUrl(base: string, path: string): string {
  const cleanPath = path.replace(/^\/+/, '');
  if (!cleanPath) return base;
  if (!base) return `/${cleanPath}`;
  return `${base.replace(/\/+$/, '')}/${cleanPath}`;
}

/**
 * Interpret a URL filter result: the payload form `{ url, ... }` or a
 * bare string. Invalid results fall back to the core URL.
 */
export function resolveHookUrl(core: string, result: unknown): string {
  const candidate =
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    'url' in (result as Record<string, unknown>)
      ? (result as { url: unknown }).url
      : result;
  return isValidHookUrl(candidate) ? candidate.trim() : core;
}

/**
 * maintenance.active result resolution, deny-safe: a plugin may turn
 * maintenance ON, or change the message, but can never turn OFF
 * maintenance that an admin enabled in settings. (WordPress's
 * enable_maintenance_mode can disable it; we deliberately do not
 * allow that, so a plugin cannot silently reopen a site an admin
 * closed.) Accepts a boolean or `{ active, message }`.
 */
export function resolveMaintenanceFilter(
  coreActive: boolean,
  coreMessage: string,
  result: unknown,
): { active: boolean; message: string } {
  let active = coreActive;
  let message = coreMessage;
  if (typeof result === 'boolean') {
    active = result;
  } else if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    const record = result as { active?: unknown; message?: unknown };
    if (typeof record.active === 'boolean') active = record.active;
    if (typeof record.message === 'string' && record.message.trim()) {
      message = record.message.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 500);
    }
  }
  if (coreActive) active = true; // deny-off: admin-enabled wins
  return { active, message };
}
