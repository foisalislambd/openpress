/**
 * Shared validation for the render/chrome hook slice (H3-A):
 * render_block / pre_render_block / shortcode.render / embed.html /
 * oembed.data html, body_class / post_class, language_attributes,
 * wp_body_open, allowed_block_types, block_categories, block_type.args.
 *
 * Safety shape (same as H1/H2): plugin filter results are never trusted.
 * HTML filters run BEFORE the sanitizer; class/attr/list results are
 * re-validated against token allowlists; list filters that could widen a
 * core allowlist (allowed_block_types) are intersected, never widened.
 */
import { sanitizeThemeHtml } from '../extensions/theme-html-sanitize';
import { sanitizeFooterHtml } from '../extensions/head-html';

/** Structural subset of HooksService so pure render code stays DI-free. */
export interface RenderHooks {
  applyFilters<T>(hook: string, value: T, ...args: unknown[]): Promise<T>;
}

export const MAX_FILTERED_HTML = 100_000;

/**
 * Sanitize plugin-filtered HTML. Core-rendered HTML is already built from
 * escaped values and may carry style attributes / form controls / iframe
 * embeds the allowlist sanitizer would strip, so an unchanged result keeps
 * the core markup verbatim; any plugin change is run through the existing
 * allowlist sanitizer (sanitizeThemeHtml) before it can reach a page.
 * Non-string results fall back to the core value.
 */
export function sanitizeFilteredHtml(coreHtml: string, filtered: unknown): string {
  if (typeof filtered !== 'string') return coreHtml;
  if (filtered === coreHtml) return coreHtml;
  return sanitizeThemeHtml(filtered.slice(0, MAX_FILTERED_HTML));
}

/** Sanitize HTML that is entirely plugin-produced (pre_render_block). */
export function sanitizePluginHtml(html: string): string {
  return sanitizeThemeHtml(html.slice(0, MAX_FILTERED_HTML));
}

const CLASS_TOKEN = /^[A-Za-z_-][A-Za-z0-9_-]{0,60}$/;

/** body_class / post_class result: validated class tokens only. */
export function validateClassList(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  const out: string[] = [];
  for (const item of value.slice(0, 64)) {
    if (typeof item !== 'string') continue;
    for (const token of item.split(/\s+/)) {
      if (CLASS_TOKEN.test(token) && !out.includes(token)) out.push(token);
      if (out.length >= 32) return out;
    }
  }
  return out;
}

/** wp_body_open lines: plain text only, like wp_footer. */
export function validatePlainLines(value: unknown): string[] {
  return sanitizeFooterHtml(value);
}

export interface LanguageAttributes {
  lang: string;
  dir: 'ltr' | 'rtl' | 'auto';
}

const LANG_TAG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** language_attributes result: only lang/dir survive, both validated. */
export function validateLanguageAttributes(
  value: unknown,
  fallback: LanguageAttributes,
): LanguageAttributes {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const record = value as Record<string, unknown>;
  const lang =
    typeof record.lang === 'string' && LANG_TAG.test(record.lang.trim())
      ? record.lang.trim()
      : fallback.lang;
  const dir =
    record.dir === 'ltr' || record.dir === 'rtl' || record.dir === 'auto'
      ? record.dir
      : fallback.dir;
  return { lang, dir };
}

/**
 * Core inserter categories. Mirrors BLOCK_CATEGORIES in
 * packages/shared/src/block-registry.ts (the API does not depend on
 * @openpress/shared, same duplication pattern as the theme sanitizer).
 */
export const CORE_BLOCK_CATEGORIES: { name: string; title: string }[] = [
  { name: 'text', title: 'Text' },
  { name: 'media', title: 'Media' },
  { name: 'design', title: 'Design' },
  { name: 'widgets', title: 'Widgets' },
  { name: 'embeds', title: 'Embeds' },
];

const CATEGORY_SLUG = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * block_categories result: plugins may add/rename/remove categories, but
 * every entry must be a valid slug + capped plain title, deduped, capped.
 */
export function validateBlockCategories(
  value: unknown,
): { name: string; title: string }[] {
  if (!Array.isArray(value)) return CORE_BLOCK_CATEGORIES.map((row) => ({ ...row }));
  const out: { name: string; title: string }[] = [];
  for (const item of value.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const title =
      typeof record.title === 'string' ? record.title.replace(/<[^>]*>/g, '').trim() : '';
    if (!CATEGORY_SLUG.test(name) || !title || out.some((row) => row.name === name)) continue;
    out.push({ name, title: title.slice(0, 80) });
    if (out.length >= 24) break;
  }
  return out;
}

/**
 * allowed_block_types result: intersect with the types core + installed
 * plugins actually provide. A filter can restrict the inserter, never
 * invent a block type validateBlocks would then have to trust.
 */
export function intersectAllowedBlockTypes(value: unknown, known: string[]): string[] {
  if (!Array.isArray(value)) return [...known];
  const knownSet = new Set(known);
  const out: string[] = [];
  for (const item of value.slice(0, 512)) {
    if (typeof item === 'string' && knownSet.has(item) && !out.includes(item)) out.push(item);
  }
  return out;
}

export interface BlockTypeArgs {
  title: string;
  description?: string;
  attributes: { key: string; type: 'string' | 'number' | 'boolean'; label?: string }[];
}

const ATTRIBUTE_KEY = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * block_type.args result for a plugin block: title/description/attributes
 * may change; name/pluginId/editor/render are pinned by the caller and
 * never read from the filter result.
 */
export function validateBlockTypeArgs(value: unknown, fallback: BlockTypeArgs): BlockTypeArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const record = value as Record<string, unknown>;
  const title =
    typeof record.title === 'string' && record.title.trim()
      ? record.title.replace(/<[^>]*>/g, '').trim().slice(0, 120)
      : fallback.title;
  const description =
    typeof record.description === 'string'
      ? record.description.replace(/<[^>]*>/g, '').trim().slice(0, 300) || undefined
      : fallback.description;
  let attributes = fallback.attributes;
  if (Array.isArray(record.attributes)) {
    attributes = record.attributes
      .filter(
        (attribute): attribute is Record<string, unknown> =>
          Boolean(attribute) &&
          typeof attribute === 'object' &&
          !Array.isArray(attribute) &&
          typeof (attribute as Record<string, unknown>).key === 'string' &&
          ATTRIBUTE_KEY.test((attribute as Record<string, unknown>).key as string),
      )
      .slice(0, 12)
      .map((attribute) => ({
        key: attribute.key as string,
        type:
          attribute.type === 'number' || attribute.type === 'boolean'
            ? (attribute.type as 'number' | 'boolean')
            : ('string' as const),
        ...(typeof attribute.label === 'string'
          ? { label: attribute.label.replace(/<[^>]*>/g, '').slice(0, 120) }
          : {}),
      }));
  }
  return { title, description, attributes };
}
