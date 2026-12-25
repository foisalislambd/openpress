/**
 * In-memory mock plugin context for unit-testing a plugin's `activate(ctx)`
 * without a running OpenPress. Import from `@openpress/plugin-sdk/testing`.
 *
 * Everything is recorded: `mock.calls` lists every ctx call in order, and
 * the registries (`mock.shortcodes`, `mock.restRoutes`, ...) hold what the
 * plugin registered so a test can invoke handlers directly. Hooks really
 * run: `ctx.hooks.doAction` / `applyFilters` execute registered callbacks
 * in priority order. Nothing here talks to a network or a database;
 * `ctx.http.fetch` returns a canned 200 unless `options.http` overrides it.
 */
import type {
  PluginContext,
  PluginManifest,
  PluginRecord,
  ShortcodeRender,
} from './index.js';

export interface RecordedCall {
  /** Dotted ctx path, e.g. `settings.set` or `email.send`. */
  method: string;
  args: unknown[];
}

export interface MockContextOptions {
  manifest?: Partial<PluginManifest>;
  /** Initial plugin settings, as `ctx.settings.get()` would return. */
  settings?: Record<string, unknown>;
  /** Initial `ctx.storage` entries. */
  storage?: Record<string, unknown>;
  /** Canned `ctx.http.fetch` response (or handler). */
  http?:
    | { status: number; body: string }
    | ((url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => { status: number; body: string });
}

export interface MockRestRoute {
  method: string;
  path: string;
  handler: (req: { query: Record<string, string>; body: unknown }) => unknown;
  options?: { auth?: boolean };
}

export interface MockCronJob {
  hook: string;
  intervalSeconds?: number | null;
  args?: unknown[];
}

type HookFn = (...args: unknown[]) => unknown;

export function createMockContext(options: MockContextOptions = {}) {
  const calls: RecordedCall[] = [];
  const record = (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
  };

  const settingsState: Record<string, unknown> = { ...(options.settings ?? {}) };
  const storageState = new Map<string, unknown>(Object.entries(options.storage ?? {}));
  const transientState = new Map<string, { value: unknown; expiresAt: number | null }>();
  const collections = new Map<string, Map<string, PluginRecord>>();
  let recordSeq = 0;

  const actions = new Map<string, { fn: HookFn; priority: number }[]>();
  const filters = new Map<string, { fn: HookFn; priority: number }[]>();
  const addHook = (
    table: Map<string, { fn: HookFn; priority: number }[]>,
    name: string,
    fn: HookFn,
    priority = 10,
  ) => {
    const list = table.get(name) ?? [];
    list.push({ fn, priority });
    list.sort((a, b) => a.priority - b.priority);
    table.set(name, list);
  };

  const shortcodes = new Map<string, ShortcodeRender>();
  const blocks = new Map<string, Record<string, unknown>>();
  const restRoutes: MockRestRoute[] = [];
  const cronJobs = new Map<string, MockCronJob>();
  const emails: { to: string; subject: string; text: string }[] = [];
  const logs: { level: 'log' | 'warn' | 'error'; message: string }[] = [];
  const adminPages: Record<string, unknown>[] = [];
  const metaBoxes: Record<string, unknown>[] = [];
  const assets: { kind: 'style' | 'script'; handle: string; file: string; options?: unknown }[] = [];
  const lifecycle: Record<string, (() => unknown)[]> = {
    onInstall: [],
    onDeactivate: [],
    onUninstall: [],
  };

  const collection = (name: string) => {
    let rows = collections.get(name);
    if (!rows) {
      rows = new Map();
      collections.set(name, rows);
    }
    return rows;
  };
  const matches = (row: PluginRecord, where?: Record<string, unknown>) =>
    !where || Object.entries(where).every(([key, value]) => row.data[key] === value);

  const manifest: PluginManifest = {
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '0.0.0',
    main: 'index.js',
    ...options.manifest,
  };

  const ctx: PluginContext = {
    manifest,
    logger: {
      log: (message) => { record('logger.log', message); logs.push({ level: 'log', message }); },
      warn: (message) => { record('logger.warn', message); logs.push({ level: 'warn', message }); },
      error: (message) => { record('logger.error', message); logs.push({ level: 'error', message }); },
    },
    hooks: {
      addAction: (event, fn, priority) => { record('hooks.addAction', event); addHook(actions, event, fn as HookFn, priority); },
      on: (event, fn) => { record('hooks.on', event); addHook(actions, event, fn as HookFn); },
      addFilter: (hook, fn, priority) => { record('hooks.addFilter', hook); addHook(filters, hook, fn as HookFn, priority); },
      doAction: async (event, ...args) => {
        record('hooks.doAction', event, ...args);
        let result: unknown;
        for (const { fn } of actions.get(event) ?? []) result = await fn(...args);
        return result;
      },
      applyFilters: async (hook, value, ...args) => {
        record('hooks.applyFilters', hook, value, ...args);
        let current: unknown = value;
        for (const { fn } of filters.get(hook) ?? []) current = await fn(current, ...args);
        return current as never;
      },
    },
    // Raw SQL is not part of the public contract; mirror the real typing.
    db: undefined as never,
    content: {
      list: async (query) => { record('content.list', query); return []; },
      get: async (id) => { record('content.get', id); return null; },
      query: async (query) => { record('content.query', query); return []; },
      create: async (input) => {
        record('content.create', input);
        return { id: `content-${++recordSeq}`, slug: 'draft', status: 'DRAFT' as const, postType: input.postType };
      },
      update: async (id, input) => { record('content.update', id, input); return { id, updated: true }; },
      meta: {
        get: async (id, key) => { record('content.meta.get', id, key); return storageState.get(`meta:${id}:${key}`) ?? null; },
        set: async (id, key, value) => { record('content.meta.set', id, key, value); storageState.set(`meta:${id}:${key}`, value); return value; },
        delete: async (id, key) => { record('content.meta.delete', id, key); return storageState.delete(`meta:${id}:${key}`); },
      },
      types: { register: async (def) => { record('content.types.register', def); return def; } },
      taxonomies: { register: async (def) => { record('content.taxonomies.register', def); return def; } },
      terms: {
        list: async (taxonomy) => { record('content.terms.list', taxonomy); return []; },
        create: async (input) => { record('content.terms.create', input); return { id: `term-${++recordSeq}`, ...input }; },
        set: async (contentId, termIds) => { record('content.terms.set', contentId, termIds); return { ok: true }; },
      },
    },
    data: {
      define: (schema) => { record('data.define', schema); collection(schema.name); },
      insert: async (name, values) => {
        record('data.insert', name, values);
        const now = new Date().toISOString();
        const row: PluginRecord = { id: `record-${++recordSeq}`, data: { ...values }, createdAt: now, updatedAt: now };
        collection(name).set(row.id, row);
        return row;
      },
      find: async (name, query) => {
        record('data.find', name, query);
        let rows = [...collection(name).values()].filter((row) => matches(row, query?.where));
        if (query?.orderBy) {
          const { field, direction } = query.orderBy;
          rows.sort((a, b) => {
            const cmp = String(a.data[field] ?? '').localeCompare(String(b.data[field] ?? ''));
            return direction === 'desc' ? -cmp : cmp;
          });
        }
        if (query?.offset) rows = rows.slice(query.offset);
        if (query?.limit !== undefined) rows = rows.slice(0, query.limit);
        return rows;
      },
      get: async (name, id) => { record('data.get', name, id); return collection(name).get(id) ?? null; },
      update: async (name, id, values) => {
        record('data.update', name, id, values);
        const row = collection(name).get(id);
        if (!row) throw new Error(`No ${name} record ${id}`);
        row.data = { ...row.data, ...values };
        row.updatedAt = new Date().toISOString();
        return row;
      },
      remove: async (name, id) => { record('data.remove', name, id); return { deleted: collection(name).delete(id) }; },
      count: async (name, query) => {
        record('data.count', name, query);
        return { count: [...collection(name).values()].filter((row) => matches(row, query?.where)).length };
      },
    },
    migrations: { add: (version, run) => { record('migrations.add', version); void run; } },
    lifecycle: {
      onInstall: (fn) => { record('lifecycle.onInstall'); lifecycle.onInstall.push(fn); },
      onDeactivate: (fn) => { record('lifecycle.onDeactivate'); lifecycle.onDeactivate.push(fn); },
      onUninstall: (fn) => { record('lifecycle.onUninstall'); lifecycle.onUninstall.push(fn); },
    },
    storage: {
      get: async (key) => { record('storage.get', key); return storageState.get(key) ?? null; },
      set: async (key, value) => { record('storage.set', key, value); storageState.set(key, value); return value; },
      delete: async (key) => { record('storage.delete', key); return storageState.delete(key); },
    },
    transients: {
      get: async (key) => {
        record('transients.get', key);
        const entry = transientState.get(key);
        if (!entry) return null;
        if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
          transientState.delete(key);
          return null;
        }
        return entry.value;
      },
      set: async (key, value, ttlSeconds) => {
        record('transients.set', key, value, ttlSeconds);
        transientState.set(key, {
          value,
          expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
        });
        return value;
      },
      delete: async (key) => { record('transients.delete', key); return transientState.delete(key); },
    },
    settings: {
      get: async () => { record('settings.get'); return { ...settingsState }; },
      set: async (values) => { record('settings.set', values); Object.assign(settingsState, values); return { ...settingsState }; },
      register: (def) => { record('settings.register', def); },
    },
    capabilities: { register: (cap) => { record('capabilities.register', cap); } },
    users: {
      list: async (query) => { record('users.list', query); return []; },
      get: async (id) => { record('users.get', id); return null; },
      grant: async (userId, capability) => { record('users.grant', userId, capability); return { ok: true }; },
    },
    comments: {
      list: async (query) => { record('comments.list', query); return []; },
      create: async (input) => { record('comments.create', input); return { id: `comment-${++recordSeq}`, ...input }; },
      moderate: async (input) => { record('comments.moderate', input); return { ok: true }; },
    },
    media: { list: async (query) => { record('media.list', query); return []; } },
    cron: {
      schedule: async (input) => {
        record('cron.schedule', input);
        const hook = `${manifest.id}.${input.hook}`;
        cronJobs.set(hook, { hook, intervalSeconds: input.intervalSeconds, args: input.args });
        return { hook, id: hook };
      },
      unschedule: async (hook) => { record('cron.unschedule', hook); return cronJobs.delete(hook); },
    },
    i18n: {
      t: async (message, locale) => { record('i18n.t', message, locale); return message; },
      load: async (pack) => { record('i18n.load', pack); return { ok: true }; },
    },
    rewrite: { add: (rule) => { record('rewrite.add', rule); } },
    http: {
      fetch: async (url, init) => {
        record('http.fetch', url, init);
        if (typeof options.http === 'function') return options.http(url, init);
        return options.http ?? { status: 200, body: '' };
      },
    },
    email: {
      send: async (message) => { record('email.send', message); emails.push(message); return { ok: true }; },
    },
    admin: {
      addMenuPage: (page) => { record('admin.addMenuPage', page); adminPages.push(page as Record<string, unknown>); },
      addMetaBox: (box) => { record('admin.addMetaBox', box); metaBoxes.push(box as Record<string, unknown>); },
      addDashboardWidget: (widget) => { record('admin.addDashboardWidget', widget); },
      notice: (notice) => { record('admin.notice', notice); },
    },
    widgets: { register: (widget) => { record('widgets.register', widget); } },
    shortcodes: {
      add: (tag, render) => { record('shortcodes.add', tag); shortcodes.set(tag, render); },
    },
    forms: { register: (form) => { record('forms.register', form); } },
    blocks: {
      register: (block) => { record('blocks.register', block); blocks.set(block.name, block as Record<string, unknown>); },
    },
    graphql: {
      type: (definition) => { record('graphql.type', definition); },
      query: (name, returns, resolve) => { record('graphql.query', name, returns); void resolve; },
      mutation: (name, args, returns, resolve) => { record('graphql.mutation', name, args, returns); void resolve; },
    },
    rest: {
      route: (method, path, handler, routeOptions) => {
        record('rest.route', method, path, routeOptions);
        restRoutes.push({ method: method.toUpperCase(), path, handler, options: routeOptions });
      },
    },
    assets: {
      enqueueStyle: (handle, file, assetOptions) => {
        record('assets.enqueueStyle', handle, file, assetOptions);
        assets.push({ kind: 'style', handle, file, options: assetOptions });
      },
      enqueueScript: (handle, file, assetOptions) => {
        record('assets.enqueueScript', handle, file, assetOptions);
        assets.push({ kind: 'script', handle, file, options: assetOptions });
      },
    },
  };

  return {
    ctx,
    calls,
    /** Calls to one method, e.g. `mock.callsTo('email.send')`. */
    callsTo: (method: string) => calls.filter((call) => call.method === method),
    settings: settingsState,
    storage: storageState,
    transients: transientState,
    collections,
    shortcodes,
    blocks,
    restRoutes,
    cronJobs,
    emails,
    logs,
    adminPages,
    metaBoxes,
    assets,
    lifecycle,
    /** Render a registered shortcode the way core would. */
    renderShortcode: async (tag: string, attrs: Record<string, string> = {}, content: string | null = null) => {
      const render = shortcodes.get(tag);
      if (!render) throw new Error(`No shortcode "${tag}" registered`);
      return render(attrs, content);
    },
    /** Invoke a registered REST route handler. */
    callRest: async (method: string, path: string, req: { query?: Record<string, string>; body?: unknown } = {}) => {
      const route = restRoutes.find(
        (candidate) => candidate.method === method.toUpperCase() && candidate.path === path,
      );
      if (!route) throw new Error(`No REST route ${method.toUpperCase()} ${path} registered`);
      return route.handler({ query: req.query ?? {}, body: req.body });
    },
    /** Fire a scheduled cron hook through the action registry. */
    fireCron: async (hook: string) => {
      const job = cronJobs.get(hook) ?? cronJobs.get(`${manifest.id}.${hook}`);
      if (!job) throw new Error(`No cron job "${hook}" scheduled`);
      return ctx.hooks.doAction(job.hook, ...(job.args ?? []));
    },
  };
}

export type MockPluginContext = ReturnType<typeof createMockContext>;
