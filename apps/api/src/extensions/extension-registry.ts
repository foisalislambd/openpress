import { Injectable } from '@nestjs/common';
import { kses } from '../html/kses';
import { HooksService, NOOP_HOOKS } from '../hooks/hooks.service';
import { sanitizeFilteredHtml } from '../blocks/render-hooks';
import { AdminField } from './admin-fields';
import { CollectionSchema } from './collections';
import {
  AssetOptions,
  EnqueuedAsset,
  assetHref,
  assetTags,
  localizeScript,
  normalizeAssetOptions,
  sortAssetsByDeps,
} from './plugin-assets';

export type { AdminField, AdminFieldOption, AdminFieldType } from './admin-fields';
export { normalizeAdminFields, validateAdminFieldValue, validateAdminFieldValues } from './admin-fields';

export interface AdminColumn {
  key: string;
  label: string;
}

export interface AdminPage {
  pluginId: string;
  slug: string;
  title: string;
  menuTitle: string;
  fields: AdminField[];
  /** form saves settings. list reads a collection. content lists a post type. html is pre-sanitized. app is an isolated bundle. */
  screen?: 'form' | 'list' | 'content' | 'html' | 'app';
  collection?: string;
  postType?: string;
  columns?: AdminColumn[];
  html?: string;
  /** Plugin-relative HTML file for an app screen. Not sent to the browser. */
  entry?: string;
}

export interface MetaBox {
  pluginId: string;
  id: string;
  title: string;
  postTypes: string[];
  fields: AdminField[];
}

export interface DashboardWidget {
  pluginId: string;
  id: string;
  title: string;
  render: () => string | Promise<string>;
}

export interface AdminNotice {
  pluginId: string;
  type: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface WidgetType {
  pluginId: string;
  id: string;
  name: string;
  render: (instance: { title?: string; text?: string }) => string | Promise<string>;
}

export interface Shortcode {
  pluginId: string;
  tag: string;
  /**
   * `innerContent` is the already-expanded content between
   * `[tag]...[/tag]`, or undefined for a self-closing `[tag]` / `[tag /]`.
   * Output is escaped as plain text (except the {{form:id}} marker).
   */
  render: (attrs: Record<string, string>, innerContent?: string) => string | Promise<string>;
}

export interface PluginForm {
  pluginId: string;
  id: string;
  title: string;
  fields: AdminField[];
  submit: (values: Record<string, unknown>) => unknown | Promise<unknown>;
}

export interface BlockTemplateNode {
  name: string;
  attributes?: Record<string, string | number | boolean>;
  innerBlocks?: BlockTemplateNode[];
}

/** Inserter variation preset for a plugin block (mirrors shared BlockVariation). */
export interface BlockVariation {
  name: string;
  title: string;
  description: string;
  icon: string;
  keywords: string[];
  attributes: Record<string, string | number | boolean>;
  innerBlocks?: BlockTemplateNode[];
  isDefault?: boolean;
}

export interface EditorBlock {
  pluginId: string;
  name: string;
  title: string;
  description?: string;
  attributes?: { key: string; type: 'string' | 'number' | 'boolean'; label?: string }[];
  variations?: BlockVariation[];
  /** Plugin-relative HTML file for the isolated block editor. */
  editor?: string;
  render?: (props: Record<string, unknown>) => string | Promise<string>;
}

const VARIATION_NAME_RE = /^[a-z0-9][a-z0-9/_-]{0,80}$/;
const TEMPLATE_BLOCK_RE = /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/;
const ATTRIBUTE_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

function scalarAttributes(raw: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 30)) {
    if (!ATTRIBUTE_KEY_RE.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 500);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

function templateNodes(raw: unknown, depth: number, budget: { left: number }): BlockTemplateNode[] {
  if (!Array.isArray(raw) || depth > 4) return [];
  const out: BlockTemplateNode[] = [];
  for (const item of raw.slice(0, 20)) {
    if (budget.left <= 0) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== 'string' || !TEMPLATE_BLOCK_RE.test(record.name)) continue;
    budget.left -= 1;
    const node: BlockTemplateNode = { name: record.name };
    const attributes = scalarAttributes(record.attributes);
    if (Object.keys(attributes).length) node.attributes = attributes;
    const inner = templateNodes(record.innerBlocks, depth + 1, budget);
    if (inner.length) node.innerBlocks = inner;
    out.push(node);
  }
  return out;
}

/**
 * Sanitize block variations arriving from a plugin process (untrusted IPC)
 * before they reach chrome.blocks[].variations and the editor inserter.
 * Invalid entries are dropped, strings capped, attribute values kept
 * scalar-only, inner-block templates depth/node capped, names deduped,
 * and at most one variation stays marked default.
 */
export function normalizeBlockVariations(raw: unknown): BlockVariation[] {
  if (!Array.isArray(raw)) return [];
  const out: BlockVariation[] = [];
  const seen = new Set<string>();
  let defaultSeen = false;
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    if (!VARIATION_NAME_RE.test(name) || !title || seen.has(name)) continue;
    seen.add(name);
    const variation: BlockVariation = {
      name,
      title: title.slice(0, 120),
      description: typeof record.description === 'string' ? record.description.slice(0, 300) : '',
      icon:
        typeof record.icon === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(record.icon)
          ? record.icon
          : 'plugins',
      keywords: Array.isArray(record.keywords)
        ? record.keywords
            .filter((word): word is string => typeof word === 'string')
            .map((word) => word.slice(0, 40))
            .slice(0, 10)
        : [],
      attributes: scalarAttributes(record.attributes),
    };
    const inner = templateNodes(record.innerBlocks, 0, { left: 50 });
    if (inner.length) variation.innerBlocks = inner;
    if (record.isDefault === true && !defaultSeen) {
      variation.isDefault = true;
      defaultSeen = true;
    }
    out.push(variation);
  }
  return out;
}

export interface GraphqlTypeDef {
  pluginId: string;
  sdl: string;
}

export interface GraphqlFieldDef {
  pluginId: string;
  role: 'query' | 'mutation';
  name: string;
  args: string;
  returns: string;
  resolve: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

export interface PluginRouteUser {
  id: string;
  email?: string;
  role?: string;
  capabilities: string[];
}

export interface PluginRoute {
  pluginId: string;
  method: string;
  path: string;
  /** When true, the route requires a signed-in session. The iframe never sees that session. */
  auth?: boolean;
  /** When set, the signed-in user must also hold this capability. Implies auth. */
  capability?: string;
  handler: (req: {
    query: Record<string, string>;
    body: unknown;
    user: PluginRouteUser | null;
  }) => unknown | Promise<unknown>;
}

export interface PluginAsset extends EnqueuedAsset {}

export type { AssetOptions };

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Per-plugin registration caps so one plugin cannot bloat chrome/registry responses. */
export const REGISTRATION_CAPS: Record<string, number> = {
  pages: 20,
  collections: 50,
  metaBoxes: 50,
  dashboard: 20,
  forms: 50,
  notices: 20,
  widgets: 50,
  shortcodes: 50,
  blocks: 50,
  routes: 100,
  graphqlTypes: 50,
  graphqlFields: 100,
  assets: 50,
};

/** Shortcode tags and block names core owns; plugins may not shadow them. */
export const RESERVED_SHORTCODES = new Set([
  'gallery', 'caption', 'embed', 'audio', 'video', 'playlist', 'form', 'widget', 'block',
]);
export const RESERVED_BLOCK_NAMES = new Set([
  'paragraph', 'heading', 'image', 'list', 'quote', 'code', 'table', 'separator',
  'spacer', 'buttons', 'columns', 'group', 'cover', 'gallery', 'embed', 'pluginBlock',
  'core/paragraph', 'core/heading', 'core/image', 'core/list', 'core/quote',
]);
const RESERVED_GRAPHQL_FIELDS = new Set([
  'posts', 'post', 'media', 'categories', 'tags', 'comments',
  'createContent', 'updateContent', 'deleteContent', 'createComment',
]);
const RESERVED_GRAPHQL_TYPES = new Set(['Post', 'PostList', 'MediaItem', 'Term', 'Comment', 'DeleteResult', 'Query', 'Mutation']);

function assertCap(rows: { pluginId: string }[], pluginId: string, kind: string) {
  const cap = REGISTRATION_CAPS[kind] ?? 50;
  if (rows.filter((row) => row.pluginId === pluginId).length >= cap) {
    throw new Error(`Plugin "${pluginId}" exceeded the ${kind} registration limit (${cap})`);
  }
}

function styleClass(props: Record<string, unknown> | undefined) {
  const style = typeof props?.blockStyle === 'string' ? props.blockStyle : '';
  const current = typeof props?.className === 'string' ? props.className : '';
  if (!/^[a-z0-9-]{1,40}$/.test(style)) return current;
  const extra = `is-style-${style}`;
  return current.includes(extra) ? current : `${current} ${extra}`.trim();
}

export function escapePluginText(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface ShortcodeNode {
  tag: string;
  attrs: Record<string, string>;
  /** Raw inner text for `[tag]inner[/tag]`, null for self-closing. */
  inner: string | null;
  raw: string;
}

const SHORTCODE_RE = /\[(\/?)([a-zA-Z][\w-]*)((?:\s+[^\]]*?)?)(\/?)\]/g;

function parseShortcodeAttrs(raw: string | undefined): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!raw) return attrs;
  for (const match of raw.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?/g)) {
    attrs[match[1]] = match[2] ?? match[3] ?? match[4] ?? 'true';
  }
  return attrs;
}

/**
 * Split text into literal strings and registered shortcode nodes.
 * Enclosing shortcodes match their closing tag with same-tag nesting
 * counted, so `[box][box]x[/box][/box]` pairs correctly. Unregistered
 * tags and stray closing tags stay literal (registered shortcodes nested
 * inside them still expand). A registered open tag with no closing tag
 * is treated as self-closing, preserving the original behaviour.
 */
export function parseShortcodes(
  input: string,
  isRegistered: (tag: string) => boolean,
): (string | ShortcodeNode)[] {
  const nodes: (string | ShortcodeNode)[] = [];
  const matches = [...input.matchAll(SHORTCODE_RE)];
  let cursor = 0;
  let index = 0;
  const pushText = (text: string) => {
    if (text) nodes.push(text);
  };
  while (index < matches.length) {
    const match = matches[index];
    const start = match.index ?? 0;
    const [, closing, tag, rawAttrs, selfClosing] = match;
    if (closing || !isRegistered(tag)) {
      index += 1;
      continue;
    }
    pushText(input.slice(cursor, start));
    const attrs = parseShortcodeAttrs(rawAttrs);
    if (selfClosing) {
      nodes.push({ tag, attrs, inner: null, raw: match[0] });
      cursor = start + match[0].length;
      index += 1;
      continue;
    }
    // Find the matching [/tag], counting nested opens of the same tag.
    let depth = 1;
    let closeIndex = -1;
    for (let scan = index + 1; scan < matches.length; scan += 1) {
      const candidate = matches[scan];
      if (candidate[2] !== tag) continue;
      if (candidate[1]) {
        depth -= 1;
        if (depth === 0) {
          closeIndex = scan;
          break;
        }
      } else if (!candidate[4]) {
        depth += 1;
      }
    }
    if (closeIndex === -1) {
      nodes.push({ tag, attrs, inner: null, raw: match[0] });
      cursor = start + match[0].length;
      index += 1;
    } else {
      const close = matches[closeIndex];
      const innerStart = start + match[0].length;
      const innerEnd = close.index ?? innerStart;
      nodes.push({
        tag,
        attrs,
        inner: input.slice(innerStart, innerEnd),
        raw: input.slice(start, innerEnd + close[0].length),
      });
      cursor = innerEnd + close[0].length;
      index = closeIndex + 1;
    }
  }
  pushText(input.slice(cursor));
  return nodes;
}

const MAX_SHORTCODE_DEPTH = 5;
const MAX_SHORTCODE_RENDERS = 50;

/**
 * Synchronous expansion. Inner content is expanded first and passed to
 * render as the second argument; returning the raw match leaves it literal.
 */
export function expandShortcodes(
  input: string,
  render: (tag: string, attrs: Record<string, string>, innerContent?: string) => string,
  isRegistered: (tag: string) => boolean = () => true,
) {
  let budget = MAX_SHORTCODE_RENDERS;
  const expand = (text: string, depth: number): string => {
    if (depth > MAX_SHORTCODE_DEPTH) return text;
    return parseShortcodes(text, isRegistered)
      .map((node) => {
        if (typeof node === 'string') return node;
        if (budget <= 0) return node.raw;
        budget -= 1;
        const inner = node.inner === null ? undefined : expand(node.inner, depth + 1);
        const next = render(node.tag, node.attrs, inner);
        return next === node.raw ? node.raw : next;
      })
      .join('');
  };
  return expand(input, 0);
}

@Injectable()
export class ExtensionRegistry {
  // Optional so tests/scripts can construct the registry bare; Nest
  // injects the global HooksService (same pattern as DynamicBlocksService).
  constructor(private readonly hooks: HooksService = NOOP_HOOKS) {}

  private pages: AdminPage[] = [];
  private widgets: WidgetType[] = [];
  private shortcodes: Shortcode[] = [];
  private blocks: EditorBlock[] = [];
  private routes: PluginRoute[] = [];
  private assets: PluginAsset[] = [];
  private collections: { pluginId: string; schema: CollectionSchema }[] = [];
  private metaBoxes: MetaBox[] = [];
  private dashboard: DashboardWidget[] = [];
  private notices: AdminNotice[] = [];
  private forms: PluginForm[] = [];
  private graphqlTypes: GraphqlTypeDef[] = [];
  private graphqlFields: GraphqlFieldDef[] = [];

  clear(pluginId: string) {
    const keep = <T extends { pluginId: string }>(rows: T[]) => rows.filter((row) => row.pluginId !== pluginId);
    this.pages = keep(this.pages);
    this.widgets = keep(this.widgets);
    this.shortcodes = keep(this.shortcodes);
    this.blocks = keep(this.blocks);
    this.routes = keep(this.routes);
    this.assets = keep(this.assets);
    this.collections = keep(this.collections);
    this.metaBoxes = keep(this.metaBoxes);
    this.dashboard = keep(this.dashboard);
    this.notices = keep(this.notices);
    this.forms = keep(this.forms);
    this.graphqlTypes = keep(this.graphqlTypes);
    this.graphqlFields = keep(this.graphqlFields);
  }

  addPage(page: AdminPage) {
    if (!SLUG_RE.test(page.slug)) throw new Error('Admin page slug must be lowercase');
    if (!this.pages.some((row) => row.pluginId === page.pluginId && row.slug === page.slug)) assertCap(this.pages, page.pluginId, 'pages');
    this.pages = this.pages.filter((row) => !(row.pluginId === page.pluginId && row.slug === page.slug));
    this.pages.push({ ...page, screen: page.screen || 'form' });
  }

  addCollection(pluginId: string, schema: CollectionSchema) {
    if (!this.collections.some((row) => row.pluginId === pluginId && row.schema.name === schema.name)) assertCap(this.collections, pluginId, 'collections');
    this.collections = this.collections.filter((row) => !(row.pluginId === pluginId && row.schema.name === schema.name));
    this.collections.push({ pluginId, schema });
  }

  collection(pluginId: string, name: string) {
    return this.collections.find((row) => row.pluginId === pluginId && row.schema.name === name)?.schema ?? null;
  }

  addMetaBox(box: MetaBox) {
    if (!SLUG_RE.test(box.id)) throw new Error('Meta box id must be lowercase');
    if (!this.metaBoxes.some((row) => row.pluginId === box.pluginId && row.id === box.id)) assertCap(this.metaBoxes, box.pluginId, 'metaBoxes');
    this.metaBoxes = this.metaBoxes.filter((row) => !(row.pluginId === box.pluginId && row.id === box.id));
    this.metaBoxes.push(box);
  }

  addDashboard(widget: DashboardWidget) {
    if (!this.dashboard.some((row) => row.pluginId === widget.pluginId && row.id === widget.id)) assertCap(this.dashboard, widget.pluginId, 'dashboard');
    this.dashboard = this.dashboard.filter((row) => !(row.pluginId === widget.pluginId && row.id === widget.id));
    this.dashboard.push(widget);
  }

  addForm(form: PluginForm) {
    if (!SLUG_RE.test(form.id)) throw new Error('Form id must be lowercase');
    if (!this.forms.some((row) => row.pluginId === form.pluginId && row.id === form.id)) assertCap(this.forms, form.pluginId, 'forms');
    this.forms = this.forms.filter((row) => !(row.pluginId === form.pluginId && row.id === form.id));
    this.forms.push(form);
  }

  form(pluginId: string, id: string) {
    return this.forms.find((row) => row.pluginId === pluginId && row.id === id) ?? null;
  }

  renderForm(pluginId: string, id: string) {
    const form = this.form(pluginId, id);
    if (!form) return '';
    const inputs = form.fields
      .map((field) => {
        const name = escapePluginText(field.key);
        const placeholder = field.placeholder
          ? ` placeholder="${escapePluginText(field.placeholder)}"`
          : '';
        const required = field.required ? ' required' : '';
        let control: string;
        switch (field.type) {
          case 'textarea':
          case 'code':
            control = `<textarea name="${name}"${placeholder}${required}></textarea>`;
            break;
          case 'select':
            control = `<select name="${name}"${required}>${(field.options ?? [])
              .map(
                (option) =>
                  `<option value="${escapePluginText(option.value)}">${escapePluginText(option.label)}</option>`,
              )
              .join('')}</select>`;
            break;
          case 'checkbox':
            control = `<input type="checkbox" name="${name}" value="true">`;
            break;
          case 'number': {
            const min = field.min != null ? ` min="${field.min}"` : '';
            const max = field.max != null ? ` max="${field.max}"` : '';
            control = `<input type="number" name="${name}"${min}${max}${placeholder}${required}>`;
            break;
          }
          case 'url':
          case 'email':
          case 'color':
            control = `<input type="${field.type}" name="${name}"${placeholder}${required}>`;
            break;
          default:
            control = `<input name="${name}"${placeholder}${required}>`;
        }
        const help = field.help ? ` <small>${escapePluginText(field.help)}</small>` : '';
        return `<p><label>${escapePluginText(field.label)} ${control}</label>${help}</p>`;
      })
      .join('');
    return `<form method="post" action="/api/plugins/${escapePluginText(pluginId)}/forms/${escapePluginText(id)}">${inputs}<p><button type="submit">Send</button></p></form>`;
  }

  addNotice(notice: AdminNotice) {
    assertCap(this.notices, notice.pluginId, 'notices');
    this.notices.push({ ...notice, message: notice.message.slice(0, 300) });
  }

  addWidget(widget: WidgetType) {
    if (!SLUG_RE.test(widget.id)) throw new Error('Widget id must be lowercase');
    if (!this.widgets.some((row) => row.pluginId === widget.pluginId && row.id === widget.id)) assertCap(this.widgets, widget.pluginId, 'widgets');
    this.widgets = this.widgets.filter((row) => !(row.pluginId === widget.pluginId && row.id === widget.id));
    this.widgets.push(widget);
  }

  addShortcode(shortcode: Shortcode) {
    if (!/^[a-zA-Z][\w-]{0,40}$/.test(shortcode.tag)) throw new Error('Invalid shortcode tag');
    if (RESERVED_SHORTCODES.has(shortcode.tag.toLowerCase())) {
      throw new Error(`Shortcode "${shortcode.tag}" is reserved by core`);
    }
    const clash = this.shortcodes.find(
      (row) => row.tag === shortcode.tag && row.pluginId !== shortcode.pluginId,
    );
    if (clash) throw new Error(`Shortcode "${shortcode.tag}" is already registered by plugin "${clash.pluginId}"`);
    if (!this.shortcodes.some((row) => row.pluginId === shortcode.pluginId && row.tag === shortcode.tag)) {
      assertCap(this.shortcodes, shortcode.pluginId, 'shortcodes');
    }
    this.shortcodes = this.shortcodes.filter(
      (row) => !(row.pluginId === shortcode.pluginId && row.tag === shortcode.tag),
    );
    this.shortcodes.push(shortcode);
  }

  addBlock(block: EditorBlock) {
    if (!/^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/.test(block.name)) throw new Error('Invalid block name');
    if (RESERVED_BLOCK_NAMES.has(block.name)) throw new Error(`Block "${block.name}" is reserved by core`);
    const namespace = block.name.includes('/') ? block.name.split('/')[0] : null;
    if (namespace && namespace !== block.pluginId) {
      throw new Error(`Block "${block.name}" must use the plugin id as its namespace ("${block.pluginId}/...")`);
    }
    const clash = this.blocks.find((row) => row.name === block.name && row.pluginId !== block.pluginId);
    if (clash) throw new Error(`Block "${block.name}" is already registered by plugin "${clash.pluginId}"`);
    if (!this.blocks.some((row) => row.pluginId === block.pluginId && row.name === block.name)) {
      assertCap(this.blocks, block.pluginId, 'blocks');
    }
    this.blocks = this.blocks.filter((row) => !(row.pluginId === block.pluginId && row.name === block.name));
    this.blocks.push({ ...block, variations: normalizeBlockVariations(block.variations) });
  }

  addRoute(route: PluginRoute) {
    const method = route.method.toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error('Invalid route method');
    if (
      !route.path.startsWith('/') ||
      route.path.length > 200 ||
      route.path.includes('..') ||
      route.path.includes('%') ||
      route.path.includes('\\') ||
      route.path.includes('//') ||
      route.path.includes('?') ||
      route.path.includes('#') ||
      !/^\/[a-zA-Z0-9/_-]*$/.test(route.path)
    ) {
      throw new Error('Invalid plugin route path');
    }
    if (route.capability != null && !/^[a-z][a-z0-9_]{1,63}$/.test(route.capability)) {
      throw new Error('Invalid route capability');
    }
    if (!this.routes.some((row) => row.pluginId === route.pluginId && row.method === method && row.path === route.path)) {
      assertCap(this.routes, route.pluginId, 'routes');
    }
    this.routes = this.routes.filter(
      (row) => !(row.pluginId === route.pluginId && row.method === method && row.path === route.path),
    );
    this.routes.push({ ...route, method, auth: route.auth === true || Boolean(route.capability) });
  }

  addGraphqlType(type: GraphqlTypeDef) {
    const name = /^type\s+([A-Z][A-Za-z0-9]{0,40})\b/.exec(type.sdl.trim())?.[1];
    if (!name || RESERVED_GRAPHQL_TYPES.has(name)) throw new Error('Invalid or reserved GraphQL type');
    const clash = this.graphqlTypes.find(
      (row) => row.pluginId !== type.pluginId && new RegExp(`^type\\s+${name}\\b`).test(row.sdl.trim()),
    );
    if (clash) throw new Error(`GraphQL type "${name}" is already registered by plugin "${clash.pluginId}"`);
    if (!this.graphqlTypes.some((row) => row.pluginId === type.pluginId && row.sdl === type.sdl)) {
      assertCap(this.graphqlTypes, type.pluginId, 'graphqlTypes');
    }
    this.graphqlTypes = this.graphqlTypes.filter((row) => !(row.pluginId === type.pluginId && row.sdl === type.sdl));
    this.graphqlTypes.push(type);
  }

  addGraphqlField(field: GraphqlFieldDef) {
    if (RESERVED_GRAPHQL_FIELDS.has(field.name)) throw new Error(`GraphQL field "${field.name}" is reserved by core`);
    const clash = this.graphqlFields.find(
      (row) => row.role === field.role && row.name === field.name && row.pluginId !== field.pluginId,
    );
    if (clash) throw new Error(`GraphQL field "${field.name}" is already registered by plugin "${clash.pluginId}"`);
    if (!this.graphqlFields.some((row) => row.pluginId === field.pluginId && row.role === field.role && row.name === field.name)) {
      assertCap(this.graphqlFields, field.pluginId, 'graphqlFields');
    }
    this.graphqlFields = this.graphqlFields.filter(
      (row) => !(row.pluginId === field.pluginId && row.role === field.role && row.name === field.name),
    );
    this.graphqlFields.push(field);
  }

  graphqlExtensions() {
    return { types: this.graphqlTypes.map((row) => ({ ...row })), fields: this.graphqlFields.map((row) => ({ ...row })) };
  }

  addAsset(asset: PluginAsset) {
    if (!/^[a-z0-9][a-z0-9-_]{0,63}$/.test(asset.handle)) throw new Error('Invalid asset handle');
    const file = asset.file.replace(/^\/+/, '');
    if (
      !file ||
      file.length > 200 ||
      file.includes('..') ||
      file.includes('%') ||
      file.includes('\\') ||
      !/^[a-zA-Z0-9][a-zA-Z0-9./_-]*$/.test(file) ||
      (asset.kind === 'style' ? !file.endsWith('.css') : !file.endsWith('.js'))
    ) {
      throw new Error('Invalid asset file');
    }
    if (!this.assets.some((row) => row.pluginId === asset.pluginId && row.handle === asset.handle && row.kind === asset.kind)) {
      assertCap(this.assets, asset.pluginId, 'assets');
    }
    this.assets = this.assets.filter(
      (row) => !(row.pluginId === asset.pluginId && row.handle === asset.handle && row.kind === asset.kind),
    );
    const { deps, version, media, placement, data } = normalizeAssetOptions(asset);
    this.assets.push({
      pluginId: asset.pluginId,
      handle: asset.handle,
      href: asset.href,
      kind: asset.kind,
      file,
      ...(deps ? { deps } : {}),
      ...(version ? { version } : {}),
      ...(media ? { media } : {}),
      placement: placement ?? 'head',
      ...(data !== undefined ? { data } : {}),
    });
  }

  adminPages() {
    return this.pages.map((page) => {
      const copy = { ...page };
      delete copy.entry;
      return copy;
    });
  }

  listMetaBoxes() {
    return this.metaBoxes.map(({ pluginId, id, title, postTypes, fields }) => ({ pluginId, id, title, postTypes, fields }));
  }

  /**
   * Metabox field definitions applying to any of the given post types,
   * keyed by field key (first registration wins on a key clash). Content
   * saves validate/coerce submitted values against these, so a metabox
   * value is never trusted from the browser as-is.
   */
  metaboxFieldsFor(postTypes: string[]): Map<string, AdminField> {
    const wanted = new Set(postTypes);
    const fields = new Map<string, AdminField>();
    for (const box of this.metaBoxes) {
      if (!box.postTypes.some((postType) => wanted.has(postType))) continue;
      for (const field of box.fields) {
        if (!fields.has(field.key)) fields.set(field.key, field);
      }
    }
    return fields;
  }

  listNotices() {
    return this.notices.map(({ pluginId, type, message }) => ({ pluginId, type, message }));
  }

  dashboardWidgets() {
    return this.dashboard.map(({ pluginId, id, title }) => ({ pluginId, id, title }));
  }

  async renderDashboard(pluginId: string, id: string) {
    const widget = this.dashboard.find((row) => row.pluginId === pluginId && row.id === id);
    if (!widget) return null;
    return kses(String(await widget.render()));
  }

  page(pluginId: string, slug: string) {
    return this.pages.find((page) => page.pluginId === pluginId && page.slug === slug) ?? null;
  }

  widgetTypes() {
    return this.widgets.map(({ pluginId, id, name }) => ({ pluginId, id, name, type: `${pluginId}/${id}` }));
  }

  blocksForEditor() {
    return this.blocks.map(({ pluginId, name, title, description, attributes, variations, editor }) => ({
      pluginId,
      name,
      title,
      description,
      attributes: attributes ?? [],
      variations: variations ?? [],
      editor: Boolean(editor),
    }));
  }

  blockByName(name: string) {
    return this.blocks.find((block) => block.name === name) ?? null;
  }

  /**
   * Enqueued assets in dependency order. The original fields
   * (pluginId/href/kind/handle) are unchanged; href carries the version
   * cache-buster, and deps/version/media/placement/data are additive.
   */
  assetsForSite() {
    return sortAssetsByDeps(this.assets).map((asset) => ({
      pluginId: asset.pluginId,
      href: assetHref(asset),
      kind: asset.kind,
      handle: asset.handle,
      deps: asset.deps ?? [],
      version: asset.version ?? null,
      media: asset.media ?? null,
      placement: asset.placement ?? 'head',
      data: asset.data ?? null,
      dataScript: localizeScript(asset),
    }));
  }

  /** Rendered <link>/<script> tags (incl. localize data) per placement. */
  assetTagsForSite() {
    return {
      head: assetTags(this.assets, 'head'),
      footer: assetTags(this.assets, 'footer'),
    };
  }

  assetFile(pluginId: string, file: string) {
    return this.assets.find((asset) => asset.pluginId === pluginId && asset.file === file) ?? null;
  }

  matchRoute(pluginId: string, method: string, path: string) {
    return (
      this.routes.find(
        (route) => route.pluginId === pluginId && route.method === method.toUpperCase() && route.path === path,
      ) ?? null
    );
  }

  async route(
    pluginId: string,
    method: string,
    path: string,
    query: Record<string, string>,
    body: unknown,
    user: PluginRouteUser | null = null,
  ) {
    const found = this.matchRoute(pluginId, method, path);
    if (!found) return null;
    return found.handler({ query, body, user });
  }

  async renderWidgets(areaItems: { type?: string; title?: string; text?: string }[]) {
    const html: string[] = [];
    for (const item of areaItems) {
      const [pluginId, id] = String(item.type ?? '').split('/');
      const widget = this.widgets.find((row) => row.pluginId === pluginId && row.id === id);
      // Widget render output enters public chrome: sanitize like dashboard
      // widgets and blocks, and escape the title.
      const text = kses(widget ? String(await widget.render(item)) : item.text ?? '').slice(0, 20_000);
      const title = item.title ? `${escapePluginText(item.title)}: ` : '';
      if (title || text) html.push(`${title}${text}`);
    }
    return html;
  }

  async expandBlocks(blocks: unknown[]): Promise<unknown[]> {
    let budget = MAX_SHORTCODE_RENDERS;
    const apply = async (input: string, depth = 0): Promise<string> => {
      if (depth > MAX_SHORTCODE_DEPTH) return input;
      const nodes = parseShortcodes(input, (tag) =>
        this.shortcodes.some((row) => row.tag === tag),
      );
      let next = '';
      for (const node of nodes) {
        if (typeof node === 'string') {
          next += node;
          continue;
        }
        const shortcode = this.shortcodes.find((row) => row.tag === node.tag);
        if (!shortcode || budget <= 0) {
          next += node.raw;
          continue;
        }
        budget -= 1;
        // Inner content expands first (nested shortcodes compose), then
        // the enclosing render receives it; escaping happens once, on the
        // outermost output, exactly as for self-closing shortcodes.
        const inner = node.inner === null ? undefined : await apply(node.inner, depth + 1);
        const raw = String(await shortcode.render(node.attrs, inner));
        const marker = /^\{\{form:([a-z0-9-]+)\}\}$/.exec(raw.trim());
        // Escape once at the outermost level; inner renders pass through
        // raw so nested output is not double-escaped.
        const rendered =
          marker && depth === 0
            ? this.renderForm(shortcode.pluginId, marker[1])
            : depth === 0
              ? escapePluginText(raw)
              : raw;
        // shortcode.render filters the rendered output; a changed result
        // is allowlist-sanitized, so a filter cannot forge the form
        // marker or inject active markup (unchanged core output — escaped
        // text or the core-built form — passes through verbatim).
        const filtered = await this.hooks.applyFilters('shortcode.render', rendered, {
          tag: node.tag,
          attrs: Object.fromEntries(
            Object.entries(node.attrs)
              .slice(0, 20)
              .map(([key, value]) => [key, String(value).slice(0, 500)]),
          ),
          pluginId: shortcode.pluginId,
        });
        next += sanitizeFilteredHtml(rendered, filtered);
      }
      return next;
    };

    const walk = async (nodes: unknown[], depth = 0): Promise<unknown[]> => {
      if (depth > 10) return [];
      const out: unknown[] = [];
      for (const block of nodes) {
        if (!block || typeof block !== 'object') {
          out.push(block);
          continue;
        }
        const record = block as { type?: string; props?: Record<string, unknown>; content?: unknown; children?: unknown };
        const blockName = record.type === 'pluginBlock' ? String(record.props?.name ?? '') : String(record.type ?? '');
        const pluginBlock = this.blocks.find((row) => row.name === blockName && row.render);
        let props = record.props;
        if (pluginBlock?.render) {
          const html = kses(String(await pluginBlock.render(record.props ?? {}))).slice(0, 20_000);
          const text = html.replace(/<[^>]+>/g, '');
          props = { ...(record.props ?? {}), html, text, className: styleClass(record.props) };
        }
        let content = record.content;
        if (Array.isArray(content)) {
          content = await Promise.all(
            content.map(async (node) => {
              if (node && typeof node === 'object' && typeof (node as { text?: unknown }).text === 'string') {
                return { ...node, text: await apply((node as { text: string }).text) };
              }
              return node;
            }),
          );
        }
        const children = Array.isArray(record.children) ? await walk(record.children, depth + 1) : record.children;
        out.push({ ...record, props, content, children });
      }
      return out;
    };
    return walk(Array.isArray(blocks) ? blocks : []);
  }
}
