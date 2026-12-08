# syntax=docker/dockerfile:1
# Web image. Build from the repository root: docker build -f apps/web/Dockerfile .
ARG NODE_IMAGE=node:24.23.0-trixie-slim

FROM ${NODE_IMAGE} AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter . --filter "@whodidwhat/web..."

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/web apps/web
# basePath is frozen by Next.js at build time: build with a placeholder, rewritten at start
# from BASE_PATH by the entrypoint (one image serves any sub-path).
ENV NEXT_TELEMETRY_DISABLED=1 WDW_BUILD_BASE_PATH=/__wdw_base_path_placeholder_7c1f__
RUN pnpm --filter @whodidwhat/core run build && pnpm --filter @whodidwhat/web run build

FROM ${NODE_IMAGE} AS runtime
ARG APP_UID=10001
ARG APP_GID=10001
RUN groupadd -g "${APP_GID}" wdw \
  && useradd -u "${APP_UID}" -g wdw -M -d /nonexistent -s /usr/sbin/nologin wdw \
  && mkdir -p /data \
  && chown wdw:wdw /data
WORKDIR /app
COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static
COPY apps/web/scripts/base-path.mjs /opt/wdw/scripts/
COPY apps/web/docker/prepare.mjs /opt/wdw/docker/
COPY --chmod=0755 apps/web/docker/entrypoint.sh /opt/wdw/entrypoint.sh
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 \
  WDW_DATA_DIR=/data WDW_WEB_RUNTIME_DIR=/tmp/wdw-web BASE_PATH=
# Version shown in the web footer and /api/health (set by the image workflow; "dev" otherwise).
ARG WDW_VERSION=dev
ARG WDW_REVISION=
ENV WDW_VERSION=${WDW_VERSION} WDW_REVISION=${WDW_REVISION}
LABEL org.opencontainers.image.title="whodidwhat-web" \
  org.opencontainers.image.description="whodidwhat web app: GitLab sign-in, picker, dashboards, people and teams" \
  org.opencontainers.image.version="${WDW_VERSION}" \
  org.opencontainers.image.revision="${WDW_REVISION}"
USER wdw
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000'+(process.env.BASE_PATH||'')+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/opt/wdw/entrypoint.sh"]
