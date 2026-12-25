// Shared AdminField contract for plugin settings, meta boxes and theme
// customizer settings. Mirrors the API/plugin-sdk AdminField type; keep the
// three in sync. Pure helpers live here so they can be unit-tested without
// rendering (see apps/web/test/web-helpers.spec.mjs).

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
  | 'code'
  /** Legacy theme-setting aliases, rendered as text/checkbox. */
  | 'string'
  | 'boolean';

export interface AdminFieldOption {
  value: string;
  label: string;
}

export interface AdminField {
  key: string;
  label: string;
  type?: AdminFieldType;
  /** Choices for `select`. Plain strings use themselves as the label. */
  options?: (AdminFieldOption | string)[];
  /** Bounds for `number`. */
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  help?: string;
  required?: boolean;
  default?: unknown;
}

export function fieldOptions(field: AdminField): AdminFieldOption[] {
  return (field.options ?? []).map((option) =>
    typeof option === 'string' ? { value: option, label: option } : option,
  );
}

/**
 * Coerce a raw form/API value to the type the field declares, so saved
 * settings carry real booleans/numbers instead of form strings.
 * Unknown/legacy types fall back to text.
 */
export function coerceFieldValue(field: AdminField, value: unknown): unknown {
  switch (field.type) {
    case 'checkbox':
    case 'boolean':
      return value === true || value === 'true' || value === 1 || value === '1';
    case 'number': {
      if (value === '' || value === null || value === undefined) return null;
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) return null;
      const clamped = Math.min(
        field.max ?? Number.POSITIVE_INFINITY,
        Math.max(field.min ?? Number.NEGATIVE_INFINITY, num),
      );
      return clamped;
    }
    case 'select':
      // Keep a stored value the field no longer offers rather than silently
      // rewriting it on save; the renderer shows it as an extra option.
      return value === null || value === undefined ? '' : String(value);
    default:
      return value === null || value === undefined ? '' : String(value);
  }
}

/** Initial value for a field: stored value, else declared default, coerced. */
export function initialFieldValue(field: AdminField, stored: unknown): unknown {
  return coerceFieldValue(field, stored === undefined ? field.default : stored);
}
