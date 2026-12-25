/** Virtual theme files. Installed theme packages stay on disk and are not rewritten. */

import { themeCssError } from '../extensions/theme-html-sanitize';

const FILES = new Set(['style.css', 'theme.json']);

export function themeFileError(name: string, source: string) {
  if (!FILES.has(name)) return 'Only style.css and theme.json can be edited';
  if (typeof source !== 'string' || source.length > 50_000) return 'Theme files are limited to 50 KB';
  if (name === 'style.css') {
    // Same restrictions as an installed theme's style.css: no @import, no
    // external/tracking url(), no script-capable CSS, escapes decoded first.
    return themeCssError(source);
  }
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'theme.json must be an object';
    const allowed = new Set(['colors', 'fonts', 'layout']);
    const extra = Object.keys(parsed as Record<string, unknown>).filter((key) => !allowed.has(key));
    if (extra.length) return `theme.json cannot contain ${extra[0]}`;
    return themeJsonValueError(parsed, 0);
  } catch {
    return 'theme.json must be valid JSON';
  }
}

function themeJsonValueError(value: unknown, depth: number): string | null {
  if (depth > 3) return 'theme.json is nested too deeply';
  if (typeof value === 'string') {
    if (value.length > 200 || /[<>\u0000-\u001f\u007f]/.test(value) || /url\s*\(|javascript:|expression\s*\(/i.test(value)) {
      return 'theme.json contains a value that is not allowed';
    }
    return null;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return null;
  if (Array.isArray(value)) {
    if (value.length > 50) return 'theme.json contains too many values';
    for (const item of value) {
      const error = themeJsonValueError(item, depth + 1);
      if (error) return error;
    }
    return null;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 50) return 'theme.json contains too many values';
    for (const [key, item] of entries) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(key)) return `theme.json cannot contain ${key}`;
      const error = themeJsonValueError(item, depth + 1);
      if (error) return error;
    }
    return null;
  }
  return 'theme.json contains a value that is not allowed';
}
