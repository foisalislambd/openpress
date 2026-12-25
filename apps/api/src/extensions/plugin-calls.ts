import { CronService } from '../cron/cron.service';
import { CRON_HOOK } from '../cron/cron-schedule';
import { Db } from '../db/db.service';
import { newId } from '../db/ids';
import { isMachineSlug } from '../cms/publishing';
import { isReservedMetaKey } from '../content/meta-policy';
import { kses } from '../html/kses';
import { HooksService } from '../hooks/hooks.service';
import {
  EXCLUDED_PLUGIN_HOOKS,
  SENSITIVE_HOOK_PERMISSIONS,
  isCoreHookName,
} from '../hooks/hook-catalog';
import { currentSiteId } from '../sites/site-context';
import {
  initialCommentStatus,
  matchesWordList,
  parseWordList,
  spamVerdict,
} from '../comments/comment-policy';
import { CoreRegistry } from '../core/core-registry';
import { ExtensionRegistry } from './extension-registry';
import { PluginManifest, PluginPermission } from './plugin-manifest';
import {
  CollectionSchema,
  compileCollectionFilter,
  parseCollectionSchema,
  relationFields,
  sanitizeRecord,
  uniqueFields,
  uniqueValueKey,
} from './collections';

export const NOT_HANDLED = Symbol('not-handled');

/**
 * Parent-side method -> permission table. This is the security boundary:
 * PluginsService.bridge() calls assertPluginCallAllowed() BEFORE dispatch,
 * so raw IPC from the plugin process cannot skip it. The worker-side
 * allow() calls are UX only. A method missing from this table is refused.
 * `null` means no permission is required (hooks.doAction/applyFilters are
 * additionally restricted to the plugin's own hook namespace).
 */
export const PLUGIN_CALL_PERMISSIONS: Record<string, PluginPermission | null> = {
  'hooks.doAction': null,
  'hooks.applyFilters': null,
  'content.list': 'content:read',
  'content.get': 'content:read',
  'content.query': 'content:read',
  'content.create': 'content:write',
  'content.update': 'content:write',
  // content.meta is read or write depending on args; see pluginCallPermission.
  'content.meta': 'content:read',
  'content.types': 'modeling',
  'content.taxonomies': 'modeling',
  // content.terms list is read, create/set are write; see pluginCallPermission.
  'content.terms': 'content:read',
  'data.define': 'data',
  'data.insert': 'data',
  'data.find': 'data',
  'data.get': 'data',
  'data.update': 'data',
  'data.remove': 'data',
  'data.count': 'data',
  'users.list': 'users:read',
  'users.get': 'users:read',
  'users.grant': 'users:write',
  'comments.list': 'comments',
  'comments.create': 'comments',
  'comments.moderate': 'comments',
  'media.list': 'media',
  'cron.schedule': 'cron',
  'cron.unschedule': 'cron',
  'i18n.t': 'i18n',
  'i18n.load': 'i18n',
  'storage.get': 'storage',
  'storage.set': 'storage',
  'storage.delete': 'storage',
  'transient.get': 'settings',
  'transient.set': 'settings',
  'transient.delete': 'settings',
  'settings.get': 'settings',
  'settings.set': 'settings',
  'http.fetch': 'network:request',
  'email.send': 'email:send',
};

/**
 * Permission a call needs, or `null` for none, or `undefined` when the
 * method is unknown and must be refused outright.
 */
export function pluginCallPermission(
  method: string,
  args: unknown[] = [],
): PluginPermission | null | undefined {
  if (method === 'content.meta') {
    return args.length < 3 || args[2] === undefined ? 'content:read' : 'content:write';
  }
  if (method === 'content.terms') {
    return args[0] === 'list' ? 'content:read' : 'content:write';
  }
  return PLUGIN_CALL_PERMISSIONS[method];
}

/** Throws unless the manifest declares the permission `method` needs. */
export function assertPluginCallAllowed(
  manifest: Pick<PluginManifest, 'id' | 'permissions'>,
  method: string,
  args: unknown[] = [],
) {
  const permission = pluginCallPermission(method, args);
  if (permission === undefined) throw new Error(`Unknown plugin call "${method}"`);
  if (permission && !(manifest.permissions ?? []).includes(permission)) {
    throw new Error(`Plugin "${manifest.id}" has not declared the "${permission}" permission`);
  }
  if (method === 'hooks.doAction' || method === 'hooks.applyFilters') {
    assertPluginCanFireHook(manifest.id, String(args[0] ?? ''));
  }
}

/**
 * A plugin may only fire hooks in its own namespace (`<id>.`, `<id>:`, or
 * `<id>_`). Core hooks (content.published, wp_login, plugin.*, cron names,
 * ...) and other plugins' hooks can never be spoofed through the bridge.
 */
export function assertPluginCanFireHook(pluginId: string, hook: string) {
  if (!hook || hook.length > 120 || isCoreHookName(hook)) {
    throw new Error(`Plugin "${pluginId}" may not fire the core hook "${hook}"`);
  }
  const own =
    hook.startsWith(`${pluginId}.`) || hook.startsWith(`${pluginId}:`) || hook.startsWith(`${pluginId}_`);
  if (!own) {
    throw new Error(
      `Plugin "${pluginId}" may only fire hooks in its own namespace ("${pluginId}.*"), not "${hook}"`,
    );
  }
}

/** Plugin hook priorities are clamped so a plugin cannot run before core. */
export function clampPluginPriority(priority: unknown) {
  const value = typeof priority === 'number' ? priority : Number(priority);
  if (!Number.isFinite(value)) return 10;
  return Math.max(2, Math.min(1000, Math.trunc(value)));
}

/**
 * Registration kind -> permission, enforced in the parent when a plugin's
 * registrations are bound. `null` = always allowed (own lifecycle, ordinary
 * hooks; sensitive hooks are checked separately). Unknown kinds are dropped.
 */
export const PLUGIN_REGISTRATION_PERMISSIONS: Record<string, PluginPermission | null> = {
  action: null,
  filter: null,
  lifecycle: null,
  migration: 'data',
  page: 'admin_menu',
  metabox: 'admin_menu',
  dashboard: 'admin_menu',
  notice: 'admin_menu',
  collection: 'data',
  widget: 'widgets',
  form: 'rest',
  shortcode: 'shortcodes',
  block: 'blocks',
  'graphql-type': 'graphql',
  'graphql-field': 'graphql',
  rest: 'rest',
  capability: 'settings',
  setting: 'settings',
  rewrite: 'rest',
  asset: 'assets',
};

export function pluginRegistrationPermission(kind: string): PluginPermission | null | undefined {
  return PLUGIN_REGISTRATION_PERMISSIONS[kind];
}

/**
 * Permission needed to listen to `hook`, `null` for ordinary hooks, or
 * `undefined` when plugins may never listen to it (authenticate/user_has_cap).
 */
export function sensitiveHookPermission(hook: string): PluginPermission | null | undefined {
  if (EXCLUDED_PLUGIN_HOOKS.has(hook)) return undefined;
  const permission = SENSITIVE_HOOK_PERMISSIONS[hook];
  return permission ? (permission as PluginPermission) : null;
}

/**
 * Rewrite patterns are regular expressions run against public paths. Reject
 * nested quantifiers and other classic catastrophic-backtracking shapes
 * (`(a+)+`, `(a*)*`, `(a|a)+`, backreferences, lookarounds) before a rule
 * is registered. This is a conservative denylist, not a proof of safety;
 * the priority floor in bindRegistration keeps plugin rules behind core.
 */
export function rewritePatternError(pattern: unknown): string | null {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 180) return 'Invalid rewrite pattern';
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) return 'Rewrite pattern must be anchored (^...$)';
  if (/\(\?[<!=]/.test(pattern)) return 'Rewrite pattern may not use lookarounds';
  if (/\\[1-9]/.test(pattern)) return 'Rewrite pattern may not use backreferences';
  if (/[\r\n\0]/.test(pattern)) return 'Invalid rewrite pattern';
  // A quantified group whose body itself contains a quantifier or an
  // alternation of overlapping branches can backtrack catastrophically.
  const group = /\((?:\?:)?([^()]*)\)\s*(?:[+*]|\{\d+(?:,\d*)?\})/g;
  for (const match of pattern.matchAll(group)) {
    const body = match[1];
    if (/[+*]|\{\d/.test(body)) return 'Rewrite pattern has a nested quantifier';
    if (body.includes('|')) {
      const branches = body.split('|');
      const firstChars = branches.map((branch) => branch.replace(/^\^/, '').charAt(0));
      if (new Set(firstChars).size !== firstChars.length || branches.some((branch) => branch === '')) {
        return 'Rewrite pattern has overlapping alternation branches';
      }
    }
  }
  // Quantifier directly following another quantifier (a++, a*+, a{2}{3}).
  if (/(?:[+*]|\{\d+(?:,\d*)?\})\s*(?:[+*]|\{\d)/.test(pattern.replace(/\?\?/g, '?'))) {
    return 'Rewrite pattern has stacked quantifiers';
  }
  try {
    new RegExp(pattern);
  } catch {
    return 'Rewrite pattern is not a valid regular expression';
  }
  return null;
}

export const PLUGIN_OWNER_META_KEY = '_plugin_owner';
export function pluginAuthorId(pluginId: string) {
  return `plugin-${pluginId}`.slice(0, 64);
}

/** Core capability names a plugin may never register, shadow, or grant. */
export const CORE_CAPABILITY_NAMES = new Set([
  'read',
  'edit_posts',
  'edit_others_posts',
  'publish_posts',
  'delete_posts',
  'delete_others_posts',
  'edit_pages',
  'publish_pages',
  'delete_pages',
  'moderate_comments',
  'upload_files',
  'manage_categories',
  'edit_theme_options',
  'activate_plugins',
  'manage_options',
  'list_users',
  'create_users',
  'edit_users',
  'delete_users',
  'manage_network',
  'manage_sites',
  'manage_network_users',
  'manage_network_options',
]);

const META_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,60}$/;
const STATUSES = new Set(['DRAFT', 'PENDING', 'PUBLISHED', 'SCHEDULED', 'TRASHED']);
const COMMENT_STATUSES = new Set(['PENDING', 'APPROVED', 'SPAM', 'TRASHED']);

/**
 * Dispatch for the extended plugin calls. Callers MUST run
 * assertPluginCallAllowed() first (PluginsService.bridge does); this
 * function assumes the permission check already happened.
 */
export async function handlePluginCall(
  deps: {
    db: Db;
    hooks: HooksService;
    registry: ExtensionRegistry;
    core: CoreRegistry;
    cron: Pick<CronService, 'schedule'>;
    manifest: PluginManifest;
  },
  method: string,
  args: unknown[],
): Promise<unknown> {
  const pluginId = deps.manifest.id;
  if (method === 'data.define') {
    deps.registry.addCollection(pluginId, parseCollectionSchema(args[0]));
    return { defined: true };
  }
  if (method === 'data.insert' || method === 'data.find' || method === 'data.get' || method === 'data.update' || method === 'data.remove' || method === 'data.count') {
    return dataCall(deps.db, deps.registry, pluginId, method, args);
  }
  if (method === 'content.query') return contentQuery(deps.db, deps.manifest, args[0]);
  if (method === 'content.meta') return contentMeta(deps.db, deps.manifest, args[0], args[1], args[2]);
  if (method === 'content.types') return registerPostType(deps.db, args[0]);
  if (method === 'content.taxonomies') return registerTaxonomy(deps.db, args[0]);
  if (method === 'content.terms') return termCall(deps.db, deps.manifest, args[0], args[1]);
  if (method === 'users.list' || method === 'users.get') return usersRead(deps.db, method, args);
  if (method === 'users.grant') return grantCapability(deps.db, deps.core, pluginId, args[0], args[1]);
  if (method === 'comments.list' || method === 'comments.create' || method === 'comments.moderate') {
    return commentCall(deps.db, deps.hooks, deps.manifest, method, args);
  }
  if (method === 'media.list') return mediaList(deps.db, args[0]);
  if (method === 'cron.schedule') return schedule(deps.db, deps.cron, pluginId, args[0]);
  if (method === 'cron.unschedule') return unschedule(deps.db, pluginId, args[0]);
  if (method === 'i18n.t' || method === 'i18n.load') return i18nCall(deps.db, pluginId, method, args);
  return NOT_HANDLED;
}

function schemaFor(registry: ExtensionRegistry, pluginId: string, name: string) {
  const schema = registry.collection(pluginId, name);
  if (!schema) throw new Error(`Collection "${name}" is not defined`);
  return schema;
}

type TxDb = Db & { tx?: <T>(fn: (db: Db) => Promise<T>) => Promise<T> };

/**
 * Unique + relation enforcement for collection writes. Runs inside a
 * transaction with a per-value advisory lock when the Db supports it, so
 * concurrent inserts cannot both pass the unique check.
 */
async function assertCollectionConstraints(
  db: Db,
  registry: ExtensionRegistry,
  pluginId: string,
  schema: CollectionSchema,
  candidate: Record<string, unknown>,
  excludeId?: string,
) {
  for (const { key, collection } of relationFields(schema)) {
    if (!(key in candidate) || candidate[key] == null) continue;
    if (!registry.collection(pluginId, collection)) {
      throw new Error(
        `Field "${key}" relates to collection "${collection}", which is not defined`,
      );
    }
    const target = await db.one(
      'SELECT id FROM plugin_records WHERE "pluginId" = $1 AND collection = $2 AND id = $3',
      [pluginId, collection, String(candidate[key])],
    );
    if (!target) {
      throw new Error(`Field "${key}" points at a missing "${collection}" record`);
    }
  }
  for (const key of uniqueFields(schema)) {
    if (!(key in candidate) || candidate[key] == null) continue;
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${pluginId}:${schema.name}:${key}:${uniqueValueKey(candidate[key])}`,
    ]).catch(() => undefined);
    const clash = await db.one<{ id: string }>(
      `SELECT id FROM plugin_records
       WHERE "pluginId" = $1 AND collection = $2 AND data->$3 = $4::jsonb AND id <> $5
       LIMIT 1`,
      [pluginId, schema.name, key, JSON.stringify(candidate[key]), excludeId ?? ''],
    );
    if (clash) throw new Error(`Field "${key}" must be unique in collection "${schema.name}"`);
  }
}

async function dataCall(
  db: TxDb,
  registry: ExtensionRegistry,
  pluginId: string,
  method: string,
  args: unknown[],
) {
  const name = String(args[0] ?? '');
  const schema = schemaFor(registry, pluginId, name);
  const inTx = async <T>(run: (tx: Db) => Promise<T>): Promise<T> =>
    db.tx ? db.tx(run) : run(db);
  if (method === 'data.insert') {
    const data = sanitizeRecord(schema, args[1], false);
    const id = newId();
    await inTx(async (tx) => {
      await assertCollectionConstraints(tx, registry, pluginId, schema, data);
      await tx.query(
        `INSERT INTO plugin_records (id, "pluginId", collection, data) VALUES ($1, $2, $3, $4::jsonb)`,
        [id, pluginId, schema.name, JSON.stringify(data)],
      );
    });
    return { id, data };
  }
  if (method === 'data.get') {
    return db.one(
      `SELECT id, data, "createdAt", "updatedAt" FROM plugin_records WHERE "pluginId" = $1 AND collection = $2 AND id = $3`,
      [pluginId, schema.name, String(args[1] ?? '').slice(0, 80)],
    );
  }
  if (method === 'data.update') {
    const recordId = String(args[1] ?? '').slice(0, 80);
    const patch = sanitizeRecord(schema, args[2], true);
    return inTx(async (tx) => {
      const existing = await tx.one<{ data: Record<string, unknown> }>(
        'SELECT data FROM plugin_records WHERE "pluginId" = $1 AND collection = $2 AND id = $3',
        [pluginId, schema.name, recordId],
      );
      if (!existing) throw new Error('Record not found');
      const merged = { ...(existing.data ?? {}), ...patch };
      await assertCollectionConstraints(tx, registry, pluginId, schema, merged, recordId);
      const row = await tx.one(
        `UPDATE plugin_records
         SET data = data || $4::jsonb, "updatedAt" = now()
         WHERE "pluginId" = $1 AND collection = $2 AND id = $3
         RETURNING id, data, "updatedAt"`,
        [pluginId, schema.name, recordId, JSON.stringify(patch)],
      );
      if (!row) throw new Error('Record not found');
      return row;
    });
  }
  if (method === 'data.remove') {
    const row = await db.one(
      `DELETE FROM plugin_records WHERE "pluginId" = $1 AND collection = $2 AND id = $3 RETURNING id`,
      [pluginId, schema.name, String(args[1] ?? '').slice(0, 80)],
    );
    return { deleted: Boolean(row) };
  }
  const filter = compileCollectionFilter(schema, args[1], 3);
  const params = [pluginId, schema.name, ...filter.params];
  if (method === 'data.count') {
    const row = await db.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM plugin_records WHERE "pluginId" = $1 AND collection = $2 AND ${filter.sql}`,
      params,
    );
    return { count: row?.count ?? 0 };
  }
  return db.query(
    `SELECT id, data, "createdAt", "updatedAt"
     FROM plugin_records
     WHERE "pluginId" = $1 AND collection = $2 AND ${filter.sql}
     ORDER BY ${filter.orderSql}
     LIMIT ${filter.limit} OFFSET ${filter.offset}`,
    params,
  );
}

function hasPermission(manifest: PluginManifest, permission: PluginPermission) {
  return (manifest.permissions ?? []).includes(permission);
}

/**
 * Site-scoped content query. content:read alone sees published+public plus
 * the plugin's own content; other drafts/private/password content needs
 * content:read_private.
 */
async function contentQuery(db: Db, manifest: PluginManifest, raw: unknown) {
  const query = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const postType = typeof query.postType === 'string' && /^[a-z0-9-]{1,40}$/.test(query.postType) ? query.postType : '';
  const type = query.type === 'PAGE' ? 'PAGE' : query.type === 'POST' ? 'POST' : '';
  const readPrivate = hasPermission(manifest, 'content:read_private');
  const status = readPrivate && typeof query.status === 'string' && STATUSES.has(query.status) ? query.status : '';
  const search = typeof query.search === 'string' ? query.search.slice(0, 80) : '';
  const limit = Math.min(50, Math.max(1, Number.isInteger(query.limit) ? Number(query.limit) : 20));
  return db.query(
    `SELECT id, type, "postType", status, visibility, title, slug, excerpt, "updatedAt"
     FROM contents
     WHERE "siteId" = $1
       AND ($2 = '' OR "postType" = $2)
       AND ($3 = '' OR type = $3::"ContentType")
       AND ($4 = '' OR status = $4::"ContentStatus")
       AND ($5 = '' OR title ILIKE '%' || $5 || '%')
       AND ($7 OR (status = 'PUBLISHED' AND visibility = 'PUBLIC') OR "authorId" = $8)
     ORDER BY "updatedAt" DESC
     LIMIT $6`,
    [currentSiteId(), postType, type, status, search, limit, readPrivate, pluginAuthorId(manifest.id)],
  );
}

/** True when the content belongs to this plugin (created by it) on this site. */
export async function pluginOwnsContent(db: Db, pluginId: string, contentId: string) {
  const row = await db.one<{ id: string }>(
    `SELECT c.id FROM contents c
     WHERE c.id = $1 AND c."siteId" = $2
       AND (c."authorId" = $3 OR EXISTS (
         SELECT 1 FROM content_meta m
         WHERE m."contentId" = c.id AND m."metaKey" = $4 AND m."metaValue" = $5::jsonb
       ))`,
    [contentId, currentSiteId(), pluginAuthorId(pluginId), PLUGIN_OWNER_META_KEY, JSON.stringify(pluginId)],
  );
  return Boolean(row);
}

async function assertContentWritable(db: Db, manifest: PluginManifest, contentId: string) {
  if (hasPermission(manifest, 'content:write_others')) {
    const row = await db.one<{ id: string }>(
      'SELECT id FROM contents WHERE id = $1 AND "siteId" = $2',
      [contentId, currentSiteId()],
    );
    if (!row) throw new Error('Content not found on this site');
    return;
  }
  if (!(await pluginOwnsContent(db, manifest.id, contentId))) {
    throw new Error(
      'Plugin may only write content it created; declare "content:write_others" to write other content',
    );
  }
}

async function contentMeta(db: Db, manifest: PluginManifest, contentId: unknown, key: unknown, value: unknown) {
  const id = String(contentId ?? '').slice(0, 80);
  const metaKey = String(key ?? '');
  if (!META_KEY.test(metaKey) || metaKey.startsWith('_') || metaKey === 'wxrId' || isReservedMetaKey(metaKey)) {
    throw new Error('Invalid meta key');
  }
  if (value === undefined) {
    // Read: published+public, own content, or content:read_private. Always site-scoped.
    const readable = await db.one<{ id: string }>(
      `SELECT c.id FROM contents c
       WHERE c.id = $1 AND c."siteId" = $2
         AND ($3 OR (c.status = 'PUBLISHED' AND c.visibility = 'PUBLIC') OR c."authorId" = $4 OR EXISTS (
           SELECT 1 FROM content_meta m
           WHERE m."contentId" = c.id AND m."metaKey" = $5 AND m."metaValue" = $6::jsonb
         ))`,
      [
        id,
        currentSiteId(),
        hasPermission(manifest, 'content:read_private'),
        pluginAuthorId(manifest.id),
        PLUGIN_OWNER_META_KEY,
        JSON.stringify(manifest.id),
      ],
    );
    if (!readable) return null;
    const row = await db.one<{ value: unknown }>(
      `SELECT "metaValue" AS value FROM content_meta WHERE "contentId" = $1 AND "metaKey" = $2`,
      [id, metaKey],
    );
    return row?.value ?? null;
  }
  await assertContentWritable(db, manifest, id);
  if (value === null) {
    await db.query('DELETE FROM content_meta WHERE "contentId" = $1 AND "metaKey" = $2', [id, metaKey]);
    return { deleted: true };
  }
  const json = JSON.stringify(value);
  if (json.length > 10_000) throw new Error('Meta value is too large');
  await db.query(
    `INSERT INTO content_meta (id, "contentId", "metaKey", "metaValue")
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT ("contentId", "metaKey") DO UPDATE SET "metaValue" = EXCLUDED."metaValue"`,
    [newId(), id, metaKey, json],
  );
  return { key: metaKey, value };
}

async function registerPostType(db: Db, raw: unknown) {
  const input = objectArg(raw);
  const slug = String(input.slug ?? '').trim().toLowerCase();
  if (!isMachineSlug(slug, ['post', 'page', 'attachment', 'revision', 'nav_menu_item'])) {
    throw new Error('Post type slug must be lowercase and not reserved');
  }
  const label = String(input.label ?? '').trim().slice(0, 80);
  if (!label) throw new Error('Label is required');
  const row = await db.one(
    `INSERT INTO post_types (slug, label, singular, description, public, hierarchical, "hasArchive", supports, builtin)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, false)
     ON CONFLICT (slug) DO NOTHING
     RETURNING slug, label`,
    [
      slug,
      label,
      String(input.singular || label).slice(0, 80),
      input.description ? String(input.description).slice(0, 300) : null,
      input.public !== false,
      input.hierarchical === true,
      input.hasArchive !== false,
      JSON.stringify(stringList(input.supports, ['title', 'editor', 'excerpt'])),
    ],
  );
  if (row) return row;
  const existing = await db.one('SELECT slug, label FROM post_types WHERE slug = $1', [slug]);
  return existing ? { ...existing, existed: true } : { slug, label, existed: true };
}

async function registerTaxonomy(db: Db, raw: unknown) {
  const input = objectArg(raw);
  const slug = String(input.slug ?? '').trim().toLowerCase();
  if (!isMachineSlug(slug, ['category', 'post_tag'])) throw new Error('Taxonomy slug must be lowercase and not reserved');
  const label = String(input.label ?? '').trim().slice(0, 80);
  if (!label) throw new Error('Label is required');
  const row = await db.one(
    `INSERT INTO taxonomies (slug, label, singular, hierarchical, public, "postTypes", builtin)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, false)
     ON CONFLICT (slug) DO NOTHING
     RETURNING slug, label`,
    [
      slug,
      label,
      String(input.singular || label).slice(0, 80),
      input.hierarchical === true,
      input.public !== false,
      JSON.stringify(stringList(input.postTypes, ['post'])),
    ],
  );
  if (row) return row;
  const existing = await db.one('SELECT slug, label FROM taxonomies WHERE slug = $1', [slug]);
  return existing ? { ...existing, existed: true } : { slug, label, existed: true };
}

async function termCall(db: Db, manifest: PluginManifest, action: unknown, raw: unknown) {
  const input = objectArg(raw);
  if (action === 'list') {
    const taxonomy = String(input.taxonomy ?? '');
    if (!/^[a-z0-9-]{1,40}$/.test(taxonomy)) throw new Error('Invalid taxonomy');
    return db.query(
      `SELECT id, taxonomy, name, slug FROM terms WHERE taxonomy = $1 ORDER BY name ASC LIMIT 100`,
      [taxonomy],
    );
  }
  if (action === 'create') {
    const taxonomy = String(input.taxonomy ?? '');
    const name = String(input.name ?? '').trim().slice(0, 80);
    if (!/^[a-z0-9-]{1,40}$/.test(taxonomy) || !name) throw new Error('Taxonomy and name are required');
    const slug = (String(input.slug || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'term').slice(0, 80);
    const inserted = await db.one(
      `INSERT INTO terms (id, taxonomy, name, slug, description) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING
       RETURNING id, taxonomy, name, slug`,
      [newId(), taxonomy, name, slug, input.description ? String(input.description).slice(0, 300) : null],
    );
    if (inserted) return inserted;
    return db.one('SELECT id, taxonomy, name, slug FROM terms WHERE taxonomy = $1 AND slug = $2', [
      taxonomy,
      slug,
    ]);
  }
  if (action !== 'set') throw new Error('Unknown content.terms action');
  const contentId = String(input.contentId ?? '').slice(0, 80);
  await assertContentWritable(db, manifest, contentId);
  const termIds = stringList(input.termIds, []).slice(0, 30);
  await db.query('DELETE FROM content_terms WHERE "contentId" = $1', [contentId]);
  if (termIds.length) {
    await db.query(
      `INSERT INTO content_terms ("contentId", "termId")
       SELECT $1, id FROM terms WHERE id = ANY($2::text[])`,
      [contentId, termIds],
    );
  }
  return { contentId, termIds };
}

async function usersRead(db: Db, method: string, args: unknown[]) {
  if (method === 'users.get') {
    return db.one(
      `SELECT id, email, name, role FROM users WHERE id = $1`,
      [String(args[0] ?? '').slice(0, 80)],
    );
  }
  const query = objectArg(args[0]);
  const search = typeof query.search === 'string' ? query.search.slice(0, 80) : '';
  return db.query(
    `SELECT id, email, name, role FROM users
     WHERE ($1 = '' OR name ILIKE '%' || $1 || '%' OR email ILIKE '%' || $1 || '%')
     ORDER BY name ASC
     LIMIT 50`,
    [search],
  );
}

async function grantCapability(
  db: Db,
  core: CoreRegistry,
  pluginId: string,
  userId: unknown,
  capability: unknown,
) {
  const cap = String(capability ?? '');
  const owned = core.capabilitiesFor().filter((item) => item.source === pluginId).map((item) => item.name);
  if (!owned.includes(cap) || CORE_CAPABILITY_NAMES.has(cap)) {
    throw new Error('A plugin can grant only a non-core capability it registered');
  }
  const id = String(userId ?? '').slice(0, 80);
  const user = await db.one('SELECT id FROM users WHERE id = $1', [id]);
  if (!user) throw new Error('User not found');
  await db.query(
    `INSERT INTO user_capabilities ("siteId", "userId", capability, granted)
     VALUES ($1, $2, $3, true)
     ON CONFLICT ("siteId", "userId", capability) DO UPDATE SET granted = true`,
    [currentSiteId(), id, cap],
  );
  return { userId: id, capability: cap, granted: true };
}

/** Discussion settings with the per-site option overlay (as CommentsService). */
async function discussionSettings(db: Db): Promise<Record<string, unknown>> {
  const keys = ['commentModeration', 'commentModerationWords', 'commentDisallowedWords'];
  const rows = await db
    .query<{ key: string; value: unknown }>(
      `SELECT key, value FROM site_options WHERE "siteId" = $2 AND key = ANY($1::text[])
       UNION ALL
       SELECT key, value FROM settings WHERE key = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM site_options so WHERE so."siteId" = $2 AND so.key = settings.key)`,
      [keys, currentSiteId()],
    )
    .catch(async () =>
      db.query<{ key: string; value: unknown }>(
        'SELECT key, value FROM settings WHERE key = ANY($1::text[])',
        [keys],
      ),
    )
    .catch(() => [] as { key: string; value: unknown }[]);
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

async function commentCall(
  db: Db,
  hooks: HooksService,
  manifest: PluginManifest,
  method: string,
  args: unknown[],
) {
  if (method === 'comments.list') {
    const query = objectArg(args[0]);
    const contentId = typeof query.contentId === 'string' ? query.contentId.slice(0, 80) : '';
    const status = typeof query.status === 'string' && COMMENT_STATUSES.has(query.status) ? query.status : '';
    // Guest emails are PII: redacted unless comments:read_private is declared.
    const emailColumn = hasPermission(manifest, 'comments:read_private')
      ? 'c."guestEmail"'
      : 'NULL::text AS "guestEmail"';
    return db.query(
      `SELECT c.id, c."contentId", c."guestName", ${emailColumn}, c.body, c.status, c."createdAt"
       FROM comments c
       JOIN contents ct ON ct.id = c."contentId" AND ct."siteId" = $3
       WHERE ($1 = '' OR c."contentId" = $1)
         AND ($2 = '' OR c.status = $2::"CommentStatus")
       ORDER BY c."createdAt" DESC
       LIMIT 50`,
      [contentId, status, currentSiteId()],
    );
  }
  if (method === 'comments.create') {
    const input = objectArg(args[0]);
    const contentId = String(input.contentId ?? '').slice(0, 80);
    const body = kses(String(input.body ?? '')).slice(0, 5000);
    if (!contentId || !body) throw new Error('contentId and body are required');
    const target = await db.one<{ id: string }>(
      `SELECT id FROM contents WHERE id = $1 AND "siteId" = $2 AND status <> 'TRASHED'`,
      [contentId, currentSiteId()],
    );
    if (!target) throw new Error('Content not found on this site');
    const name = String(input.name ?? input.guestName ?? 'Plugin').slice(0, 80);
    const email = String(input.email ?? input.guestEmail ?? '').slice(0, 200);
    const url = String(input.url ?? input.guestUrl ?? '').slice(0, 500);
    // Same word-list / spam-check policy as public comments (the plugin
    // permission check already happened in the bridge): disallowed words
    // land in SPAM, moderation words hold for review, the
    // comment.spam_check filter verdict applies, and the site moderation
    // toggle decides the rest. The spam filter does not receive the
    // guest email (PII stays core-side, as on the public path).
    const settings = await discussionSettings(db);
    const previouslyApproved = email
      ? Boolean(
          await db.one(
            `SELECT c.id FROM comments c JOIN contents ct ON ct.id = c."contentId"
             WHERE lower(c."guestEmail") = lower($1) AND c.status = 'APPROVED' AND ct."siteId" = $2
             LIMIT 1`,
            [email, currentSiteId()],
          ),
        )
      : false;
    const identityFields = { body, name, email, url };
    const verdict = spamVerdict(
      await hooks.applyFilters('comment.spam_check', null, {
        contentId,
        body,
        authorId: null,
        guestName: name,
        guestUrl: url || null,
        parentId: null,
        previouslyApproved,
        pluginId: manifest.id,
      }),
    );
    const status = initialCommentStatus({
      body,
      authenticated: false,
      moderation: settings.commentModeration !== false,
      trusted: false,
      previouslyApproved,
      disallowed: matchesWordList(identityFields, parseWordList(settings.commentDisallowedWords)),
      moderationWord: matchesWordList(identityFields, parseWordList(settings.commentModerationWords)),
      pluginVerdict: verdict,
    });
    const row = await db.one(
      `INSERT INTO comments (id, "contentId", "guestName", "guestEmail", body, status)
       VALUES ($1, $2, $3, $4, $5, $6::"CommentStatus")
       RETURNING id, "contentId", status`,
      [newId(), contentId, name, email, body, status],
    );
    await hooks.doAction('comment.created', row);
    return row;
  }
  const input = objectArg(args[0]);
  const status = String(input.status ?? '');
  if (!COMMENT_STATUSES.has(status)) throw new Error('Invalid comment status');
  const row = await db.one(
    `UPDATE comments c SET status = $2::"CommentStatus"
     FROM contents ct
     WHERE c.id = $1 AND ct.id = c."contentId" AND ct."siteId" = $3
     RETURNING c.id, c.status, c."contentId"`,
    [String(input.id ?? '').slice(0, 80), status, currentSiteId()],
  );
  if (!row) throw new Error('Comment not found');
  await hooks.doAction('comment.status_changed', row);
  return row;
}

async function mediaList(db: Db, raw: unknown) {
  const limit = Math.min(50, Math.max(1, Number(objectArg(raw).limit ?? 20) || 20));
  return db.query(
    `SELECT id, filename, url, "mimeType", alt, width, height, "createdAt"
     FROM media
     WHERE "siteId" = $1
     ORDER BY "createdAt" DESC
     LIMIT $2`,
    [currentSiteId(), limit],
  );
}

async function schedule(db: Db, cron: Pick<CronService, 'schedule'>, pluginId: string, raw: unknown) {
  const existing = await db.one<{ count: number }>(
    'SELECT count(*)::int AS count FROM cron_events WHERE hook LIKE $1',
    [`${pluginId}.%`],
  ).catch(() => null);
  if (existing && existing.count >= 50) throw new Error('Plugin cron event limit reached (50)');
  const input = objectArg(raw);
  const hook = namespacedHook(pluginId, String(input.hook ?? ''));
  const intervalSeconds = input.intervalSeconds == null ? null : Math.floor(Number(input.intervalSeconds));
  const scheduled = await cron.schedule({
    hook,
    intervalSeconds,
    args: scalarList(input.args),
  });
  return { ...scheduled, hook };
}

async function unschedule(db: Db, pluginId: string, raw: unknown) {
  const hook = namespacedHook(pluginId, String(raw ?? ''));
  const rows = await db.query(`DELETE FROM cron_events WHERE hook = $1 RETURNING id`, [hook]);
  return { hook, removed: rows.length };
}

async function i18nCall(db: Db, pluginId: string, method: string, args: unknown[]) {
  const domain = `plugin:${pluginId}`;
  if (method === 'i18n.t') {
    const input = objectArg(args[0]);
    const msgid = String(input.message ?? args[0] ?? '').slice(0, 500);
    const locale = localeOf(input.locale);
    const row = await db.one<{ msgstr: string }>(
      `SELECT msgstr FROM gettext_entries WHERE locale = $1 AND domain = $2 AND msgid = $3`,
      [locale, domain, msgid],
    );
    return row?.msgstr || msgid;
  }
  const input = objectArg(args[0]);
  const locale = localeOf(input.locale);
  const messages = input.messages && typeof input.messages === 'object' ? (input.messages as Record<string, unknown>) : {};
  const entries = Object.entries(messages).slice(0, 200);
  for (const [msgid, msgstr] of entries) {
    if (typeof msgid !== 'string' || typeof msgstr !== 'string') continue;
    await db.query(
      `INSERT INTO gettext_entries (locale, domain, context, msgid, msgstr)
       VALUES ($1, $2, '', $3, $4)
       ON CONFLICT (locale, domain, context, msgid) DO UPDATE SET msgstr = EXCLUDED.msgstr`,
      [locale, domain, msgid.slice(0, 500), msgstr.slice(0, 500)],
    );
  }
  return { locale, count: entries.length };
}

export function namespacedHook(pluginId: string, hook: string) {
  const suffix = hook.trim().replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 60);
  const full = suffix.startsWith(`${pluginId}.`) ? suffix : `${pluginId}.${suffix}`;
  if (!suffix || !CRON_HOOK.test(full) || !full.startsWith(`${pluginId}.`)) throw new Error('Invalid cron hook');
  return full;
}

export function collectionFromRegistration(raw: unknown): CollectionSchema {
  return parseCollectionSchema(raw);
}

function objectArg(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringList(value: unknown, fallback: string[]) {
  if (!Array.isArray(value)) return fallback;
  return value.filter((item): item is string => typeof item === 'string' && item.length < 80).slice(0, 12);
}

function scalarList(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).filter((item) => ['string', 'number', 'boolean'].includes(typeof item));
}

function localeOf(value: unknown) {
  const locale = typeof value === 'string' ? value : 'en';
  if (!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(locale)) throw new Error('Invalid locale');
  return locale;
}
