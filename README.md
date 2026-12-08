# whodidwhat

Self-hosted web app to see quickly who wrote what in GitLab repositories and groups:
surviving lines (line ownership) over time per author, team, language and project, plus churn.

Status: under construction. See [docs/PLAN.md](docs/PLAN.md) for the design and
[docs/ROADMAP.md](docs/ROADMAP.md) for progress.

## Layout

| Path | Content |
|---|---|
| `packages/core` | Replay engine (ownership per line, churn, rules, `git blame` oracle) and the `wdw-replay` CLI |
| `apps/worker` | Worker service (lot 1: health endpoint only); its image pins git |
| `apps/web` | Next.js App Router web app: GitLab sign-in, group/project picker, branch selector, health route |
| `compose.yaml` | web + worker, shared data volume, same UID/GID |

Requirements: Node 24, pnpm (via `corepack enable`), git, Docker or Podman for the images.

```sh
corepack enable
pnpm install
pnpm lint && pnpm typecheck && pnpm build && pnpm test
```

## Replay engine CLI

`wdw-replay` analyses one branch of a **bare** repository at one commit and streams NDJSON records:
`analysis` (algoVersion, rulesHash, git version, analysed sha), `identity`, `commit` (one per
first-parent commit), `ownership_delta`, `verify`, `churn_day`, `final_ownership`, `stats`. The
records have the shape of the tables in PLAN §2.

```sh
pnpm --filter @whodidwhat/core build
git clone --bare --single-branch --branch main https://gitlab.com/gitlab-org/cli.git cli.git
node packages/core/dist/cli.js cli.git --branch main --jobs 4 --out analysis.ndjson
# Compare ownership with `git blame --porcelain <commit>` at 5 evenly spaced commits:
node packages/core/dist/cli.js cli.git --branch main --verify --verify-points 5 --no-churn > /dev/null
```

Options: `--sha <sha>` (analyse that commit instead of the branch head), `--jobs <n>` (concurrent
blames, default 4), `--verify`, `--verify-points <n>`, `--verify-all`, `--no-churn`, `--out <file>`.
Exit code 1 when verification finds mismatches. A summary (commits, merges, blames, duration, peak
RSS) is printed on stderr. In the worker image the CLI is installed as `wdw-replay`; run it as the
owner of the mounted repository (git refuses repositories owned by another user):

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/cli.git:/repo.git:ro" whodidwhat-worker:local wdw-replay /repo.git --branch main --verify
```

The engine applies the rules of PLAN §1 exactly (first-parent timeline, full-file blame on merges
and binary → text transitions, mailmap of the analysed revision, attributes disabled, binary =
NUL in the first 8000 bytes, symlinks and submodules never tracked). All git commands live in
`packages/core/src/git/commands.ts`; a test pins their fingerprint to `ALGO_VERSION`, so changing a
command requires bumping the version. Documented approximations: in churn, a type change
(symlink ↔ file) counts only the regular-file side of git's numstat; blobs over
`core.bigFileThreshold` (pinned to git's default, 512 MiB) are binary for git and therefore for the
engine and the oracle. git always reads `$GIT_DIR/info/attributes`, so the CLI refuses a repository
whose `info/attributes` defines attributes: analyse a clean clone.

## Web app: sign-in and selection

![Sign-in (light)](docs/screenshots/login-light.png)
![Picker (dark)](docs/screenshots/picker-dark.png)

- **Sign-in:** choose an allowed GitLab instance and paste a token (personal, group or project
  access token, classic or fine-grained) with `read_api` and `read_repository`. The token's user
  and rights are checked with `GET /user` and `GET /personal_access_tokens/self`; when that
  endpoint is unavailable or the token is fine-grained, the rights are probed (list a project, then
  fetch its git refs). A token missing a right is refused with a message naming it.
- **Session:** the token lives only in an encrypted, authenticated cookie (JWE `dir` + A256GCM, key
  derived from `SESSION_SECRET` with HKDF): `HttpOnly`, `Secure`, `SameSite=Lax`,
  `Path=<BASE_PATH>` (`/` at the root), 8 hours. It is never written to disk, a database or the
  logs. Every mutation (sign-in, sign-out) requires a same-origin `Origin` header.
- **GitLab calls** go through one client (`apps/web/lib/gitlab/client.ts`): base URL from the
  session, 10 s timeout, pagination, redirects never followed (a redirect is reported as an error),
  normalized errors without the token.
- **Selection:** group tree (subgroups and projects, server-side search, "Load more"), "Your
  projects" (membership), checking a group selects all its projects (up to 200), branch per
  project (default preselected, server-side search). Subgroups shared without their parent group
  appear as roots. The selection lives in the URL (`?i=<instance>&p=<project id>:<branch>&p=...`)
  so the link can be shared; each colleague's page re-reads it with their own token and flags
  projects they cannot see or branches that no longer exist. A link made on another instance is
  not opened (project ids are per instance). The per-project status shows "To compute" until
  analyses arrive (lot 3).

## Configuration (web)

| Variable | Required | Meaning |
|---|---|---|
| `SESSION_SECRET` | yes | Random string of at least 32 characters (`openssl rand -base64 48`). The web app refuses to start without it. Changing it signs everybody out. |
| `GITLAB_DEFAULT_URL` | yes | Instance preselected at sign-in: `https://gitlab.example.com`, a bare host, or a base URL with a sub-path (`https://example.com/gitlab`). |
| `GITLAB_ALLOWED_HOSTS` | no | Instances users may sign in to, comma or space separated hosts or base URLs. Default: `GITLAB_DEFAULT_URL` only; when set it must contain it. |
| `WDW_ALLOW_HTTP_GITLAB` | no | `true` for tests and local development only: accepts `http://` GitLab instances. Default `false` (HTTPS only). |
| `WDW_INSECURE_COOKIE` | no | `true` for local development over `http://` only: drops the session cookie `Secure` attribute. Default `false`. |
| `WDW_TRUSTED_PROXY_HOPS` | no | Number of reverse proxies in front of the app that append to `X-Forwarded-For` (default `0`). Used to tell clients apart for the sign-in rate limit; with `0` the header is ignored (client-controlled) and all clients share one budget. When set, only the proxies may reach the web port (`WDW_WEB_BIND=127.0.0.1` with a local proxy, or a firewall), otherwise a client connecting directly chooses its own address. |
| `BASE_PATH` | no | Sub-path behind a reverse proxy (see below). |

Behind a reverse proxy, forward `Host` (or `X-Forwarded-Host`) and `X-Forwarded-Proto`: the
Origin check compares the browser's `Origin` with them.

Deployment notes:

- Sessions are stateless: signing out clears the cookie in that browser, but a copy of the cookie
  stays valid until it expires (8 h). Revoke the GitLab token to cut access immediately; rotating
  `SESSION_SECRET` signs everybody out.
- The cookie is scoped to `BASE_PATH` (a path, not an origin boundary): give whodidwhat its own
  host, or share the host only with applications you trust.
- Pages are sent with `X-Frame-Options: DENY`, `frame-ancestors 'none'` and
  `Referrer-Policy: same-origin`.
- Sign-in is rate limited in memory: 10 attempts per minute per client, 30 per minute overall
  (`429` with `Retry-After`). Every GitLab call is made from the server's IP, and the sign-in may
  check code access over git HTTP (at most 3 repositories, answers cached 5 minutes per token).
  GitLab bans IPs after repeated failed git authentications (Rack::Attack), which would also
  break the worker's clones: add the server's IP to `gitlab_rails['rack_attack_git_basic_auth']`
  `ip_whitelist` (Omnibus `gitlab.rb`, or `rack_attack.git_basic_auth.ip_whitelist` in
  `gitlab.yml`).
- GitLab calls are bounded: 10 s per request, 20 s per sign-in or API route overall.

## Tests

- `pnpm test` runs every package's Vitest suite. The web suite runs the API routes, the GitLab
  client and the token checks against a fake GitLab (`apps/web/test/support/fake-gitlab.ts`,
  served under a sub-path).
- `pnpm test:e2e` builds the web app with `BASE_PATH=/whodidwhat` and runs the Playwright suite
  (Chromium; `pnpm --filter @whodidwhat/web exec playwright install chromium` once) against the
  same fake GitLab. `WDW_SCREENSHOTS_DIR=<dir>` also writes the light and dark screenshots.
- Live GitLab tests (`apps/web/test/live-gitlab.test.ts`) run only locally, when
  `WDW_TEST_GITLAB_TOKEN` is set to a read-only token (`read_api`, `read_repository`) of
  `WDW_TEST_GITLAB_URL` (default `https://gitlab.g1lom.xyz`); they are skipped otherwise and
  never run in CI. They print counts only. Engine and oracle tests compare with `git blame`
  and only run when the local git is the pinned version (2.47.3); otherwise they are skipped.
- The authoritative engine run is in the worker image, with the pinned git:

  ```sh
  pnpm test:engine:image   # docker build --target engine-test … && docker run --rm …
  ```

- Fixtures are generated by script (`packages/core/test/fixtures`), deterministic (fixed identities
  and dates), and analysed as bare clones: renames, merge-commit MRs, conflicts, merge result equal
  to the second-parent blob, same line on both sides, squash, fast-forward, binaries, text ↔
  binary with a common line, `.gitattributes` (`-diff`, `binary`) ignored, symlinks, submodules,
  type changes, mode changes, no-EOL, CRLF, quoted and non-UTF-8 paths, empty commits,
  exclusion-crossing renames, `.mailmap`. Ownership is checked against `git blame --porcelain` at
  every first-parent commit; the ambiguous fixture (identical files renamed together) states its
  expected owners explicitly.

## Running with Docker / Podman Compose

```sh
export SESSION_SECRET="$(openssl rand -base64 48)" GITLAB_DEFAULT_URL=https://gitlab.example.com
docker compose up -d --build --wait      # or: podman compose up -d --build
# http://localhost:3000
BASE_PATH=/whodidwhat docker compose up -d --wait   # served under http://localhost:3000/whodidwhat
```

The session cookie carries `Secure`: browse over HTTPS (a TLS reverse proxy), or `localhost`,
which browsers treat as secure.

Variables: the web configuration above (`SESSION_SECRET` and `GITLAB_DEFAULT_URL` are required by
compose), `BASE_PATH` (sub-path behind a reverse proxy, read at container start; empty or
`/segment(/segment)*` with `[A-Za-z0-9._-]`), `WDW_WEB_PORT` (host port, default 3000), `WDW_WEB_BIND` (host
interface of that port, default `0.0.0.0`; `127.0.0.1` when the reverse proxy runs on the same host), `WDW_UID` /
`WDW_GID` (UID/GID of both containers, default 10001). Both services use the `data` volume mounted
at `/data`; the web service starts once the worker is healthy.

`scripts/smoke-compose.sh` starts the stack at the root and under `BASE_PATH=/whodidwhat` and checks
health, the sign-in page, its `_next` assets, the trailing-slash redirect, the Origin and allowlist
checks of the sign-in route, and that the web image refuses to start without `SESSION_SECRET`
(run in CI).
