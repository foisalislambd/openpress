/**
 * Theme design system ("global styles") — OpenPress's own theme.json
 * equivalent. A theme declares a `design` section in its manifest; the
 * site owner may pick a style variation and store partial overrides
 * (global styles) in settings. Resolution order, weakest first:
 *   legacy tokens -> theme design -> style variation -> user overrides
 *   -> customizer accent/background/font mods (layout applies those last).
 *
 * Keep in sync with packages/shared/src/design.ts (identical logic). Everything here is allowlist-sanitized: design values end up in a
 * <style> tag on every public page, so a value that fails its check is
 * dropped, never escaped-and-kept. The API, the web layout, the
 * customizer preview and the editor all share this module so a stored
 * design cannot mean different things in different places.
 */
import {
  sanitizeBlockStyles,
  sanitizeColor,
  sanitizeFontSize,
  sanitizeFontWeight,
  sanitizeLineHeight,
  sanitizeSpacing,
  themeFontStack,
  type BlockStyleProps,
} from '../blocks/block-styles';

export interface DesignPreset {
  slug: string;
  name: string;
  value: string;
}

export interface DesignFontFamily {
  slug: string;
  name: string;
  /** CSS font-family stack, e.g. `"Inter", system-ui, sans-serif`. */
  stack: string;
}

export type DesignElementName =
  | 'body'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'link'
  | 'button'
  | 'caption';

export const DESIGN_ELEMENTS: DesignElementName[] = [
  'body',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'link',
  'button',
  'caption',
];

/** Style props an element/block default may set (subset of block styles + fontFamily). */
export interface DesignStyleProps extends BlockStyleProps {
  fontFamily?: string;
}

export interface ThemeDesign {
  palette?: DesignPreset[];
  typography?: {
    fontFamilies?: DesignFontFamily[];
    fontSizes?: DesignPreset[];
    fontWeights?: DesignPreset[];
    lineHeights?: DesignPreset[];
    /** Slug of the font family used for body text. */
    bodyFont?: string;
    /** Slug of the font family used for headings. */
    headingFont?: string;
  };
  spacing?: DesignPreset[];
  layout?: {
    contentWidth?: string;
    wideWidth?: string;
  };
  elements?: Partial<Record<DesignElementName, DesignStyleProps>>;
  /** Per-block-type default styles, keyed by block name ("paragraph", "seo/note"). */
  blocks?: Record<string, DesignStyleProps>;
}

export interface StyleVariation {
  id: string;
  name: string;
  description?: string;
  /** Partial design layered over the theme design. */
  design?: ThemeDesign;
  /** Legacy token overrides, for runtime-v1 themes. */
  tokens?: Record<string, string>;
}

/** What the owner stores in settings: chosen variation + partial overrides. */
export interface GlobalStyles {
  variation?: string;
  design?: ThemeDesign;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const BLOCK_NAME_RE = /^[a-z0-9][a-z0-9/-]{0,80}$/;
const LENGTH_RE = /^(?:0|\d{1,4}(?:\.\d{1,2})?(?:px|em|rem|%|ch|vw))$/;
const FONT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,60}$/u;

function cleanName(value: unknown, fallback: string): string {
  const raw = String(value ?? '').trim().replace(/[\u0000-\u001f\u007f<>]/g, '');
  return raw ? raw.slice(0, 80) : fallback;
}

function sanitizePresets(
  value: unknown,
  validate: (raw: string) => string,
  max = 24,
): DesignPreset[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: DesignPreset[] = [];
  for (const item of value.slice(0, max * 2)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const slug = String(row.slug ?? '').trim().toLowerCase();
    if (!SLUG_RE.test(slug) || seen.has(slug)) continue;
    const clean = validate(String(row.value ?? ''));
    if (!clean) continue;
    seen.add(slug);
    out.push({ slug, name: cleanName(row.name, slug), value: clean });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * A font-family stack: comma-separated family names, each either a quoted
 * name or bare identifiers, optionally ending in a generic family. No
 * functions, no url(), no escapes — a stack can never load anything.
 */
export function sanitizeFontStack(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 200) return '';
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length < 1 || parts.length > 6) return '';
  const generics = ['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace'];
  const out: string[] = [];
  for (const part of parts) {
    const quoted = /^"([^"]+)"$/.exec(part) ?? /^'([^']+)'$/.exec(part);
    const name = (quoted ? quoted[1] : part).trim();
    if (generics.includes(name.toLowerCase())) {
      out.push(name.toLowerCase());
      continue;
    }
    if (!FONT_NAME_RE.test(name)) return '';
    out.push(`"${name}"`);
  }
  return out.join(', ');
}

function sanitizeFontFamilies(value: unknown): DesignFontFamily[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: DesignFontFamily[] = [];
  for (const item of value.slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const slug = String(row.slug ?? '').trim().toLowerCase();
    if (!SLUG_RE.test(slug) || seen.has(slug)) continue;
    const stack = sanitizeFontStack(row.stack ?? row.value ?? row.fontFamily);
    if (!stack) continue;
    seen.add(slug);
    out.push({ slug, name: cleanName(row.name, slug), stack });
    if (out.length >= 16) break;
  }
  return out;
}

function sanitizeStyleProps(value: unknown): DesignStyleProps {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const row = value as Record<string, unknown>;
  const out: DesignStyleProps = { ...sanitizeBlockStyles(row) };
  const stack = sanitizeFontStack(row.fontFamily);
  if (stack) out.fontFamily = stack;
  return out;
}

/** Validate + normalize a design object; invalid entries are dropped. */
export function sanitizeThemeDesign(value: unknown): ThemeDesign {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const row = value as Record<string, unknown>;
  const out: ThemeDesign = {};
  const palette = sanitizePresets(row.palette, (raw) => sanitizeColor(raw));
  if (palette.length) out.palette = palette;

  const typo = (row.typography ?? {}) as Record<string, unknown>;
  if (typo && typeof typo === 'object' && !Array.isArray(typo)) {
    const typography: NonNullable<ThemeDesign['typography']> = {};
    const families = sanitizeFontFamilies(typo.fontFamilies);
    if (families.length) typography.fontFamilies = families;
    const sizes = sanitizePresets(typo.fontSizes, (raw) => sanitizeFontSize(raw) || (LENGTH_RE.test(raw.trim()) ? raw.trim() : ''));
    if (sizes.length) typography.fontSizes = sizes;
    const weights = sanitizePresets(typo.fontWeights, (raw) => sanitizeFontWeight(raw));
    if (weights.length) typography.fontWeights = weights;
    const lineHeights = sanitizePresets(typo.lineHeights, (raw) => sanitizeLineHeight(raw));
    if (lineHeights.length) typography.lineHeights = lineHeights;
    for (const key of ['bodyFont', 'headingFont'] as const) {
      const slug = String(typo[key] ?? '').trim().toLowerCase();
      if (SLUG_RE.test(slug)) typography[key] = slug;
    }
    if (Object.keys(typography).length) out.typography = typography;
  }

  const spacing = sanitizePresets(row.spacing, (raw) => sanitizeSpacing(raw));
  if (spacing.length) out.spacing = spacing;

  const layout = (row.layout ?? {}) as Record<string, unknown>;
  if (layout && typeof layout === 'object' && !Array.isArray(layout)) {
    const clean: NonNullable<ThemeDesign['layout']> = {};
    for (const key of ['contentWidth', 'wideWidth'] as const) {
      const raw = String(layout[key] ?? '').trim();
      if (LENGTH_RE.test(raw)) clean[key] = raw;
    }
    if (Object.keys(clean).length) out.layout = clean;
  }

  const elements = (row.elements ?? {}) as Record<string, unknown>;
  if (elements && typeof elements === 'object' && !Array.isArray(elements)) {
    const clean: NonNullable<ThemeDesign['elements']> = {};
    for (const name of DESIGN_ELEMENTS) {
      const props = sanitizeStyleProps(elements[name]);
      if (Object.keys(props).length) clean[name] = props;
    }
    if (Object.keys(clean).length) out.elements = clean;
  }

  const blocks = (row.blocks ?? {}) as Record<string, unknown>;
  if (blocks && typeof blocks === 'object' && !Array.isArray(blocks)) {
    const clean: NonNullable<ThemeDesign['blocks']> = {};
    for (const [name, props] of Object.entries(blocks).slice(0, 60)) {
      if (!BLOCK_NAME_RE.test(name) || name.includes('//') || name.endsWith('/')) continue;
      const sanitized = sanitizeStyleProps(props);
      if (Object.keys(sanitized).length) clean[name] = sanitized;
    }
    if (Object.keys(clean).length) out.blocks = clean;
  }
  return out;
}

export function sanitizeStyleVariations(value: unknown): StyleVariation[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: StyleVariation[] = [];
  for (const item of value.slice(0, 24)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = String(row.id ?? '').trim().toLowerCase();
    if (!SLUG_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const variation: StyleVariation = { id, name: cleanName(row.name, id) };
    const description = cleanName(row.description, '');
    if (description) variation.description = description;
    const design = sanitizeThemeDesign(row.design);
    if (Object.keys(design).length) variation.design = design;
    if (row.tokens && typeof row.tokens === 'object' && !Array.isArray(row.tokens)) {
      const tokens: Record<string, string> = {};
      for (const [key, token] of Object.entries(row.tokens as Record<string, unknown>).slice(0, 20)) {
        if (/^[a-zA-Z]{1,30}$/.test(key) && typeof token === 'string' && token.length <= 64) {
          tokens[key] = token;
        }
      }
      if (Object.keys(tokens).length) variation.tokens = tokens;
    }
    out.push(variation);
    if (out.length >= 12) break;
  }
  return out;
}

export function sanitizeGlobalStyles(value: unknown): GlobalStyles {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const row = value as Record<string, unknown>;
  const out: GlobalStyles = {};
  const variation = String(row.variation ?? '').trim().toLowerCase();
  if (SLUG_RE.test(variation)) out.variation = variation;
  const design = sanitizeThemeDesign(row.design);
  if (Object.keys(design).length) out.design = design;
  return out;
}

function mergePresets<T extends { slug: string }>(base: T[] | undefined, override: T[] | undefined): T[] | undefined {
  if (!base?.length && !override?.length) return undefined;
  const map = new Map<string, T>();
  for (const item of [...(base ?? []), ...(override ?? [])]) map.set(item.slug, item);
  return [...map.values()];
}

/** Layer `override` over `base`; presets merge by slug, style props by key. */
export function mergeThemeDesign(base: ThemeDesign, override: ThemeDesign): ThemeDesign {
  const out: ThemeDesign = {};
  out.palette = mergePresets(base.palette, override.palette);
  const typo: NonNullable<ThemeDesign['typography']> = {
    ...(base.typography ?? {}),
    ...(override.typography ?? {}),
    fontFamilies: mergePresets(base.typography?.fontFamilies, override.typography?.fontFamilies),
    fontSizes: mergePresets(base.typography?.fontSizes, override.typography?.fontSizes),
    fontWeights: mergePresets(base.typography?.fontWeights, override.typography?.fontWeights),
    lineHeights: mergePresets(base.typography?.lineHeights, override.typography?.lineHeights),
  };
  for (const key of Object.keys(typo) as (keyof typeof typo)[]) {
    if (typo[key] === undefined) delete typo[key];
  }
  if (Object.keys(typo).length) out.typography = typo;
  out.spacing = mergePresets(base.spacing, override.spacing);
  const layout = { ...(base.layout ?? {}), ...(override.layout ?? {}) };
  if (Object.keys(layout).length) out.layout = layout;
  const elements: NonNullable<ThemeDesign['elements']> = {};
  for (const name of DESIGN_ELEMENTS) {
    const merged = { ...(base.elements?.[name] ?? {}), ...(override.elements?.[name] ?? {}) };
    if (Object.keys(merged).length) elements[name] = merged;
  }
  if (Object.keys(elements).length) out.elements = elements;
  const blocks: NonNullable<ThemeDesign['blocks']> = {};
  for (const name of new Set([...Object.keys(base.blocks ?? {}), ...Object.keys(override.blocks ?? {})])) {
    blocks[name] = { ...(base.blocks?.[name] ?? {}), ...(override.blocks?.[name] ?? {}) };
  }
  if (Object.keys(blocks).length) out.blocks = blocks;
  if (!out.palette) delete out.palette;
  if (!out.spacing) delete out.spacing;
  return out;
}

/**
 * Resolve the effective design: theme design, then the selected style
 * variation, then the owner's global-styles overrides.
 */
export function resolveDesign(
  themeDesign: unknown,
  variations: unknown,
  globalStyles: unknown,
): { design: ThemeDesign; variation: StyleVariation | null; variations: StyleVariation[] } {
  const cleanVariations = sanitizeStyleVariations(variations);
  const global = sanitizeGlobalStyles(globalStyles);
  const variation = cleanVariations.find((item) => item.id === global.variation) ?? null;
  let design = sanitizeThemeDesign(themeDesign);
  if (variation?.design) design = mergeThemeDesign(design, variation.design);
  if (global.design) design = mergeThemeDesign(design, global.design);
  return { design, variation, variations: cleanVariations };
}

const ELEMENT_SELECTORS: Record<DesignElementName, string> = {
  body: 'body, .op-site',
  h1: '.op-site h1',
  h2: '.op-site h2',
  h3: '.op-site h3',
  h4: '.op-site h4',
  h5: '.op-site h5',
  h6: '.op-site h6',
  link: '.op-site a',
  button: '.op-site button, .op-site .op-button, .op-site input[type="submit"]',
  caption: '.op-site figcaption, .op-site .op-caption',
};

const PROP_CSS: Record<string, string> = {
  textColor: 'color',
  backgroundColor: 'background-color',
  fontFamily: 'font-family',
  fontSize: 'font-size',
  lineHeight: 'line-height',
  letterSpacing: 'letter-spacing',
  textTransform: 'text-transform',
  fontWeight: 'font-weight',
  fontStyle: 'font-style',
  padding: 'padding',
  margin: 'margin',
  borderRadius: 'border-radius',
  borderWidth: 'border-width',
  borderStyle: 'border-style',
  borderColor: 'border-color',
};

function styleDeclarations(props: DesignStyleProps): string {
  const parts: string[] = [];
  for (const [key, css] of Object.entries(PROP_CSS)) {
    const value = (props as Record<string, string | undefined>)[key];
    if (value) parts.push(`${css}: ${value}`);
  }
  return parts.join('; ');
}

/** Block type -> CSS class used for per-block defaults. */
export function blockDesignClass(blockName: string): string {
  return `op-block-${blockName.replace(/[^a-z0-9]+/g, '-')}`;
}

/**
 * Generate the site-wide design stylesheet: CSS variables for every
 * preset plus element and per-block default rules. Input is sanitized
 * here again, so callers may pass stored JSON directly.
 */
export function designCss(input: unknown): string {
  const design = sanitizeThemeDesign(input);
  const vars: string[] = [];
  for (const preset of design.palette ?? []) vars.push(`--op-color-${preset.slug}: ${preset.value}`);
  for (const family of design.typography?.fontFamilies ?? []) {
    vars.push(`--op-font-family-${family.slug}: ${family.stack}`);
  }
  for (const preset of design.typography?.fontSizes ?? []) {
    vars.push(`--op-font-size-${preset.slug}: ${preset.value}`);
  }
  for (const preset of design.typography?.fontWeights ?? []) {
    vars.push(`--op-font-weight-${preset.slug}: ${preset.value}`);
  }
  for (const preset of design.typography?.lineHeights ?? []) {
    vars.push(`--op-line-height-${preset.slug}: ${preset.value}`);
  }
  for (const preset of design.spacing ?? []) vars.push(`--op-spacing-${preset.slug}: ${preset.value}`);
  if (design.layout?.contentWidth) vars.push(`--op-layout-content: ${design.layout.contentWidth}`);
  if (design.layout?.wideWidth) vars.push(`--op-layout-wide: ${design.layout.wideWidth}`);

  const families = new Map((design.typography?.fontFamilies ?? []).map((f) => [f.slug, f.stack]));
  const bodyStack = design.typography?.bodyFont ? families.get(design.typography.bodyFont) : undefined;
  const headingStack = design.typography?.headingFont
    ? families.get(design.typography.headingFont)
    : undefined;
  if (bodyStack) vars.push(`--op-font: ${bodyStack}`);
  if (headingStack) vars.push(`--op-font-heading: ${headingStack}`);

  const rules: string[] = [];
  if (vars.length) rules.push(`:root { ${vars.join('; ')}; }`);
  if (bodyStack) rules.push(`body, .op-site { font-family: ${bodyStack}; }`);
  if (headingStack) {
    rules.push(`.op-site h1, .op-site h2, .op-site h3, .op-site h4, .op-site h5, .op-site h6 { font-family: ${headingStack}; }`);
  }
  if (design.layout?.contentWidth) {
    rules.push(`.op-site .op-content-width { max-width: ${design.layout.contentWidth}; }`);
  }
  if (design.layout?.wideWidth) {
    rules.push(`.op-site .op-wide-width { max-width: ${design.layout.wideWidth}; }`);
  }
  for (const name of DESIGN_ELEMENTS) {
    const props = design.elements?.[name];
    if (!props) continue;
    const declarations = styleDeclarations(props);
    if (declarations) rules.push(`${ELEMENT_SELECTORS[name]} { ${declarations}; }`);
  }
  for (const [blockName, props] of Object.entries(design.blocks ?? {})) {
    const declarations = styleDeclarations(props);
    if (declarations) rules.push(`.op-site .${blockDesignClass(blockName)} { ${declarations}; }`);
  }
  return rules.join('\n');
}

/**
 * Legacy bridge: derive a design from old-style theme tokens so runtime
 * themes without a `design` section still expose palette/font presets.
 */
export function designFromTokens(tokens: Record<string, string> | undefined): ThemeDesign {
  if (!tokens) return {};
  const palette: DesignPreset[] = [];
  const colorKeys: [string, string][] = [
    ['accent', 'Accent'],
    ['background', 'Background'],
    ['surface', 'Surface'],
    ['text', 'Text'],
    ['muted', 'Muted'],
    ['headerBackground', 'Header background'],
    ['headerText', 'Header text'],
  ];
  for (const [key, name] of colorKeys) {
    const value = sanitizeColor(tokens[key]);
    if (value) palette.push({ slug: key.replace(/([A-Z])/g, '-$1').toLowerCase(), name, value });
  }
  const design: ThemeDesign = {};
  if (palette.length) design.palette = palette;
  const font = tokens.font;
  if (font === 'sans' || font === 'serif' || font === 'mono') {
    design.typography = {
      fontFamilies: [{ slug: font, name: font[0].toUpperCase() + font.slice(1), stack: themeFontStack(font) }],
      bodyFont: font,
    };
  }
  if (tokens.maxWidth && LENGTH_RE.test(tokens.maxWidth)) {
    design.layout = { contentWidth: tokens.maxWidth };
  }
  return design;
}
