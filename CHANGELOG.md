# Changelog

All notable changes to OpenPress are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Releases between 0.1.0 and 1.1.0 were documented in the generated GitHub
Release notes for each tag.

## [Unreleased]

## [1.1.0] - 2026-12-25

### Added

- Core power systems: custom roles and per-user capabilities, a typed settings registry, a structured content query, Postgres cron, nav menus, widget instances, rewrite rules, and server-side block validation
- Core depth: meta and tax query groups, term and comment meta, transients, comment and widget HTML allow-list, post edit locks, and a multisite foundation (sites table, site options, per-site content)
- Network admin and per-site roles, a block canvas in the editor, and drag-and-drop menus
- Parity depth: richer blocks, plugin dependency order, safe theme files, gettext messages, comment threads, attachment terms, and cron catch-up
- Block list view, undo, and copy/paste; `.po` compile to JSON and `.mo`; PDF page thumbnails
- Gutenberg-style editor shell: toolbar, inserter, list view, block toolbar, and a registered core block set
- Editor icons copied from the WordPress Gutenberg icon library (GPL-2.0-or-later; see `NOTICE` and `LICENSES/GPL-2.0.txt`)
- Permissioned plugin and theme platform: isolated admin screens and block editors, theme settings, child themes, and plugin GraphQL
- Block style panel, Details block, live customizer preview, widget drag-and-drop, Tools → Hooks, and create-openpress theme pack/validate
- Revision compare and restore in the post and page editor
- Community open-source files: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, GitHub issue/PR templates
- Production Compose now runs migrations before starting and keeps uploads, plugins, themes, Postgres, and Redis in named volumes shared by the API and worker; the GHCR Compose file printed by `create-openpress compose` has the same shape
- Release assets include `SHA256SUMS`; container images are cosign-signed with SBOM/provenance attestations
- Dependabot version-update PRs (npm, GitHub Actions, Docker, Compose) and a scheduled production-dependency audit workflow

### Changed

- Replaced Prisma with the `pg` driver and SQL migrations
- Version sync is enforced: `VERSION.md`, every workspace `package.json`, and the API fallback version must match, or CI and the Release workflow fail. All packages are 1.1.0 for this release
- The Release workflow verifies the exact commit (lint, typecheck, build, tests, e2e) before tagging or publishing, only publishes from `main`, and grants least-privilege permissions per job. A missing `NPM_TOKEN` now fails the npm job instead of silently skipping the SDK publish
- Docker images are multi-stage, ship production dependencies only, run as the `node` user, and the web image takes `NEXT_PUBLIC_API_URL` as a build arg (the published GHCR web image remains localhost-baked; rebuild for a public domain)
- Production Compose requires `WEB_ORIGIN`/`API_PUBLIC_URL`, passes through WebAuthn/OAuth/SMTP/S3/AI settings, binds ports to loopback by default, and restarts services unless stopped
- Removed the unused `@blocknote/*` dependencies; capped `pnpm.overrides` below the next major version
- `create-openpress pack` never packs secret files and refuses to overwrite its output without `--force`; project scaffolding copies an allowlist of the source tree (tracked/not-ignored files only in a git checkout)

### Fixed

- `.env.local` / `.env.production` and key files are now gitignored and dockerignored, so they cannot be committed or baked into images
- Development Postgres (Compose and embedded) binds to `127.0.0.1` only
- Published SDK tarballs include their `LICENSE` file
- Documentation corrections: licensing (MIT + GPL-2.0-or-later icons), multisite status, Docker/release instructions, stale version examples, and a complete API endpoint index in `docs/api.md`

### Security

- GitHub Actions are pinned by commit SHA
- CLI package validation rejects Windows path escapes and symlinked entry files; plugin/theme scaffolding refuses to write through symlinks

## [0.1.0] - 2026-07-10

### Added

- Initial public release of OpenPress
- NestJS REST API with Prisma + PostgreSQL
- Next.js public site and `/admin` panel
- Posts, pages, media, comments, categories, tags
- JWT auth with Admin / Editor / Author roles
- Theme system (`runtime-v1`, `react-v1`) and plugin hooks
- Default theme, docs, Docker Compose, and embedded Postgres helper
