import { Injectable } from '@nestjs/common';
import { kses } from '../html/kses';
import { CollectionSchema } from './collections';

export interface AdminField {
  key: string;
  label: string;
  type: 'text' | 'textarea';
}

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
  render: (attrs: Record<string, string>) => string | Promise<string>;
}

export interface PluginForm {
  pluginId: string;
  id: string;
  title: string;
  fields: AdminField[];
  submit: (values: Record<string, string>) => unknown | Promise<unknown>;
}

export interface EditorBlock {
  pluginId: string;
  name: string;
  title: string;
  description?: string;
  attributes?: { key: string; type: 'string' | 'number' | 'boolean'; label?: string }[];
  /** Plugin-relative HTML file for the isolated block editor. */
  editor?: string;
  render?: (props: Record<string, unknown>) => string | Promise<string>;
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

export interface PluginAsset {
  pluginId: string;
  handle: string;
  href: string;
  kind: 'style' | 'script';
  file: string;
}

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
const RESERVED_GRAPHQL_FIELDS = new Set(['posts', 'post', 'media', 'categories', 'tags', 'comments']);
const RESERVED_GRAPHQL_TYPES = new Set(['Post', 'PostList', 'MediaItem', 'Term', 'Comment', 'Query', 'Mutation']);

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

export function expandShortcodes(input: string, render: (tag: string, attrs: Record<string, string>) => string) {
  return input.replace(/\[([a-zA-Z][\w-]*)(\s+[^\]]+)?\]/g, (full, tag: string, raw: string | undefined) => {
    const attrs: Record<string, string> = {};
    if (raw) {
      for (const match of raw.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[match[1]] = match[2];
    }
    const next = render(tag, attrs);
    return next === full ? full : next;
  });
}

@Injectable()
export class ExtensionRegistry {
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
        const control =
          field.type === 'textarea'
            ? `<textarea name="${escapePluginText(field.key)}"></textarea>`
            : `<input name="${escapePluginText(field.key)}">`;
        return `<p><label>${escapePluginText(field.label)} ${control}</label></p>`;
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
    this.blocks.push(block);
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
    this.assets.push(asset);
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
    return this.blocks.map(({ pluginId, name, title, description, attributes, editor }) => ({
      pluginId,
      name,
      title,
      description,
      attributes: attributes ?? [],
      editor: Boolean(editor),
    }));
  }

  blockByName(name: string) {
    return this.blocks.find((block) => block.name === name) ?? null;
  }

  assetsForSite() {
    return this.assets.map(({ pluginId, href, kind, handle }) => ({ pluginId, href, kind, handle }));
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
    const apply = async (input: string) => {
      const matches = [...input.matchAll(/\[([a-zA-Z][\w-]*)(\s+[^\]]+)?\]/g)].slice(0, 50);
      let next = input;
      for (const match of matches) {
        const shortcode = this.shortcodes.find((row) => row.tag === match[1]);
        if (!shortcode) continue;
        const attrs: Record<string, string> = {};
        if (match[2]) {
          for (const attr of match[2].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[attr[1]] = attr[2];
        }
        const raw = String(await shortcode.render(attrs));
        const marker = /^\{\{form:([a-z0-9-]+)\}\}$/.exec(raw.trim());
        const rendered = marker ? this.renderForm(shortcode.pluginId, marker[1]) : escapePluginText(raw);
        next = next.replace(match[0], rendered);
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
