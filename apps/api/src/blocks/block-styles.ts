/**
 * Allowlisted block style props. Values that fail the checks are dropped.
 * Keep this in sync with packages/shared/src/block-styles.ts (identical logic).
 */

export const BLOCK_STYLE_KEYS = [
  'textColor',
  'backgroundColor',
  'fontSize',
  'padding',
  'margin',
  'borderRadius',
  'lineHeight',
  'letterSpacing',
  'textTransform',
  'fontWeight',
  'fontStyle',
  'borderWidth',
  'borderStyle',
  'borderColor',
  'borderTop',
  'borderRight',
  'borderBottom',
  'borderLeft',
  'shadow',
  'minHeight',
  'aspectRatio',
  'objectFit',
  'duotone',
] as const;

export type BlockStyleKey = (typeof BLOCK_STYLE_KEYS)[number];

export type BlockStyleProps = Partial<Record<BlockStyleKey, string>>;

const NAMED_COLORS = new Set([
  'black',
  'white',
  'red',
  'green',
  'blue',
  'navy',
  'teal',
  'gray',
  'grey',
  'silver',
  'maroon',
  'olive',
  'purple',
  'fuchsia',
  'aqua',
  'yellow',
  'orange',
  'transparent',
  'currentcolor',
]);

const FONT_SIZES = new Set(['small', 'medium', 'large', 'x-large', 'xx-large']);

const COLOR_RE =
  /^(#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;

const LENGTH_RE = /^(?:0|(?:\d{1,3}(?:\.\d{1,2})?)(?:px|em|rem|%))$/;
const SIGNED_LENGTH_RE = /^-?(?:0|(?:\d{1,3}(?:\.\d{1,2})?)(?:px|em|rem))$/;

function enumValue(value: unknown, allowed: readonly string[]): string {
  const raw = String(value ?? '').trim().toLowerCase();
  return allowed.includes(raw) ? raw : '';
}

/** Split on whitespace that is not inside parentheses (rgba(), hsl(), ...). */
function splitCssTokens(value: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    if (char === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(char) && depth === 0) {
      if (current) tokens.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Split on commas that are not inside parentheses. */
function splitCssList(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    if (char === ')') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts;
}

export function sanitizeColor(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 64) return '';
  if (NAMED_COLORS.has(raw.toLowerCase())) return raw.toLowerCase() === 'currentcolor' ? 'currentColor' : raw.toLowerCase();
  return COLOR_RE.test(raw) ? raw : '';
}

export function sanitizeFontSize(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 16) return '';
  if (FONT_SIZES.has(raw)) return raw;
  return LENGTH_RE.test(raw) ? raw : '';
}

export function sanitizeSpacing(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 64) return '';
  const parts = raw.split(/\s+/);
  if (parts.length < 1 || parts.length > 4) return '';
  return parts.every((part) => LENGTH_RE.test(part)) ? parts.join(' ') : '';
}

export function sanitizeRadius(value: unknown): string {
  return sanitizeSpacing(value);
}

export function sanitizeLineHeight(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 16) return '';
  if (raw === 'normal') return raw;
  if (/^\d(?:\.\d{1,2})?$/.test(raw)) {
    const number = Number(raw);
    return number >= 0.5 && number <= 3 ? raw : '';
  }
  return LENGTH_RE.test(raw) ? raw : '';
}

export function sanitizeLetterSpacing(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 16) return '';
  if (raw === 'normal') return raw;
  return /^-?(?:0|\d{1,2}(?:\.\d{1,3})?(?:px|em|rem))$/.test(raw) ? raw : '';
}

export function sanitizeTextTransform(value: unknown): string {
  return enumValue(value, ['none', 'capitalize', 'uppercase', 'lowercase', 'full-width']);
}

export function sanitizeFontWeight(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (['normal', 'bold', 'bolder', 'lighter'].includes(raw)) return raw;
  return /^[1-9]00$/.test(raw) ? raw : '';
}

export function sanitizeFontStyle(value: unknown): string {
  return enumValue(value, ['normal', 'italic', 'oblique']);
}

const BORDER_STYLES = ['none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset'] as const;
const BORDER_WIDTH_WORDS = ['thin', 'medium', 'thick'] as const;

function isBorderWidth(token: string): boolean {
  return (BORDER_WIDTH_WORDS as readonly string[]).includes(token) || LENGTH_RE.test(token);
}

export function sanitizeBorderWidth(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 64) return '';
  const parts = raw.split(/\s+/);
  if (parts.length > 4) return '';
  return parts.every(isBorderWidth) ? parts.join(' ') : '';
}

export function sanitizeBorderStyle(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 64) return '';
  const parts = raw.split(/\s+/);
  if (parts.length > 4) return '';
  return parts.every((part) => (BORDER_STYLES as readonly string[]).includes(part)) ? parts.join(' ') : '';
}

/**
 * One border side shorthand, e.g. "1px solid #111111" or "2px dashed red".
 * Width, style and color may appear in any order but each at most once;
 * the stored value is normalized to width/style/color order.
 */
export function sanitizeBorderSide(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 96) return '';
  const tokens = splitCssTokens(raw);
  if (tokens.length < 1 || tokens.length > 3) return '';
  let width = '';
  let style = '';
  let color = '';
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (isBorderWidth(lower)) {
      if (width) return '';
      width = lower;
    } else if ((BORDER_STYLES as readonly string[]).includes(lower)) {
      if (style) return '';
      style = lower;
    } else {
      const parsed = sanitizeColor(token);
      if (!parsed || color) return '';
      color = parsed;
    }
  }
  return [width, style, color].filter(Boolean).join(' ');
}

export const BLOCK_SHADOW_PRESETS: Record<string, string> = {
  none: 'none',
  sm: '0 1px 2px rgba(0,0,0,0.08)',
  md: '0 4px 12px rgba(0,0,0,0.12)',
  lg: '0 12px 32px rgba(0,0,0,0.16)',
  xl: '0 24px 48px rgba(0,0,0,0.20)',
};

/**
 * A shadow preset name (none/sm/md/lg/xl) or a validated custom value:
 * up to three comma-separated shadows, each "[inset] x y [blur [spread]]
 * [color]" with signed px/em/rem offsets and an allowlisted color.
 */
export function sanitizeShadow(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 200) return '';
  const preset = raw.toLowerCase();
  if (preset in BLOCK_SHADOW_PRESETS) return preset;
  const shadows = splitCssList(raw);
  if (shadows.length < 1 || shadows.length > 3 || shadows.some((shadow) => !shadow)) return '';
  const normalized: string[] = [];
  for (const shadow of shadows) {
    const tokens = splitCssTokens(shadow);
    let inset = false;
    let color = '';
    const lengths: string[] = [];
    for (const token of tokens) {
      const lower = token.toLowerCase();
      if (lower === 'inset') {
        if (inset) return '';
        inset = true;
      } else if (SIGNED_LENGTH_RE.test(lower)) {
        lengths.push(lower);
      } else {
        const parsed = sanitizeColor(token);
        if (!parsed || color) return '';
        color = parsed;
      }
    }
    if (lengths.length < 2 || lengths.length > 4) return '';
    // The blur radius (third length) may not be negative.
    if (lengths[2]?.startsWith('-')) return '';
    normalized.push([inset ? 'inset' : '', ...lengths, color].filter(Boolean).join(' '));
  }
  return normalized.join(', ');
}

/** Resolve a sanitized shadow value to the CSS box-shadow value. */
export function resolveShadow(value: string): string {
  return BLOCK_SHADOW_PRESETS[value] ?? value;
}

export function sanitizeMinHeight(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 16) return '';
  if (raw === 'auto') return raw;
  return /^(?:0|\d{1,4}(?:\.\d{1,2})?(?:px|em|rem|%|vh|svh|dvh))$/.test(raw) ? raw : '';
}

export function sanitizeAspectRatio(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 24) return '';
  if (raw === 'auto') return raw;
  const match = /^(\d{1,4}(?:\.\d{1,2})?)(?:\s*\/\s*(\d{1,4}(?:\.\d{1,2})?))?$/.exec(raw);
  if (!match) return '';
  if (Number(match[1]) <= 0 || (match[2] !== undefined && Number(match[2]) <= 0)) return '';
  return match[2] === undefined ? match[1] : `${match[1]} / ${match[2]}`;
}

export function sanitizeObjectFit(value: unknown): string {
  return enumValue(value, ['fill', 'contain', 'cover', 'none', 'scale-down']);
}

export interface DuotoneColors {
  dark: string;
  light: string;
}

export const DUOTONE_PRESETS: Record<string, DuotoneColors> = {
  midnight: { dark: '#0a1f44', light: '#dbeafe' },
  sepia: { dark: '#3b2416', light: '#f3e2c7' },
  forest: { dark: '#123524', light: '#d9f2e3' },
  sunset: { dark: '#4a1025', light: '#ffd9a0' },
  violet: { dark: '#2a0a4a', light: '#e9d5ff' },
  mono: { dark: '#111111', light: '#f5f5f5' },
};

function normalizeHex(value: string): string {
  const raw = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
  if (/^#[0-9a-f]{3}$/.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
  }
  return '';
}

/**
 * A duotone value is a preset name (see DUOTONE_PRESETS) or two hex colors
 * "dark,light". Returns the resolved colors, or null when invalid.
 */
export function parseDuotone(value: unknown): DuotoneColors | null {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw.length > 32) return null;
  if (raw in DUOTONE_PRESETS) return { ...DUOTONE_PRESETS[raw] };
  const parts = raw.split(',');
  if (parts.length !== 2) return null;
  const dark = normalizeHex(parts[0]);
  const light = normalizeHex(parts[1]);
  return dark && light ? { dark, light } : null;
}

/** Canonical stored form: the preset name, or "#dark,#light" (6-digit hex). */
export function sanitizeDuotone(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw in DUOTONE_PRESETS) return raw;
  const parsed = parseDuotone(raw);
  return parsed ? `${parsed.dark},${parsed.light}` : '';
}

/** Deterministic SVG filter id for a duotone value, '' when invalid. */
export function duotoneFilterId(value: unknown): string {
  const parsed = parseDuotone(value);
  if (!parsed) return '';
  const seed = `${parsed.dark}${parsed.light}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) + hash + seed.charCodeAt(i)) >>> 0;
  }
  return `op-duotone-${hash.toString(16).padStart(8, '0')}`;
}

function hexChannels(hex: string): [number, number, number] {
  return [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255) as [number, number, number];
}

/**
 * Inline SVG <filter> definition for a duotone value ('' when invalid).
 * Renderers that apply `filter:url(#op-duotone-…)` must include this once
 * in the page; the colors come from the allowlist above, so the markup is
 * safe to embed as-is.
 */
export function duotoneFilterDefs(value: unknown): string {
  const parsed = parseDuotone(value);
  const id = duotoneFilterId(value);
  if (!parsed || !id) return '';
  const dark = hexChannels(parsed.dark);
  const light = hexChannels(parsed.light);
  // out = dark + (light - dark) * luminance, per channel.
  const luminance = [0.2126, 0.7152, 0.0722];
  const rows = dark.map((channel, row) => {
    const delta = light[row] - channel;
    return [...luminance.map((coef) => (delta * coef).toFixed(4)), '0', channel.toFixed(4)].join(' ');
  });
  const matrix = [...rows, '0 0 0 1 0'].join(' ');
  return `<svg width="0" height="0" aria-hidden="true" style="position:absolute"><defs><filter id="${id}" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="${matrix}"/></filter></defs></svg>`;
}

const STYLE_SANITIZERS: Record<BlockStyleKey, (value: unknown) => string> = {
  textColor: sanitizeColor,
  backgroundColor: sanitizeColor,
  fontSize: sanitizeFontSize,
  padding: sanitizeSpacing,
  margin: sanitizeSpacing,
  borderRadius: sanitizeRadius,
  lineHeight: sanitizeLineHeight,
  letterSpacing: sanitizeLetterSpacing,
  textTransform: sanitizeTextTransform,
  fontWeight: sanitizeFontWeight,
  fontStyle: sanitizeFontStyle,
  borderWidth: sanitizeBorderWidth,
  borderStyle: sanitizeBorderStyle,
  borderColor: sanitizeColor,
  borderTop: sanitizeBorderSide,
  borderRight: sanitizeBorderSide,
  borderBottom: sanitizeBorderSide,
  borderLeft: sanitizeBorderSide,
  shadow: sanitizeShadow,
  minHeight: sanitizeMinHeight,
  aspectRatio: sanitizeAspectRatio,
  objectFit: sanitizeObjectFit,
  duotone: sanitizeDuotone,
};

export function sanitizeBlockStyles(props: Record<string, unknown> | undefined): BlockStyleProps {
  if (!props) return {};
  const next: BlockStyleProps = {};
  for (const key of BLOCK_STYLE_KEYS) {
    const clean = STYLE_SANITIZERS[key](props[key]);
    if (clean) next[key] = clean;
  }
  return next;
}

/** CSS property (kebab, camel) and value resolver per style key. */
const STYLE_CSS: Record<BlockStyleKey, { css: string; camel: string; resolve?: (value: string) => string }> = {
  textColor: { css: 'color', camel: 'color' },
  backgroundColor: { css: 'background-color', camel: 'backgroundColor' },
  fontSize: { css: 'font-size', camel: 'fontSize' },
  padding: { css: 'padding', camel: 'padding' },
  margin: { css: 'margin', camel: 'margin' },
  borderRadius: { css: 'border-radius', camel: 'borderRadius' },
  lineHeight: { css: 'line-height', camel: 'lineHeight' },
  letterSpacing: { css: 'letter-spacing', camel: 'letterSpacing' },
  textTransform: { css: 'text-transform', camel: 'textTransform' },
  fontWeight: { css: 'font-weight', camel: 'fontWeight' },
  fontStyle: { css: 'font-style', camel: 'fontStyle' },
  borderWidth: { css: 'border-width', camel: 'borderWidth' },
  borderStyle: { css: 'border-style', camel: 'borderStyle' },
  borderColor: { css: 'border-color', camel: 'borderColor' },
  borderTop: { css: 'border-top', camel: 'borderTop' },
  borderRight: { css: 'border-right', camel: 'borderRight' },
  borderBottom: { css: 'border-bottom', camel: 'borderBottom' },
  borderLeft: { css: 'border-left', camel: 'borderLeft' },
  shadow: { css: 'box-shadow', camel: 'boxShadow', resolve: resolveShadow },
  minHeight: { css: 'min-height', camel: 'minHeight' },
  aspectRatio: { css: 'aspect-ratio', camel: 'aspectRatio' },
  objectFit: { css: 'object-fit', camel: 'objectFit' },
  // Duotone is a filter referencing the SVG defs from duotoneFilterDefs();
  // the page must include those defs (theme/API image & cover renderers do).
  duotone: { css: 'filter', camel: 'filter', resolve: (value) => `url(#${duotoneFilterId(value)})` },
};

/** CSS declarations only. Callers must still escape when writing into HTML. */
export function blockStyleCss(props: Record<string, unknown> | undefined): string {
  const styles = sanitizeBlockStyles(props);
  const parts: string[] = [];
  for (const key of BLOCK_STYLE_KEYS) {
    const value = styles[key];
    if (!value) continue;
    const { css, resolve } = STYLE_CSS[key];
    parts.push(`${css}:${resolve ? resolve(value) : value}`);
  }
  return parts.join(';');
}

export function blockStyleObject(props: Record<string, unknown> | undefined): Record<string, string> {
  const styles = sanitizeBlockStyles(props);
  const next: Record<string, string> = {};
  for (const key of BLOCK_STYLE_KEYS) {
    const value = styles[key];
    if (!value) continue;
    const { camel, resolve } = STYLE_CSS[key];
    next[camel] = resolve ? resolve(value) : value;
  }
  return next;
}

export function sanitizeThemeColor(value: unknown): string {
  return sanitizeColor(value);
}

export function sanitizeThemeFont(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'sans' || raw === 'serif' || raw === 'mono') return raw;
  return '';
}

export function themeFontStack(font: string): string {
  if (font === 'serif') return 'Georgia, "Times New Roman", serif';
  if (font === 'mono') return 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  if (font === 'sans') return 'system-ui, -apple-system, "Segoe UI", sans-serif';
  return '';
}
