# API Reference

Base URL: `http://localhost:4000/api`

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
