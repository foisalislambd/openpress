# Hooks

Plugins register with `ctx.hooks.addAction` and `ctx.hooks.addFilter`. Core fires the hooks below. A plugin may also call `ctx.hooks.doAction` and `ctx.hooks.applyFilters` for its own names. Filters run in priority order and may be async. A hook that runs longer than 30 seconds stops that plugin process.

`user_has_cap` can turn an allowed check into a denial. A filter cannot grant a capability the user does not have.

**Tools → Hooks** in `/admin` lists these core actions and filters, which active plugins registered a listener, and whether each plugin sandbox is running.

## Actions

| Hook | When | Payload |
|------|------|---------|
| `plugins_loaded` | Enabled plugins have finished `activate()` | none |
| `init` | After `plugins_loaded` on startup | none |
| `plugin.activated` | One plugin finished activate, install, and migrations | `{ id, version }` |
| `plugin.deactivated` | An administrator disabled the plugin, before its listeners are removed | `{ id }` |
| `plugin.uninstalled` | The plugin folder is being deleted | `{ id }` |
| `content.created` | A post or page was created | Content |
| `content.updated` | A post or page was updated | Content |
| `content.published` | Status became `PUBLISHED` | Content |
| `content.deleted` | A post or page was deleted | Content |
| `save_post` | After create or update | Content |
| `delete_post` | After delete | Content |
| `comment.created` | A comment was stored | Comment |
| `comment.status_changed` | A plugin or moderator changed comment status | `{ id, contentId, status, previousStatus, body }` |
| `comment.moderated` | A moderator changed comment status (spam-learning feedback) | `{ id, contentId, status, previousStatus, body }` |
| `comment.updated` | A moderator edited a comment | Comment |
| `comment.deleted` | A comment was permanently deleted | `{ id }` |
| `content.trashed` | A post or page was moved to trash | `{ id, type, status, title, slug }` |
| `media.uploaded` | A media file was uploaded | Media |
| `media.updated` | Media alt/caption/focal point was updated | Media |
| `media.deleted` | A media file was deleted | `{ id, filename }` |
| `term.created` | A category or tag was created | `{ taxonomy, term }` |
| `term.updated` | A category or tag was updated | `{ taxonomy, term }` |
| `term.deleted` | A category or tag was deleted | `{ taxonomy, id }` |
| `user.registered` | A new account was created (alias of `user_register`) | `{ id, email, role }` |
| `user.updated` | An administrator updated a user | `{ id, changed }` |
| `user.deleted` | A user was removed from the site or deleted | `{ id, ... }` |
| `menu.saved` | A menu or menu item was created, renamed, reordered, or changed | `{ menus: [ids] }` |
| `menu.deleted` | A menu or menu item was deleted | `{ id }` or `{ itemId }` |
| `settings.updated` | Site settings were saved | Settings |
| `user_register` | A new account was created | `{ id, email, role }` |
| `wp_login` | Password (and MFA, when required) succeeded | `{ id, email, role }` |
| `wp_login_failed` | The password was wrong, or `authenticate` refused the attempt | `{ email }` |
| `wp_logout` | A session was revoked | `{ userId }` |
| `template_redirect` | A public post or page is about to be rendered | `{ id, slug, type, postType }` |
| `transition_post_status` | Content status changed (create, update, trash, scheduled publish) | Requires `content:read` |
| `content.status_transition` | Alias of transition_post_status | Requires `content:read` |
| `content.untrashed` | Content restored from trash | Requires `content:read` |
| `content.autosave_created` | An autosave was stored | Requires `content:read` |
| `content.revision_restored` | A revision was restored | Requires `content:read` |
| `content.revision_deleted` | An old revision was purged (newest 20 kept) | Requires `content:read` |
| `content.meta_added` | Content meta key added (key only, never the value) | Requires `content:read` |
| `content.meta_updated` | Content meta key updated (key only) | Requires `content:read` |
| `content.meta_deleted` | Content meta key deleted (key only) | Requires `content:read` |
| `content.stuck` | Content became sticky | Requires `content:read` |
| `content.unstuck` | Content stopped being sticky | Requires `content:read` |
| `content.loop_start` | Public content list is about to be returned | Requires `content:read` |
| `content.loop_end` | Public content list was built | Requires `content:read` |
| `comment.duplicate_blocked` | A duplicate comment was rejected | Requires `comments` |
| `comment.flood_blocked` | A comment was rejected by the flood guard | Requires `comments` |
| `comment.meta_added` | Comment meta key added (key only) | Requires `comments` |
| `comment.meta_updated` | Comment meta key updated (key only) | Requires `comments` |
| `comment.meta_deleted` | Comment meta key deleted (key only) | Requires `comments` |
| Cron hook | `ctx.cron.schedule({ hook })` | The action name is `<plugin-id>.<hook>` |

## Filters

| Hook | Value | When |
|------|-------|------|
| `content.blocks` | Block array | Before a post or page is saved |
| `content.query` | Query object | Before core builds a content list. Core rebuilds SQL from the returned fields |
| `content.public` | Public content | Before a public response |
| `the_title` | Title string | After `content.public` |
| `the_excerpt` | Excerpt string | After `content.public` |
| `the_content` | Block array | After shortcodes |
| `pre_get_posts` | `{ type, search, category, tag, page, perPage }` | Public lists |
| `document_title` | Document title | After the SEO title is built |
| `template_include` | Template name array | Public content. Names must match `^[a-z0-9-]{1,80}$` |
| `wp_head` | Array of `<meta>` and `<link>` tags | Public chrome. Other tags are dropped |
| `wp_footer` | Array of plain-text lines | Public chrome |
| `authenticate` | `{ email, ok }` | Before the password check. `ok: false` rejects the login. The filter does not receive the password and cannot skip it |
| `user_has_cap` | `{ userId, capability, allowed }` | During a capability check. `allowed: false` denies. `true` does not grant |
| `wp_mail` | `{ to, subject, text }` | Before mail is queued or a plugin sends mail |
| `comment_text` | Comment body | Before a comment is stored |
| `comment.spam_check` | `null` | Pre-insert spam check. Return `spam`, `hold`, `approve`, or `null`. Context has body/name/website, never guest email or IP. Requires the `comments` permission |
| `rest_post_dispatch` | `{ items, total }` | WordPress-compatible post list |
| `graphql_response` | GraphQL result | After `POST /api/graphql` |
| `assistant.complete` | Assistant input | Before the assistant returns |
| `media.filename` | Stored filename string | Before a media upload is saved. The result must keep the same extension and use safe filename characters, or the original name is kept. Requires the `media` permission |
| `term.name` | Term name string | Before a category or tag is created. Requires the `content:write` permission |

| `content.before_create` | Create payload before insert; return false to veto (password never included) | Requires `content:write` |
| `content.before_update` | Update payload before write; return false to veto (password never included) | Requires `content:write` |
| `content.empty_check` | Whether content counts as empty; true rejects the save | Requires `content:write` |
| `post_type_link` | Permalink for any content type (relative path only) | Requires `content:write` |
| `post_link` | Permalink for a post (relative path only) | Requires `content:write` |
| `page_link` | Permalink for a page (relative path only) | Requires `content:write` |
| `default_content` | Default blocks when creating with no blocks | Requires `content:write` |
| `default_title` | Default title when creating with no title | Requires `content:write` |
| `default_excerpt` | Default excerpt when creating with no excerpt | Requires `content:write` |
| `excerpt.generated` | Auto-generated excerpt from body text when none is set | Requires `content:write` |
| `protected_title_format` | Title format for password-protected content (%s = title) | Requires `content:write` |
| `private_title_format` | Title format for private content (%s = title) | Requires `content:write` |
| `is_sticky` | Sticky flag in the public view | Requires `content:read` |
| `the_author` | Author byline name in the public view | Requires `content:write` |
| `search.query` | Search text before a content list query | Requires `content:write` |
| `content.found_count` | Total count of a public content list | Requires `content:write` |
| `content.results` | Items of a public content list | Requires `content:write` |
| `comment.before_create` | Before a comment is stored; return false to veto (no guest email/IP) | Requires `comments` |
| `comment.redirect` | Redirect path returned after commenting (relative path only) | Requires `comments` |
| `comments_open` | Whether comments are open; deny-only, cannot open closed comments | Requires `comments` |
| `comments_count` | Comment count | Requires `comments` |
| `comment.notification_recipients` | Reply-notification recipients; may only narrow the list | Requires `hooks:mail` |
| `comment.notification_text` | Reply-notification email text | Requires `hooks:mail` |
| `comment.moderation_recipients` | Held-comment moderation recipients; may only narrow the list | Requires `hooks:mail` |
| `comment.moderation_text` | Held-comment moderation email text | Requires `hooks:mail` |
| `comment_author` | Comment author display name in the public view | Requires `comments` |
| `comment_author_url` | Comment author URL in the public view (http/https only) | Requires `comments` |
| `comment.allow_empty` | Allow an empty comment body | Requires `comments` |
| `comments.query` | Comment list query (status/search/page/order) | Requires `comments` |

## Lifecycle

These are not global hooks. They run inside the plugin that registered them:

| Registration | When |
|--------------|------|
| `ctx.lifecycle.onInstall` | The first successful activate for this id |
| `ctx.lifecycle.onDeactivate` | The plugin is disabled |
| `ctx.lifecycle.onUninstall` | The plugin is deleted |
| `ctx.migrations.add(version, fn)` | That version has not been recorded yet |

## User, auth, and avatar hooks

| Hook | Kind | Value / payload | Notes |
|------|------|-----------------|-------|
| `avatar.url` | filter | `{ url, userId, size }` | http(s)/relative only. Requires `users:read` |
| `avatar.defaults` | filter | `{ styles[] }` | Default avatar styles. Requires `settings` |
| `user.role_changed` | action | `{ userId, oldRole, newRole, siteId }` | Requires `users:read` |
| `user.password_reset` | action | `{ userId }` | Reset completed. Requires `users:read` |
| `user.password_reset_requested` | action | `{ email }` | Fires always, enumeration-safe. Requires `users:read` |
| `allow_password_reset` | filter | `{ allow, userId }` | Deny-only: `false` blocks, `true` cannot grant. Requires `users:read` |
| `registration.errors` | filter | `{ errors[], dto }` | dto has no password. Plugins can add errors, not remove core ones |
| `user.before_register` | filter | dto (no password) | Return `false` to veto registration |
| `user.profile_errors` | filter | `{ errors[], userId, input }` | Plugins can add errors, not remove core ones |
| `user.email_change_notice` | filter | `{ to, subject, text, userId }` | Old-address notice; recipient pinned, token never included. Requires `hooks:mail` |
| `user.welcome_email` | filter | `{ to, subject, text, userId }` | Recipient pinned; secret link arrives as `{{link}}` placeholder. Requires `hooks:mail` |
| `login_redirect` | filter | `{ url, user }` | Relative/same-origin only; result is `redirectUrl` in the login response |
| `logout_redirect` | filter | `{ url, userId }` | Relative/same-origin only |
| `login_message` | filter | `{ message }` | Public, via `GET /auth/login-message` |
| `map_meta_cap` | filter | `{ caps[], cap, userId, objectId }` | Deny-only superset. Plugins may not listen |
| `role_has_cap` | filter | `{ grants, role, cap, userId }` | Deny-only removal. Plugins may not listen |
| `editable_roles` | filter | `{ roles[] }` | Subset/reorder of stored roles only |
| `user.meta_added` / `user.meta_updated` / `user.meta_deleted` | action | `{ userId, key }` | Key only, never the value |
| `the_author` | filter | `{ name, user }` | Author display name |
| `author_description` | filter | `{ bio, user }` | Author archive bio |
| `author_link` | filter | `{ url, user }` | Author archive URL |
| `user.activated` | action | `{ userId, siteId }` | Signup activation |
| `user.added_to_site` | action | `{ userId, siteId, role }` | Membership added |
| `user.invited` | action | `{ email, siteId, role }` | Invite mail sent |

## Media hooks

All require the `media` permission except `content.img_tag` (`content:write`).

| Hook | Kind | Value / payload | Notes |
|------|------|-----------------|-------|
| `media.before_upload` | filter | `{ filename, mimeType, size }` | Return `false`/`{ ok: false, reason }` to veto |
| `upload_mimes` | filter | MIME array | Intersected with the hard allowlist: narrow only, never widen |
| `upload_size_limit` | filter | bytes | Capped at the network/site ceiling: lower only |
| `media.metadata_generated` | action | `{ media, derivatives[] }` | After derivative generation |
| `media.image_sizes` | filter | size array | Validated names/dimensions, capped count |
| `media.image_size_names` | filter | names object | Display names for sizes |
| `media.url` | filter | URL string | http(s)/relative only |
| `media.image_src` | filter | URL string | Per size, on presented media |
| `media.srcset` | filter | srcset string | Re-parsed to valid `url Nw` entries |
| `content.img_tag` | filter | HTML string | Sanitized after the filter |
| `media.insert_html` | filter | HTML string | Sanitized after the filter |
| `media.fields_save` | filter | fields object | alt/caption/focal point allowlist only |
| `media.exif_read` | filter | EXIF object | GPS stripped after the filter; only `gpsPresent` survives |
| `media.big_image_threshold` | filter | pixels | Clamped; `0`/`false` disables the scaled derivative |
| `media.before_transform` | filter | `{ media, op }` | Return `false` to veto transform/crop |
| `media.transformed` | action | `{ media, op }` | Transform/crop completed |

## Term, menu, and widget hooks

| Hook | Kind | Value / payload | Notes |
|------|------|-----------------|-------|
| `term.before_create` | filter | name string | Return `false` to veto. Requires `content:write` |
| `term_link` / `category_link` / `tag_link` | filter | URL string | Specific filter runs after `term_link` |
| `archive_title` / `archive_description` | filter | string | Term archive title/description |
| `term_description` | filter | string | Public term description |
| `term.meta_added` / `term.meta_updated` / `term.meta_deleted` | action | `{ termId, key }` | Key only, never the value. Requires `content:read` |
| `content.terms` | filter | term array | Subset/reorder only, by id |
| `terms.list` | filter | term array | Subset/reorder only, by id |
| `menu.items` | filter | item array | Public menus; subset/reorder only. Admin list is never filtered |
| `menu.item_title` | filter | title string | Public rendering |
| `menu.item_link_attrs` | filter | attrs object | Allowlisted attribute names, escaped values |
| `menu.item_saved` | action | `{ menuId, itemId }` | Add/update/reorder. Requires `content:read` |
| `widget_area.registered` | action | `{ id, name }` | First use of a non-builtin area. Requires `content:read` |
| `widget.params` | filter | params object | before/after widget/title only, sanitized |
| `widget_title` | filter | title string | Public rendering |
| `widget.content` | filter | HTML or block array | Sanitized/re-validated after the filter |
| `widget_areas` | filter | areas object | Subset/reorder only. Admin list is never filtered |

## Render, template, design, and rewrite hooks

Rendering filters (`render_block`, `pre_render_block`, `shortcode.render`,
`embed.html`) run before the HTML sanitizer: changed output is sanitized,
unchanged core HTML passes verbatim. List/host filters are subset/narrow
only. `template.hierarchy` is a single hook with a `type` argument.

| Hook | Kind | Notes | Permission |
|------|------|-------|------------|
| `render_block` | filter | Rendered block HTML (changed output sanitized after) | Requires `content:write` |
| `render_block_data` | filter | Block data before rendering (same type, re-validated) | Requires `content:write` |
| `pre_render_block` | filter | Return HTML to short-circuit a block (always sanitized) | Requires `content:write` |
| `allowed_block_types` | filter | Editor block types (subset only) | Requires `content:write` |
| `block_type.args` | filter | Plugin block type args in editor data (name pinned) | Requires `content:write` |
| `block_categories` | filter | Editor block categories | Requires `content:write` |
| `body_class` | filter | Public body classes (validated tokens) | Requires `assets` |
| `post_class` | filter | Public post classes (validated tokens) | Requires `content:write` |
| `language_attributes` | filter | Public html lang/dir attributes | Requires `assets` |
| `wp_body_open` | filter | Plain-text lines after body open | Requires `assets` |
| `assets.enqueue` | action | Public assets are about to be read; enqueue here | Requires `assets` |
| `assets.enqueue_admin` | action | Admin assets are about to be read | Requires `assets` |
| `assets.enqueue_editor` | action | Editor assets are about to be read | Requires `assets` |
| `shortcode.render` | filter | Shortcode HTML (changed output sanitized after) | Requires `content:write` |
| `embed.html` | filter | Embed HTML (changed output sanitized after) | Requires `content:write` |
| `oembed.data` | filter | oEmbed provider response data (core fields pinned) | Requires `content:write` |
| `oembed.providers` | filter | oEmbed providers (subset only, never widened) | Requires `content:write` |
| `block.binding_value` | filter | Bound post-context value for dynamic blocks | Requires `content:write` |
| `design.theme_data` | filter | Theme design data (re-sanitized after) | Requires `themes` |
| `design.user_data` | filter | User global styles (re-sanitized after) | Requires `themes` |
| `theme.setup` | action | Active theme design resolved for rendering | Requires `themes` |
| `customizer.saved` | action | Customizer/settings saved (changed keys only) | Requires `settings` |
| `customizer.register` | action | Customizer screen data loaded | Requires `settings` |
| `theme.header` | action | Header template part resolved | Requires `themes` |
| `theme.footer` | action | Footer template part resolved | Requires `themes` |
| `theme.sidebar` | action | Sidebar template part resolved | Requires `themes` |
| `theme.template_part` | action | A template part was resolved | Requires `themes` |
| `template.not_found` | action | Requested template missing, fallback used | Requires `themes` |
| `template.404` | filter | 404 template name (validated) | Requires `themes` |
| `template.hierarchy` | filter | Template candidate chain for a type (validated names) | Requires `themes` |
| `theme.switched` | action | Site active theme changed | Requires `themes` |
| `themes.allowed` | filter | Themes allowed for a site (subset only) | Requires `themes` |
| `theme.preview_started` | action | Inactive-theme preview request verified | Requires `themes` |
| `post_type.registered` | action | A post type was registered | Requires `content:read` |
| `post_type.deleted` | action | A post type was deleted | Requires `content:read` |
| `taxonomy.registered` | action | A taxonomy was registered | Requires `content:read` |
| `taxonomy.deleted` | action | A taxonomy was deleted | Requires `content:read` |
| `content.terms_set` | action | Terms attached to content were replaced | Requires `content:read` |
| `request.query_vars` | filter | Rewrite query vars (whitelist-intersected) | Requires `content:write` |
| `query_vars` | filter | Allowed rewrite query var names | Requires `content:write` |
| `rewrite_rules` | filter | Rewrite rules (every rule re-validated) | Requires `content:write` |
| `rewrite.rules_generated` | action | Rewrite rules changed | Requires `content:read` |
| `redirect.canonical` | filter | Canonical redirect target; false cancels | Requires `content:write` |
| `redirect.allowed_hosts` | filter | Redirect hosts (narrow only, never widened) | Requires `settings` |
| `redirect` | filter | Redirect target; false cancels | Requires `content:write` |
| `request.resolved` | action | Public path resolution decided | Requires `content:read` |
| `request.parse` | filter | Request path/query before rewrite matching | Requires `content:write` |
| `request.not_found` | action | Public archive path not found | Requires `content:read` |
| `response.status` | filter | Response status (core-allowed codes only) | Requires `content:write` |
| `response.headers` | filter | Response headers (allowlisted names only) | Requires `assets` |
| `date_link` | filter | Date archive URL (relative only) | Requires `content:write` |

## Settings, mail, cron, REST, feeds, site, privacy, i18n, and ops hooks

| `settings.before_update` | filter | Setting value before save; false vetoes (secret values redacted, replacement ignored) | Requires `settings` |
| `settings.value` | filter | Setting value on read (non-secret keys only) | Requires `settings` |
| `settings.default` | filter | Default setting value when unset (non-secret keys only) | Requires `settings` |
| `siteinfo` | filter | Site title/tagline/language in public settings | Requires `settings` |
| `siteinfo_url` | filter | Site/home URL in public settings | Requires `settings` |
| `home_url` | filter | Home URL (validated http/https or relative) | Requires `settings` |
| `site_url` | filter | Site URL (validated http/https or relative) | Requires `settings` |
| `admin_url` | filter | Admin URL (validated http/https or relative) | Requires `settings` |
| `mail.failed` | action | Mail transport failed (no body) | Requires `hooks:mail` |
| `mail.sent` | action | Mail sent | Requires `hooks:mail` |
| `mail.from` | filter | Mail From address (single address validated) | Requires `hooks:mail` |
| `mail.from_name` | filter | Mail From name | Requires `hooks:mail` |
| `mail.content_type` | filter | Mail content type (text or html only) | Requires `hooks:mail` |
| `mail.transport` | filter | Mail transport config (secrets redacted, credentials pinned) | Requires `hooks:mail` |
| `cron.before_schedule` | filter | Cron event before scheduling; false vetoes | Requires `cron` |
| `cron.scheduled` | action | Cron event scheduled | Requires `cron` |
| `cron.before_unschedule` | filter | Cron event before unscheduling; false vetoes | Requires `cron` |
| `cron.unscheduled` | action | Cron event unscheduled | Requires `cron` |
| `cron.tick` | filter | Due cron count this tick (clamped to actual due) | Requires `cron` |
| `maintenance.active` | filter | Maintenance mode; can turn on, cannot turn off admin-enabled | Requires `settings` |
| `shutdown` | action | Server shutting down | No permission |
| `wp_loaded` | action | Server loaded and listening | No permission |
| `admin_init` | action | Capability-protected admin API request | No permission |
| `rest.routes_register` | action | REST routes registering at startup | Requires `rest` |
| `rest.before_dispatch` | filter | REST request before dispatch; false/error blocks, cannot grant auth | Requires `rest` |
| `rest.auth_errors` | filter | REST auth error. Deny-only; plugins may not listen | Plugins may not listen |
| `rest.prepare_comment` | filter | REST comment response (allowlist re-picked) | Requires `comments` |
| `rest.prepare_user` | filter | REST user response (public fields only) | Requires `users:read` |
| `rest.prepare_media` | filter | REST media response (allowlist re-picked) | Requires `media` |
| `rest.prepare_taxonomy` | filter | REST taxonomy response (allowlist re-picked) | Requires `content:write` |
| `rest.comment_inserted` | action | Comment created via REST | Requires `comments` |
| `feed.rendered` | action | Feed rendered | Requires `content:read` |
| `feed.head` | filter | Feed head lines (allowlisted elements, escaped) | Requires `content:write` |
| `feed.content_type` | filter | Feed content type (XML types only) | Requires `content:write` |
| `sitemap.init` | action | Sitemap index requested | Requires `content:read` |
| `sitemap.query` | filter | Sitemap query (narrow only, visibility core-built) | Requires `content:write` |
| `robots_txt` | filter | robots.txt text (private blog always disallows all) | Requires `settings` |
| `theme.preview_stopped` | action | Inactive-theme preview stopped | Requires `themes` |
| `extension.updated` | action | Plugin/theme installed, updated, or rolled back | Requires `extensions` |
| `updates.auto_complete` | action | Auto-update evaluation completed (notify-only) | Requires `extensions` |
| `updates.before_auto` | filter | Auto-update candidate; false vetoes | Requires `extensions` |
| `updates.plugins` | filter | Plugin updates list (subset only) | Requires `extensions` |
| `updates.themes` | filter | Theme updates list (subset only) | Requires `extensions` |
| `updates.core` | filter | Core update notice (null-out/downgrade only) | Requires `extensions` |
| `import.started` | action | Import started | Requires `import` |
| `import.finished` | action | Import finished (counts only) | Requires `import` |
| `export.generated` | action | Export generated (counts only) | Requires `export` |
| `site.created` | action | Site created | Requires `sites` |
| `site.deleted` | action | Site deleted | Requires `sites` |
| `site.archived` | action | Site archived/unarchived | Requires `sites` |
| `site.spam_flagged` | action | Site spam flag changed | Requires `sites` |
| `site.signup_finished` | action | Site signup completed | Requires `sites` |
| `site.initialized` | filter | Site initialized check. Deny-only, cannot fake installed | Requires `sites` |
| `privacy.export_created` | action | Privacy export completed | Requires `privacy` |
| `privacy.erased` | action | Privacy erase completed | Requires `privacy` |
| `privacy.request_confirmed` | action | Privacy request confirmed | Requires `privacy` |
| `locale` | filter | Resolved locale (validated tag) | Requires `i18n` |
| `locale.determine` | filter | Locale determination (validated tag) | Requires `i18n` |
| `locale.switched` | action | Locale changed | Requires `i18n` |
| `i18n.textdomain_loaded` | action | Translation domain loaded | Requires `i18n` |
| `i18n.string` | filter | Translated string | Requires `i18n` |
| `i18n.plural` | filter | Translated plural string | Requires `i18n` |
| `media.trashed` | action | Media moved to trash | Requires `media` |
| `media.restored` | action | Media restored from trash | Requires `media` |
| `media.original_restored` | action | Original media file restored | Requires `media` |
| `customizer.changeset_applied` | action | Customizer changeset applied | Requires `settings` |
| `privacy.exporters` | filter | Privacy data exporter registry | Requires `privacy` |
| `privacy.erasers` | filter | Privacy data eraser registry | Requires `privacy` |
