/**
 * Allowlisted block style props. Values that fail the checks are dropped.
 * The server and the editor both use this so a stored style cannot inject CSS.
 */

export const BLOCK_STYLE_KEYS = [
  'textColor',
  'backgroundColor',
  'fontSize',
  'padding',
  'margin',
  'borderRadius',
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

export function sanitizeBlockStyles(props: Record<string, unknown> | undefined): BlockStyleProps {
  if (!props) return {};
  const next: BlockStyleProps = {};
  const textColor = sanitizeColor(props.textColor);
  const backgroundColor = sanitizeColor(props.backgroundColor);
  const fontSize = sanitizeFontSize(props.fontSize);
  const padding = sanitizeSpacing(props.padding);
  const margin = sanitizeSpacing(props.margin);
  const borderRadius = sanitizeRadius(props.borderRadius);
  if (textColor) next.textColor = textColor;
  if (backgroundColor) next.backgroundColor = backgroundColor;
  if (fontSize) next.fontSize = fontSize;
  if (padding) next.padding = padding;
  if (margin) next.margin = margin;
  if (borderRadius) next.borderRadius = borderRadius;
  return next;
}

/** CSS declarations only. Callers must still escape when writing into HTML. */
export function blockStyleCss(props: Record<string, unknown> | undefined): string {
  const styles = sanitizeBlockStyles(props);
  const parts: string[] = [];
  if (styles.textColor) parts.push(`color:${styles.textColor}`);
  if (styles.backgroundColor) parts.push(`background-color:${styles.backgroundColor}`);
  if (styles.fontSize) parts.push(`font-size:${styles.fontSize}`);
  if (styles.padding) parts.push(`padding:${styles.padding}`);
  if (styles.margin) parts.push(`margin:${styles.margin}`);
  if (styles.borderRadius) parts.push(`border-radius:${styles.borderRadius}`);
  return parts.join(';');
}

export function blockStyleObject(props: Record<string, unknown> | undefined): Record<string, string> {
  const styles = sanitizeBlockStyles(props);
  const next: Record<string, string> = {};
  if (styles.textColor) next.color = styles.textColor;
  if (styles.backgroundColor) next.backgroundColor = styles.backgroundColor;
  if (styles.fontSize) next.fontSize = styles.fontSize;
  if (styles.padding) next.padding = styles.padding;
  if (styles.margin) next.margin = styles.margin;
  if (styles.borderRadius) next.borderRadius = styles.borderRadius;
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
