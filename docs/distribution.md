# Distribution

How to share, ship, and distribute OpenPress as an open-source project — source code, releases, self-hosted sites, themes, and plugins.

OpenPress is released under the [MIT License](../LICENSE), with one exception: `apps/web/src/components/gutenberg/wp-icons.tsx` contains icons copied from WordPress Gutenberg (Copyright the WordPress contributors) under GPL-2.0-or-later. See [NOTICE](../NOTICE) and [LICENSES/GPL-2.0.txt](../LICENSES/GPL-2.0.txt). Everything else — including the published SDK packages — is MIT: you may use, copy, modify, merge, publish, distribute, sublicense, and sell copies with minimal restrictions.

---

## What you can distribute

| Artifact | How | License |
|----------|-----|---------|
| **Source code** | GitHub repo, fork, tarball | MIT, except the GPL-2.0-or-later icons file — keep copyright notices, NOTICE, and LICENSES/GPL-2.0.txt |
| **Self-hosted instance** | Deploy on your server for yourself or clients | MIT (+ GPL icons in the web build) — no royalties |
| **Themes** | Zip upload or share zip publicly | Your choice (MIT recommended) |
| **Plugins** | Zip upload or share zip publicly | Your choice (MIT recommended) |
| **Services** | Hosting, setup, support, custom development | Commercial — allowed |

OpenPress publishes container images and the `@openpress/plugin-sdk` and `@openpress/theme-sdk` packages from [`VERSION.md`](../VERSION.md). `create-openpress` is kept in the GitHub repository and is not published to a registry. The site itself is still self-hosted. See [Releasing](releasing.md).

---

## Source distribution (GitHub)

### For maintainers — publishing releases

Bump `VERSION.md` with `pnpm release:bump patch|minor|major` and merge to `main`. The Release workflow tags `vX.Y.Z`, opens a GitHub Release whose notes are the generated changelog, and pushes images and npm packages. Details and the secret checklist are in [releasing.md](releasing.md).

Before merging a version bump:

- [ ] `pnpm test` and `pnpm build` succeed
- [ ] Database migrations are committed (`apps/api/db/migrations/`)
- [ ] `.env.example` files are up to date
- [ ] Docs reflect any breaking changes
- [ ] No secrets in the repo (`.env`, JWT keys, DB passwords)

### For users — installing from a release

```bash
# From the GitHub release tarball (verify it against the release SHA256SUMS)
tar -xzf openpress-<version>.tar.gz && cd openpress-<version>
pnpm install
# Then follow docs/installation.md
```

Or clone the default branch for latest development:

```bash
git clone https://github.com/foisalislambd/openpress.git
cd openpress
pnpm install
```

---

## MIT license — what you must include

When you redistribute OpenPress (source or binary), you **must**:

1. Include the [MIT license text](../LICENSE) (or a copy of it)
2. Keep the copyright notice: `Copyright (c) OpenPress contributors`
3. If your copy includes `apps/web/src/components/gutenberg/wp-icons.tsx` (the web app and its Docker image do), also keep [NOTICE](../NOTICE) and [LICENSES/GPL-2.0.txt](../LICENSES/GPL-2.0.txt): that file is GPL-2.0-or-later, Copyright the WordPress contributors

You **do not** need to:

- Open-source your own modifications (though contributions back are welcome)
- Pay royalties for commercial use
- Ask permission to fork, rebrand, or resell hosting/services

If you ship a **white-label** or **forked** product, update the copyright line in your fork's `LICENSE` to reflect your changes while preserving the original MIT notice for upstream code.

---

## Self-hosting distribution

The most common way to "distribute" OpenPress is running it on a server.

### Single site (personal or client)

1. Follow [installation.md](installation.md) and [deployment.md](deployment.md)
2. Build once per deploy:

   ```bash
   pnpm install
   pnpm db:migrate
   pnpm build
   ```

3. Run API + Web with a process manager (PM2, systemd, Docker)

### Agency / multi-client model

| Model | Description |
|-------|-------------|
| **One repo per client** | Fork or copy repo; customize theme/plugins per client |
| **One server, many sites** | Multisite foundation ships (sites, per-site roles, network admin); not yet a mature WordPress-style network |
| **Managed hosting** | You operate servers; clients get admin access only |

**Backup before handoff:**

- PostgreSQL database dump
- `UPLOAD_DIR` (media files)
- `apps/api/themes-store/` (uploaded themes)
- `apps/api/plugins/` (uploaded plugins)

Do **not** hand over seed credentials (`admin@openpress.local`). Have the client set their own admin password.

---

## Theme distribution

Themes are distributed as **zip packages**, not via npm (for uploaded themes).

### Built-in default theme

Ships in git at `packages/themes/default/`. Anyone who clones the repo gets it.

### Custom themes (your work)

1. Build a zip per [themes.md](themes.md) (`runtime-v1` or `react-v1`)
2. Distribute via:
   - Direct download (your website, GitHub repo, Gumroad, etc.)
   - Client upload in **Admin → Themes**
   - Private git repo of theme source (you build zip for releases)

### Recommended `theme.json` fields for distribution

```json
{
  "id": "my-theme",
  "name": "My Theme",
  "version": "1.0.0",
  "description": "Short description for the theme directory",
  "author": "Your Name or Company",
  "engine": "react-v1"
}
```

Use **semver** for versions. Bump `version` when you ship updates so admins know when to re-upload.

### Licensing themes

- **MIT** — easiest for open-source theme marketplaces
- **Proprietary** — allowed; you sell the zip, client installs via admin upload
- State the license in your README or a `LICENSE` file inside the zip

---

## Plugin distribution

Same model as themes: **zip packages** installed via **Admin → Plugins**.

1. Build per [plugins.md](plugins.md)
2. Share the zip publicly or sell it
3. Users upload in admin — plugins are **not** auto-installed from npm

### Security note for distributors

Plugins run server-side with database access. Only distribute plugins from sources you trust. If you run a plugin directory, consider:

- Reviewing code before listing
- Signing or checksums (SHA-256) in release notes
- Clear author and version in `plugin.json`

---

## Distribution channels (ideas)

| Channel | Best for |
|---------|----------|
| **GitHub** | Core source, issues, PRs, releases |
| **GitHub Releases** | Versioned source tarball + Compose files + SHA256SUMS |
| **Your own docs site** | Installation guides for clients |
| **Theme/plugin repo** | Separate repos per extension |
| **GHCR** | Official `openpress-api` / `openpress-web` images per release; see [deployment.md](deployment.md) (web image is localhost-baked, rebuild for a domain) |
| **Package registries** | `@openpress/plugin-sdk` and `@openpress/theme-sdk` only. `create-openpress` and the API/web apps stay in git |

Official Docker images for API + Web are published to GHCR on every release (signed with cosign, with SBOM/provenance attestations). The web image has `NEXT_PUBLIC_API_URL=http://localhost:4000` baked in, so rebuild it with your public API origin for a real domain — see [deployment.md](deployment.md).

---

## What not to distribute

| Item | Why |
|------|-----|
| `.env` files | Contain secrets (JWT, database passwords) |
| `uploads/` | User media — privacy |
| Database dumps with real user data | GDPR / privacy |
| `apps/api/plugins/` / `themes-store/` from production | May contain third-party or proprietary zips without rights |
| Default seed password in production | Security risk |

Ship `.env.example` instead of `.env`. Document required variables in [installation.md](installation.md).

---

## Forking and rebranding

Allowed under MIT (the GPL icons file keeps its GPL-2.0-or-later terms). Common steps:

1. Fork the GitHub repository
2. Update `README.md`, package names, and branding in `apps/web` if desired
3. Keep MIT license + original copyright notice, plus NOTICE and LICENSES/GPL-2.0.txt if you ship the icons file
4. Deploy independently — no upstream dependency required

If you maintain a long-lived fork, document divergences so users know which docs apply.

---

## Contributing distributions back

If you build something useful for the community:

| Contribution | Where |
|--------------|-------|
| Core bug fixes / features | Pull request to main OpenPress repo |
| Default theme improvements | `packages/themes/default/` |
| Sample plugin | PR or separate repo linked in docs |
| Sample theme | PR or separate repo linked in docs |
| Docs | `docs/` — see [development.md](development.md) |

---

## Quick reference

```
OpenPress core     →  git clone / GitHub Release tarball  →  MIT (+ GPL-2.0-or-later icons)
Self-hosted site   →  your server + Postgres           →  MIT (no fee)
Theme zip          →  Admin upload or public download  →  your license
Plugin zip         →  Admin upload or public download  →  your license
Paid services      →  hosting, themes, support         →  always allowed
```

For install and production deploy steps, see [installation.md](installation.md) and [deployment.md](deployment.md).
