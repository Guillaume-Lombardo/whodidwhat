#!/usr/bin/env bash
# Starts the compose stack and checks it at the root and under a sub-path (BASE_PATH):
# both services healthy, sign-in page, one _next asset, health route, trailing-slash redirect,
# Origin and allowlist checks on sign-in, shared database created by the worker, worker API
# closed without WORKER_INTERNAL_SECRET and unpublished, version and rules in the health route; and
# that the web image refuses to start without SESSION_SECRET or with an invalid BASE_PATH, and the
# worker image without WORKER_INTERNAL_SECRET.
# Usage: scripts/smoke-compose.sh [--no-build]
# Honours COMPOSE_PROJECT_NAME, WDW_WEB_PORT, and WDW_LOCAL_IMAGE_TAG.
# Runs the images built from this checkout (compose.build.yaml), not the published ones.
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-whodidwhat-smoke}"
export COMPOSE_FILE=compose.yaml:compose.build.yaml
# Throwaway configuration: no GitLab is contacted by the checks below.
SESSION_SECRET="${SESSION_SECRET:-$(head -c 48 /dev/urandom | base64 | tr -d '\n')}"
export SESSION_SECRET
WORKER_INTERNAL_SECRET="${WORKER_INTERNAL_SECRET:-$(head -c 48 /dev/urandom | base64 | tr -d '\n')}"
export WORKER_INTERNAL_SECRET
export GITLAB_DEFAULT_URL="${GITLAB_DEFAULT_URL:-https://gitlab.example.com}"
port="${WDW_WEB_PORT:-3000}"
base_url="http://127.0.0.1:${port}"

cleanup() { docker compose down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

if [ "${1:-}" != "--no-build" ]; then docker compose build; fi
images="$(docker compose config --images)"
web_image="$(grep '^whodidwhat-web:' <<<"$images")"
worker_image="$(grep '^whodidwhat-worker:' <<<"$images")"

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
  grep -q 'Sign in with a GitLab token' <<<"$html"
  assets="$(grep -oE "\"${bp}/_next/static/[^\"]+\.(js|css)\"" <<<"$html" | tr -d '"' | sort -u)"
  [ -n "$assets" ] || { echo "no ${bp}/_next asset in the page"; exit 1; }
  for asset in $assets; do curl -fsS -o /dev/null "${base_url}${asset}"; done
  echo "page ok, $(wc -w <<<"$assets") assets ok, e.g. $(head -1 <<<"$assets")"
  uids="$(docker compose exec -T worker id -u):$(docker compose exec -T web id -u)"
  [ "${uids%%:*}" = "${uids##*:}" ] || { echo "UIDs differ: ${uids}"; exit 1; }
  echo "same uid for worker and web: ${uids%%:*}"
  health="$(curl -fsS "${base_url}${bp}/api/health")"
  grep -q '"status":"ok"' <<<"$health" && grep -q '"algoVersion":' <<<"$health" \
    && grep -q '"rulesHash":"[0-9a-f]\{64\}"' <<<"$health" && grep -q '"version":' <<<"$health" \
    || { echo "unexpected health: ${health}"; exit 1; }
  if [ -n "$bp" ]; then
    grep -Fq '"excludePaths":["*.csv","*.pem"]' <<<"$health"
  else
    # Unset or empty: the default list (data, documents, office files, archives, packages).
    grep -Fq '"excludePaths":["*.csv","*.deb","*.doc",' <<<"$health"
  fi
  echo "health ok: ${health}"
  api="${base_url}${bp}/api/session"
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
    --data '{"token":"glpat-smoke-test-000"}' "$api")"
  [ "$code" = 403 ] || { echo "sign-in without Origin answered ${code}, expected 403"; exit 1; }
  body="$(curl -s -X POST -H 'Content-Type: application/json' -H "Origin: ${base_url}" \
    --data '{"instance":"https://evil.example.com","token":"glpat-smoke-test-000"}' "$api")"
  grep -q '"instance_not_allowed"' <<<"$body" || { echo "unexpected sign-in answer: ${body}"; exit 1; }
  code="$(curl -s -o /dev/null -w '%{http_code}' "${base_url}${bp}/api/gitlab/groups")"
  [ "$code" = 401 ] || { echo "groups without session answered ${code}, expected 401"; exit 1; }
  echo "sign-in: Origin enforced, allowlist enforced, GitLab routes need a session"
  code="$(curl -s -o /dev/null -w '%{http_code}' "${base_url}${bp}/api/analyses?p=1:main")"
  [ "$code" = 401 ] || { echo "analyses without session answered ${code}, expected 401"; exit 1; }
  docker compose exec -T worker test -s /data/whodidwhat.sqlite
  # The web app writes the people & teams table: the file and its directory (WAL files) writable.
  docker compose exec -T web sh -c 'test -r /data/whodidwhat.sqlite && test -w /data/whodidwhat.sqlite && test -w /data'
  code="$(curl -s -o /dev/null -w '%{http_code}' "${base_url}${bp}/api/people")"
  [ "$code" = 401 ] || { echo "people without session answered ${code}, expected 401"; exit 1; }
  echo "analyses and people need a session; database created by the worker, writable by web"
  # From inside the network: the worker API answers 401 without the shared secret.
  code="$(docker compose exec -T web node -e "fetch('http://worker:8080/jobs',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(r=>console.log(r.status),()=>console.log('unreachable'))")"
  [ "$code" = 401 ] || { echo "worker /jobs without secret answered ${code}, expected 401"; exit 1; }
  code="$(docker compose exec -T web node -e "fetch('http://worker:8080/jobs',{method:'POST',headers:{authorization:'Bearer wrong-secret-wrong-secret-wrong-secret'}}).then(r=>console.log(r.status),()=>console.log('unreachable'))")"
  [ "$code" = 401 ] || { echo "worker /jobs with a wrong secret answered ${code}, expected 401"; exit 1; }
  # `docker compose port` prints "", ":0" or "invalid IP:0" for an unpublished port depending on
  # the Compose version; `docker port` lists the container's actual host bindings (none expected).
  published="$(docker port "$(docker compose ps -q worker)")"
  [ -z "$published" ] || { echo "worker port is published: ${published}"; exit 1; }
  echo "worker API: secret required, port not published"
  if [ -n "$bp" ]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' "${base_url}/")"
    [ "$code" = 404 ] || { echo "root answered ${code}, expected 404"; exit 1; }
    location="$(curl -s -o /dev/null -w '%{redirect_url}' "${base_url}${bp}/")"
    [ "$location" = "${base_url}${bp}" ] || { echo "redirect to '${location}'"; exit 1; }
    echo "root 404 and ${bp}/ redirects to ${bp}"
  fi
}

echo "== web refuses to start without SESSION_SECRET"
set +e
nosecret="${COMPOSE_PROJECT_NAME}-no-secret"
out="$(timeout 60 docker run --rm --name "$nosecret" -e GITLAB_DEFAULT_URL=https://gitlab.example.com \
  "$web_image" 2>&1)"
status=$?
docker rm -f "$nosecret" >/dev/null 2>&1
set -e
[ "$status" -ne 0 ] && grep -q 'SESSION_SECRET' <<<"$out" || {
  echo "expected a refusal, got exit ${status}: ${out}"
  exit 1
}
echo "refused (exit ${status}): $(grep -m1 SESSION_SECRET <<<"$out")"

echo "== worker refuses to start without WORKER_INTERNAL_SECRET"
set +e
nosecret="${COMPOSE_PROJECT_NAME}-no-worker-secret"
out="$(timeout 60 docker run --rm --name "$nosecret" -e GITLAB_DEFAULT_URL=https://gitlab.example.com \
  "$worker_image" 2>&1)"
status=$?
docker rm -f "$nosecret" >/dev/null 2>&1
set -e
[ "$status" -ne 0 ] && grep -q 'WORKER_INTERNAL_SECRET' <<<"$out" || {
  echo "expected a refusal, got exit ${status}: ${out}"
  exit 1
}
echo "refused (exit ${status}): $(grep -m1 WORKER_INTERNAL_SECRET <<<"$out")"

echo "== web refuses an invalid BASE_PATH"
set +e
badpath="${COMPOSE_PROJECT_NAME}-bad-base-path"
out="$(timeout 60 docker run --rm --name "$badpath" -e BASE_PATH=whodidwhat/ \
  -e SESSION_SECRET="$SESSION_SECRET" -e GITLAB_DEFAULT_URL=https://gitlab.example.com \
  "$web_image" 2>&1)"
status=$?
docker rm -f "$badpath" >/dev/null 2>&1
set -e
[ "$status" -ne 0 ] && grep -q 'BASE_PATH must be empty or /segment' <<<"$out" || {
  echo "expected a refusal, got exit ${status}: ${out}"
  exit 1
}
echo "refused (exit ${status}): $(grep -m1 BASE_PATH <<<"$out")"

WDW_EXCLUDE_PATHS= check ""
WDW_EXCLUDE_PATHS=" *.pem,*.csv,*.pem " check "/whodidwhat"
echo "smoke ok"
