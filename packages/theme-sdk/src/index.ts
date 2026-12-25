/**
 * Public contract for an OpenPress theme package.
 *
 * `runtime-v1` (tokens) and `template-v1` (HTML templates) themes carry no
 * code: template HTML is allowlist-sanitized and {{values}} are escaped.
 * `react-v1` themes are trusted admin code. They install, build and run only
 * when the operator enables code themes (OPENPRESS_CODE_THEMES; off by
 * default in production). Any source check on a code theme is defense in
 * depth, not a sandbox boundary.
 */

export type ThemeEngine = 'runtime-v1' | 'template-v1' | 'react-v1';

/** Same field contract the plugin SDK and the admin renderer use. */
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
  type?: AdminFieldType;
  options?: (AdminFieldOption | string)[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  help?: string;
  default?: unknown;
}

/**
 * One customizer setting. Legacy `string`/`boolean` types are still accepted
 * and render as text/checkbox; saved values are coerced (checkbox boolean,
 * number number-or-null, the rest strings). Keys match
 * `^[a-zA-Z][a-zA-Z0-9_-]{0,40}$` and must be unique; at most 40 settings.
 */
export interface ThemeSetting extends Omit<AdminField, 'label' | 'type' | 'default'> {
  label?: string;
  type?: AdminFieldType | 'string' | 'boolean';
  default?: string | number | boolean;
}
export type ThemeFont = 'sans' | 'serif' | 'mono';
export type ThemeLayout = 'cards' | 'list';

export interface ThemeTokens {
  background?: string;
  surface?: string;
  text?: string;
  muted?: string;
  accent?: string;
  accentText?: string;
  headerBackground?: string;
  headerText?: string;
  font?: ThemeFont;
  radius?: string;
  layout?: ThemeLayout;
  maxWidth?: string;
}

/** One named design preset (palette color, font size, spacing step…). */
export interface DesignPreset {
  slug: string;
  name: string;
  value: string;
}

export interface DesignFontFamily {
  slug: string;
  name: string;
  /** CSS font-family stack; families only, never url() — upload fonts via the font library. */
  stack: string;
}

export type DesignElementName =
  | 'body' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'link' | 'button' | 'caption';

/** Allowlisted style props for element/block defaults (values are sanitized server-side). */
export type DesignStyleProps = Partial<
  Record<
    | 'textColor' | 'backgroundColor' | 'fontFamily' | 'fontSize' | 'lineHeight'
    | 'letterSpacing' | 'textTransform' | 'fontWeight' | 'fontStyle' | 'padding'
    | 'margin' | 'borderRadius' | 'borderWidth' | 'borderStyle' | 'borderColor',
    string
  >
>;

/**
 * The theme design system (global styles): palette, typography, spacing,
 * layout widths, element styles and per-block defaults. Generates CSS
 * variables (--op-color-*, --op-font-family-*, …) on every public page
 * for all three engines, and presets in the editor inspector. The site
 * owner can override any of it from Appearance → Global styles.
 */
export interface ThemeDesign {
  palette?: DesignPreset[];
  typography?: {
    fontFamilies?: DesignFontFamily[];
    fontSizes?: DesignPreset[];
    fontWeights?: DesignPreset[];
    lineHeights?: DesignPreset[];
    bodyFont?: string;
    headingFont?: string;
  };
  spacing?: DesignPreset[];
  layout?: { contentWidth?: string; wideWidth?: string };
  elements?: Partial<Record<DesignElementName, DesignStyleProps>>;
  blocks?: Record<string, DesignStyleProps>;
}

/** A one-click alternate look: partial design (and legacy tokens) over the base design. */
export interface StyleVariation {
  id: string;
  name: string;
  description?: string;
  design?: ThemeDesign;
  tokens?: Record<string, string>;
}

export interface ThemeManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  engine: ThemeEngine;
  tokens?: ThemeTokens;
  /** Entry file for a `react-v1` theme. */
  entry?: string;
  /**
   * npm packages this react-v1 theme imports, pinned to a version or ^/~
   * range. Installed only when THEME_INSTALL_DEPS=true, from a package.json
   * generated from this manifest, with install scripts disabled. Do not put
   * package.json or a lockfile in the theme zip. react/react-dom are
   * provided by the host and must not be declared.
   */
  dependencies?: Record<string, string>;
  /** Template hierarchy names this theme implements, such as single-post. */
  templates?: string[];
  /** Partial names in parts/, such as header. */
  templateParts?: string[];
  /** Installed theme id. Missing templates are read from the parent. */
  parent?: string;
  menuLocations?: { id: string; label: string }[];
  widgetAreas?: string[];
  /** Customizer-style settings. Values are escaped when a template prints them. */
  settings?: ThemeSetting[];
  patterns?: { name: string; title: string; blocks?: unknown[] }[];
  styles?: { block: string; name: string; label: string }[];
  /** Design system (global styles) declaration; see ThemeDesign. */
  design?: ThemeDesign;
  /** Style variations the owner can switch between in the customizer. */
  variations?: StyleVariation[];
}

export function defineTheme<T extends ThemeManifest>(manifest: T): T {
  return manifest;
}

export {
  decodeHtmlEntities,
  escapeHtml,
  isSafeThemeUrl,
  renderThemeTemplate,
  sanitizeThemeHtml,
  splitYield,
  themeTemplateHasActiveContent,
} from './templates.js';
export type { ThemeTemplateData } from './templates.js';
