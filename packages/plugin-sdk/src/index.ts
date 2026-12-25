/**
 * Public contract for an OpenPress server plugin.
 * This package only types that contract; it enforces nothing. Declaring a
 * permission in plugin.json is a request the installing admin reviews, and
 * the running API decides what a plugin may actually do. Treat plugin code
 * as trusted admin-installed code: the sandbox is defense in depth, not a
 * guarantee that a plugin can only use its declared permissions.
 */

/**
 * Every permission plugin.json may declare. Mirrors the API list in
 * apps/api/src/extensions/plugin-manifest.ts — keep the two in sync
 * (apps/api/test/sdk-sync.spec.ts asserts they match).
 */
export const PLUGIN_PERMISSIONS = [
  'content:read',
  /** Drafts, private/password content, and non-public metadata. Without it content:read is published+public only. */
  'content:read_private',
  'content:write',
  /** Update/meta/terms on content the plugin did not create. Without it writes are own-content only. */
  'content:write_others',
  'storage',
  'network:request',
  'email:send',
  'settings',
  'admin_menu',
  'rest',
  'assets',
  'widgets',
  'shortcodes',
  'blocks',
  /** Plugin-scoped collections. Not raw SQL. */
  'data',
  'cron',
  'users:read',
  'users:write',
  'comments',
  /** Guest email addresses in comments.list. Without it they are redacted. */
  'comments:read_private',
  /** Filter the wp_mail payload (recipients/subject/body) before sending. */
  'hooks:mail',
  /** Filter assistant.complete input (prompt + context). */
  'hooks:assistant',
  'media',
  'modeling',
  'i18n',
  /** Add fields to the public GraphQL schema. Resolvers run in the sandbox. */
  'graphql',
  /** Accepted so older manifests still parse. The sandbox does not expose raw SQL. */
  'database',
  /** Theme/design/template hooks. */
  'themes',
  /** Plugin/theme lifecycle and update hooks. */
  'extensions',
  /** Multisite site lifecycle hooks. */
  'sites',
  /** Privacy exporter/eraser registries and privacy hooks. */
  'privacy',
  /** Import lifecycle hooks. */
  'import',
  /** Export lifecycle hooks. */
  'export',
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  main: string;
  /** `*`, exact `x.y.z`, `>=x.y.z`, or `^x.y.z`. */
  requires?: { openpress?: string };
  permissions?: PluginPermission[];
  /** Other plugin ids that must already be active. */
  dependencies?: string[];
  /** Hosts `ctx.http.fetch` may call when `network:request` is declared. */
  allowedHosts?: string[];
  /**
   * Ports `ctx.http.fetch` may use. Default is 80 for http and 443 for
   * https; when declared, only these ports are allowed (shown at install
   * review).
   */
  allowedPorts?: number[];
  /** Delete this plugin's collections and storage when the plugin is deleted. */
  removeData?: boolean;
  // No `mustUse` field: must-use is an operator decision, not something a
  // plugin can declare. The operator places the plugin in the must-use
  // directory (OPENPRESS_MUST_USE_DIR); it then always loads and cannot be
  // deactivated or deleted in the admin.
}

export type FieldType = 'string' | 'text' | 'number' | 'boolean' | 'date' | 'json' | 'relation';

export interface CollectionField {
  type: FieldType;
  required?: boolean;
  max?: number;
  /** Allowed string values. Compared as exact matches. */
  values?: string[];
  /** No two records in the collection may share this field's value. */
  unique?: boolean;
  /** Relation fields only: the collection (same plugin) the id points at. */
  collection?: string;
}

export interface CollectionSchema {
  name: string;
  fields: Record<string, CollectionField>;
}

export interface CollectionQuery {
  where?: Record<string, unknown>;
  orderBy?: { field: string; direction?: 'asc' | 'desc' };
  limit?: number;
  offset?: number;
}

export interface PluginRecord {
  id: string;
  data: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

export interface PluginContent {
  id: string;
  type: string;
  postType?: string;
  status: string;
  visibility: string;
  title: string;
  slug: string;
  excerpt: string | null;
}

export interface PluginLogger {
  log: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

type HookArgs = unknown[];

export interface PluginHooks {
  addAction: (event: string, fn: (...args: HookArgs) => unknown, priority?: number) => void;
  on: (event: string, fn: (...args: HookArgs) => unknown) => void;
  addFilter: <T>(hook: string, fn: (value: T, ...args: HookArgs) => T | Promise<T>, priority?: number) => void;
  doAction: (event: string, ...args: unknown[]) => Promise<unknown>;
  applyFilters: <T>(hook: string, value: T, ...args: unknown[]) => Promise<T>;
}

/** Core action hooks a plugin may listen to (docs/hooks.md). */
export type CoreActionHook =
  | 'user.role_changed'
  | 'user.password_reset'
  | 'user.password_reset_requested'
  | 'user.meta_added'
  | 'user.meta_updated'
  | 'user.meta_deleted'
  | 'user.activated'
  | 'user.added_to_site'
  | 'user.invited'
  | 'media.metadata_generated'
  | 'media.transformed'
  | 'term.meta_added'
  | 'term.meta_updated'
  | 'term.meta_deleted'
  | 'menu.item_saved'
  | 'widget_area.registered'
  | 'assets.enqueue'
  | 'assets.enqueue_admin'
  | 'assets.enqueue_editor'
  | 'theme.setup'
  | 'customizer.saved'
  | 'customizer.register'
  | 'theme.header'
  | 'theme.footer'
  | 'theme.sidebar'
  | 'theme.template_part'
  | 'template.not_found'
  | 'theme.switched'
  | 'theme.preview_started'
  | 'post_type.registered'
  | 'post_type.deleted'
  | 'taxonomy.registered'
  | 'taxonomy.deleted'
  | 'content.terms_set'
  | 'rewrite.rules_generated'
  | 'request.resolved'
  | 'request.not_found'
  | 'mail.failed'
  | 'mail.sent'
  | 'cron.scheduled'
  | 'cron.unscheduled'
  | 'shutdown'
  | 'wp_loaded'
  | 'admin_init'
  | 'rest.routes_register'
  | 'rest.comment_inserted'
  | 'feed.rendered'
  | 'sitemap.init'
  | 'theme.preview_stopped'
  | 'extension.updated'
  | 'updates.auto_complete'
  | 'import.started'
  | 'import.finished'
  | 'export.generated'
  | 'site.created'
  | 'site.deleted'
  | 'site.archived'
  | 'site.spam_flagged'
  | 'site.signup_finished'
  | 'privacy.export_created'
  | 'privacy.erased'
  | 'privacy.request_confirmed'
  | 'locale.switched'
  | 'i18n.textdomain_loaded'
  | 'media.trashed'
  | 'media.restored'
  | 'media.original_restored'
  | 'customizer.changeset_applied';

/** Core filter hooks a plugin may listen to (docs/hooks.md). */
export type CoreFilterHook =
  | 'avatar.url'
  | 'avatar.defaults'
  | 'allow_password_reset'
  | 'registration.errors'
  | 'user.before_register'
  | 'user.profile_errors'
  | 'user.email_change_notice'
  | 'user.welcome_email'
  | 'login_redirect'
  | 'logout_redirect'
  | 'login_message'
  | 'editable_roles'
  | 'the_author'
  | 'author_description'
  | 'author_link'
  | 'media.before_upload'
  | 'upload_mimes'
  | 'upload_size_limit'
  | 'media.image_sizes'
  | 'media.image_size_names'
  | 'media.url'
  | 'media.image_src'
  | 'media.srcset'
  | 'content.img_tag'
  | 'media.insert_html'
  | 'media.fields_save'
  | 'media.exif_read'
  | 'media.big_image_threshold'
  | 'media.before_transform'
  | 'term.before_create'
  | 'term_link'
  | 'category_link'
  | 'tag_link'
  | 'archive_title'
  | 'archive_description'
  | 'term_description'
  | 'content.terms'
  | 'terms.list'
  | 'menu.items'
  | 'menu.item_title'
  | 'menu.item_link_attrs'
  | 'widget.params'
  | 'widget_title'
  | 'widget.content'
  | 'widget_areas'
  | 'render_block'
  | 'render_block_data'
  | 'pre_render_block'
  | 'allowed_block_types'
  | 'block_type.args'
  | 'block_categories'
  | 'body_class'
  | 'post_class'
  | 'language_attributes'
  | 'wp_body_open'
  | 'shortcode.render'
  | 'embed.html'
  | 'oembed.data'
  | 'oembed.providers'
  | 'block.binding_value'
  | 'design.theme_data'
  | 'design.user_data'
  | 'template.404'
  | 'template.hierarchy'
  | 'themes.allowed'
  | 'request.query_vars'
  | 'query_vars'
  | 'rewrite_rules'
  | 'redirect.canonical'
  | 'redirect.allowed_hosts'
  | 'redirect'
  | 'request.parse'
  | 'response.status'
  | 'response.headers'
  | 'date_link'
  | 'settings.before_update'
  | 'settings.value'
  | 'settings.default'
  | 'siteinfo'
  | 'siteinfo_url'
  | 'home_url'
  | 'site_url'
  | 'admin_url'
  | 'mail.from'
  | 'mail.from_name'
  | 'mail.content_type'
  | 'mail.transport'
  | 'cron.before_schedule'
  | 'cron.before_unschedule'
  | 'cron.tick'
  | 'maintenance.active'
  | 'rest.before_dispatch'
  | 'rest.prepare_comment'
  | 'rest.prepare_user'
  | 'rest.prepare_media'
  | 'rest.prepare_taxonomy'
  | 'feed.head'
  | 'feed.content_type'
  | 'sitemap.query'
  | 'robots_txt'
  | 'updates.before_auto'
  | 'updates.plugins'
  | 'updates.themes'
  | 'updates.core'
  | 'site.initialized'
  | 'locale'
  | 'locale.determine'
  | 'i18n.string'
  | 'i18n.plural'
  | 'privacy.exporters'
  | 'privacy.erasers';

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

/**
 * One field in a plugin settings form, meta box, form or theme customizer.
 * Saved values are coerced to the declared type: `checkbox` saves a boolean,
 * `number` saves a number (or null when empty), the rest save strings
 * (`media` and `color` save a URL / hex string).
 */
export interface AdminField {
  key: string;
  label: string;
  /** Defaults to `text`. */
  type?: AdminFieldType;
  /** Choices for `select`. Plain strings use themselves as the label. */
  options?: (AdminFieldOption | string)[];
  /** Bounds for `number`; out-of-range input is clamped. */
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  /** Help text shown under the field. */
  help?: string;
  default?: unknown;
}

/** Options for `ctx.assets.enqueueStyle` / `enqueueScript`. */
export interface AssetOptions {
  /** Cache-busting version string appended to the asset URL. */
  version?: string;
  /** Handles of other assets that must load first. */
  deps?: string[];
  /** Styles only: the `media` attribute, e.g. `print`. */
  media?: string;
  /** Load in the footer instead of the head (scripts and styles). */
  placement?: 'head' | 'footer';
  /** @deprecated Use placement: 'footer'. Still accepted by core. */
  inFooter?: boolean;
  /** JSON-serializable data exposed to the script as window.OpenPressAssetData["<plugin>:<handle>"]. */
  data?: unknown;
}

/**
 * Renders a shortcode. `content` is the enclosed content for
 * `[tag]...[/tag]`, or null for a self-closing `[tag /]` / `[tag]`.
 */
export type ShortcodeRender = (
  attrs: Record<string, string>,
  content: string | null,
) => unknown;

export interface BlockAttribute {
  key: string;
  type?: 'string' | 'number' | 'boolean';
  label?: string;
}

/**
 * Actions and filters core actually fires.
 * A plugin may also fire its own hooks with doAction and applyFilters.
 */
export const CORE_HOOKS = {
  actions: [
    'init',
    'plugins_loaded',
    'plugin.activated',
    'plugin.deactivated',
    'plugin.uninstalled',
    'content.created',
    'content.updated',
    'content.published',
    'content.deleted',
    'save_post',
    'delete_post',
    'comment.created',
    'comment.status_changed',
    'comment.updated',
    'comment.moderated',
    'settings.updated',
    'user_register',
    'wp_login',
    'wp_login_failed',
    'wp_logout',
    'comment.deleted',
    'content.trashed',
    'media.uploaded',
    'media.updated',
    'media.deleted',
    'term.created',
    'term.updated',
    'term.deleted',
    'user.registered',
    'user.updated',
    'user.deleted',
    'menu.saved',
    'menu.deleted',
    'template_redirect',
    'transition_post_status',
    'content.status_transition',
    'content.untrashed',
    'content.autosave_created',
    'content.revision_restored',
    'content.revision_deleted',
    'content.meta_added',
    'content.meta_updated',
    'content.meta_deleted',
    'content.stuck',
    'content.unstuck',
    'content.loop_start',
    'content.loop_end',
    'comment.duplicate_blocked',
    'comment.flood_blocked',
    'comment.meta_added',
    'comment.meta_updated',
    'comment.meta_deleted',
    'assets.enqueue',
    'assets.enqueue_admin',
    'assets.enqueue_editor',
    'theme.setup',
    'customizer.saved',
    'customizer.register',
    'theme.header',
    'theme.footer',
    'theme.sidebar',
    'theme.template_part',
    'template.not_found',
    'theme.switched',
    'theme.preview_started',
    'post_type.registered',
    'post_type.deleted',
    'taxonomy.registered',
    'taxonomy.deleted',
    'content.terms_set',
    'rewrite.rules_generated',
    'request.resolved',
    'request.not_found',
    'mail.failed',
    'mail.sent',
    'cron.scheduled',
    'cron.unscheduled',
    'shutdown',
    'wp_loaded',
    'admin_init',
    'rest.routes_register',
    'rest.comment_inserted',
    'feed.rendered',
    'sitemap.init',
    'theme.preview_stopped',
    'extension.updated',
    'updates.auto_complete',
    'import.started',
    'import.finished',
    'export.generated',
    'site.created',
    'site.deleted',
    'site.archived',
    'site.spam_flagged',
    'site.signup_finished',
    'privacy.export_created',
    'privacy.erased',
    'privacy.request_confirmed',
    'locale.switched',
    'i18n.textdomain_loaded',
    'media.trashed',
    'media.restored',
    'media.original_restored',
    'customizer.changeset_applied',
  ],
  filters: [
    'content.blocks',
    'content.public',
    'content.query',
    'the_title',
    'the_excerpt',
    'the_content',
    'pre_get_posts',
    'document_title',
    'template_include',
    'wp_head',
    'wp_footer',
    'authenticate',
    'user_has_cap',
    'wp_mail',
    'comment_text',
    'comment.spam_check',
    'rest_post_dispatch',
    'graphql_response',
    'assistant.complete',
    'term.name',
    'media.filename',
    'content.before_create',
    'content.before_update',
    'content.empty_check',
    'post_type_link',
    'post_link',
    'page_link',
    'default_content',
    'default_title',
    'default_excerpt',
    'excerpt.generated',
    'protected_title_format',
    'private_title_format',
    'is_sticky',
    'the_author',
    'search.query',
    'content.found_count',
    'content.results',
    'comment.before_create',
    'comment.redirect',
    'comments_open',
    'comments_count',
    'comment.notification_recipients',
    'comment.notification_text',
    'comment.moderation_recipients',
    'comment.moderation_text',
    'comment_author',
    'comment_author_url',
    'comment.allow_empty',
    'comments.query',
    'render_block',
    'render_block_data',
    'pre_render_block',
    'allowed_block_types',
    'block_type.args',
    'block_categories',
    'body_class',
    'post_class',
    'language_attributes',
    'wp_body_open',
    'shortcode.render',
    'embed.html',
    'oembed.data',
    'oembed.providers',
    'block.binding_value',
    'design.theme_data',
    'design.user_data',
    'template.404',
    'template.hierarchy',
    'themes.allowed',
    'request.query_vars',
    'query_vars',
    'rewrite_rules',
    'redirect.canonical',
    'redirect.allowed_hosts',
    'redirect',
    'request.parse',
    'response.status',
    'response.headers',
    'date_link',
    'settings.before_update',
    'settings.value',
    'settings.default',
    'siteinfo',
    'siteinfo_url',
    'home_url',
    'site_url',
    'admin_url',
    'mail.from',
    'mail.from_name',
    'mail.content_type',
    'mail.transport',
    'cron.before_schedule',
    'cron.before_unschedule',
    'cron.tick',
    'maintenance.active',
    'rest.before_dispatch',
    'rest.prepare_comment',
    'rest.prepare_user',
    'rest.prepare_media',
    'rest.prepare_taxonomy',
    'feed.head',
    'feed.content_type',
    'sitemap.query',
    'robots_txt',
    'updates.before_auto',
    'updates.plugins',
    'updates.themes',
    'updates.core',
    'site.initialized',
    'locale',
    'locale.determine',
    'i18n.string',
    'i18n.plural',
    'privacy.exporters',
    'privacy.erasers',
  ],
} as const;

export interface PluginContext {
  manifest: PluginManifest;
  logger: PluginLogger;
  hooks: PluginHooks;
  /** Typed as never: raw SQL is not part of the public contract. */
  readonly db: never;
  content: {
    list: (query?: { search?: string }) => Promise<PluginContent[]>;
    get: (id: string) => Promise<PluginContent | null>;
    query: (query?: { type?: 'POST' | 'PAGE'; postType?: string; status?: string; search?: string; limit?: number }) => Promise<PluginContent[]>;
    create: (input: { title: string; type?: 'POST' | 'PAGE'; postType?: string; excerpt?: string }) => Promise<{ id: string; slug: string; status: 'DRAFT'; postType?: string }>;
    update: (id: string, input: { title?: string; excerpt?: string; status?: 'DRAFT' | 'PUBLISHED' }) => Promise<{ id: string; updated: boolean }>;
    meta: {
      get: (id: string, key: string) => Promise<unknown>;
      set: (id: string, key: string, value: unknown) => Promise<unknown>;
      delete: (id: string, key: string) => Promise<unknown>;
    };
    types: { register: (def: { slug: string; label: string; singular?: string; public?: boolean; hierarchical?: boolean; supports?: string[] }) => Promise<unknown> };
    taxonomies: { register: (def: { slug: string; label: string; singular?: string; hierarchical?: boolean; postTypes?: string[] }) => Promise<unknown> };
    terms: {
      list: (taxonomy: string) => Promise<unknown>;
      create: (input: { taxonomy: string; name: string; slug?: string; description?: string }) => Promise<unknown>;
      set: (contentId: string, termIds: string[]) => Promise<unknown>;
    };
  };
  data: {
    define: (schema: CollectionSchema) => void;
    insert: (name: string, values: Record<string, unknown>) => Promise<PluginRecord>;
    find: (name: string, query?: CollectionQuery) => Promise<PluginRecord[]>;
    get: (name: string, id: string) => Promise<PluginRecord | null>;
    update: (name: string, id: string, values: Record<string, unknown>) => Promise<PluginRecord>;
    remove: (name: string, id: string) => Promise<{ deleted: boolean }>;
    count: (name: string, query?: CollectionQuery) => Promise<{ count: number }>;
  };
  migrations: { add: (version: string, run: () => unknown) => void };
  lifecycle: {
    onInstall: (fn: () => unknown) => void;
    onDeactivate: (fn: () => unknown) => void;
    onUninstall: (fn: () => unknown) => void;
  };
  storage: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown) => Promise<unknown>;
    delete: (key: string) => Promise<unknown>;
  };
  transients?: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown, ttlSeconds?: number) => Promise<unknown>;
    delete: (key: string) => Promise<unknown>;
  };
  settings: {
    get: () => Promise<Record<string, unknown>>;
    set: (values: Record<string, unknown>) => Promise<unknown>;
    register?: (def: { key: string; type?: 'string' | 'number' | 'boolean' | 'json'; label?: string; group?: string; autoload?: boolean }) => void;
  };
  capabilities?: { register: (cap: { name: string; label?: string }) => void };
  users: {
    list: (query?: { search?: string }) => Promise<{ id: string; email: string; name: string; role: string }[]>;
    get: (id: string) => Promise<{ id: string; email: string; name: string; role: string } | null>;
    /** Grants a capability this plugin registered. */
    grant: (userId: string, capability: string) => Promise<unknown>;
  };
  comments: {
    list: (query?: { contentId?: string; status?: string }) => Promise<unknown>;
    create: (input: { contentId: string; body: string; name?: string; email?: string }) => Promise<unknown>;
    moderate: (input: { id: string; status: 'PENDING' | 'APPROVED' | 'SPAM' | 'TRASHED' }) => Promise<unknown>;
  };
  media: { list: (query?: { limit?: number }) => Promise<unknown> };
  cron: {
    /** Fires `pluginId.hook` on the schedule. Listen with addAction on the returned hook. */
    schedule: (input: { hook: string; intervalSeconds?: number | null; args?: unknown[] }) => Promise<{ hook: string; id: string }>;
    unschedule: (hook: string) => Promise<unknown>;
  };
  i18n: {
    t: (message: string, locale?: string) => Promise<string>;
    load: (pack: { locale: string; messages: Record<string, string> }) => Promise<unknown>;
  };
  rewrite?: { add: (rule: { pattern: string; query?: Record<string, string>; priority?: number }) => void };
  http: { fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; body: string }> };
  email: { send: (message: { to: string; subject: string; text: string }) => Promise<unknown> };
  admin: {
    addMenuPage: (page: {
      slug: string;
      title: string;
      menuTitle?: string;
      fields?: AdminField[];
      screen?: 'form' | 'list' | 'content' | 'html' | 'app';
      collection?: string;
      postType?: string;
      columns?: { key: string; label: string }[];
      html?: string;
      /** HTML file inside the plugin. Rendered in an opaque iframe. */
      entry?: string;
    }) => void;
    addMetaBox: (box: { id: string; title: string; postTypes?: string[]; fields: AdminField[] }) => void;
    addDashboardWidget: (widget: { id: string; title: string; render?: () => unknown }) => void;
    notice: (notice: { type?: 'info' | 'success' | 'warning' | 'error'; message: string }) => void;
  };
  widgets: { register: (widget: { id: string; name: string; render?: (instance: Record<string, unknown>) => unknown }) => void };
  shortcodes: { add: (tag: string, render: ShortcodeRender) => void };
  forms: {
    register: (form: { id: string; title?: string; fields: AdminField[]; onSubmit: (values: Record<string, unknown>) => unknown }) => void;
  };
  blocks: {
    register: (block: {
      name: string;
      title: string;
      description?: string;
      attributes?: BlockAttribute[];
      /** Inserter variations: preset attributes/inner blocks for this block. */
      variations?: {
        name: string;
        title: string;
        description?: string;
        icon?: string;
        keywords?: string[];
        attributes?: Record<string, string | number | boolean>;
        innerBlocks?: { name: string; attributes?: Record<string, string | number | boolean>; innerBlocks?: unknown[] }[];
        isDefault?: boolean;
      }[];
      /** HTML file for the isolated block editor. */
      editor?: string;
      render?: (props: Record<string, unknown>) => unknown;
    }) => void;
  };
  graphql: {
    type: (definition: string) => void;
    query: (name: string, returns: string, resolve: (args: Record<string, unknown>) => unknown) => void;
    mutation: (name: string, args: string, returns: string, resolve: (args: Record<string, unknown>) => unknown) => void;
  };
  rest: {
    route: (
      method: string,
      path: string,
      handler: (req: { query: Record<string, string>; body: unknown }) => unknown,
      options?: { auth?: boolean },
    ) => void;
  };
  assets: {
    enqueueStyle: (handle: string, file: string, options?: AssetOptions) => void;
    enqueueScript: (handle: string, file: string, options?: AssetOptions) => void;
  };
}

export function definePlugin(activate: (ctx: PluginContext) => void | Promise<void>) {
  return { activate };
}
