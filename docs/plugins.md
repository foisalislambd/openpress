# Plugin developer guide

This guide is the complete reference for building an OpenPress plugin. It is
written so a human developer **or an AI coding agent** can follow it end to
end without reading core source. Every API name, manifest field, and
permission below is verified against the code (`packages/plugin-sdk`,
`apps/api/src/extensions/`, `apps/api/src/hooks/hook-catalog.ts`). If this
guide and the code ever disagree, the code wins — please file a docs bug.

Related docs:

- [Hooks](hooks.md) — every action and filter core fires (283 hooks), with
  payloads and required permissions.
- [Themes](themes.md) — theme engines, design system, templates.
- [Directory and network](directory-and-network.md) — registry feed format,
  multisite activation, site signup/clone.
- [API reference](api.md) — core REST endpoints and auth.
- [Roles and permissions](roles-and-permissions.md) — user capabilities.

## How plugins work

- A plugin is **server-side JavaScript** (CommonJS). It exports
  `activate(ctx)` and registers hooks, blocks, routes, and more through the
  `ctx` object. There is no PHP and no WordPress plugin compatibility.
- Each plugin runs in **its own Node process** (sandbox). It cannot read the
  filesystem outside its own directory, cannot open raw network sockets, and
  cannot run SQL. Everything it does goes through the `ctx` bridge, and the
  parent process checks the manifest permissions **before** every call —
  declaring a permission in `plugin.json` is a request the installing admin
  reviews, and core enforces it.
- A hook or handler that runs longer than **30 seconds** is killed without
  taking down the API. Plugin memory is capped at **128 MB**.
- Plugins are installed from a **zip** through a stage → review → commit
  flow (permissions and signature status are shown to a human first), from a
  directory registry feed, or placed on disk by an operator (must-use).
- Installed plugins live in `apps/api/plugins/<plugin-id>/`. They are not
  stored in git.

## Quickstart: your first plugin in five minutes

Scaffold, validate, and pack with the CLI:

```bash
npm create openpress@latest my-site        # a site to test against
npx create-openpress plugin hello-note ./hello-note
npx create-openpress validate ./hello-note
npx create-openpress pack ./hello-note --out ./hello-note.zip
```

(In a monorepo checkout, replace `npx create-openpress` with
`node packages/create-openpress/bin/create-openpress.mjs`.)

Install the zip in **Admin → Plugins → Upload plugin (.zip)**, review the
permissions, and confirm. That is the whole loop: edit → pack → upload.

A minimal plugin is two files:

```
hello-note/
  plugin.json
  index.js
```

`plugin.json`:

```json
{
  "id": "hello-note",
  "name": "Hello Note",
  "version": "1.0.0",
  "description": "Adds a greeting shortcode and logs publishes.",
  "author": "Your Name",
  "main": "index.js",
  "requires": { "openpress": ">=1.0.0" },
  "permissions": ["shortcodes"]
}
```

`index.js`:

```js
function activate(ctx) {
  ctx.shortcodes.add('hello', (attrs, content) => {
    const name = attrs.name || 'world';
    return content ? `Hello ${name}: ${content}` : `Hello ${name}!`;
  });

  ctx.hooks.addAction('content.published', (content) => {
    ctx.logger.log(`Published: ${content.title}`);
  });
}

module.exports = { activate };
```

Now `[hello name="Ada"]` in a post renders `Hello Ada!`, and
`[hello]welcome[/hello]` renders the enclosed form. Shortcode output is
HTML-escaped by core (see [Shortcodes](#shortcodes)).

TypeScript authors: `@openpress/plugin-sdk` types the whole contract
(`PluginContext`, `PluginManifest`, `definePlugin`). The SDK is types-only —
your shipped entry file is plain JavaScript that core loads directly, so
compile TypeScript to CommonJS `.js`/`.cjs` before packing. The manifest
`main` path must end in `.js` or `.cjs`.

## Manifest reference (`plugin.json`)

| Field | Required | Rules |
|-------|----------|-------|
| `id` | Yes | `^[a-z0-9][a-z0-9-_]{0,63}$`. Reserved ids are refused: `openpress`, `core`, `system`, `admin`, `default`. The id namespaces your hooks, storage, settings, and cron |
| `name` | Yes | Display name, ≤ 120 chars |
| `version` | Yes | Semver, e.g. `1.2.3` (prerelease allowed) |
| `main` | Yes | Entry file relative to the plugin root, `.js`/`.cjs`, no `..`, no `node_modules`, not `plugin.json` |
| `description` | No | ≤ 500 chars, shown in admin and directory listings |
| `author` | No | ≤ 120 chars |
| `requires.openpress` | No | `*`, exact `x.y.z`, `>=x.y.z`, or `^x.y.z`. Missing means compatible. Install is refused when the running core does not satisfy it |
| `permissions` | No | Array from the [permissions table](#permissions) below. Missing/`[]` = hooks only. Unknown permission = install refused |
| `dependencies` | No | Up to 20 other plugin ids that must already be active; activation order respects them |
| `allowedHosts` | No | Up to 50 hostnames `ctx.http.fetch` may call (exact host or bounded wildcard `*.example.com`; bare `*`/`*.com` refused). Required in practice for `network:request` |
| `allowedPorts` | No | Up to 10 ports for `ctx.http.fetch`. Default: 80 for http, 443 for https. Shown at install review |
| `removeData` | No | `true` deletes your collections, migration rows, and storage when the plugin is deleted |

Manifests are allowlist-validated: unknown keys are rejected at install.
Put your own config in plugin settings, not extra manifest fields.

## Permissions

Declare the **minimum** set. The install review shows every permission to
the admin, and core enforces them parent-side: a call or registration
without its permission is refused even if plugin code tries it over raw IPC.

### Data and content

| Permission | Grants |
|------------|--------|
| `content:read` | `ctx.content.list/get/query`, content meta reads, term list. Sees published+public content **plus your own** content |
| `content:read_private` | Also drafts, private/password content, and non-public meta of others |
| `content:write` | `ctx.content.create/update`, meta writes, term create/set. Writes are **own-content only** (content your plugin created) |
| `content:write_others` | Update/meta/terms on content you did not create |
| `comments` | `ctx.comments.list/create/moderate` (guest emails redacted) |
| `comments:read_private` | Guest email addresses in `ctx.comments.list` |
| `users:read` | `ctx.users.list/get` (`id, email, name, role` — never password hashes or sessions) |
| `users:write` | `ctx.users.grant` for a capability **your plugin registered**; core capabilities are refused |
| `media` | `ctx.media.list`, plus media hooks (see [hooks.md](hooks.md)) |
| `modeling` | `ctx.content.types.register`, `ctx.content.taxonomies.register` |
| `data` | `ctx.data` collections + `ctx.migrations`. Not raw SQL |
| `storage` | `ctx.storage` key/value rows scoped to your plugin |
| `settings` | `ctx.settings` (your own options), `ctx.transients`, registering settings and capabilities |

### Registration surfaces

| Permission | Grants |
|------------|--------|
| `admin_menu` | `ctx.admin.addMenuPage/addMetaBox/addDashboardWidget/notice` |
| `blocks` | `ctx.blocks.register` |
| `shortcodes` | `ctx.shortcodes.add` |
| `widgets` | `ctx.widgets.register` |
| `rest` | `ctx.rest.route`, `ctx.forms.register`, `ctx.rewrite.add` |
| `assets` | `ctx.assets.enqueueStyle/enqueueScript` |
| `graphql` | `ctx.graphql.type/query/mutation` (resolvers run in your sandbox; mutations require a signed-in session) |
| `cron` | `ctx.cron.schedule/unschedule` |
| `i18n` | `ctx.i18n.load/t` for your text domain |

### Sensitive hooks and network

Ordinary hooks need no permission. **Sensitive hooks** (mail, auth, private
data, public-content rewriting) additionally require the permission listed
next to each hook in [hooks.md](hooks.md):

| Permission | Grants |
|------------|--------|
| `hooks:mail` | Listen to mail hooks (`wp_mail`, `mail.*`, comment notification/moderation filters, welcome/email-change notices) |
| `hooks:assistant` | Listen to `assistant.complete` |
| `themes` | Theme/design/template hooks (`design.*`, `theme.*`, `template.*`) |
| `extensions` | Plugin/update lifecycle hooks (`extension.updated`, `updates.*`) |
| `sites` | Multisite lifecycle hooks (`site.*`) |
| `privacy` | Privacy hooks (`privacy.*`, exporter/eraser registries) |
| `import` / `export` | Import/export lifecycle hooks |
| `network:request` | `ctx.http.fetch` to `allowedHosts` only; private/loopback addresses are refused (SSRF-safe) |
| `email:send` | `ctx.email.send` (queued through core mail) |
| `database` | Legacy: parsed so old manifests still install. `ctx.db` always throws — use `data` or `content:*` |

Two hooks are **never** available to plugins, whatever you declare:
`authenticate` and `user_has_cap` are core-internal (a plugin that could
deny every login or capability check could lock out the admin). Related
filters that are available (`map_meta_cap`, `role_has_cap`,
`allow_password_reset`, `rest.auth_errors`, `comments_open`) are
**deny-only**: you can refuse, never grant.

## Lifecycle

```js
function activate(ctx) {
  ctx.lifecycle.onInstall(() => { /* first install only */ });
  ctx.lifecycle.onDeactivate(() => { /* admin disabled the plugin */ });
  ctx.lifecycle.onUninstall(() => { /* plugin is being deleted */ });
  ctx.migrations.add('1.1.0', async () => { /* runs once, in version order */ });
}
module.exports = { activate };
```

1. **Stage** — zip is extracted to a staging area, manifest/signature/
   permissions reviewed by a human. Nothing runs yet.
2. **Commit/install** — files land in `apps/api/plugins/<id>/`,
   `activate()` runs, `onInstall` fires on first install, pending
   `ctx.migrations` run in version order, then core fires
   `plugin.activated`.
3. **Disable** — `onDeactivate`, listeners and registrations removed, files
   and data stay. **Enable** runs `activate()` again.
4. **Update** — installing a newer version of the same id replaces files;
   the previous release is kept for **rollback**
   (`POST /api/plugins/:id/rollback`).
5. **Delete** — `onUninstall`, folder removed; collections/storage deleted
   only when `removeData: true`.
6. **API restart** — enabled plugins load automatically. A plugin that
   fails to load is recorded and shown in the plugins list (recovery mode
   can pause it); it does not take the site down.

`activate` may be `async`. Register everything inside it — registrations
made later (for example inside a hook callback) are not bound.

**Must-use plugins** are operator-managed: directories under
`OPENPRESS_MUST_USE_DIR` always load, cannot be deactivated or deleted in
the admin, and are never zip-installable. Same manifest and sandbox rules.

**Multisite:** activation is per site (plus a network-activate switch).
Your hooks only fire for sites where the plugin is enabled; background
dispatches without a site context stay global.

## Hooks

Full catalog with payloads and permissions: **[hooks.md](hooks.md)**
(283 actions/filters). The essentials:

```js
// Action: react to something. Priority default 10, clamped to 2..1000
// (a plugin can never run before core).
ctx.hooks.addAction('content.published', async (content) => { /* ... */ }, 20);
ctx.hooks.on('comment.created', (comment) => { /* alias, priority 10 */ });

// Filter: transform a value. Always return the (possibly changed) value.
ctx.hooks.addFilter('the_title', (title) => title.trim());

// Veto filter: return false to refuse the operation.
ctx.hooks.addFilter('content.before_create', (draft) => {
  if (/spam/i.test(draft.title)) return false;
  return draft;
});

// Spam verdict: return 'spam' | 'hold' | 'approve' | null (needs `comments`).
ctx.hooks.addFilter('comment.spam_check', (verdict, context) => {
  return context.body.includes('casino') ? 'spam' : verdict;
});
```

Rules that keep you safe and compatible:

- Filters may be async; they run in priority order. A throwing filter is
  skipped by core for most hooks — still, never throw on purpose to veto;
  use the documented veto return.
- Payloads are **redacted by design**: password fields, guest email/IP,
  secret settings, and meta values (key-only events) never reach plugins
  without the matching private permission.
- You may fire **your own** hooks with `ctx.hooks.doAction` /
  `applyFilters`, but only in your namespace: `<plugin-id>.…`,
  `<plugin-id>:…`, or `<plugin-id>_…`. Firing a core hook or another
  plugin's hook is refused (anti-spoofing).
- Rendering filters (`render_block`, `embed.html`, `widget.content`, …)
  run **before** core's HTML sanitizer, never after. Return clean HTML;
  scripts and event handlers will be stripped anyway.

## The `ctx` API

### Content

```js
const posts = await ctx.content.list({ search: 'hello' });
const rows  = await ctx.content.query({ postType: 'book', limit: 50 }); // max 50
const one   = await ctx.content.get(id);            // null when not visible to you
const draft = await ctx.content.create({ title: 'Hi', type: 'POST', excerpt: '…' });
await ctx.content.update(draft.id, { status: 'PUBLISHED' }); // DRAFT | PUBLISHED
await ctx.content.meta.set(draft.id, 'isbn', '978-…');
const isbn  = await ctx.content.meta.get(draft.id, 'isbn');
await ctx.content.meta.delete(draft.id, 'isbn');    // set(..., null) also deletes
```

Created content is owned by your plugin (dedicated plugin author), which is
what `content:write` can later update. Meta keys must match
`^[a-zA-Z][a-zA-Z0-9_]{0,60}$`, may not start with `_` or be reserved, and
values are capped at 10 KB JSON.

Custom post types, taxonomies, and terms (`modeling` + content permissions):

```js
await ctx.content.types.register({ slug: 'book', label: 'Books', singular: 'Book',
  public: true, hierarchical: false, supports: ['title', 'editor', 'excerpt'] });
await ctx.content.taxonomies.register({ slug: 'genre', label: 'Genres', postTypes: ['book'] });
const genres = await ctx.content.terms.list('genre');
const sciFi  = await ctx.content.terms.create({ taxonomy: 'genre', name: 'Sci-Fi' });
await ctx.content.terms.set(contentId, [sciFi.id]);
```

Slugs are lowercase machine slugs; reserved slugs (`post`, `page`,
`category`, `post_tag`, …) are refused. Registering an existing slug is a
no-op that returns the existing row.

### Comments, users, media

```js
const comments = await ctx.comments.list({ contentId, status: 'PENDING' });
await ctx.comments.create({ contentId, body: 'Thanks!', name: 'Bot' }); // word-list/spam policy applies
await ctx.comments.moderate({ id, status: 'APPROVED' }); // PENDING|APPROVED|SPAM|TRASHED

const users = await ctx.users.list({ search: 'ada' });
await ctx.users.grant(userId, 'view_reports'); // only caps you registered (below)

const media = await ctx.media.list({ limit: 20 }); // id, filename, url, mimeType, alt, width, height
```

Capabilities: register your own, then grant them. Core capability names
(`manage_options`, `edit_posts`, …) can never be registered, shadowed, or
granted by a plugin.

```js
ctx.capabilities.register({ name: 'view_reports', label: 'View reports' }); // needs `settings`
```

### Collections (`data`) and migrations

Plugin-scoped records — your database, without SQL. Field types:
`string`, `text`, `number`, `boolean`, `date`, `json`, `relation`
(points at another of your collections), with `required`, `max`, `values`
(enum), and `unique` constraints enforced by core.

```js
ctx.data.define({
  name: 'entries',
  fields: {
    email:  { type: 'string', required: true, max: 200, unique: true },
    status: { type: 'string', values: ['new', 'read'], required: true },
    meta:   { type: 'json' },
  },
});
const row = await ctx.data.insert('entries', { email: 'a@b.c', status: 'new' });
const rows = await ctx.data.find('entries', {
  where: { status: 'new', email: { contains: 'ada' } },
  orderBy: { field: 'email', direction: 'asc' }, limit: 50, offset: 0,
});
await ctx.data.update('entries', row.id, { status: 'read' });
await ctx.data.remove('entries', row.id);
const { count } = await ctx.data.count('entries', { where: { status: 'new' } });
```

Unknown fields are rejected and never pasted into SQL as identifiers.
`ctx.migrations.add(version, fn)` runs once per version on install/update.

### Storage, settings, transients

```js
await ctx.storage.set('cursor', 42);            // needs `storage`
const cursor = await ctx.storage.get('cursor');

const settings = await ctx.settings.get();      // needs `settings`; own options only
await ctx.settings.set({ greeting: 'Hi' });
ctx.settings.register({ key: 'greeting', type: 'string', label: 'Greeting', group: 'general' });

await ctx.transients.set('cache-key', value, 3600); // TTL seconds; needs `settings`
const cached = await ctx.transients.get('cache-key');
```

### Admin pages, meta boxes, dashboard, notices

Needs `admin_menu`. Field types (`AdminField`): `text`, `textarea`,
`select` (with `options`), `checkbox`, `number` (`min/max/step`), `url`,
`email`, `color`, `media`, `code`; plus `label`, `placeholder`, `help`,
`default`. Values are coerced to the declared type server-side.

```js
// Settings form at /admin/plugin/<id>/hello — saved to your plugin settings.
ctx.admin.addMenuPage({
  slug: 'hello', title: 'Hello Settings', menuTitle: 'Hello',
  fields: [{ key: 'greeting', label: 'Greeting', type: 'text' }],
});

// Collection table screen.
ctx.admin.addMenuPage({ slug: 'entries', title: 'Entries', screen: 'list',
  collection: 'entries', columns: [{ key: 'email', label: 'Email' }] });

// Content screen for a post type (create/edit in the block editor).
ctx.admin.addMenuPage({ slug: 'books', title: 'Books', screen: 'content', postType: 'book' });

// Static HTML (scripts stripped) or an isolated app iframe (see below).
ctx.admin.addMenuPage({ slug: 'about', title: 'About', screen: 'html', html: '<p>Hi</p>' });
ctx.admin.addMenuPage({ slug: 'inbox', title: 'Inbox', screen: 'app', entry: 'admin/inbox.html' });

ctx.admin.addMetaBox({ id: 'book-details', title: 'Book details',
  postTypes: ['book', 'post'], fields: [{ key: 'isbn', label: 'ISBN', type: 'text' }] });
ctx.admin.addDashboardWidget({ id: 'stats', title: 'Stats', render: () => '42 entries' });
ctx.admin.notice({ type: 'info', message: 'Hello is active.' }); // info|success|warning|error
```

**Isolated app screens** (`screen: 'app'`, `entry` = HTML file in your
plugin): the file runs in an iframe with `sandbox="allow-scripts"` and an
opaque origin — it cannot read admin cookies, and its CSP sets
`connect-src 'none'`. To call your own REST routes it posts through the
bridge:

```js
// inside admin/inbox.html
const data = await window.openpress.call('GET', '/entries');
```

The admin page verifies the message came from that iframe and replays it
with the session cookie + CSRF header to `/api/plugins/<id>/rest/entries`.
Use `{ auth: true }` on the route so anonymous callers are rejected.

### Blocks

Needs `blocks`. `render(props)` returns HTML (sanitized by core) or text.
Attributes are typed (`string|number|boolean`); `variations` add inserter
presets; `editor` is an isolated HTML file for custom editing UI
(`window.onOpenPressBlock` receives attributes,
`window.openpress.setAttributes` sends changes back).

```js
ctx.blocks.register({
  name: 'hello-note/callout',          // namespace/name
  title: 'Callout',
  description: 'A highlighted note.',
  attributes: [{ key: 'text', type: 'string', label: 'Text' }],
  variations: [{ name: 'warn', title: 'Warning', attributes: { text: 'Careful!' } }],
  render: (props) => `<aside class="callout">${escapeHtml(props.text || '')}</aside>`,
});
```

Escape user input yourself — sanitization removes scripts/handlers but is
not a substitute for escaping text nodes.

### Shortcodes

Needs `shortcodes`. Enclosing form is supported; `content` is `null` for
`[tag]` / `[tag /]`. Output is HTML-escaped, so shortcodes return text,
not markup (forms are the exception — see below).

```js
ctx.shortcodes.add('hello', (attrs, content) => `Hello ${attrs.name || 'world'}`);
```

### Forms

Needs `rest`. Core builds the form HTML, posts values to your handler.
Place it with the `{{form:<id>}}` placeholder where HTML is rendered, or
POST to `/api/plugins/<id>/forms/<formId>` yourself.

```js
ctx.forms.register({
  id: 'contact', title: 'Contact',
  fields: [{ key: 'email', label: 'Email', type: 'email' },
           { key: 'message', label: 'Message', type: 'textarea' }],
  onSubmit: (values) => ctx.data.insert('entries', { email: values.email, status: 'new' }),
});
```

Validate and length-cap every value in `onSubmit` — it is public input.

### Widgets

Needs `widgets`. Placeable in Appearance → Widgets as `<pluginId>/<id>`;
`render(instance)` returns HTML/text (sanitized).

```js
ctx.widgets.register({ id: 'greeting', name: 'Greeting',
  render: (instance) => `Hello ${instance.name || 'world'}` });
```

### REST routes

Needs `rest`. Routes live under `/api/plugins/<id>/rest/<path>`. The
handler receives `{ query, body }` and returns JSON-serializable data.
`{ auth: true }` requires a signed-in session; without it the route is
public — treat input as hostile and rate-limit expensive work yourself.

```js
ctx.rest.route('GET', '/entries', async () => ({ items: await ctx.data.find('entries') }), { auth: true });
ctx.rest.route('POST', '/entries', async (req) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  return { id: (await ctx.data.insert('entries', { email: String(body.email || '').slice(0, 200), status: 'new' })).id };
});
```

Path segments must be plain (`/entries`, `/entries/recent`); traversal
(`..`, `%2e%2e`, backslashes) is rejected by core before routing.

### GraphQL

Needs `graphql`. Declare types, queries, mutations; resolvers run in your
sandbox. Mutations require a signed-in session.

```js
ctx.graphql.type('type BookCount { total: Int! }');
ctx.graphql.query('bookCount', 'BookCount!', async () => ({ total: (await ctx.content.query({ postType: 'book' })).length }));
ctx.graphql.mutation('addEntry', 'email: String!', 'Boolean!', async (args) => { /* ... */ return true; });
```

### Cron

Needs `cron`. The fired hook is namespaced `<plugin-id>.<hook>`; listen
with `addAction` on the returned name. Max 50 scheduled events per plugin.

```js
const job = await ctx.cron.schedule({ hook: 'recount', intervalSeconds: 86400, args: [] });
ctx.hooks.addAction(job.hook, async () => { /* daily work */ });
await ctx.cron.unschedule('recount');
```

`intervalSeconds: null` schedules a one-off. Args must be scalars
(string/number/boolean, max 4).

### Assets

Needs `assets`. Files are relative to your plugin directory and are only
served (`/api/plugins/files/<id>/<file>`) when enqueued. Options:
`version` (cache-bust), `deps` (handles first), `media` (styles),
`placement: 'head' | 'footer'`, and `data` (JSON exposed to the script as
`window.OpenPressAssetData["<plugin>:<handle>"]`).

```js
ctx.assets.enqueueStyle('hello', 'assets/hello.css', { version: '1.0.0' });
ctx.assets.enqueueScript('hello', 'assets/hello.js', { placement: 'footer', data: { greeting: 'Hi' } });
```

### HTTP and email

```js
// Needs network:request + allowedHosts: ["api.example.com"]
const res = await ctx.http.fetch('https://api.example.com/v1/ping', { method: 'GET' });
// res: { status, body } — body is text; parse JSON yourself. Redirects to
// non-allowlisted/private hosts are refused.

// Needs email:send. Queued through core mail (wp_mail filters apply).
await ctx.email.send({ to: 'ada@example.com', subject: 'Hi', text: 'Hello' });
```

Never put API keys or secrets in plugin code or settings that ship in the
zip — anyone with the zip has them. Ask the admin to enter secrets in your
settings page, and never log them.

### Rewrite rules

Needs `rest`. Patterns are anchored regexes (`^…$`, ≤ 180 chars) run
against public paths; catastrophic-backtracking shapes, lookarounds, and
backreferences are rejected, and plugin rules run behind core rules.

```js
ctx.rewrite.add({ pattern: '^/hello/([a-z]+)$', query: { name: '$1' }, priority: 20 });
```

### Internationalization

Two mechanisms, both optional:

1. **Admin UI strings** — ship `languages/<locale>.json` in your plugin;
   core auto-loads it into the admin catalog (builtin < package files <
   DB strings). Either a flat `{ "key": "translation" }` map or
   `{ "messages": { … } }`. Broken files are ignored, never fatal.
2. **Your own strings** — needs `i18n`:
   `ctx.i18n.load({ locale: 'bn', messages: { 'Read more': 'আরও পড়ুন' } })`
   stores entries under your text domain; `ctx.i18n.t('Read more', 'bn')`
   returns the translation or the original string.

## Testing with the mock context

`@openpress/plugin-sdk/testing` gives an in-memory `ctx` — hooks really
run, everything is recorded, nothing touches network or database.

```js
const { createMockContext } = require('@openpress/plugin-sdk/testing');
const { activate } = require('./index.js');

const mock = createMockContext({ settings: { greeting: 'Hi' } });
await activate(mock.ctx);

await mock.ctx.hooks.doAction('content.published', { title: 'Post' });
console.log(mock.callsTo('logger.log'));        // recorded calls
console.log(await mock.renderShortcode('hello', { name: 'Ada' }));
console.log(await mock.callRest('GET', '/entries'));
await mock.fireCron('recount');
```

Options: `manifest`, `settings`, `storage`, and `http` (canned response or
handler). Registries exposed for assertions: `mock.shortcodes`,
`mock.blocks`, `mock.restRoutes`, `mock.cronJobs`, `mock.emails`,
`mock.adminPages`, `mock.metaBoxes`, `mock.assets`, `mock.lifecycle`,
`mock.collections`, `mock.calls` / `mock.callsTo(method)`.

Note the mock does not enforce permissions — declare them in the manifest
anyway and test the real install once before shipping.

## Packaging, signing, and install review

```bash
npx create-openpress validate ./hello-note          # manifest + structure checks
npx create-openpress pack ./hello-note --out ./hello-note.zip
```

Zip rules enforced at install: single plugin root (a top-level folder is
fine, `plugin.json` is found automatically), no duplicate entries, no path
traversal/symlinks escaping the plugin dir, decompression size caps.
Secrets (`.env`, keys) must never be in the zip — `pack` refuses known
secret filenames.

**Signing (optional, recommended for distribution):** a zip may include
`openpress-signature.json` — an ed25519 signature over the canonical
package hash. Install review shows one of: **trusted** (key in the site's
`trusted_keys`), **signed-untrusted**, **unsigned** (installable after
admin confirmation), or **invalid** (rejected outright). Re-sign after any
file change; the hash covers every file except the signature itself.

**Stage → review → commit:** upload stages the package and returns the
manifest, hash, signature status, and warnings; nothing executes until an
admin commits. The same flow is used for directory installs.

## Updates and the directory registry

- Sites check installed versions against the `packageCatalog` setting and,
  when configured, a **registry feed** (JSON index: kind, id, version,
  `downloadUrl`, `sha256`, signature status, permissions, screenshots,
  requires). Full format: [directory-and-network.md](directory-and-network.md).
- There is **no default official registry yet** — operators point
  `registryUrl` at a feed they trust. To distribute, host your zip over
  HTTPS and get it listed in a feed; the download is SSRF-checked, the
  sha256 must match before staging, and install still passes human review.
  Updates are never silent-installed.
- Bump `version` (semver) for every release, keep `requires.openpress`
  honest, and add a `ctx.migrations.add` step when your stored data shape
  changes. Rollback restores the previous on-disk release.

## Security rules

1. **Least privilege.** Declare only permissions you use; admins read the
   list, and sensitive permissions (`content:read_private`,
   `comments:read_private`, `hooks:mail`, `network:request`) get scrutiny.
2. **No secrets in the zip.** No API keys, tokens, or passwords in code,
   settings defaults, or assets. Collect them via your settings page.
3. **Treat all input as hostile** — REST bodies, form values, shortcode
   attrs, hook payloads from other plugins. Validate types, cap lengths,
   escape output.
4. **Public routes are public.** Anything without `{ auth: true }` is
   reachable by anonymous visitors. Never expose collection data, settings,
   or user data on a public route.
5. **The sandbox is defense in depth, not a guarantee.** Plugins are
   admin-installed trusted code running same-uid with the API; core blocks
   filesystem/network/SQL escapes and enforces permissions parent-side, but
   a malicious plugin is still code the admin chose to run. Write plugins
   worthy of that trust, and review plugins you install.
6. **Never log secrets or PII.** `ctx.logger` forwards to the API log.
7. **Deny-only means deny-only.** Capability/auth filters can refuse, never
   grant; do not build features that assume you can elevate a user.

## Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| Install refused: unknown permission | Typo in `permissions`, or a permission from a newer core — check the table above and `requires.openpress` |
| Install refused: reserved id / invalid main | `id` rules and `main` path rules in the manifest table |
| Plugin loads but a call throws "has not declared" | Missing permission for that `ctx` method/registration (parent-side enforcement) |
| Hook never fires | Wrong hook name (see [hooks.md](hooks.md)), plugin not enabled on that site, or a sensitive hook without its permission |
| Filter has no effect | Forgot to return the value, or the hook is deny-only/narrow-only by design |
| Shortcode shows raw HTML | Shortcode output is escaped — return text, or use a block/form for markup |
| Asset 404 | File not enqueued, or path not relative to the plugin root |
| App screen cannot call the API | By design — use `window.openpress.call` and an `{ auth: true }` REST route |
| Plugin paused / load error in list | `activate()` threw or timed out (30 s); check API logs, fix, re-enable (recovery mode can pause a crashing plugin) |
| Update not offered | Version not bumped, feed/catalog not updated, or sha256 mismatch in the registry entry |

## Complete worked example

A small but real plugin: settings page, shortcode, block, collection +
admin list, REST route, cron, and a veto filter. Permissions:
`settings, admin_menu, shortcodes, blocks, data, rest, cron, content:write`.

`plugin.json`:

```json
{
  "id": "guestbook",
  "name": "Guestbook",
  "version": "1.0.0",
  "description": "Visitors sign the guestbook; entries are moderated in admin.",
  "author": "Your Name",
  "main": "index.js",
  "requires": { "openpress": ">=1.0.0" },
  "permissions": ["settings", "admin_menu", "shortcodes", "blocks", "data", "rest", "cron", "content:write"],
  "removeData": true
}
```

`index.js`:

```js
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function activate(ctx) {
  ctx.data.define({
    name: 'entries',
    fields: {
      name: { type: 'string', required: true, max: 80 },
      message: { type: 'text', required: true, max: 1000 },
      status: { type: 'string', values: ['new', 'approved'], required: true },
    },
  });

  ctx.admin.addMenuPage({
    slug: 'settings', title: 'Guestbook Settings', menuTitle: 'Guestbook',
    fields: [{ key: 'heading', label: 'Heading', type: 'text', default: 'Guestbook' }],
  });
  ctx.admin.addMenuPage({
    slug: 'entries', title: 'Guestbook entries', screen: 'list',
    collection: 'entries',
    columns: [{ key: 'name', label: 'Name' }, { key: 'status', label: 'Status' }],
  });

  ctx.shortcodes.add('guestbook_count', async () => {
    const { count } = await ctx.data.count('entries', { where: { status: 'approved' } });
    return `${count} people have signed the guestbook.`;
  });

  ctx.blocks.register({
    name: 'guestbook/latest', title: 'Latest guestbook entries',
    attributes: [{ key: 'limit', type: 'number', label: 'How many' }],
    render: async (props) => {
      const limit = Math.min(20, Math.max(1, Number(props.limit) || 5));
      const rows = await ctx.data.find('entries', { where: { status: 'approved' }, limit });
      const items = rows.map((row) =>
        `<li><strong>${escapeHtml(row.data.name)}</strong>: ${escapeHtml(row.data.message)}</li>`).join('');
      return `<ul class="guestbook">${items}</ul>`;
    },
  });

  // Public submit endpoint; validate everything.
  ctx.rest.route('POST', '/sign', async (req) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = String(body.name || '').trim().slice(0, 80);
    const message = String(body.message || '').trim().slice(0, 1000);
    if (!name || !message) return { error: 'name and message are required' };
    const row = await ctx.data.insert('entries', { name, message, status: 'new' });
    return { id: row.id, status: 'pending moderation' };
  });

  // Refuse to create content whose title is only shouting.
  ctx.hooks.addFilter('content.before_create', (draft) => {
    if (draft.title && draft.title === draft.title.toUpperCase() && draft.title.length > 10) return false;
    return draft;
  });

  ctx.cron.schedule({ hook: 'digest', intervalSeconds: 86400 }).then((job) => {
    ctx.hooks.addAction(job.hook, async () => {
      const { count } = await ctx.data.count('entries', { where: { status: 'new' } });
      ctx.logger.log(`Guestbook: ${count} entries awaiting moderation`);
    });
  });
}

module.exports = { activate };
```

More examples in the repo: `examples/plugins/seo` (settings, title/head
filters, block with editor file), `examples/plugins/contact-form`
(collection, form, isolated admin app, REST), `examples/plugins/books`
(custom post type, taxonomy, meta box, GraphQL, cron).

## Admin API reference (for tooling)

| Method | Path | Auth |
|--------|------|------|
| GET | `/api/plugins` | Admin |
| GET | `/api/plugins/registry` | Admin — menus, blocks, widget types |
| GET | `/api/plugins/chrome` | Public — enqueued assets, blocks, widget areas |
| GET | `/api/plugins/files/:id/*file` | Public, enqueued files only |
| ALL | `/api/plugins/:id/rest/*path` | Your routes (`{ auth: true }` = session required) |
| POST | `/api/plugins/:id/forms/:formId` | Public form submit |
| GET/PATCH | `/api/plugins/:id/settings/:slug` | Admin |
| POST | `/api/plugins/stage` | Admin — stage zip, returns review payload |
| POST | `/api/plugins/stage/:token/commit` | Admin — install staged package |
| POST | `/api/plugins/directory/stage` | Admin — download + stage from registry |
| PATCH | `/api/plugins/:id/toggle` | Admin — enable/disable |
| POST | `/api/plugins/:id/rollback` | Admin — restore previous release |
| DELETE | `/api/plugins/:id` | Admin |
