# syntax=docker/dockerfile:1
# Worker image. Build from the repository root: docker build -f apps/worker/Dockerfile .
ARG NODE_IMAGE=node:24.23.0-trixie-slim

FROM ${NODE_IMAGE} AS git-base
# git is pinned: ownership must equal `git blame` of this exact version (PLAN §1). The engine
# tests and the oracle run in this image (target engine-test), in CI and locally.
ARG GIT_DEB_VERSION=1:2.47.3-0+deb13u1
RUN apt-get update \
  && apt-get install -y --no-install-recommends "git=${GIT_DEB_VERSION}" ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && git --version

FROM git-base AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter . --filter "@whodidwhat/worker..."

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/worker apps/worker
RUN pnpm --filter @whodidwhat/core --filter @whodidwhat/worker run build
# Production dependencies only (drizzle-orm, better-sqlite3 with its prebuilt binding, core's
# dist and migrations), with real files instead of workspace links.
FROM build AS bundle
RUN pnpm --filter @whodidwhat/worker deploy --prod --legacy /out

# Engine and oracle tests against the pinned git: docker build --target engine-test ...
FROM build AS engine-test
ENV WDW_REQUIRE_PINNED_GIT=1
RUN chown -R node:node /repo
USER node
WORKDIR /repo/packages/core
CMD ["/repo/node_modules/.bin/vitest", "run"]

FROM git-base AS runtime
ARG APP_UID=10001
ARG APP_GID=10001
RUN groupadd -g "${APP_GID}" wdw \
  && useradd -u "${APP_UID}" -g wdw -M -d /nonexistent -s /usr/sbin/nologin wdw \
  && mkdir -p /data \
  && chown wdw:wdw /data
WORKDIR /app
COPY --from=bundle /out ./
RUN test -f node_modules/@whodidwhat/core/drizzle/0000_init.sql \
  && chmod +x node_modules/@whodidwhat/core/dist/cli.js \
  && ln -s /app/node_modules/@whodidwhat/core/dist/cli.js /usr/local/bin/wdw-replay
ENV NODE_ENV=production WDW_DATA_DIR=/data WORKER_PORT=8080
# Version reported by /health (set by the image workflow; "dev" otherwise).
ARG WDW_VERSION=dev
ARG WDW_REVISION=
ENV WDW_VERSION=${WDW_VERSION} WDW_REVISION=${WDW_REVISION}
LABEL org.opencontainers.image.title="whodidwhat-worker" \
  org.opencontainers.image.description="whodidwhat worker: hardened clone and line-ownership analysis with a pinned git" \
  org.opencontainers.image.version="${WDW_VERSION}" \
  org.opencontainers.image.revision="${WDW_REVISION}"
USER wdw
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
