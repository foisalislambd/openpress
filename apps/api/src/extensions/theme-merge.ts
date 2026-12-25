import { sanitizeThemeTokens } from './theme-html-sanitize';
import {
  mergeThemeDesign,
  sanitizeStyleVariations,
  sanitizeThemeDesign,
  type StyleVariation,
  type ThemeDesign,
} from '../themes/design';

export interface ThemeContribution {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  author?: string;
  engine?: string;
  parent?: string;
  tokens?: Record<string, string>;
  templates?: string[];
  templateParts?: string[];
  menuLocations?: { id: string; label: string }[];
  widgetAreas?: string[];
  settings?: { key: string; type?: string; label?: string; default?: string }[];
  patterns?: { name: string; title: string; blocks?: unknown[] }[];
  styles?: { block: string; name: string; label: string }[];
  design?: ThemeDesign;
  variations?: StyleVariation[];
}

const ID_RE = /^[a-z0-9][a-z0-9-_]{0,40}$/;
const BLOCK_RE = /^[a-z0-9][a-z0-9/-]{0,80}$/;

function cleanString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

type Setting = { key: string; type?: string; label?: string; default?: string };

function sanitizeSetting(setting: Setting): Setting | null {
  if (!setting || typeof setting.key !== 'string' || !ID_RE.test(setting.key)) return null;
  const out: Setting = { key: setting.key };
  if (setting.type === 'string' || setting.type === 'number' || setting.type === 'boolean') {
    out.type = setting.type;
  }
  if (cleanString(setting.label, 80)) out.label = setting.label;
  if (cleanString(setting.default, 500)) out.default = setting.default;
  return out;
}

export function mergeThemeManifest<T extends ThemeContribution>(child: T, parent: ThemeContribution | null): T {
  if (!parent || parent.id === child.id) return sanitizeTheme(child);
  const settings = new Map<string, Setting>();
  for (const setting of [...(parent.settings ?? []), ...(child.settings ?? [])]) {
    const clean = sanitizeSetting(setting);
    if (clean) settings.set(clean.key, clean);
  }
  const patterns = new Map<string, { name: string; title: string; blocks?: unknown[] }>();
  for (const pattern of [...(parent.patterns ?? []), ...(child.patterns ?? [])]) {
    const clean = sanitizePattern(pattern);
    if (clean) patterns.set(clean.name, clean);
  }
  const styles = new Map<string, { block: string; name: string; label: string }>();
  for (const style of [...(parent.styles ?? []), ...(child.styles ?? [])]) {
    const clean = sanitizeStyle(style);
    if (clean) styles.set(`${clean.block}:${clean.name}`, clean);
  }
  return sanitizeTheme({
    ...parent,
    ...child,
    id: child.id,
    parent: child.parent,
    // Token values are allowlist-validated; a parent cannot smuggle a CSS
    // value past the child's install-time checks, or vice versa.
    tokens: sanitizeThemeTokens({ ...(parent.tokens ?? {}), ...(child.tokens ?? {}) }),
    templates: unique([...(parent.templates ?? []), ...(child.templates ?? [])]),
    templateParts: unique([...(parent.templateParts ?? []), ...(child.templateParts ?? [])]),
    menuLocations: (child.menuLocations?.length ? child.menuLocations : parent.menuLocations) ?? [],
    widgetAreas: (child.widgetAreas?.length ? child.widgetAreas : parent.widgetAreas) ?? [],
    settings: [...settings.values()],
    patterns: [...patterns.values()],
    styles: [...styles.values()],
    // Design layers parent -> child; variations merge by id, child wins.
    design: mergeThemeDesign(
      sanitizeThemeDesign(parent.design),
      sanitizeThemeDesign(child.design),
    ),
    variations: [
      ...new Map(
        [...sanitizeStyleVariations(parent.variations), ...sanitizeStyleVariations(child.variations)].map(
          (variation) => [variation.id, variation],
        ),
      ).values(),
    ],
  });
}

function sanitizePattern(pattern: { name: string; title: string; blocks?: unknown[] }) {
  if (
    !pattern ||
    typeof pattern.name !== 'string' ||
    !BLOCK_RE.test(pattern.name) ||
    pattern.name.includes('//') ||
    pattern.name.endsWith('/') ||
    !cleanString(pattern.title, 120) ||
    pattern.title.length === 0 ||
    (pattern.blocks !== undefined && !Array.isArray(pattern.blocks))
  ) {
    return null;
  }
  return { name: pattern.name, title: pattern.title, blocks: pattern.blocks ?? [] };
}

function sanitizeStyle(style: { block: string; name: string; label: string }) {
  if (
    !style ||
    typeof style.block !== 'string' ||
    !BLOCK_RE.test(style.block) ||
    typeof style.name !== 'string' ||
    !ID_RE.test(style.name) ||
    !cleanString(style.label, 80) ||
    style.label.length === 0
  ) {
    return null;
  }
  return { block: style.block, name: style.name, label: style.label };
}

function sanitizeTheme<T extends ThemeContribution>(theme: T): T {
  return {
    ...theme,
    tokens: theme.tokens ? sanitizeThemeTokens(theme.tokens) : theme.tokens,
    templates: unique(theme.templates ?? []),
    templateParts: unique(theme.templateParts ?? []),
    menuLocations: (theme.menuLocations ?? [])
      .filter((item) => item && ID_RE.test(item.id) && cleanString(item.label, 80))
      .map((item) => ({ id: item.id, label: item.label }))
      .slice(0, 12),
    widgetAreas: (theme.widgetAreas ?? []).filter((area) => ID_RE.test(area)).slice(0, 12),
    settings: (theme.settings ?? [])
      .map(sanitizeSetting)
      .filter((item): item is Setting => item !== null)
      .slice(0, 40),
    styles: (theme.styles ?? [])
      .map(sanitizeStyle)
      .filter((item): item is { block: string; name: string; label: string } => item !== null)
      .slice(0, 40),
    patterns: (theme.patterns ?? [])
      .map(sanitizePattern)
      .filter((item): item is { name: string; title: string; blocks: unknown[] } => item !== null)
      .slice(0, 40),
    design: sanitizeThemeDesign(theme.design),
    variations: sanitizeStyleVariations(theme.variations),
  };
}

function unique(values: string[]) {
  return [...new Set(values.filter((value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(value)))];
}
