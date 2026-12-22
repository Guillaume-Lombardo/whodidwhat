# Deploying and running whodidwhat

For whoever installs whodidwhat for a team. What the numbers mean and what is stored:
[accuracy-and-privacy.md](accuracy-and-privacy.md). Design: [PLAN.md](PLAN.md).

- [Overview](#overview)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Images](#images)
- [Docker Compose and Podman](#docker-compose-and-podman)
- [Data volume, backup and restore](#data-volume-backup-and-restore)
- [Upgrading](#upgrading)
- [Reverse proxy and HTTPS](#reverse-proxy-and-https)
- [GitLab side](#gitlab-side)
- [Troubleshooting](#troubleshooting)

## Overview

Two containers share one local volume:

- **web** (port 3000): the Next.js app. It signs users in with their own GitLab token, calls the
  GitLab API with it, reads the analyses and stores each user's *People & teams*.
- **worker** (internal port 8080, never published): clones a branch over HTTPS with the
  requesting user's token or a configured schedule credential, replays its history with a pinned git and writes the analysis.
- **`/data`** volume: the SQLite database `whodidwhat.sqlite` (WAL mode) and temporary clones.

Both talk to GitLab from the server's IP. Users need nothing but a browser and a GitLab token.

## Quick start

```sh
mkdir whodidwhat && cd whodidwhat
# compose.yaml and .env.example from the repository (or a release)
cp .env.example .env
# Fill in .env: two different secrets, and your GitLab:
#   SESSION_SECRET=$(openssl rand -base64 48)
#   WORKER_INTERNAL_SECRET=$(openssl rand -base64 48)
#   GITLAB_DEFAULT_URL=https://gitlab.example.com
# and, until the first release is published, WDW_IMAGE_TAG=main
docker compose up -d --wait     # or: podman compose up -d
curl -fsS http://127.0.0.1:3000/api/health
```

The web port is published on the host's loopback only (`WDW_WEB_BIND`). Put it behind HTTPS (the
session cookie is `Secure`): see [Reverse proxy and HTTPS](#reverse-proxy-and-https). Without a
proxy, browse it on `http://localhost:3000` from that host only (browsers treat `localhost` as
secure).

## Configuration

Every setting is an environment variable, read once at start. Compose reads them from `.env`
(template: [`.env.example`](../.env.example)) or the shell. The apps check them at start and
refuse to run with a clear message (see [Troubleshooting](#the-stack-does-not-start)): no
secret has a default, so nothing starts until you set them.

| Variable | Used by | Default | Meaning |
|---|---|---|---|
| `SESSION_SECRET` | web | **required, secret** | Key of the session cookie: random, at least 32 characters (`openssl rand -base64 48`). Changing it signs everybody out. |
| `WORKER_INTERNAL_SECRET` | web, worker | **required, secret** | Shared by web and worker to authenticate web's calls to the worker; at least 32 characters, different from `SESSION_SECRET`. Without it the worker refuses to start (and the web app alone runs with analyses disabled). |
| `GITLAB_DEFAULT_URL` | web, worker | **required** | GitLab instance preselected at sign-in: `https://gitlab.example.com`, a bare host, or a base URL with a sub-path (`https://example.com/gitlab`). HTTPS only. |
| `GITLAB_ALLOWED_HOSTS` | web, worker | `GITLAB_DEFAULT_URL` | Instances users may sign in to and the worker may clone from: hosts or base URLs separated by commas or spaces, matched exactly (scheme, host, port, path). When set it must contain `GITLAB_DEFAULT_URL`. A session on an instance removed from the list is ignored. |
| `BASE_PATH` | web | empty (root) | Sub-path behind a reverse proxy, e.g. `/whodidwhat`: empty or `/segment(/segment)*` with `[A-Za-z0-9._-]`, no trailing slash. Read at container start (one image serves any path). |
| `WDW_TRUSTED_PROXY_HOPS` | web | `0` | Number of reverse proxies in front of the web port that append the client address to `X-Forwarded-For` (`1` behind one proxy). Used only to tell clients apart for the sign-in rate limit; with `0` the header is ignored and all clients share one budget. When set, only the proxies may reach the web port, otherwise a client connecting directly chooses its own address (processes on the host and containers of the compose network can reach it too: like the proxy, they are trusted, and could spend the sign-in budget of any address they name). |
| `WDW_WEB_BIND` | compose | `127.0.0.1` | Host interface of the published web port. `0.0.0.0` only for a reverse proxy on another host, with the port firewalled to that proxy: plain http does not keep users signed in anywhere but on `localhost`, and sends their token in clear. |
| `WDW_WEB_PORT` | compose | `3000` | Host port of the web container. |
| `WDW_IMAGE_TAG` | compose | `latest` | Image tag to run: a release (`1.2.0`, `1.2`, `1`), `latest` (last release), `main` or `sha-<short>` (see [Images](#images)). |
| `WDW_IMAGE_PREFIX` | compose | `ghcr.io/guillaume-lombardo/whodidwhat` | Registry and name prefix of the images (`-web`, `-worker` are appended): change it for a mirror. |
| `WDW_LOCAL_IMAGE_TAG` | build overlay | `local` | Tag for the images built with `compose.build.yaml`. |
| `WDW_UID`, `WDW_GID` | compose | `10001` | UID and GID of both containers, owner of the data volume (see [UID and GID](#uid-and-gid)). |
| `WDW_WORKER_CONCURRENCY` | worker | `1` | Analyses at the same time, `1` or `2`. |
| `WDW_JOB_TIMEOUT_MINUTES` | worker | `30` | Time limit of one job, clone and analysis (1–1440). |
| `WDW_MAX_REPO_MB` | worker | `2048` | Largest clone on disk; the clone is stopped beyond it. |
| `WDW_MIN_FREE_MB` | worker | `1024` | Free space to keep on the data volume; a clone is refused or stopped below it. The worker evicts checkpoints under disk pressure and reserves three times the snapshot size above this floor before writing. |
| `WDW_SCHEDULE` | worker | empty (off) | JSON interval, HTTPS instances, secret references and project branches. See [scheduled refresh](#scheduled-refresh). |
| `WDW_COMPONENTS` | worker | empty (off) | Ordered, comma-separated `name=glob` entries. See [component rules](#component-rules). |
| `WDW_EXCLUDE_PATHS` | worker | empty (default list) | Additional comma-separated gitignore-style globs, e.g. `*.csv,*.pem,data/**`; a value replaces the default list, `none` disables it. Up to 100 patterns and 256 UTF-8 bytes per pattern. See [which files count](accuracy-and-privacy.md#which-files-and-lines-count). |
| `WDW_BLAME_JOBS` | worker | `4` | Concurrent `git blame` processes per analysis (1–16). |
| `WDW_ANALYSIS_RETENTION` | web, worker | `7d` | Age limit for published analyses and finished jobs. Whole units (`s`, `m`, `h`, `d`), from `1h` to `365d`, or `never` to disable deletion by age. |
| `WDW_PURGE_INTERVAL` | web, worker | `1h` | Time between purge passes after startup, from `10s` to `1d` in the same whole units. Also controls how often the web app evicts cached data for expired or deleted analyses. |
| `WDW_WORKER_MEM_LIMIT` | compose | `2g` | Memory limit of the worker container (its process count is capped at 256). |
| `WDW_GIT_CA_FILE` | worker | empty | PEM bundle trusted by git for a GitLab behind a private CA (path inside the container; mount the file). Verification is never disabled. |
| `NODE_EXTRA_CA_CERTS` | web, worker | empty | Same for the web app and scheduled API calls (standard Node.js variable; not in `compose.yaml`: add it with an override, see [private CA](#gitlab-behind-a-private-ca)). |
| `WDW_ALLOW_HTTP_GITLAB` | web | `false` | Tests and local development only: accept `http://` instances at sign-in. The worker never clones over http. |
| `WDW_INSECURE_COOKIE` | web | `false` | Local development over plain http only: drops the cookie's `Secure` attribute. |
| `WDW_DATA_DIR` | web, worker | `/data` | Data directory inside the containers. Leave as is with compose. |
| `WORKER_URL` | web | `http://worker:8080` | Worker address. Leave as is with compose. |
| `WORKER_PORT` | worker | `8080` | Worker's internal port. Leave as is with compose. |
| `WDW_ALLOW_UNPINNED_GIT` | worker | unset | `1` accepts a git other than the image's pinned version. Development outside the image only (not passed by compose). |
| `WDW_VERSION`, `WDW_REVISION` | images | set by the build | Version and commit shown in the footer and `/api/health`. Build arguments of the images, not settings. |
| `WDW_PROXY_HTTP_PORT`, `WDW_PROXY_HTTPS_PORT` | proxy overlays | `80`, `443` | Host ports of the example proxy (`deploy/`). |
| `WDW_SITE_ADDRESS` | Caddy overlay | `whodidwhat.example.com` | Site address Caddy serves and gets a certificate for. |
| `WDW_UPSTREAM` | Caddy overlay | `web:3000` | Address of the web app as Caddy sees it. |
| `WDW_NGINX_TLS_DIR` | nginx overlay | `./deploy/nginx/tls` | Directory holding `fullchain.pem` and `privkey.pem`. |
| `WDW_ACME_EMAIL` | Traefik overlay | empty | Contact address for Let's Encrypt. |

Compose passes the same retention settings to both services. After editing `.env`, run
`docker compose up -d --wait` to apply the new values. For separate deployments, pass the same
values to the web and worker processes when restarting both. The footer shows the active age
limit. The worker deletes eligible rows at startup or at the next scheduled pass. The 15-minute
expiry of superseded branch heads runs independently, including with `never`. The one-hour
minimum retention preserves both the permanent-failure cooldown and the hourly retry limit.
See [retention and personal data](accuracy-and-privacy.md#privacy-what-is-stored)
before opting into indefinite retention.

The proxy overlays also default `BASE_PATH` to `/whodidwhat` and `WDW_TRUSTED_PROXY_HOPS` to `1`
(a value in `.env` wins: leave them empty there, or set exactly those).

Protect `SESSION_SECRET`, `WORKER_INTERNAL_SECRET` and any optional schedule credentials. Keep `.env` readable by its owner
only (`chmod 600 .env`) and out of version control.

Limits that are not settings: sign-in 10 attempts per minute per client and 30 overall;
*People & teams* changes (including undo, import and *Delete all*) 60 per minute per GitLab user
and 600 overall; 50 queued analyses, 3 per GitLab user; 10 retries of failed analyses per user
and hour. Beyond them the app answers `429` (with `Retry-After` for sign-in and *People &
teams*).

To change the exclusions with Compose, edit `WDW_EXCLUDE_PATHS` in `.env` and run
`docker compose up -d --wait worker` with the same Compose files as the deployment. For local
images, include `-f compose.yaml -f compose.build.yaml` before `up`. The worker publishes the
normalized list to the shared database at startup. If no analysis matches the new rules and the
branch head, the next analysis request rebuilds it. The normalized patterns are visible in the
page footer and in `excludePaths` at `<BASE_PATH>/api/health`, including before sign-in.
Use non-sensitive patterns.

### Component rules

Set `WDW_COMPONENTS` in the worker environment or add this line to the Compose `.env` file.

```dotenv
WDW_COMPONENTS=Backend=apps/api/**,Backend=packages/server/**,Frontend=apps/web/**,Docs=*.md
```

Use at most 100 entries. The first equals sign separates a trimmed label (1–64 UTF-16
code units, no path separators) from a positive, case-sensitive glob (up to 256 UTF-8 bytes).
Control characters and empty entries are invalid. Commas always separate entries.
Reserve *Other* for unmatched files and *Others* for folded chart series, regardless of case.
Repeat a label for several patterns. Matching and escaping follow `WDW_EXCLUDE_PATHS`,
with `none` treated as a literal file name. Order matters. An empty or unset value disables components.

Upgrade both images together. Migration 0007 adds nullable columns to existing databases.
Apply rule changes with `docker compose up -d --wait worker`. Reordering or changing rules
changes the analysis key. Request analysis again to compute missing results. Earlier analyses
expire under the usual retention policy. The first replay after upgrading from snapshot
format 1 runs in full. Use non-sensitive labels as they appear in dashboards, saved filters,
aggregate request URLs and potentially proxy logs. Keep patterns in the worker environment.
Choose non-sensitive patterns too. The footer and public health endpoint expose a rules
fingerprint that can confirm a guess of the complete configuration.

### Scheduled refresh

Leave `WDW_SCHEDULE` empty to disable all scheduled requests. To analyse selected projects
without a signed-in user, use **one worker per database** and give only that worker a separate,
expiring, read-only credential for each allowed HTTPS instance.

1. In GitLab, open the project's or group's **Settings → Access tokens**. Create a dedicated
   token with the lowest role that can read all selected repositories (normally Reporter),
   an expiry date and only `read_api` and `read_repository`. Prefer a project token for one
   project. For several projects, limit the group or service account to those repositories.
   Avoid reusing a user's token or granting write or administrator rights.
2. Place the token alone in a regular file outside the repository and data volume. Give
   the worker UID read access and restrict other access. Mount its directory read-only into
   the worker alone, for example in `compose.override.yaml` next to `compose.yaml`.

   ```yaml
   services:
     worker:
       volumes:
         - /srv/whodidwhat-secrets:/run/refresh:ro
   ```

3. Set the following single line in the Compose `.env` file, replacing the URL and numeric
   GitLab project ids. Keep credentials out of this JSON.

   ```dotenv
   WDW_SCHEDULE='{"intervalMinutes":60,"instances":[{"url":"https://gitlab.example.com","tokenFile":"/run/refresh/gitlab","projects":[{"id":42},{"id":73,"branch":"release/2"}]}]}'
   ```

4. Run `docker compose up -d --wait`. With explicit `-f` arguments, include the override last.
   Open the branch dashboard with your own account to see the last outcome and next due time.
   Reload for the latest state. An unresolved default shows project-level status on readable
   branches. Once resolved, only that branch shows it.

Use whole minutes from 15 to 1440 and at most 200 targets total. Each instance must be
unique after normalization, including the base path. Use either one entry without a branch
(follow the current default) or distinct named branches for each project. Assign a separate
absolute `tokenFile` path to each instance. For rotation, create a replacement with the same
limited scope, atomically replace the file inside the mounted directory, verify the next check
and revoke the previous token. A single-file bind mount can keep the old inode. The worker
reopens the file for every target. As a fallback use `"tokenEnv":"WDW_SCHEDULE_TOKEN_TEAM"`
instead of `tokenFile`, with a distinct worker-only environment variable starting with
`WDW_SCHEDULE_TOKEN_` and ending in uppercase letters, digits or underscores. Inject it via
the service manager or a worker environment override. Environment values are visible to
container inspectors and changing them requires recreating the worker.

New targets are due on startup. Checks run serially in deadline order, with a random
1–5 second pause between targets. Allow for queue and replay time. Each check reads project
metadata and the current branch head under a shared 20-second deadline. Matching results
skip the clone. User requests take priority over pending scheduled jobs and can reclaim the
last queue slot. A running job keeps its slot until completion or timeout. After completion,
the next deadline is one interval away. Each consecutive failure doubles the delay up to
24 hours. A restart skips missed intervals. An interrupted check retries immediately if
the target had no prior consecutive failures. Otherwise the interruption counts as another
failure and increases the delay. Changing the interval makes targets due again while
preserving existing retention protection until the next check or its original expiry.

Successful checks extend [retention](accuracy-and-privacy.md#privacy-what-is-stored)
for the current result through the next due time plus 15 minutes. A delayed or failed check
can let it expire. A later successful check rebuilds any missing result. Removing the target
and restarting drops this protection and its status.

## Images

Published by the [Images workflow](../.github/workflows/images.yml) to the GitHub Container
Registry, for `linux/amd64` and `linux/arm64`:

| Image | Tags |
|---|---|
| `ghcr.io/guillaume-lombardo/whodidwhat-web` | `1.2.0`, `1.2`, `1`, `latest` for a release tag `v1.2.0` (pre-releases such as `v1.3.0-rc.1` get only their own tag); `main` and `sha-<short>` for commits on `main` (when several land during one build, the ones in between may get no `sha-` tag) |
| `ghcr.io/guillaume-lombardo/whodidwhat-worker` | the same |

Run the same tag for both images. Pin a release (`WDW_IMAGE_TAG=1.2.0`) in production;
`main` follows the development branch. Before the first release, only `main` and `sha-…` exist.

The packages are public: pulling needs no `docker login`.

**Building the images yourself** (any architecture, or a fork) uses the overlay
[`compose.build.yaml`](../compose.build.yaml):

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build --wait
```

It tags them `whodidwhat-web:local` and `whodidwhat-worker:local`, built with `WDW_UID`/`WDW_GID`
as the owner of `/data`. Set `WDW_LOCAL_IMAGE_TAG` to give these local builds a separate tag.

### Base image and updates

The web, worker and engine-test builds use [Red Hat UBI 10 Node.js 24 Minimal][ubi-node]
on both architectures. This supplies Node.js and the system CA bundle in a smaller base
than the standard Node.js 24 builder image. The build stages install Corepack to run the
workspace's pinned pnpm. The worker and engine-test also install the UBI RPM
`git-core-2.52.1-1.el10_3` with `microdnf` and check for `git version 2.52.1` during the build.

All stages use the same release tag and multi-platform index digest:

```text
registry.access.redhat.com/ubi10/nodejs-24-minimal:10.3-1796662504@sha256:5b57e7c21c0bc05aa91c17c0029b38a95becde7b8db853e18e78dbfb21847102
```

To update the base, select a release tag in the catalog and run
`docker buildx imagetools inspect registry.access.redhat.com/ubi10/nodejs-24-minimal:<release-tag>`.
Check that the index has `linux/amd64` and `linux/arm64` manifests, then update the tag and index
digest together in both Dockerfiles. If the UBI repositories have replaced the pinned RPM, check
the available `git-core` release with `microdnf repoquery git-core` on both architectures and
update the worker's RPM pin. If the Git version changes, update `PINNED_GIT_VERSION` and bump
`ALGO_VERSION` in `packages/core/src/version.ts`. Add an `ALGO_FINGERPRINTS` entry for the new
version and reuse the previous fingerprint if the git commands are unchanged. Run
`pnpm test:engine:image`, `scripts/smoke-compose.sh` and the multi-platform builds before
releasing the update.

The public base image can be pulled anonymously. For builds behind a corporate proxy, allow
`registry.access.redhat.com` for base image pulls, Docker Hub for the BuildKit frontend
(`docker/dockerfile:1`), `cdn-ubi.redhat.com` for UBI packages and `registry.npmjs.org` for
Node.js dependencies. Configure the proxy for the container engine and the builder. For HTTPS
inspection, make the proxy CA trusted by the host and builder for image pulls and by the
build stages that download RPMs and npm packages. See [Docker's CA certificate guide][docker-ca].
If your organization mirrors the Red Hat registry, pass
`--build-arg NODE_IMAGE=<mirror-image>:<release-tag>@<index-digest>` with the verified index in
your mirror. Keep proxy credentials out of the Dockerfiles and image layers.

[docker-ca]: https://docs.docker.com/engine/network/ca-certs/
[ubi-node]: https://catalog.redhat.com/en/software/containers/ubi10/nodejs-24-minimal/67f6293d54e0fce2e7d33535

## Docker Compose and Podman

[`compose.yaml`](../compose.yaml) works with Docker Compose v2 and with `podman compose`
(Podman 4.7+ with the `docker-compose` provider, or `podman-compose`):

- web starts once the worker is healthy (the worker creates and migrates the database first);
- the worker's port is never published; web reaches it on the compose network with
  `WORKER_INTERNAL_SECRET`;
- both containers run as the same non-root UID/GID; the worker has a memory and process limit.

Useful commands:

```sh
docker compose ps                     # health of both services
docker compose logs -f web worker     # logs (never contain tokens)
curl -fsS http://127.0.0.1:3000/whodidwhat/api/health   # with BASE_PATH=/whodidwhat
docker compose down                   # stop (keeps the data volume)
```

### Podman (rootless)

Tested rootless with Podman 5 and the `docker-compose` provider:

```sh
systemctl --user enable --now podman.socket   # the docker-compose provider talks to it
podman compose up -d --wait
```

- The containers' UID 10001 maps to a subordinate UID of your user (`/etc/subuid` needs a range
  of at least 10002 IDs, 65536 by default). A named volume just works.
- A bind mount instead of the named volume must belong to that mapped UID:
  `podman unshare chown 10001:10001 ./data` (and add `:Z` to the mount on SELinux hosts).
- To start at boot, use `loginctl enable-linger <user>` and a systemd user unit or Quadlet that
  runs `podman compose up -d`.

### UID and GID

The published images run as UID/GID 10001 and own `/data` as such; a new named volume takes that
ownership. To run as another UID/GID (`WDW_UID`/`WDW_GID`, e.g. to match a bind-mounted
directory's owner), either build the images yourself (above), or give the volume to that user
once:

```sh
docker compose run --rm --no-deps --user 0 worker chown -R "${WDW_UID}:${WDW_GID}" /data
```

Web and worker must always run with the same UID/GID (web writes the *People & teams* table and
SQLite's WAL files in the same directory).

## Data volume, backup and restore

The `data` volume holds `whodidwhat.sqlite` (plus `-wal` and `-shm` files while running) and
`clones/` (temporary). Keep it on a **local disk**: SQLite in WAL mode needs shared memory and
file locks that network file systems (NFS, SMB, some cloud volumes) do not provide.

What is worth backing up: *People & teams* (the work of your users). Analyses can be recomputed
and follow the configured retention. Each user can also export their own configuration with
*Export JSON*.

**Backup** (online, consistent, while the stack runs):

```sh
docker compose exec -T worker node -e "new (require('node:sqlite').DatabaseSync)('/data/whodidwhat.sqlite',{readOnly:true}).exec(\"VACUUM INTO '/data/backup.sqlite'\")"
docker compose cp worker:/data/backup.sqlite "./whodidwhat-$(date +%F).sqlite"
chmod 600 "./whodidwhat-$(date +%F).sqlite"   # it holds names and email addresses
docker compose exec -T worker rm /data/backup.sqlite
```

The backup holds personal data (names and emails): store it accordingly. With the stack
stopped, copying `whodidwhat.sqlite` out of the volume is also a valid backup.

**Restore** (replaces the current database):

```sh
docker compose stop web worker
docker compose run --rm --no-deps -T -v "$PWD/whodidwhat-2026-12-08.sqlite:/restore.sqlite:ro" \
  worker sh -c 'rm -f /data/whodidwhat.sqlite-wal /data/whodidwhat.sqlite-shm && cp /restore.sqlite /data/whodidwhat.sqlite'
docker compose up -d --wait
```

The worker migrates a restored older database at start. Restoring into a version older than the
one that made the backup is not supported.

## Upgrading

**From 0.3.0 to 0.3.1**, [back up the database](#data-volume-backup-and-restore) before the
worker runs its migrations and upgrade web and worker together. The worker recalculates
analyses on demand because `ALGO_VERSION` changed from 2 to 3. Component rules
(`WDW_COMPONENTS`) and scheduled refreshes (`WDW_SCHEDULE`) are off by default.

If `WDW_EXCLUDE_PATHS` is unset or empty, the worker now excludes files such as `*.json`,
`*.txt` and `*.csv`, which can change ownership and churn totals. Set `WDW_EXCLUDE_PATHS=none`
before upgrading to keep the previous default exclusions.

```sh
docker compose pull            # with WDW_IMAGE_TAG set to the new release
docker compose up -d --wait
```

- Back up first: the worker migrates the database when it starts (forward only), before web
  starts. Read the release notes for anything else.
- Upgrade web and worker together. The refresh migration adds a job flag and the internal
  job request now requires the numeric GitLab user id. Allow room for the temporary clone
  and both sets of analysis rows while a refresh runs.
- Sessions survive an upgrade (same `SESSION_SECRET`); running analyses are marked *Interrupted*
  and can be started again.
- When a release changes `algoVersion` or `rulesHash` (shown in the footer), existing analyses
  are no longer shown and branches are analysed again on demand. Old analyses expire according
  to the configured retention. With `never`, analyses of the same head under earlier rules
  can stay until a newer head is observed or the data is erased. *People & teams* are unaffected.
- To go back, run the previous tag with the backup taken before upgrading.

## Reverse proxy and HTTPS

Serve whodidwhat over HTTPS: the session cookie is `Secure` (browsers drop it over plain http,
except on `localhost`), `HttpOnly`, `SameSite=Lax` and limited to `Path=<BASE_PATH>`.

**What the app expects from the proxy:**

- **Forward the path unchanged** (`/whodidwhat/...` stays `/whodidwhat/...`): do not strip the
  prefix. Set `BASE_PATH` to that prefix. The app answers `<BASE_PATH>` itself and redirects
  `<BASE_PATH>/` to it.
- **`Host` or `X-Forwarded-Host` = the host the browser sees, port included**, and
  **`X-Forwarded-Proto` = the scheme the browser sees** (`https`). Every change (sign-in,
  sign-out, analysis, *People & teams*) checks that the browser's `Origin` equals them; with
  chained proxies the first value of each header is used.
- **`X-Forwarded-For`** appended by the proxy, with `WDW_TRUSTED_PROXY_HOPS` = number of proxies,
  and the web port reachable by the proxy only (`WDW_WEB_BIND=127.0.0.1` with a local proxy, the
  compose network with a proxy in the same project, or a firewall).
- Request bodies up to about 1 MB (*People & teams* import) and responses that may take 20 s (a
  combined dashboard waiting on GitLab).
- Give whodidwhat its own host name if you can: the cookie path scopes the cookie, but other
  applications on the same host share the origin.

The app sends `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `Referrer-Policy: same-origin`
and `X-Content-Type-Options: nosniff`; add HSTS at the proxy if you want it.

Examples, runnable as compose overlays: the proxy joins the compose network and reaches
`web:3000`, the web port stays on the host's loopback, and the overlay sets
`BASE_PATH=/whodidwhat` and `WDW_TRUSTED_PROXY_HOPS=1` unless `.env` sets them. HSTS lines are
included, commented out: uncomment them once HTTPS works for the whole host (browsers then
refuse plain http for it). None of them gets access to the Docker socket.

| Proxy | Files | Run |
|---|---|---|
| Caddy (automatic HTTPS) | [`deploy/caddy/Caddyfile`](../deploy/caddy/Caddyfile), [`compose.caddy.yaml`](../deploy/caddy/compose.caddy.yaml) | `WDW_SITE_ADDRESS=whodidwhat.example.com docker compose -f compose.yaml -f deploy/caddy/compose.caddy.yaml up -d` |
| nginx | [`deploy/nginx/whodidwhat.conf`](../deploy/nginx/whodidwhat.conf), [`compose.nginx.yaml`](../deploy/nginx/compose.nginx.yaml) | certificate in `deploy/nginx/tls/`, then `docker compose -f compose.yaml -f deploy/nginx/compose.nginx.yaml up -d` |
| Traefik v3 (Let's Encrypt) | [`deploy/traefik/whodidwhat.yaml`](../deploy/traefik/whodidwhat.yaml) (route, file provider), [`compose.traefik.yaml`](../deploy/traefik/compose.traefik.yaml) | host name in `whodidwhat.yaml`, then `WDW_ACME_EMAIL=you@example.com docker compose -f compose.yaml -f deploy/traefik/compose.traefik.yaml up -d` |

`WDW_PROXY_HTTP_PORT` / `WDW_PROXY_HTTPS_PORT` change the host ports (default 80 and 443). With a
proxy already running on the host, use its part only:

**nginx** (on the host, web published on `127.0.0.1:3000`):

```nginx
location = /whodidwhat { proxy_pass http://127.0.0.1:3000; }
location /whodidwhat/  { proxy_pass http://127.0.0.1:3000; }   # no trailing slash: keeps the prefix
proxy_set_header Host              $http_host;                  # $http_host keeps the port
proxy_set_header X-Forwarded-Host  $http_host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
client_max_body_size 2m;
```

**Caddy** (defaults already forward the right headers):

```caddy
whodidwhat.example.com {
	@whodidwhat path /whodidwhat /whodidwhat/*
	reverse_proxy @whodidwhat 127.0.0.1:3000
}
```

**Traefik**: add [`deploy/traefik/whodidwhat.yaml`](../deploy/traefik/whodidwhat.yaml) to its
file provider, with the service URL `http://127.0.0.1:3000`, and the names of your HTTPS entry
point (`entryPoints`, `websecure` in the example) and certificate resolver (`tls.certResolver`,
`le`); no `StripPrefix` middleware. With
the Docker provider instead, the same rule goes in labels of the `web` service; prefer a socket
proxy that only allows reading containers to mounting the Docker socket in an internet-facing
container (`:ro` does not limit the API).

Behind a second proxy or a load balancer that terminates TLS before nginx, make sure the
`X-Forwarded-Proto` that reaches the app says `https` (nginx: forward the incoming header instead
of `$scheme`), and count both proxies in `WDW_TRUSTED_PROXY_HOPS`.

## GitLab side

### Tokens

Each user signs in with their own token; it decides what they see. Accepted: personal, group or
project access tokens, classic or fine-grained, with:

- `read_api`: list groups, projects and branches, check access on every read;
- `read_repository`: download the code (the worker clones with the user's token).

`api` implies both for personal tokens. The rights are read from
`GET /personal_access_tokens/self`; when that is unavailable (fine-grained tokens, older GitLab),
they are probed (list a project, then read its git refs). A token missing one is refused with a
message naming it. Group and project access tokens act as their bot user: every token of that bot
shares one *People & teams* configuration. Advise users to give the token an expiry date; a
revoked token ends the session at the next call.

### Allow the server's IP (Rack::Attack)

All git clones (and the sign-in's code-access probe) come from the server's IP with HTTP Basic
authentication. If GitLab's failed-authentication ban for git over HTTP is enabled, a few refused
clones (expired token, missing `read_repository`) can ban that IP for everyone, for the ban
duration. Add the server's IP to the allowlist:

- Omnibus (`/etc/gitlab/gitlab.rb`), then `gitlab-ctl reconfigure`:

  ```ruby
  gitlab_rails['rack_attack_git_basic_auth'] = {
    'enabled' => true,
    'ip_whitelist' => ['127.0.0.1', '203.0.113.10'],   # add the whodidwhat server's IP
    'maxretry' => 10, 'findtime' => 60, 'bantime' => 3600
  }
  ```

- Source installs: `rack_attack.git_basic_auth.ip_whitelist` in `gitlab.yml`; Helm chart:
  `global.rackAttack.gitBasicAuth` (or the equivalent setting of your version).

The IP GitLab sees is the server's outbound address (or that of a NAT or proxy in between).

### API rate limits

Interactive API calls use the viewer's own token from the server's IP, so GitLab's
*authenticated API rate limit* applies per user, and any per-IP limit applies to all users
together. whodidwhat keeps the volume low: access checks are cached 5 minutes per user, project
and branch (refusals too, for *People & teams*), a combined dashboard checks at most 6 projects
at a time, and a sign-in makes about 3–6 calls. A user opening *People & teams* on an instance
with many analysed branches triggers up to 200 checks the first time. Opening a saved selection
or favourite always checks the branches afresh and fetches each accessible project's name
(up to 200 branches, six at once). The app limits saved opens separately to 15 per user
and 150 overall per minute. If GitLab answers `429`,
the app says "GitLab is rate limiting requests; retry later."; raise the limits in
*Admin → Settings → Network → User and IP rate limits*, or exempt the server's IP if your GitLab
allows it.

### GitLab behind a private CA

Mount the CA bundle in both containers and point both apps at it, with an override file next to
`compose.yaml` (`compose.override.yaml` is read automatically):

```yaml
services:
  web:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/whodidwhat/ca.pem
    volumes:
      - ./ca.pem:/etc/whodidwhat/ca.pem:ro
  worker:
    environment:
      WDW_GIT_CA_FILE: /etc/whodidwhat/ca.pem
      NODE_EXTRA_CA_CERTS: /etc/whodidwhat/ca.pem
    volumes:
      - ./ca.pem:/etc/whodidwhat/ca.pem:ro
```

## Troubleshooting

Start with `docker compose ps`, `docker compose logs web worker` and
`curl http://127.0.0.1:3000<BASE_PATH>/api/health` (version, `algoVersion` and `rulesHash` of the
running build: give them when you report a problem).

### The stack does not start

| Symptom | Cause and fix |
|---|---|
| `required variable SESSION_SECRET is missing a value` (or `WORKER_INTERNAL_SECRET`, `GITLAB_DEFAULT_URL`) from compose | Set it in `.env`. |
| web exits with `whodidwhat: invalid configuration: …` (exit 78) | The message names the variable: a secret shorter than 32 characters or equal to the other one, an invalid URL, `GITLAB_DEFAULT_URL … is not in GITLAB_ALLOWED_HOSTS`, an `http://` instance without the development flag, a bad flag or number. |
| web exits with `BASE_PATH must be empty or /segment(/segment)* …` (exit 64) | Use `/whodidwhat`, not `whodidwhat` or `/whodidwhat/`. |
| worker exits with `worker: WDW_SCHEDULE …` | Check [scheduled refresh](#scheduled-refresh), including the exact allowlist, distinct targets and secret references. |
| worker exits with `worker: WDW_COMPONENTS …` | Check the [entry syntax and limits](#component-rules) or clear the setting. |
| worker exits with `worker: WDW_EXCLUDE_PATHS …` | Fix the named pattern or list limit. Use `none` for only the built-in exclusions, or an empty value for the default list. |
| worker exits with `worker: WORKER_INTERNAL_SECRET must be set …` or `… must be an integer from …` | Fix the named variable. |
| worker unhealthy, `/health` shows `"dataDir": false` | `/data` not writable by `WDW_UID`/`WDW_GID`: see [UID and GID](#uid-and-gid). |
| web waits forever for the worker | The worker is unhealthy: `docker compose logs worker`. |
| `pull access denied` / `unauthorized` from ghcr.io | Log in to ghcr.io (see [Images](#images)), or the tag does not exist (`latest` exists only after the first release: use `main`). |
| Podman: containers unhealthy although the apps run | Use the `compose.yaml` of this version (its health checks avoid spaces, which Podman's Docker-compatible API splits). |

### Sign-in and access

| Symptom | Cause and fix |
|---|---|
| "… is not an allowed GitLab instance on this server." | Add the instance to `GITLAB_ALLOWED_HOSTS`, exactly as users type it (sub-path included); restart both containers. |
| "This token is missing the read_api / read_repository scope." | Create a token with both scopes (see [Tokens](#tokens)). |
| "GitLab rejected the token: it is invalid, expired or revoked." | New token. |
| "The GitLab instance answered with a redirect …" | `GITLAB_DEFAULT_URL` is not the exact base URL (http vs https, missing or extra sub-path, old host name). |
| "Could not reach the GitLab instance …" / "too slow" | DNS, firewall or proxy between the server and GitLab; for a private CA see above. |
| `403 bad_origin`, "Request refused: cross-origin request." on sign-in or any change | The proxy does not forward `Host`/`X-Forwarded-Host` with the port the browser uses, or `X-Forwarded-Proto` says `http` while the browser uses https (TLS terminated by another proxy). See [Reverse proxy](#reverse-proxy-and-https). |
| Signed in, then immediately signed out (or every page asks to sign in again) | The cookie is not sent back: plain http without `localhost` (use HTTPS), or `BASE_PATH` differs from the path the browser uses. |
| `429` "Too many sign-in attempts" for everyone | Behind a proxy with `WDW_TRUSTED_PROXY_HOPS=0` all clients share one budget: set it to the number of proxies. |

### Analyses

| Symptom | Cause and fix |
|---|---|
| "GitLab refused to let the token download the code (read_repository needed)." for every user and project | The server's IP is probably banned by GitLab's Rack::Attack after failed git authentications: allow it (see [above](#allow-the-servers-ip-rackattack)) and wait for the ban to expire (or clear it on GitLab). For a single user: their token lacks `read_repository` or code access. |
| "The repository is larger than the size this server accepts." / "Not enough free disk space …" / "… longer than the time limit." | Raise `WDW_MAX_REPO_MB`, free space (or lower `WDW_MIN_FREE_MB`), raise `WDW_JOB_TIMEOUT_MINUTES`. Such a failure is not retried for 15 minutes. |
| `429 worker_busy` or `retry_limit` when starting an analysis | 50 jobs waiting at most, 3 per user, 10 retries of failed analyses per user and hour: wait, or raise `WDW_WORKER_CONCURRENCY` to 2 if the server has the CPU and memory. |
| Analyses disabled (`worker_not_configured`) | `WORKER_INTERNAL_SECRET` is not set for web. |
| Scheduled refresh failed | Match the one-based target number in worker logs to the projects in configuration order. Check the mounted file and permissions for `token_unavailable`, expiry for `token_rejected`, role and project or branch existence for `access_denied` or `not_found`. For `redirect`, check the base path. For `api_timeout`, `unreachable`, `gitlab_error` or `rate_limited`, check GitLab availability, TLS and limits. A `head_changed` clone is discarded. A `displaced` job gave its slot to a user. Wait for the next check. |
| `clone_failed` in worker logs | Git exit status appears when available. Check DNS for `cause=dns`, routing or proxy for `connection_failed` or `connection_lost`, CA trust for `tls_certificate`, GitLab for `server_5xx` or `rate_limited`, disk space for `disk_full` and the worker image for `git_missing`. These are hints from Git diagnostics. For `unknown`, check server-side logs. Raw Git output is discarded. |
| *Interrupted* | The worker restarted (upgrade, out of memory: check `WDW_WORKER_MEM_LIMIT`); start it again. |
| "GitLab is rate limiting requests; retry later." | See [API rate limits](#api-rate-limits). |

### Database

| Symptom | Cause and fix |
|---|---|
| `database is locked` / `SQLITE_BUSY` in the logs, or "not available yet" errors | The volume is on a network file system (move it to a local disk), two stacks share the same volume (use one `COMPOSE_PROJECT_NAME` per stack), or another process holds a write transaction on the file (a `sqlite3` shell left open): close it. Waits up to 5 s are normal. |
| "Analyses are not available yet: the worker has not started." | The database file does not exist yet: the worker is not healthy, or web and worker do not share the volume. |
| `worker: vacuum skipped: …` at start | Harmless: the one-time switch to incremental vacuum is retried at the next start. |

### Sub-path

| Symptom | Cause and fix |
|---|---|
| `404` at `https://host/whodidwhat` | `BASE_PATH` is empty while the proxy forwards `/whodidwhat`, or the proxy routes only `/whodidwhat/` (add the exact path too). |
| Page loads without styles or scripts, `/_next/...` requests in `404` | The proxy strips the prefix (nginx `proxy_pass http://upstream/;` with a trailing slash, Traefik `StripPrefix`, Caddy `handle_path`): forward the path unchanged. |
| Redirect loop on `/whodidwhat/` | The proxy itself redirects `/whodidwhat` to `/whodidwhat/`: remove that rule, the app does it the other way. |
| Health check fails after changing `BASE_PATH` | Recreate the container (`docker compose up -d`): the path is applied at start. |
