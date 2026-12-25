# syntax=docker/dockerfile:1
# Multi-stage: build with the full workspace, ship production deps only,
# run as the unprivileged `node` user. The same image runs the API
# (default CMD), the worker (`node dist/worker.js`), and the one-shot
# migration/seed commands (`./node_modules/.bin/tsx db/migrate.ts`) —
# tsx is a production dependency of @openpress/api for exactly that.
FROM node:26-alpine AS base
WORKDIR /app
RUN npm install -g pnpm@10.34.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/plugin-sdk/package.json packages/plugin-sdk/
COPY packages/theme-sdk/package.json packages/theme-sdk/
COPY packages/create-openpress/package.json packages/create-openpress/
COPY packages/themes/default/package.json packages/themes/default/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @openpress/api build

FROM base AS prod-deps
# Production dependencies for the API only: no Playwright, embedded-postgres,
# Nest CLI, or other dev tooling in the shipped image.
RUN pnpm install --frozen-lockfile --prod --filter @openpress/api... \
  && mkdir -p apps/api/node_modules

FROM node:26-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY package.json pnpm-workspace.yaml VERSION.md LICENSE NOTICE ./
COPY LICENSES ./LICENSES
COPY apps/api/package.json ./apps/api/
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY apps/api/db ./apps/api/db
# db/migrate.ts and db/seed.ts import this one source file via tsx.
COPY apps/api/src/db/pg-types.ts ./apps/api/src/db/pg-types.ts
# Writable state dirs. Compose mounts named volumes over these; creating
# them here with node ownership makes a fresh volume writable by `node`.
RUN mkdir -p apps/api/uploads apps/api/plugins apps/api/themes-store \
  && chown -R node:node apps/api/uploads apps/api/plugins apps/api/themes-store
WORKDIR /app/apps/api
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
