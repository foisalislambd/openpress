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
  settings?: { key: string; type?: 'string' | 'number' | 'boolean'; label?: string; default?: string }[];
  patterns?: { name: string; title: string; blocks?: unknown[] }[];
  styles?: { block: string; name: string; label: string }[];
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
