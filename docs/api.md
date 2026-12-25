# API Reference

Base URL: `http://localhost:4000/api`

This reference lists every HTTP route the API exposes. Core flows are
documented with bodies below; the full endpoint index at the end covers the
remaining admin/platform routes, whose request/response shapes follow the
admin UI and the DTOs in `apps/api/src`. Unless a route is marked Public,
it requires a session cookie, JWT bearer token, application password, or
scoped `opk_` API key, plus the matching capability for the current site.
Browser mutations also need the CSRF header the admin sends.

## Authentication

JWT Bearer tokens. Obtain via login or refresh.

```http
POST /api/auth/login
Content-Type: application/json

{ "email": "admin@openpress.local", "password": "admin12345" }
```

Response:

```json
{
  "accessToken": "...",
  "refreshToken": "...",
  "user": { "id": "...", "email": "...", "role": "ADMIN" }
}
```

Use header: `Authorization: Bearer <accessToken>`

Access token expires in **15 minutes**. Refresh:

```http
POST /api/auth/refresh
{ "refreshToken": "..." }
```

### Auth endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/auth/register` | Public* | Create account |
| POST | `/auth/login` | Public | Login |
| POST | `/auth/refresh` | Public | New tokens |
| GET | `/auth/me` | JWT | Current user |
| GET | `/auth/application-passwords` | JWT | List application passwords |
| POST | `/auth/application-passwords` | JWT | Create one. The plaintext password is returned once |
| DELETE | `/auth/application-passwords/:id` | JWT | Revoke |

Application passwords also authenticate any JWT route with `Authorization: Basic base64(email:password)`.

\*Registration disabled after first user unless `allowRegistration` is true in settings.

## Public (no auth)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/settings` | Site settings (public keys only) |
| GET | `/content/public` | Published posts/pages (`?type=POST&page=1`) |
| GET | `/content/public/slug/:slug` | Single item by slug |
| GET | `/content/public/id/:id` | Single item by id |
| GET | `/comments/content/:contentId` | Approved comments |
| POST | `/comments` | Submit comment (guest or user) |
| GET | `/taxonomy/categories` | All categories |
| GET | `/taxonomy/tags` | All tags |
| GET | `/themes/installed` | Uploaded theme list |
| GET | `/themes/installed/:id` | Theme manifest |
| GET | `/themes/installed/:id/style.css` | Theme CSS |
| GET | `/themes/installed/:id/bundle.js` | Theme JS bundle (`react-v1`) |

## Content (JWT)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/content` | List (`?type=POST&status=DRAFT&search=`) |
| GET | `/content/:id` | Single |
| GET | `/content/:id/revisions` | Revision history (newest first, up to 20) |
| POST | `/content/:id/revisions/:revisionId/restore` | Restore that revision's title and blocks. The current title and blocks are saved as a new revision first. Excerpt, SEO, and taxonomy stay as they are. |
| POST | `/content` | Create |
| PATCH | `/content/:id` | Update |
| DELETE | `/content/:id` | Delete |
| PUT | `/content/:id/autosave` | Autosave title, blocks, and excerpt. Does not create a revision |
| GET | `/content/:id/autosave` | Latest autosave for the current user |
| PUT | `/content/:id/meta` | Upsert a custom field `{ "key", "value" }` |
| DELETE | `/content/:id/meta/:key` | Remove a custom field |
| POST | `/content/public/slug/:slug/unlock` | `{ "password" }` → short-lived unlock token |

Visibility is `PUBLIC`, `PRIVATE`, or `PASSWORD`. Private posts are omitted from public routes. Password posts are listed with empty `blocks` and `passwordRequired: true` until the `x-openpress-unlock` header carries a valid token.

`sticky`, `commentStatus` (`open` or `closed`), and `scheduledAt` are accepted on create and update. A scheduler publishes due `SCHEDULED` rows. Contributors can save drafts but cannot publish.

## Feeds

| Method | Path | Description |
|--------|------|-------------|
| GET | `/feed` | RSS 2.0 of the latest public posts |
| GET | `/sitemap.xml` | Sitemap of public posts and pages |
| GET | `/tools/export/wxr` | WXR export (Editor+) |
| POST | `/tools/import/wxr` | Multipart `file`. Returns `{ jobId, total }`. Keeps private and scheduled posts |
| GET | `/tools/imports/:id` | Import progress |

The public site rewrites `/feed` and `/sitemap.xml` to these routes.

### Create/update body (example)

```json
{
  "title": "My Post",
  "slug": "my-post",
  "type": "POST",
  "status": "PUBLISHED",
  "excerpt": "Short summary",
  "blocks": [],
  "seo": { "title": "SEO title", "description": "Meta description" },
  "coverImage": "/uploads/...",
  "categoryIds": ["..."],
  "tagIds": ["..."]
}
```

## Media (JWT)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/media` | List |
| POST | `/media/upload` | Multipart `file`, optional `alt` |
| PATCH | `/media/:id` | Update `alt` and `caption` |
| POST | `/media/:id/crop` | `{ x, y, width, height }` crop a raster image and regenerate sizes |
| DELETE | `/media/:id` | Delete file + record |

Allowed MIME types: JPEG, PNG, GIF, WebP, SVG, AVIF, MP4, WebM, MPEG, PDF.

## Taxonomy (JWT for write)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/taxonomy/categories` | List |
| POST | `/taxonomy/categories` | Create |
| PATCH | `/taxonomy/categories/:id` | Update |
| DELETE | `/taxonomy/categories/:id` | Delete |
| GET | `/taxonomy/tags` | List |
| POST | `/taxonomy/tags` | Create |
| DELETE | `/taxonomy/tags/:id` | Delete |

## Comments (JWT for moderation)

| Method | Path | Role | Description |
|--------|------|------|-------------|
| GET | `/comments` | Editor+ | List (`?status=PENDING`) |
| PATCH | `/comments/:id/status` | Editor+ | `{ "status": "APPROVED" }` |
| DELETE | `/comments/:id` | Editor+ | Delete |

## Users (Admin)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/users` | List |
| POST | `/users` | Create |
| PATCH | `/users/:id` | Update role/password |
| DELETE | `/users/:id` | Delete |

## Settings (Admin for write)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/settings` | All public settings |
| PUT | `/settings` | Update allowed keys only |

Allowed keys include `siteTitle`, `siteDescription`, `activeTheme`, `homepageType`, `homepageId`, `postsPerPage`, `allowRegistration`, `menus`, `menuLocations`, `widgets`, discussion and media size keys. Internal keys such as `enabledPlugins` and `plugin:<id>` are not writable here.

## Themes (Admin for upload/delete)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/themes/upload` | Multipart zip |
| DELETE | `/themes/installed/:id` | Remove uploaded theme |

## Plugins (Admin)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/plugins` | Installed plugins, permissions, core requirement, load error |
| GET | `/plugins/registry` | Admin menus, editor blocks, widget types |
| GET | `/plugins/hooks` | Core hooks, plugin listeners, and sandbox health |
| GET | `/plugins/chrome` | Public assets, blocks, rendered sidebar and footer |
| GET | `/plugins/files/:id/*file` | Enqueued CSS or JS inside that plugin |
| ALL | `/plugins/:id/rest/*path` | Routes the plugin registered |
| GET | `/plugins/:id/settings/:slug` | Admin page fields and saved values |
| PATCH | `/plugins/:id/settings/:slug` | Save declared fields only |
| POST | `/plugins/stage` | Multipart zip. Returns a review token, permissions, and signature status. Does not activate |
| POST | `/plugins/stage/:token/commit` | Install a reviewed package |
| POST | `/plugins/:id/rollback` | Restore the previous release |
| GET | `/plugins/updates` | Compare installed versions with the `packageCatalog` setting |
| POST | `/plugins/upload` | Same as stage (review still required) |
| GET | `/health` | Database check |
| GET | `/redirects/lookup?path=` | Public redirect target |
| GET | `/audit` | Recent login and admin audit rows |
| PATCH | `/plugins/:id/toggle` | Enable/disable |
| DELETE | `/plugins/:id` | Remove |

## Rate limits

- Global: **120 requests/minute** per IP
- Login/register: **10/minute**
- Guest comments: **15/minute**

## Errors

Standard NestJS format:

```json
{
  "statusCode": 400,
  "message": "Human-readable message",
  "error": "Bad Request"
}
```

Validation errors may return `message` as an array of strings.

## Static files

Uploaded media: `http://localhost:4000/uploads/<filename>`

Next.js rewrites `/uploads/*` to the API in development.


## Full endpoint index

Paths are relative to `/api` unless shown otherwise.

### Auth and account security

| Method | Path | Description |
|--------|------|-------------|
| GET | `/auth/csrf` | CSRF token for browser sessions |
| POST | `/auth/logout` | Revoke the current session |
| POST | `/auth/mfa` | Complete login with a TOTP code |
| GET | `/auth/oauth/providers` | Which OAuth providers are configured (Public) |
| GET | `/auth/oauth/:provider/start` | Begin Google/GitHub sign-in (Public) |
| GET | `/auth/oauth/:provider/callback` | OAuth callback (Public) |
| POST | `/auth/oauth/exchange` | Exchange the one-time OAuth code for a session |
| POST | `/auth/totp/setup` | Start authenticator-app 2FA setup |
| POST | `/auth/totp/confirm` | Confirm 2FA with a code |
| DELETE | `/auth/totp` | Disable 2FA |
| GET | `/auth/sessions` | List own sessions |
| DELETE | `/auth/sessions/:id` | Revoke a session |
| POST | `/auth/passkeys/register/options` | Passkey registration options |
| POST | `/auth/passkeys/register/verify` | Verify passkey registration |
| POST | `/auth/passkeys/login/options` | Passkey login options (Public) |
| POST | `/auth/passkeys/login/verify` | Verify passkey login (Public) |
| GET | `/auth/api-keys` | List scoped `opk_` API keys |
| POST | `/auth/api-keys` | Create an API key (plaintext shown once) |
| DELETE | `/auth/api-keys/:id` | Revoke an API key |
| PATCH | `/auth/profile` | Update own profile |

### Roles, users, sites, network

| Method | Path | Description |
|--------|------|-------------|
| GET | `/roles/catalog` | Capability catalog |
| GET/POST | `/roles` | List / create custom roles |
| PATCH/DELETE | `/roles/:slug` | Update / delete a custom role |
| GET/PUT/DELETE | `/users/:id/meta[/:key]` | User meta |
| PUT | `/users/:id/access` | Per-site role / network-admin access |
| GET/POST | `/sites` | List / create sites (network admin) |
| GET/PUT | `/sites/current/options` | Current site options |
| PATCH/DELETE | `/sites/:id` | Update / delete a site |
| GET/PUT | `/network/settings` | Network settings |
| GET | `/network/users` | Network user overview |
| PUT | `/network/users/:id` | Update a network user |

### Content extras

| Method | Path | Description |
|--------|------|-------------|
| POST | `/content/blocks/render` | Render a block document to HTML |
| GET | `/content/table` | Structured content query for admin lists |
| POST | `/content/empty-trash` | Permanently delete trashed content |
| GET/PUT/DELETE | `/content/:id/meta[/:key]` | Content meta |
| POST/DELETE | `/content/:id/lock` | Post edit lock acquire/release |
| POST | `/content/:id/translations` | Create a translation of a post |
| GET | `/permalinks/resolve` | Resolve a pretty permalink |
| GET | `/permalinks/templates` | Permalink structure templates |
| GET/POST/DELETE | `/blocks/reusable[/:id]` | Reusable blocks |
| GET/POST/DELETE | `/comments/:id/meta[/:key]` | Comment meta |

### Media, taxonomy, menus, widgets, modeling

| Method | Path | Description |
|--------|------|-------------|
| POST | `/media/bulk-delete` | Delete several media items |
| GET/PUT | `/media/:id/terms` | Attachment terms |
| GET | `/media/:id` | Single media item |
| POST | `/media/:id/transform` | Rotate/flip/resize |
| POST | `/media/:id/regenerate` | Regenerate derivative sizes |
| PATCH | `/taxonomy/tags/:id` | Rename a tag |
| GET/POST/DELETE | `/taxonomy/categories/:id/meta[/:key]` | Category meta |
| GET/POST | `/menus` | List / create menus |
| PUT | `/menus/locations` | Assign menus to locations |
| PATCH | `/menus/items/:itemId` | Update a menu item |
| DELETE | `/menus/items/:itemId` | Remove a menu item |
| PUT | `/menus/:id/order` | Reorder menu items |
| POST | `/menus/:id/items` | Add a menu item |
| PATCH/DELETE | `/menus/:id` | Update / delete a menu |
| GET | `/widgets/public` | Rendered public widgets (Public) |
| GET/POST | `/widgets` | List / create widget instances |
| PATCH/DELETE | `/widgets/:id` | Update / delete a widget |
| GET/POST | `/modeling/post-types` | Custom post types |
| DELETE | `/modeling/post-types/:slug` | Delete a post type |
| GET/POST | `/modeling/taxonomies` | Custom taxonomies |
| DELETE | `/modeling/taxonomies/:slug` | Delete a taxonomy |
| GET/POST | `/modeling/taxonomies/:slug/terms` | Terms of a custom taxonomy |
| DELETE | `/modeling/terms/:id` | Delete a term |
| GET/POST | `/modeling/field-groups` | Field groups |
| POST | `/modeling/field-groups/:id/fields` | Add a field |
| DELETE | `/modeling/field-groups/:id` | Delete a field group |
| DELETE | `/modeling/fields/:id` | Delete a field |
| GET/POST | `/modeling/patterns` | Block patterns |
| PATCH/DELETE | `/modeling/patterns/:id` | Update / delete a pattern |

### Settings, themes, plugins

| Method | Path | Description |
|--------|------|-------------|
| GET | `/settings/registry` | Typed settings registry |
| PUT | `/settings/option` | Update one registered option |
| GET/PUT | `/settings/theme-files` | Theme file editor (`style.css`/`theme.json`) |
| GET | `/themes/installed/:id/template` | Theme template for rendering |
| POST | `/plugins/:id/forms/:formId` | Submit a plugin-registered form |
| GET | `/plugins/block-editor` | Plugin block-editor registry |
| GET | `/plugins/:id/app/:slug` | Isolated plugin admin app bundle |
| GET/POST | `/plugins/:id/collections/:name`, `/plugins/:id/content` | Plugin data collections/content (permissioned) |
| GET | `/plugins/:id/dashboard/:widgetId` | Plugin dashboard widget |

### Platform, tools, cron, webhooks, rewrite, i18n

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Liveness + database check (Public) |
| POST | `/demo/reset` | Demo reset, only with `DEMO_MODE=true` (Admin) |
| GET | `/redirects/lookup?path=` | Public redirect target (Public) |
| POST | `/redirects` | Create a redirect (Admin) |
| GET | `/audit` | Login/admin audit rows (Admin) |
| GET | `/tools/export/personal-data` | Personal-data export |
| POST | `/tools/import/emdash/preview` | Preview an EmDash JSON import |
| POST | `/tools/import/emdash` | Run an EmDash JSON import |
| GET/POST | `/cron` | List / create scheduled events |
| POST | `/cron/run` | Run due events now |
| DELETE | `/cron/:id` | Delete a scheduled event |
| GET/POST | `/webhooks` | List / create signed webhooks |
| DELETE | `/webhooks/:id` | Delete a webhook |
| GET | `/rewrite/match` | Match a path against rewrite rules |
| GET/POST | `/rewrite/rules` | List / create rewrite rules |
| GET | `/rewrite/conflicts` | Rewrite rule conflicts |
| DELETE | `/rewrite/rules/:id` | Delete a rewrite rule |
| GET | `/i18n/gettext` | Resolve a gettext message |
| GET/PUT/DELETE | `/i18n/messages`, `/i18n` | String catalog entries |
| POST | `/i18n/compile` | Compile `.po` to JSON/`.mo` |
| GET | `/i18n/public` | Public translations |

### GraphQL, MCP, assistant

| Method | Path | Description |
|--------|------|-------------|
| POST | `/graphql` | GraphQL queries/mutations. Core schema covers posts, comments, and counts; plugins with the `graphql` permission can add types, queries, and mutations |
| POST | `/mcp` | MCP tools (`content.search`, `content.draft`, `content.schedule`, `media.search`); JWT required |
| POST | `/assistant/complete` | AI assistant completion; the default provider is a disclosed stub unless `AI_PROVIDER=openai` is configured |

### WordPress REST compatibility (`/wp-json/wp/v2`, read-only)

Also reachable as `/api/wp/v2/...`. Public reads of published content.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/wp-json/wp/v2` | REST index |
| GET | `/wp-json/wp/v2/posts` | Posts (supports `_embed`) |
| GET | `/wp-json/wp/v2/posts/:id` | Single post |
| GET | `/wp-json/wp/v2/pages` | Pages (supports `_embed`) |
| GET | `/wp-json/wp/v2/pages/:id` | Single page |
| GET | `/wp-json/wp/v2/media` | Media |
| GET | `/wp-json/wp/v2/categories` | Categories |
| GET | `/wp-json/wp/v2/tags` | Tags |
| GET | `/wp-json/wp/v2/comments` | Approved comments |
| GET | `/wp-json/wp/v2/users` | Users |
