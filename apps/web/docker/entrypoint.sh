#!/bin/sh
# Applies BASE_PATH to a runtime copy of the Next.js app, then starts it.
set -eu
node /opt/wdw/docker/prepare.mjs
cd "${WDW_WEB_RUNTIME_DIR}/apps/web"
exec node server.js
