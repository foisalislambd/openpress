# WordPress feature parity

OpenPress aims for WordPress **core feature parity in capability**, built in
its own architecture: NestJS + Next.js + PostgreSQL, its own sandboxed
plugin system and its own theme engines. There is no PHP anywhere, and
WordPress plugins and themes are **not** supported — packages are written
against the OpenPress SDKs (`@openpress/plugin-sdk`, `@openpress/theme-sdk`).

This page is the honest matrix as of 1.2.0. "Have" means the capability
ships and is reachable from the admin or the API; it does not mean the UI
is a pixel copy of wp-admin.

## Content and editor

| Capability | Status |
| --- | --- |
| Posts, pages, custom post types, taxonomies, field groups | Have |
| Block editor (~40 core blocks, inserter, list view, transforms, locking, template lock) | Have |
| Dynamic blocks (query loop, navigation, site/post info, latest posts/comments, archives, calendar, search, login/out, social links, post content/title/date/author/terms/featured image, comments) | Have |
| Patterns, synced patterns with overrides, pattern categories | Have |
| Block styles, variations, style depth (typography, border, shadow, duotone) | Have |
| Revisions with diff/restore, autosave, scheduling, sticky, pending review | Have |
| Post formats (aside, gallery, link, image, quote, status, video, audio, chat) | Have |
| Page hierarchy, menu order, per-page template | Have |
| Quick/bulk edit incl. change author, screen options, sortable columns | Have |
| Command palette, code/JSON view, keyboard shortcuts, help tabs | Have |
| Media library: sizes/srcset, WebP/AVIF, crop/rotate/flip, focal point, restore original, trash, attachment pages, EXIF (admin) | Have |
| Search over title, excerpt and body text | Have |
| Author, date, category, tag, search and CPT archives | Have |
| RSS + Atom, per-archive and comment feeds, full-text/excerpt setting | Have |
| Sitemap index (posts/pages/categories/tags/authors), robots controls | Have |
| oEmbed provider and consumer (allowlisted, SSRF-safe discovery) | Have |
| Permalinks, rewrite rules, slug redirects, category/tag base | Have |

## Site editor and design

| Capability | Status |
| --- | --- |
| Site editor: template and template-part editing with DB overrides | Have |
| Global styles (palette, typography, spacing presets, per-block defaults, element styles) | Have |
| Style variations | Have |
| Font library (upload + Google-fonts-style catalog entries, self-hosted files) | Have |
| Customizer with live preview across theme engines, identity (logo, site icon, header/background image), changesets with scheduled publish | Have |
| Menus with locations and drag nesting, widgets and widget areas | Have |
| Child themes, template hierarchy, inactive-theme preview | Have |

## People, comments, settings

| Capability | Status |
| --- | --- |
| Roles and a WordPress-mapped capability catalog (~60), custom roles, per-user grants | Have |
| Registration with optional email verification, admin invites, password reset | Have |
| Profiles: display name, nickname, website, bio, avatar upload, email change with confirmation | Have |
| 2FA (TOTP), passkeys, OAuth, application passwords, scoped API keys, sessions list/revoke, enforced-2FA policy | Have |
| Threaded comments, moderation queue, bulk actions, blacklist/disallowed words, spam-check plugin hook, discussion settings depth, reply notifications, admin edit/reply, comment pagination | Have |
| Settings depth: general, writing (default category/format), reading (homepage/posts page, feed count/full text), discussion, media sizes, permalinks, privacy | Have |
| Privacy tools: personal-data export/erase requests with confirmation, plugin exporter/eraser registries, retention settings, cookie consent | Have |
| Admin dark mode and color schemes, per-user preferences, admin language (i18n) and RTL | Have |

## Platform and operations

| Capability | Status |
| --- | --- |
| Sandboxed plugins: manifest permissions enforced parent-side, stage → review → commit install, signing, rollback, bulk actions, must-use tier | Have |
| Hooks (283 actions/filters; full WordPress hook list audited — meaningful set implemented, WP-internal surfaces documented as not applicable), shortcodes (incl. enclosing), block registration with variations, REST routes, GraphQL queries + mutations, cron, transients, collections, metaboxes with typed fields, asset enqueue with dependencies | Have |
| Directory: registry feed, browse/search/install plugins and themes in admin, update checks and auto-update settings | Have |
| CLI site operations (`openpress` commands for plugin/theme/user/cron/option/content/backup) and `create-openpress` scaffolding | Have |
| Multisite: sites, domain mapping, per-site roles/options, network admin, per-site plugin activation matrix, network settings, site signup/clone | Have |
| Backup and restore (own format, scheduled, retention, pre-restore snapshot), maintenance mode, recovery mode for fatal extensions | Have |
| Real update checks (core release feed, plugin/theme catalog), Site Health server checks + debug info | Have |
| Import/export: WXR (private/password/scheduled preserved), own full-site export, EmDash JSON | Have |
| Install wizard with requirements check, DB migrations with checksums | Have |
| Performance: public cache headers + ETag, speculation-rules prefetch, lazyload/srcset/picture, PWA manifest + service worker | Have |
| Email settings UI, test send, mail log, templates | Have |
| Audit log, webhooks with durable retry queue, MCP tools | Have |

## Deliberately not supported

These are decisions, not gaps. They will not be built; the capability they
served is covered another way or is not wanted.

| Not supported | Why |
| --- | --- |
| PHP, WordPress plugins, WordPress themes | Different architecture by design; packages use the OpenPress SDKs and run sandboxed with declared permissions. |
| Pingbacks / trackbacks | A spam and abuse vector that modern sites overwhelmingly disable; mentions are covered by comments and webhooks. |
| XML-RPC | A legacy, brute-force-prone protocol; external clients use the REST API with application passwords or scoped API keys. |
| AMP | Google removed its ranking benefit; speed comes from fast HTML, image derivatives, caching and prefetch instead. |
| Gravatar | Sends visitor email hashes to a third party; OpenPress has its own avatar upload with initials fallback. |
| In-admin plugin/theme code editor | Editing executable code from the admin is a security liability; packages are built and signed outside, then installed through review. |
| Drop-in files (`db.php`, `object-cache.php`, …) | No PHP runtime to drop into; equivalents are first-class services (PostgreSQL, Redis queue/cache) configured by environment. |

## Beyond WordPress core

Two-factor authentication and passkeys, OAuth sign-in, scoped API keys,
GraphQL, MCP tools, signed and permission-reviewed packages with rollback,
a durable webhook retry queue, an audit log, content translations, SEO and
redirect management, and custom post types/field groups are all in core —
in WordPress most of these need plugins.
