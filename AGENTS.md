# AGENTS.md — working on OpenPress

For AI agents (and humans) changing this repository. For building
plugins/themes/sites *with* OpenPress, read `docs/for-agents.md` instead.

## What this is

OpenPress: a WordPress-style CMS in its own architecture — NestJS API +
Next.js web + PostgreSQL, TypeScript pnpm monorepo. No PHP; WordPress
plugins/themes are deliberately not supported. Feature matrix and
non-goals: `docs/wordpress-parity.md`. Docs index: `docs/README.md`.

## Map

| Path | What |
|------|------|
| `apps/api/src/` | NestJS API. Modules: auth, content, comments, media, taxonomy, modeling (CPT/taxonomies/fields), menus, widgets, settings, sites (multisite), extensions (plugins/themes/site-editor/directory), hooks, blocks, dynamic-blocks, feeds, rest (wp-json), graphql, mcp, cron, jobs (mail), ops (backup/maintenance/health/updates), themes (design/fonts), i18n, p10 (privacy/recovery/email/cache), security, db |
| `apps/api/db/migrations/` | Numbered SQL migrations, applied in order, checksummed. Never edit an applied migration; add the next number |
| `apps/web/src/` | Next.js: `(site)/` public, `admin/` panel, `components/` (incl. gutenberg editor), `lib/` |
| `packages/shared/` | Shared types, block registry/styles, design system, sanitizer |
| `packages/plugin-sdk/`, `packages/theme-sdk/` | Public SDK types (`@openpress/plugin-sdk`, `@openpress/theme-sdk`) |
| `packages/create-openpress/` | `create-openpress` CLI: scaffold, theme/plugin pack+validate, site operations |
| `packages/themes/default/` | Built-in default theme |
| `examples/` | Example plugins (`books`, `contact-form`, `seo`) and themes (`harbor`, `harbor-child`) |
| `e2e/` | Playwright tests |
| `docs/` | User/developer documentation (English only) |

## Commands

```bash
pnpm install --frozen-lockfile
pnpm dev              # api + web (turbo)
pnpm typecheck        # all packages + default theme + e2e specs
pnpm lint             # web + api + shared + cli check + a11y check (0 errors required)
pnpm build            # api + web + plugin-sdk + theme-sdk
pnpm test             # API tests + release/CLI tests
pnpm test:e2e         # Playwright (needs DB + built apps; see ci.yml)
pnpm db:local         # embedded Postgres for local dev
pnpm db:migrate && pnpm db:seed
pnpm release:bump minor|patch   # version sync everywhere; never hand-edit versions
```

Node ≥20 (CI uses 22), pnpm 10.34.1. Sequence builds on small machines;
do not run parallel builds.

## Gates before calling work done

1. `pnpm typecheck`, `pnpm lint` (0 errors), `pnpm build`, `pnpm test`
   all green — report real counts, never estimates as results.
2. New behavior gets regression tests (`apps/api/test/*.spec.ts`,
   web helpers in `apps/web/test/`).
3. Schema change = new numbered migration + code that tolerates
   pre-migration state where the pattern exists.
4. CI jobs `check`, `cli`, `version`, `e2e` must pass on the PR.
   The `cli` job scaffolds a generated project and runs its tests/build —
   tests must not read monorepo-only paths unconditionally.
5. Docs updated in the same change when behavior/API changes.

## Conventions

- English code, comments, and docs. No new dependencies without owner
  approval.
- Manifests (plugin/theme) are allowlist-validated; unknown keys reject.
  Keep SDK types, API validation, and docs in sync in one change.
- Hooks: every catalog entry in `apps/api/src/hooks/hook-catalog.ts`
  needs a real emit site, a sensitive-permission entry, a `docs/hooks.md`
  row, and plugin-sdk types. Veto/grant filters are deny-only or in
  `EXCLUDED_PLUGIN_HOOKS`. Never put secrets, password hashes, tokens, or
  guest email/IP in hook payloads.
- Security invariants — do not break: parent-side plugin RPC permission
  enforcement; plugin sandbox is same-uid (not a hard boundary — never
  claim otherwise); template HTML allowlist-sanitized + values escaped;
  rendering filters run before the sanitizer; secret-looking settings
  never exported/filtered to plugins; stage→review→commit for package
  installs (no silent install); SSRF protections via
  `security/outbound-url.ts` for every outbound fetch.
- Content visibility: drafts/private/password bodies must never leak via
  public lists, feeds, sitemap, search, oEmbed, GraphQL, or hooks.
- Version lives in `VERSION.md` + all `package.json` via
  `pnpm release:bump`; CI fails on drift.
- Deliberately not supported (do not re-add): pingback/trackback,
  XML-RPC, AMP, Gravatar, in-admin code editor, drop-in files, PHP,
  WordPress plugin/theme compatibility.

## Workflow

- Work on a branch, open a PR, never push `main` directly.
- Merge authority is the owner's, per repo — do not merge without their
  explicit word for that PR.
- Report blockers and failures plainly with evidence; label estimates.
