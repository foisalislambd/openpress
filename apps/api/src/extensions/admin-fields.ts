/**
 * AdminField definitions shared by plugin settings pages, metaboxes, and
 * public forms. Field definitions arrive from plugin processes (untrusted
 * IPC), so registration normalizes them parent-side; values are validated
 * and coerced here on every save path, never trusted from the browser.
 */

export type AdminFieldType =
  | 'text'
  | 'textarea'
  | 'select'
  | 'checkbox'
  | 'number'
  | 'url'
  | 'email'
  | 'color'
  | 'media'
  | 'code';

export interface AdminFieldOption {
  value: string;
  label: string;
}

export interface AdminField {
  key: string;
  label: string;
  type: AdminFieldType;
  options?: AdminFieldOption[];
  min?: number;
  max?: number;
  placeholder?: string;
  help?: string;
  required?: boolean;
}

/**
 * One theme customizer setting (theme.json `settings`): the AdminField
 * contract plus legacy `string`/`boolean` types. Validated at install by
 * themes.service themeSettingError; preserved through child-theme merge by
 * theme-merge sanitizeSetting.
 */
export interface ThemeSetting {
  key: string;
  type?: AdminFieldType | 'string' | 'boolean';
  label?: string;
  default?: string | number | boolean;
  options?: (AdminFieldOption | string)[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  help?: string;
}

export const ADMIN_FIELD_TYPES: readonly AdminFieldType[] = [
  'text',
  'textarea',
  'select',
  'checkbox',
  'number',
  'url',
  'email',
  'color',
  'media',
  'code',
];

const KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const MEDIA_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

const MAX_LENGTH: Record<AdminFieldType, number> = {
  text: 500,
  textarea: 5000,
  select: 200,
  checkbox: 8,
  number: 40,
  url: 500,
  email: 200,
  color: 9,
  media: 500,
  code: 20_000,
};

/**
 * Sanitize field definitions sent by a plugin process. Unknown types fall
 * back to text (the pre-existing behaviour for anything but textarea),
 * invalid keys are dropped, and every string is length-capped.
 */
export function normalizeAdminFields(raw: unknown): AdminField[] {
  if (!Array.isArray(raw)) return [];
  const fields: AdminField[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const key = typeof record.key === 'string' ? record.key : '';
    if (!KEY_RE.test(key) || seen.has(key)) continue;
    seen.add(key);
    const type = ADMIN_FIELD_TYPES.includes(record.type as AdminFieldType)
      ? (record.type as AdminFieldType)
      : 'text';
    const field: AdminField = {
      key,
      label: String(record.label || key).slice(0, 120),
      type,
    };
    if (type === 'select' && Array.isArray(record.options)) {
      field.options = record.options
        .slice(0, 100)
        .map((option) => {
          if (typeof option === 'string') return { value: option.slice(0, 200), label: option.slice(0, 120) };
          if (option && typeof option === 'object' && !Array.isArray(option)) {
            const entry = option as Record<string, unknown>;
            if (typeof entry.value !== 'string') return null;
            return {
              value: entry.value.slice(0, 200),
              label: String(entry.label || entry.value).slice(0, 120),
            };
          }
          return null;
        })
        .filter((option): option is AdminFieldOption => option !== null);
    }
    if (type === 'number') {
      const min = Number(record.min);
      const max = Number(record.max);
      if (record.min != null && Number.isFinite(min)) field.min = min;
      if (record.max != null && Number.isFinite(max)) field.max = max;
      if (field.min != null && field.max != null && field.min > field.max) {
        [field.min, field.max] = [field.max, field.min];
      }
    }
    if (typeof record.placeholder === 'string' && record.placeholder) {
      field.placeholder = record.placeholder.slice(0, 200);
    }
    if (typeof record.help === 'string' && record.help) field.help = record.help.slice(0, 500);
    if (record.required === true) field.required = true;
    fields.push(field);
  }
  return fields;
}

export type AdminFieldValue = string | number | boolean;

function invalid(field: AdminField, reason: string): Error {
  return new Error(`Invalid value for "${field.key}": ${reason}`);
}

/**
 * Validate and coerce one submitted value against its field definition.
 * Empty values are allowed unless the field is required (checkboxes coerce
 * empty to false). Throws Error with a user-facing message on rejection.
 */
export function validateAdminFieldValue(field: AdminField, value: unknown): AdminFieldValue {
  if (field.type === 'checkbox') {
    if (typeof value === 'boolean') return value;
    if (value == null || value === '') return false;
    if (value === 'true' || value === 'on' || value === '1' || value === 1) return true;
    if (value === 'false' || value === 'off' || value === '0' || value === 0) return false;
    throw invalid(field, 'must be true or false');
  }
  if (field.type === 'number') {
    if (value == null || value === '') {
      if (field.required) throw invalid(field, 'is required');
      return '';
    }
    const number = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(number)) throw invalid(field, 'must be a number');
    if (field.min != null && number < field.min) throw invalid(field, `must be at least ${field.min}`);
    if (field.max != null && number > field.max) throw invalid(field, `must be at most ${field.max}`);
    return number;
  }
  if (value == null) value = '';
  if (typeof value !== 'string') throw invalid(field, 'must be a string');
  const text = field.type === 'textarea' || field.type === 'code' ? value : value.trim();
  if (!text) {
    if (field.required) throw invalid(field, 'is required');
    return '';
  }
  if (text.length > MAX_LENGTH[field.type]) throw invalid(field, 'is too long');
  switch (field.type) {
    case 'select': {
      const options = field.options ?? [];
      if (options.length && !options.some((option) => option.value === text)) {
        throw invalid(field, 'is not one of the allowed options');
      }
      return text;
    }
    case 'url': {
      if (text.startsWith('/') && !text.startsWith('//')) return text;
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        throw invalid(field, 'must be a valid URL');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw invalid(field, 'must be an http(s) or site-relative URL');
      }
      return text;
    }
    case 'email':
      if (!EMAIL_RE.test(text)) throw invalid(field, 'must be a valid email address');
      return text;
    case 'color':
      if (!COLOR_RE.test(text)) throw invalid(field, 'must be a hex color like #2271b1');
      return text.toLowerCase();
    case 'media':
      // A media id, a site-relative path, or an http(s) URL.
      if (MEDIA_ID_RE.test(text) || (text.startsWith('/') && !text.startsWith('//'))) return text;
      try {
        const url = new URL(text);
        if (url.protocol === 'https:' || url.protocol === 'http:') return text;
      } catch {
        // fall through to the rejection below
      }
      throw invalid(field, 'must be a media id or URL');
    default:
      return text;
  }
}

/**
 * Validate a submitted values object against declared fields. Undeclared
 * keys are ignored (callers merge into existing settings); declared keys
 * present in the submission are coerced, and required fields are enforced
 * only when `requireAll` is set (full-form submissions).
 */
export function validateAdminFieldValues(
  fields: readonly AdminField[],
  values: Record<string, unknown>,
  options: { requireAll?: boolean } = {},
): Record<string, AdminFieldValue> {
  const next: Record<string, AdminFieldValue> = {};
  for (const field of fields) {
    if (!(field.key in values)) {
      if (options.requireAll && field.required && field.type !== 'checkbox') {
        throw invalid(field, 'is required');
      }
      continue;
    }
    next[field.key] = validateAdminFieldValue(field, values[field.key]);
  }
  return next;
}
