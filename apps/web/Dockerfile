# syntax=docker/dockerfile:1
# Multi-stage: build with the full workspace, ship production deps only,
# run as the unprivileged `node` user with node (not pnpm) as PID 1.
#
# NEXT_PUBLIC_API_URL is inlined into the client bundle at build time.
# The published GHCR image is built with the localhost default and only
# works for a browser on the same machine; for a real domain, rebuild:
#   docker build -f apps/web/Dockerfile \
#     --build-arg NEXT_PUBLIC_API_URL=https://api.example.com .
# (docker-compose.prod.yml passes this build arg from the environment.)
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
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ARG NEXT_PUBLIC_SITE_URL=
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
RUN pnpm --filter @openpress/web build

FROM base AS prod-deps
# Production dependencies for the web app and its workspace packages only:
# no Playwright, embedded-postgres, ESLint, or other dev tooling shipped.
RUN pnpm install --frozen-lockfile --prod --filter @openpress/web... \
  && mkdir -p apps/web/node_modules packages/shared/node_modules packages/themes/default/node_modules

FROM node:26-alpine AS runtime
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NODE_ENV=production
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=prod-deps /app/packages/themes/default/node_modules ./packages/themes/default/node_modules
COPY package.json pnpm-workspace.yaml VERSION.md LICENSE NOTICE ./
COPY LICENSES ./LICENSES
COPY apps/web/package.json apps/web/next.config.ts ./apps/web/
COPY --from=build /app/apps/web/.next ./apps/web/.next
COPY apps/web/public ./apps/web/public
# Workspace packages are consumed as TypeScript source (transpilePackages).
COPY packages/shared/package.json ./packages/shared/
COPY packages/shared/src ./packages/shared/src
COPY packages/themes/default/package.json ./packages/themes/default/
COPY packages/themes/default/src ./packages/themes/default/src
WORKDIR /app/apps/web
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]
