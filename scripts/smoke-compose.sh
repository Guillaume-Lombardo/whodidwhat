#!/usr/bin/env bash
# Starts the compose stack and checks it at the root and under a sub-path (BASE_PATH):
# both services healthy, home page, one _next asset, health route and trailing-slash redirect.
# Usage: scripts/smoke-compose.sh [--no-build]   (COMPOSE_PROJECT_NAME and WDW_WEB_PORT honoured)
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-whodidwhat-smoke}"
port="${WDW_WEB_PORT:-3000}"
base_url="http://127.0.0.1:${port}"

cleanup() { docker compose down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

if [ "${1:-}" != "--no-build" ]; then docker compose build; fi

check() {
  local bp="$1"
  echo "== BASE_PATH='${bp}'"
  BASE_PATH="$bp" docker compose up -d --wait --wait-timeout 120
  for svc in worker web; do
    state="$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q "$svc")")"
    echo "$svc: $state"
    [ "$state" = healthy ]
  done
  html="$(curl -fsSL "${base_url}${bp}/")"
  grep -q '<h1>whodidwhat</h1>' <<<"$html"
  assets="$(grep -oE "\"${bp}/_next/static/[^\"]+\.(js|css)\"" <<<"$html" | tr -d '"' | sort -u)"
  [ -n "$assets" ] || { echo "no ${bp}/_next asset in the page"; exit 1; }
  for asset in $assets; do curl -fsS -o /dev/null "${base_url}${asset}"; done
  echo "page ok, $(wc -w <<<"$assets") assets ok, e.g. $(head -1 <<<"$assets")"
  uids="$(docker compose exec -T worker id -u):$(docker compose exec -T web id -u)"
  [ "${uids%%:*}" = "${uids##*:}" ] || { echo "UIDs differ: ${uids}"; exit 1; }
  echo "same uid for worker and web: ${uids%%:*}"
  curl -fsS "${base_url}${bp}/api/health" | grep -q '"status":"ok"'
  echo "health ok"
  if [ -n "$bp" ]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' "${base_url}/")"
    [ "$code" = 404 ] || { echo "root answered ${code}, expected 404"; exit 1; }
    location="$(curl -s -o /dev/null -w '%{redirect_url}' "${base_url}${bp}/")"
    [ "$location" = "${base_url}${bp}" ] || { echo "redirect to '${location}'"; exit 1; }
    echo "root 404 and ${bp}/ redirects to ${bp}"
  fi
}

check ""
check "/whodidwhat"
echo "smoke ok"
