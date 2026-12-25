# Releasing OpenPress

`VERSION.md` at the repository root is the only version that gets published. Git tags, GitHub Releases, container tags, and the npm packages below all follow that file. Pushing a higher version to `main` is the release. The GitHub Release notes are the auto-generated changelog since the previous tag. This file does not store notes.

## Version file

```text
<!-- The only version line is the current OpenPress release. Bump with pnpm release:bump. -->
1.2.0
```

Rules the workflow enforces:

- The file contains one strict semver line and nothing else, aside from an optional one-line comment. `MAJOR.MINOR.PATCH`, optional prerelease (`1.0.0-beta.1`). No leading `v`, no leading zeros, no `+build` metadata, no history, and no release-notes section.

`0.3.0` was the first version cut from this file. Earlier package versions (`0.1.0`, `0.2.0`) were not tagged from it.

## Cut a release

1. On a branch from `main`, run one of:

   ```bash
   pnpm release:bump patch
   pnpm release:bump minor
   pnpm release:bump major
   ```

   A stable `0.3.0` becomes `0.3.1`, `0.4.0`, or `1.0.0`. A prerelease promotes the way `npm version` does: `1.0.0-beta.1` patch becomes `1.0.0`, and `1.0.0-beta.1` major becomes `1.0.0`.

2. The bump also sets the version in every workspace `package.json` (root,
   `apps/api`, `apps/web`, `packages/shared`, `packages/themes/default`,
   `packages/plugin-sdk`, `packages/theme-sdk`, and
   `packages/create-openpress`) and the fallback core version in
   `apps/api/src/extensions/plugin-manifest.ts`. Commit all of it:
   `node scripts/version.mjs check` (run by the Version file check, CI, and
   the Release workflow) fails when any of them drift from `VERSION.md`.

   The API reads `VERSION.md` at startup when that file is present.

3. Open a pull request. The **Version file** check fails when `VERSION.md` is not valid semver or when any package version drifts from it. It warns, and still passes, when the version number did not change.

4. Merge to `main`. The **Release** workflow runs: a `verify` job (lint, typecheck, build, unit/release tests, e2e against Postgres) must pass on that exact commit before anything is tagged or published. A manual dispatch from a branch other than `main` publishes nothing.

You can also edit the version line by hand, including a prerelease such as `0.4.0-beta.1`, as long as the line stays valid — then run `node scripts/version.mjs sync` and commit the package version changes with it.

## What the workflow publishes

The workflow compares `VERSION.md` with the highest existing `v*` tag. Comparison is semver, so `1.0.0-beta.2` is lower than `1.0.0` and `1.0.0-beta.10` is higher than `1.0.0-beta.2`. Tags that are not strict semver are ignored.

| `VERSION.md` vs newest tag | Result |
|---|---|
| Higher | Tag `vX.Y.Z`, GitHub Release, images, npm |
| Same | Skip, job succeeds. The log says the version already matches. |
| Lower | Skip, job succeeds. A lower version is not republished. |

A prerelease GitHub Release is marked as a prerelease. The body is GitHub's generated changelog since the previous lower tag (`gh release create --generate-notes`).

Release assets:

- `openpress-X.Y.Z.tar.gz` (source archive of that commit)
- `docker-compose.prod.yml` (build from source)
- `docker-compose.ghcr.yml` (pull the published images)
- `SHA256SUMS` (checksums for the three files above)

The workflow uses a concurrency group named `openpress-release` and does not cancel the run already in progress. Creating the tag, the Release, and an npm version that already exists is skipped instead of failing, so a re-run that has not finished those steps can continue.

If a run fails **after** the tag exists, a later push of the same version skips. Re-run it from the Actions tab with **Release → Run workflow → retry**. Retry reuses the tag, refreshes the notes, and publishes anything that is not already there. Do not retry a version that is lower than a newer tag.

## Container images

Pushed to GHCR with `GITHUB_TOKEN` (`packages: write`) for `linux/amd64` and `linux/arm64`:

- `ghcr.io/foisalislambd/openpress-api`
- `ghcr.io/foisalislambd/openpress-web`

Stable `1.4.2` is tagged `1.4.2`, `1.4`, `1`, and `latest`. A prerelease is tagged only with its full version (`1.4.2-beta.1`), so it does not move `latest` or the floating major/minor tags.

Images carry OCI labels for the version, git revision, source repository, and license (`MIT` for the API, `MIT AND GPL-2.0-or-later` for the web image, which contains the Gutenberg icons). They are built with SBOM and provenance attestations and signed keylessly with cosign (`cosign verify ghcr.io/foisalislambd/openpress-api:X.Y.Z --certificate-identity-regexp 'https://github.com/foisalislambd/openpress/.*' --certificate-oidc-issuer https://token.actions.githubusercontent.com`). The web image is built with `NEXT_PUBLIC_API_URL=http://localhost:4000` baked in; rebuild it with a public API origin for a real domain (see [deployment.md](deployment.md)).

```bash
docker pull ghcr.io/foisalislambd/openpress-api:1.2.0
docker pull ghcr.io/foisalislambd/openpress-web:1.2.0
```

Or, from a GitHub checkout, print a Compose file pinned to a version. This does not pull images and does not use npm:

```bash
node packages/create-openpress/bin/create-openpress.mjs compose 1.2.0 > docker-compose.ghcr.yml
```

`npx create-openpress@latest compose 1.2.0` prints the same file from npm.

The first push creates the GHCR packages. GitHub often leaves a new package private even when the repository is public. Open each package's settings, link it to `foisalislambd/openpress`, and set the visibility to public if `docker pull` should work without a login.

## npm packages

| Package | What it is |
|---|---|
| `create-openpress` | Project scaffolder: `npm create openpress@latest my-site`. Published by the Release workflow. |
| `@openpress/plugin-sdk` | Types for `plugin.json` and `activate(ctx)`. Published by the Release workflow. |
| `@openpress/theme-sdk` | Types for `theme.json`. Published by the Release workflow. |

The committed package versions must already match `VERSION.md` (the workflow checks and fails on drift instead of rewriting them in the runner). Stable versions use the `latest` dist-tag. Prereleases use `next`. Each published tarball includes its `LICENSE` file. `create-openpress` packs the project template via its `prepack` script, so the published tarball scaffolds standalone.

```bash
npm create openpress@latest my-site
npm install -D @openpress/plugin-sdk @openpress/theme-sdk
```

### Trusted publishing (no npm token)

The npm job publishes with **npm trusted publishing** (OIDC): GitHub Actions proves this repository + `release.yml` workflow identity to npm and receives a short-lived publish credential. There is no `NPM_TOKEN` secret — a leftover token in the environment would make the npm CLI use it and never try OIDC, so the workflow sets none. Requirements the workflow already meets: GitHub-hosted runner, `id-token: write`, Node 24 (npm 11.5.1+), `repository.url` in each `package.json` pointing at this repo. Provenance attestations are generated automatically.

Trusted publishing can only be attached to a package that **already exists** on npm, so the first publish of each package is manual (one time, owner only):

1. **Create the npm organization.** At [npmjs.com/org/create](https://www.npmjs.com/org/create), create an organization named `openpress` with the account that should own the scope (public packages are free; enable 2FA on the account first). `@openpress` is an organization scope, not the GitHub user `foisalislambd`.
2. **Publish each package once by hand** from a checkout of the release commit:

   ```bash
   pnpm install --frozen-lockfile
   pnpm --filter @openpress/plugin-sdk --filter @openpress/theme-sdk --filter create-openpress build
   npm login
   npm publish --access public ./packages/plugin-sdk
   npm publish --access public ./packages/theme-sdk
   npm publish --access public ./packages/create-openpress
   ```

   (`create-openpress` prepack copies the project template into the tarball; do not pass `--ignore-scripts`.)
3. **Configure the trusted publisher** for each of the three packages: npmjs.com → package → Settings → Trusted publisher → GitHub Actions, with organization/user `foisalislambd`, repository `openpress`, workflow filename `release.yml`, and **allow publish** enabled (new trusted publishers default to staged publishing only). Do this right before a release run: an unused trusted-publisher configuration expires if its first publish does not succeed within about 48 hours.
4. **Disallow tokens** (recommended): in each package's publishing access settings, choose "Require two-factor authentication and disallow tokens". From then on only this workflow (or a person with 2FA) can publish. Delete any old `NPM_TOKEN` repository secret.

After that, merging a higher `VERSION.md` to `main` publishes all three packages automatically. If a publish fails because trust is not configured yet, the job error says so; finish steps 1–3 and re-run the workflow with **retry** — already-published versions are skipped, so a retry only publishes what is missing. A green release therefore always means the packages really published.

## Secrets and access the owner sets up once

1. **npm organization + first publish + trusted publisher** — see above. No npm token is stored anywhere after that.
2. **Actions permissions.** Settings → Actions → General → Workflow permissions: read and write, so the workflow can push tags and create Releases. The workflow itself grants least privilege per job (read-only by default; `contents: write` only in `prepare`, `packages: write` + `id-token: write` only in `docker`, `id-token: write` only in `npm`).
3. **GHCR visibility.** After the first release, set `openpress-api` and `openpress-web` to public if pulls should be anonymous.
4. **Package link.** On each GHCR package, connect it to this repository so the token from Actions keeps working.

No other secret is required for the git tag, the GitHub Release, or the images. `GITHUB_TOKEN` is provided by Actions.
