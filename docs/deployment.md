# Deployment

Production checklist for OpenPress.

## Images

Released versions are on GHCR. Pin the version from `VERSION.md` (see [releasing.md](releasing.md)):

```bash
docker pull ghcr.io/foisalislambd/openpress-api:1.2.0
docker pull ghcr.io/foisalislambd/openpress-web:1.2.0
```

From a GitHub checkout, `node packages/create-openpress/bin/create-openpress.mjs compose <version>` prints a Compose file that pins those images (postgres, redis, one-shot migrate, api, worker, web, with persistent volumes). It does not pull them. `npx create-openpress@latest compose <version>` prints the same file from npm. A normal project scaffold (`create-openpress <directory>`) copies this source tree instead, and `docker-compose.prod.yml` builds images from that source. Image tags for a version exist after that version is merged to `main` and the Release workflow finishes. See [releasing.md](releasing.md).

**Web image caveat:** `NEXT_PUBLIC_API_URL` is inlined into the browser bundle at image build time. The published GHCR web image is built with `http://localhost:4000`, so it only works for a browser on the same machine. For a public domain, rebuild the web image with your API origin:

```bash
docker build -f apps/web/Dockerfile \
  --build-arg NEXT_PUBLIC_API_URL=https://api.example.com \
  -t openpress-web:local .
```

`docker-compose.prod.yml` passes this build arg from the environment, so a source build there is correct as long as you rebuild the web image when the URL changes. Runtime environment variables cannot change an already-built bundle.

## Build

```bash
pnpm install
pnpm db:migrate
pnpm build
```

Run (from the repository root; the API resolves `.env`, `uploads/`,
`plugins/`, and `themes-store/` relative to its working directory, so start
it from `apps/api`, not the root):

- API: `cd apps/api && NODE_ENV=production node dist/main.js` (or `pnpm --filter @openpress/api start` from the root, which sets the working directory for you)
- Worker (optional, needs `REDIS_URL`): `pnpm --filter @openpress/api worker`
- Web: `pnpm --filter @openpress/web start` (port 3000)

Use a process manager (PM2, systemd, Docker) for both processes.

## Environment (production)

### API

```env
DATABASE_URL=postgresql://user:pass@host:5432/openpress
JWT_SECRET=<long-random-string>
JWT_REFRESH_SECRET=<different-long-random-string>
PORT=4000
UPLOAD_DIR=/var/openpress/uploads
WEB_ORIGIN=https://yourdomain.com
API_PUBLIC_URL=https://api.yourdomain.com
NODE_ENV=production
# Passkeys: hostname only, and the site origin.
WEBAUTHN_RP_ID=yourdomain.com
WEBAUTHN_ORIGIN=https://yourdomain.com
```

`OPENPRESS_CODE_THEMES` is a **web** variable (below), not an API one. The
full API list — Redis, S3, OAuth, SMTP, AI — is commented in
`apps/api/.env.example`.

The API process exits on boot when `NODE_ENV=production` and `JWT_SECRET`, `JWT_REFRESH_SECRET`, `DATABASE_URL`, or `WEB_ORIGIN` is missing or still a documented placeholder.

### Web

```env
# Build-time value (see the web image caveat above), not runtime-only.
NEXT_PUBLIC_API_URL=https://api.yourdomain.com
NEXT_PUBLIC_SITE_URL=https://yourdomain.com
# Leave 0/unset in production. Set to 1 only if you trust every installed
# react-v1 theme with the web server process.
OPENPRESS_CODE_THEMES=0
```

Or same host with reverse proxy: `https://yourdomain.com` → web, `https://yourdomain.com/api` → API (requires proxy config).

## Reverse proxy (example)

Nginx sketch:

- `/` → Next.js `:3000`
- `/api` → NestJS `:4000`
- `/uploads` → NestJS `:4000`

Set `WEB_ORIGIN` to your public site URL for CORS.

## PostgreSQL

- Use managed Postgres (RDS, Supabase, etc.) or self-hosted
- Enable backups
- Run migrations before each deploy

## File storage

`UPLOAD_DIR` must be **persistent** across deploys. Both Compose files mount named volumes for uploads, plugins, and themes, shared by the API and worker. For multi-instance APIs, use shared storage: NFS, or the built-in S3-compatible driver (`STORAGE_DRIVER=s3` plus the `S3_*` variables in `apps/api/.env.example`).

## Backups

Stored and scheduled backups are written under `BACKUP_DIR` (default `backups/` next to the API process). Like uploads, it must be **persistent**: both Compose files (production build and the GHCR file from `create-openpress compose`) set `BACKUP_DIR=/app/apps/api/backups` and mount a named `backups` volume there, shared by the API and worker, so backups survive image updates and container recreates. Without a persistent volume, stored backups vanish with the container while their database rows remain. For a non-Compose deploy, point `BACKUP_DIR` at a durable directory (and include it in your own off-site backup rotation — a volume on the same host is not disaster recovery).

Themes and plugins:

- `apps/api/themes-store/`
- `apps/api/plugins/`

Back these up or treat as deploy artifacts (re-upload zips).

## Security checklist

- [ ] Set `JWT_SECRET` and `JWT_REFRESH_SECRET` to different random strings of at least 32 characters
- [ ] Set `WEB_ORIGIN` to the public site origin (production refuses `*` and an empty value)
- [ ] Use HTTPS everywhere so the admin session cookie is marked Secure
- [ ] `allowRegistration` false unless needed
- [ ] Do not run `pnpm db:seed` against production (it refuses unless `ALLOW_DEMO_SEED=true`)
- [ ] Strong admin passwords
- [ ] Only install trusted plugin/theme zips. Leave `OPENPRESS_CODE_THEMES` unset unless those themes are trusted with the web server
- [ ] Rate limits enabled (default on)
- [ ] Do not expose Postgres publicly
- [ ] Keep `enabledPlugins` and internal settings non-writable via API (built-in)

## First deploy user

Either:

1. Run `pnpm db:seed` once and change admin password, or
2. Register first account on production (becomes Admin), then disable registration

## Scaling notes

- **API** — stateless except plugin runtime in memory; horizontal scale needs shared uploads + same plugin/theme folders or re-upload per instance
- **Web** — standard Next.js scaling; ISR cache is 10s on public API fetches
- **DB** — single PostgreSQL; connection pool via `pg`

## Docker

`docker-compose.yml` starts Postgres for local development (loopback only) and uses the local password `openpress`. `docker-compose.prod.yml` builds the API, worker, and web images, runs a one-shot `migrate` service before the API/worker start, and keeps Postgres, Redis, uploads, plugins, and themes in named volumes. It requires `POSTGRES_PASSWORD`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `WEB_ORIGIN`, and `API_PUBLIC_URL` from the environment and embeds no secret defaults; `NEXT_PUBLIC_API_URL` is passed as a web build arg. Use a URL-safe Postgres password, because it is also interpolated into `DATABASE_URL`. Ports bind to `127.0.0.1` for a same-host reverse proxy (`API_BIND`/`WEB_BIND=0.0.0.0` exposes them directly). Postgres and Redis are health-checked, and the API exposes `GET /api/health`. Migrations are applied by the `migrate` service on every `up`, so there is no manual migration step.

First admin: register the first account at `$WEB_ORIGIN/admin` (it becomes Admin), or deliberately seed demo data with `ALLOW_DEMO_SEED=true docker compose -f docker-compose.prod.yml run --rm -e ALLOW_DEMO_SEED=true migrate ./node_modules/.bin/tsx db/seed.ts` and change the seeded password immediately.

Released images are also published to GHCR. Pin them from `VERSION.md`, or print a Compose file with `node packages/create-openpress/bin/create-openpress.mjs compose <version>`.

## Health checks

- API: `GET /api/health` returns `{ "ok": true }` when Postgres answers
- Web: `GET /` should return 200

## Logs

- NestJS stdout — API errors, plugin logs
- Next.js stdout — SSR errors, theme bundle load failures

Monitor for failed theme builds on upload and plugin `activate()` errors on boot.
