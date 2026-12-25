# OpenPress for agents

Machine-oriented summary for AI agents building plugins, themes, or sites
**with** OpenPress. Human guides: [plugins.md](plugins.md),
[themes.md](themes.md), [hooks.md](hooks.md), [api.md](api.md).
Working on the OpenPress codebase itself: see `../AGENTS.md`.

## System in one paragraph

NestJS API (`/api`, port 4000) + Next.js web (public site + `/admin`) +
PostgreSQL. Content is BlockNode JSON. Extensions are native: sandboxed
server plugins (separate process, manifest permissions, parent-enforced
RPC) and three theme engines (`runtime-v1` tokens, `template-v1` HTML,
`react-v1` trusted code behind `OPENPRESS_CODE_THEMES=1`). No PHP;
WordPress plugins/themes do not run here.

## Create a site / scaffold

```bash
npm create openpress@latest my-site     # or: npx create-openpress my-site
node packages/create-openpress/bin/create-openpress.mjs theme <id> <dir> [--parent <id>]
node packages/create-openpress/bin/create-openpress.mjs plugin <id> <dir>
node packages/create-openpress/bin/create-openpress.mjs validate <dir>
node packages/create-openpress/bin/create-openpress.mjs pack <dir> --out <file.zip>
```

Site operations CLI (`openpress` bin, env auth `OPENPRESS_URL` +
`OPENPRESS_API_KEY` or user + app password; secrets never printed):
`plugin list|activate|deactivate|install-zip|delete`,
`theme list|activate`, `user list|create|reset-password`,
`option get|set`, `cron list|run`, `content list|export`,
`search-replace` (dry-run default), `maintenance status|on|off`,
`backup create|list`, `health`, `cache flush`. `--json` for machine output.

## Plugin manifest (essentials)

Zip with `plugin.json` at root (or one top folder). Allowlist-validated;
unknown keys reject. Key fields: `id`, `name`, `version` (semver),
`description`, `author`, `entry`, `permissions` (declare only what you
use — e.g. `content:read`, `content:write`, `hooks:mail`, `assets`),
plus registrations (blocks, shortcodes, REST routes, admin pages,
settings fields, widgets, cron, collections). Full contract:
[plugins.md](plugins.md) + `@openpress/plugin-sdk` types
(`npm install -D @openpress/plugin-sdk`; test harness at
`@openpress/plugin-sdk/testing`). Install is stage → review → commit in
Admin → Plugins; signed packages show `trusted`, invalid signatures
reject. Examples: `examples/plugins/{books,contact-form,seo}`.

## Theme manifest (essentials)

Zip with `theme.json`. Fields: `id`, `name`, `version`, `engine`
(`runtime-v1|template-v1|react-v1`), `tokens`, `design`, `variations`,
`templates`, `templateParts`, `menuLocations`, `widgetAreas`,
`settings` (`{key,type,label,default}`), `patterns`, `styles`,
`parent`, and react-only `entry`/`dependencies`. Full field table,
hierarchy, template language, design system: [themes.md](themes.md).
Types: `@openpress/theme-sdk` (`defineTheme`). Examples:
`examples/themes/harbor{,-child}`.

## Hooks

283 catalogued actions/filters. Canonical list with payloads and required
permissions: [hooks.md](hooks.md) (source:
`apps/api/src/hooks/hook-catalog.ts`). Rules agents must respect:
veto/grant filters are deny-only; some hooks are excluded for plugins;
payloads never contain secrets/guest PII; rendering filters run before
the sanitizer; list/host/mime filters can only narrow hard allowlists.

## APIs

- REST: `/api/*` (JWT session cookie + CSRF header for browsers;
  API keys / app passwords for agents — scoped, `*` needs
  `manage_options`). Endpoint index: [api.md](api.md).
- WordPress-compatible subset: `/wp-json/wp/v2/*` (+ discovery Link
  header, `_embed`).
- GraphQL: `POST /api/graphql` (queries + capability-gated mutations,
  auto CPT fields).
- MCP: `POST /mcp` (JWT) — tools `content.search`, `content.draft`,
  `content.schedule`, `media.search`.
- Feeds/oEmbed/sitemap: `/feed`, `/feed/atom`, archive/comment feeds,
  `/oembed?url=`, `/sitemap.xml` index.
- Design: `GET /api/design` resolved design/variations/fonts/CSS.

## Rules for agents

- Never invent endpoints, hook names, or manifest fields — verify against
  `docs/`, SDK types, or source; unknown manifest keys are rejected.
- Declare minimal plugin permissions; expect review screens to show them.
- Do not ask users for raw passwords/tokens in chat; use app passwords /
  API keys through the site's own settings.
- Content you create via API: `type` is uppercase (`POST`/`PAGE`/CPT),
  bodies are BlockNode JSON; respect draft/private visibility.
- Deliberately unsupported: pingback/trackback, XML-RPC, AMP, Gravatar,
  code editor, drop-ins, PHP/WP compatibility — do not promise them.
