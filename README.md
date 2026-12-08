# whodidwhat

Self-hosted web app to see quickly who wrote what in GitLab repositories and groups:
surviving lines (line ownership) over time per author, team, language and project, plus churn.

Status: under construction. See [docs/PLAN.md](docs/PLAN.md) for the design and
[docs/ROADMAP.md](docs/ROADMAP.md) for progress.

## Layout

| Path | Content |
|---|---|
| `packages/core` | Replay engine (ownership per line, churn, rules, `git blame` oracle) and the `wdw-replay` CLI |
| `apps/worker` | Worker service: internal API, job queue, hardened clone, analysis, SQLite storage (owns the migrations); its image pins git |
| `apps/web` | Next.js App Router web app: GitLab sign-in, group/project picker, branch selector, analysis status and launch, single-project dashboard |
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
  not opened (project ids are per instance). Each selected branch shows its analysis status
  (see below).

## Analyses and dashboard

![Dashboard (light)](docs/screenshots/dashboard-light.png)
![Dashboard (dark)](docs/screenshots/dashboard-dark.png)

- **Status per branch** in the selection: *Ready* (an analysis of the branch's current head is
  stored; "Open dashboard"), *Queued* / *Computing* (phase and commits replayed, refreshed every
  2 s), *To compute* ("Analyze"), *Failed* (with the reason, "Retry"), *Interrupted* (the worker
  restarted), *No access*.
- **Analyze** sends the job to the worker with the viewer's token. The worker clones the branch
  (see Security below), reads the cloned sha, runs the replay engine on exactly that sha and
  publishes the result atomically. The same branch at the same head is analysed once, whoever
  asks (each requester's job clones with their own token, then joins the shared analysis).
- **Access check on every read** of a status, a progress or a dashboard:
  `GET /projects/:id/repository/branches/:branch` with the viewer's own token, cached 5 minutes
  per (HMAC of instance and token, project, branch) and dropped at sign-out; any failure denies.
  The analysis shown is the one of the head sha that call returns, never "the latest one": after a
  rebase or force-push the dashboard offers a new analysis instead of showing another commit's
  data. Analyses of older heads are deleted 15 minutes after a newer head is seen (an analysis
  published after its branch already moved waits for the next head report, or the 7-day purge).
- **Dashboard** (`/dashboard?i=<instance>&p=<project id>:<branch>`): stacked areas of surviving
  lines by person, team, git identity (mailmapped author) or language (people and teams: see
  [People & teams](#people--teams)), top 3/5/8 plus "Others", on a time axis or a
  per-commit axis; drag or scroll to zoom on a period; click a legend entry to hide it. Below, the
  churn (lines added up, removed down, per day, week or month depending on the period; time axis
  only) and a summary table (lines owned at the end of the period, share, lines added and removed
  and commits in it) follow the same dimension, legend and period. Colours follow the entity, not
  its rank; light and dark themes have their own palettes. Lines in vendored, generated and lock
  files are left out (their count is shown). Periods are UTC days; on the per-commit axis the
  period is kept as a time range, so commits made in the same second as a period edge count
  together (known limit).

### Several projects

![Combined dashboard (light)](docs/screenshots/group-dashboard-light.png)
![Combined dashboard (dark)](docs/screenshots/group-dashboard-dark.png)

- **Analyze selection** (selection panel) shows how many projects are ready (*n/N ready*, with
  the counts computing, to compute, failed and without access) and starts every branch that is
  *To compute* or *Interrupted*, one at a time and at most 3 queued or running (the worker's
  per-user limit). When the worker answers that it is busy (`429 worker_busy`) it waits and tries
  again; a launch refused for another reason (`429 retry_limit`, access) is shown on that project
  and not retried. Failed projects are retried one by one with *Retry*. Projects with a problem
  are listed with the reason at the top of the panel.
- **Combined dashboard** (`/dashboard?i=<instance>&p=<id>:<branch>&p=...`, "Open combined
  dashboard" once a project is ready): every project is checked with the viewer's token on each
  read (6 at a time, one 15 s deadline for all). The ready and readable ones are combined; the
  others are listed with their state (computing with its progress, not analysed yet with
  *Analyze missing*, failed or no access with the reason) and never counted. A token GitLab
  refuses ends the session.
- Lines are grouped by person or team (your [People & teams](#people--teams)), git identity
  (mailmapped author; the same name and email across projects is one identity), language, project
  or parent GitLab group; top 3/5/8 plus "Others"; filters on
  languages, projects and groups (each list shows the lines of its values with the other filters
  applied). Each project's lines are carried forward between its commits, then summed per day,
  week (from Monday) or month; *Auto* picks the size from the period (days up to 92 days, weeks
  up to 2 years, months beyond) and a size giving more than 4000 points falls back to a coarser
  one. Churn is summed per bucket. The period (drag under the chart, or the dates) is shared by
  both charts and the summary table (lines at the end of the period, share, lines added and
  removed in it; at most 1000 rows). The per-commit axis exists for a single project only.
- Aggregation is computed per request from the stored deltas; nothing is precomputed on disk.
  Published analyses never change, so their compact form is kept in an in-memory cache (96 MB)
  after the database confirms the analysis still exists. On 50 projects × 10,000 commits (2.1
  million delta rows, `WDW_BENCH=1 pnpm --filter @whodidwhat/web exec vitest run
  test/aggregate.bench.test.ts`): 1.9 s to read them the first time, then 4 to 23 ms per
  aggregation (by person, language or group, day to month buckets).
- The group of a project is its namespace at analysis time; analyses made before this was
  recorded show under "(unknown group)" until they are analysed again.

## People & teams

![People & teams (light)](docs/screenshots/people-light.png)
![People & teams (dark)](docs/screenshots/people-dark.png)
![Combined dashboard by team (light)](docs/screenshots/team-dashboard-light.png)
![Combined dashboard by team (dark)](docs/screenshots/team-dashboard-dark.png)

The *People & teams* screen (`/people`) merges git identities into people and puts people in
teams. Model: git identity (name and email, after the repository's mailmap) → person (0 or 1) →
teams (0 to 20).

- **What you see:** the identities of every analysed branch of the instance your token can read
  (each branch passes the same access check as a dashboard, at most the 200 most recently
  analysed), with their surviving lines. Identities of projects you cannot read never leave the
  server. People whose identities are in no analysis you can read right now stay in your list,
  marked *not seen*.
- **Actions:** select rows (search ignores accents and case), then *Merge into one person* or
  *Assign to team…* (a new name creates the team; identities in no person become a person each);
  rename a person or a team, detach an identity, remove a person from a team, delete a person
  (its identities stay, in no person) or a team. *Suggestions* offer one-click merges of
  identities and people with the same name, or the same email local part (`+tag`, dots, dashes
  and underscores ignored; generic local parts such as `noreply` or `root` are not matched),
  ignoring accents and case. *Undo last change* reverts the last change or import, once.
- **Dashboards apply it when they are read**; analyses never change. *People* groups by person
  (an identity in no person is shown as it is), *Teams* by team, *Identities* by raw git
  identity. A person in several teams is counted in their **main team** only (the first one,
  marked *main*; *Make it the main team* changes it), so the team areas add up to the same total
  as the other views. Identities and people in no team count as *Unassigned*.
- **Storage:** one configuration per GitLab user per instance (normalized instance URL, numeric
  user id), on the server in the shared SQLite database (table `people_configs`, written by the
  web app only), never in the browser. Two tabs editing at once, or a page left open after signing
  in as someone else: the change is refused and the page reloads. A group or project access token signs in as its bot user, so every token of
  that bot user shares one configuration.
- **Personal data:** the configuration holds git names and email addresses and is **not
  purged** with the analyses (7 days): it stays until you click *Delete all*, which erases the
  whole configuration from the server (the copy kept for *Undo* included; deleting people one by
  one, or importing an empty file in *Replace* mode, can still be undone, so it keeps that copy). Exporting it is an explicit action (*Export JSON*); the file
  holds the same personal data.

### JSON import and export

*Export JSON* downloads `whodidwhat-people-<host>-<date>.json`:

```json
{
  "format": "whodidwhat-people",
  "version": 1,
  "exportedAt": "2026-12-08T10:00:00.000Z",
  "instance": "https://gitlab.example.com",
  "teams": [{ "name": "Core" }],
  "people": [
    {
      "name": "Alice Martin",
      "teams": ["Core"],
      "identities": [
        { "name": "Alice Martin", "email": "alice@example.com" },
        { "name": "alice", "email": "alice.martin@corp.example" }
      ]
    }
  ]
}
```

- Validation is strict: no unknown or missing field, `version` 1 only (`exportedAt` and
  `instance` are optional and ignored on import), no control characters, team and person names
  unique ignoring case, each person with at least one identity, an identity in one person only,
  teams referenced by a person must be listed. `teams[0]` of a person is their main team.
  Identities are matched by exact name and email (email compared in lower case).
- Limits: 1 MB per file and per stored configuration, 500 teams, 5000 people, 20,000
  identities, 500 identities and 20 teams per person, names of 200 (person), 100 (team) and 256
  (identity) characters, emails of 320.
- **Merge** (default) adds the file's teams and people to yours: a person with the same name
  (ignoring case) gets the file's identities and teams added. An identity already in another of
  your people stays there and is listed in the conflict report; a person left with no identity
  is skipped. **Replace** makes the file your configuration. Both can be undone once.

### Retention

The worker deletes every analysis 7 days after it was made, with its identities, commits,
ownership deltas and churn, and the finished jobs older than 7 days; it runs at start and then
hourly, and gives the space back to the file system (`PRAGMA incremental_vacuum`; the database is
switched to incremental auto-vacuum once, at the first start of this version). A branch analysed
again gets a fresh analysis. People & teams configurations are not purged (see above).

### Security of the worker

- The web app calls the worker over the compose network only (its port is not published), with
  `Authorization: Bearer <WORKER_INTERNAL_SECRET>`. The token travels in the request body, stays in
  memory for the clone and is erased afterwards; it is never written to the database or the logs.
- The clone URL is built from the allowed instance and the project's `path_with_namespace` (each
  segment URL-encoded), never from `http_url_to_repo`. The command is
  `git clone --bare --single-branch --branch <b> --no-tags --template=` with `GIT_ASKPASS` (user =
  the token's username), `credential.helper=`, `GIT_TERMINAL_PROMPT=0`, `GIT_ALLOW_PROTOCOL=https`,
  `protocol.allow=never` except https, `http.followRedirects=false`, `core.hooksPath=/dev/null`, no
  system or global git configuration, no LFS, no submodules, no bundle URIs. git's error output is
  scrubbed of the token (raw, URL-encoded and base64 forms, and the `user:token` HTTP Basic
  pair) before it is logged; users see a short reason. The `GIT_ASKPASS` script lives in the
  worker's private temporary directory, not on the shared volume.
- Limits: job duration (`WDW_JOB_TIMEOUT_MINUTES`), clone size (`WDW_MAX_REPO_MB`, watched while
  cloning), free space left on the data volume (`WDW_MIN_FREE_MB`), 1 or 2 analyses at a time,
  at most 50 jobs waiting and 3 queued or running per GitLab user (beyond: HTTP 429, "try again
  later"). A job still waiting after 15 minutes expires and forgets the token (signing out does
  not cancel a waiting job: revoke the token in GitLab to cut it sooner). A head that failed for a
  reason a retry cannot fix (repository too large, not found, branch gone, time limit, analysis
  error) is not cloned again for 15 minutes, whoever asks; each user may retry failed or
  interrupted analyses 10 times an hour. Finished jobs are deleted after 7 days. Compose caps the worker container's memory (`WDW_WORKER_MEM_LIMIT`, default `2g`) and
  processes (256).
  Each clone lives in its own directory under `/data/clones`, deleted after the analysis; the whole
  directory is wiped when the worker starts, and jobs left `queued` or `running` by a restart
  become `interrupted`.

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
| `WORKER_INTERNAL_SECRET` | for analyses | Shared with the worker, at least 32 characters (`openssl rand -base64 48`). Without it the web app runs, but analyses are disabled. Required by compose. |
| `WORKER_URL` | no | Worker base URL, default `http://worker:8080` (the compose service). |
| `WDW_DATA_DIR` | no | Directory of the shared volume holding `whodidwhat.sqlite` (the web app reads the analyses through a read-only connection; its second, writable connection is used only for the `people_configs` table, by convention in the code, not enforced by SQLite), default `/data`. |

## Configuration (worker)

| Variable | Required | Meaning |
|---|---|---|
| `WORKER_INTERNAL_SECRET` | yes | Same value as the web app; the worker refuses to start without it. |
| `GITLAB_DEFAULT_URL`, `GITLAB_ALLOWED_HOSTS` | yes / no | Same values as the web app: the only instances the worker clones from (HTTPS only). |
| `WDW_DATA_DIR` | no | Data volume (`whodidwhat.sqlite` in WAL mode, `clones/`), default `/data`. |
| `WORKER_PORT` | no | Internal API port, default `8080`. |
| `WDW_WORKER_CONCURRENCY` | no | Analyses at the same time, `1` (default) or `2`. |
| `WDW_JOB_TIMEOUT_MINUTES` | no | Limit for one job (clone and analysis), default `30`. |
| `WDW_MAX_REPO_MB` | no | Largest clone on disk, default `2048`. |
| `WDW_MIN_FREE_MB` | no | Free space to keep on the data volume, default `1024`; a clone is refused or stopped below it. |
| `WDW_BLAME_JOBS` | no | Concurrent `git blame` processes per analysis, default `4`. |
| `WDW_WORKER_MEM_LIMIT` | no | Compose only: memory limit of the worker container, default `2g`. |
| `WDW_GIT_CA_FILE` | no | PEM bundle trusted by git for a GitLab behind a private CA (mount it in the container). |
| `WDW_ALLOW_UNPINNED_GIT` | no | `1` accepts a git version other than the image's pinned one (local development and tests only). |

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
- `pnpm test:e2e` builds the web app with `BASE_PATH=/whodidwhat` and the worker, and runs the
  Playwright suite (Chromium; `pnpm --filter @whodidwhat/web exec playwright install chromium`
  once) against the same fake GitLab. `WDW_SCREENSHOTS_DIR=<dir>` also writes the light and dark
  screenshots. The production builds carry no test mode: the fake GitLab is served over HTTPS with
  a throwaway self-signed certificate and serves real bare repositories through
  `git http-backend` (HTTP Basic with the token, like GitLab). The web app trusts that certificate
  through `NODE_EXTRA_CA_CERTS` and the worker through `WDW_GIT_CA_FILE` (the setting a GitLab
  behind a private CA needs), so the e2e run goes through the same HTTPS-only clone path as
  production; no `file://` clone and no authentication bypass exist in the code.
- Worker tests run the hardened clone against the same HTTPS git server (token never in argv,
  logs or errors; http, `file://` and `ext::` refused; redirects not followed; size, free space
  and time limits), the queue (deduplication, caps, retries, expiry, restart recovery, two jobs on one sha) and the
  internal API end to end (real clone, engine, publication).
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
export SESSION_SECRET="$(openssl rand -base64 48)" WORKER_INTERNAL_SECRET="$(openssl rand -base64 48)"
export GITLAB_DEFAULT_URL=https://gitlab.example.com
docker compose up -d --build --wait      # or: podman compose up -d --build
# http://localhost:3000
BASE_PATH=/whodidwhat docker compose up -d --wait   # served under http://localhost:3000/whodidwhat
```

The session cookie carries `Secure`: browse over HTTPS (a TLS reverse proxy), or `localhost`,
which browsers treat as secure.

Variables: the web and worker configuration above (`SESSION_SECRET`, `WORKER_INTERNAL_SECRET`
and `GITLAB_DEFAULT_URL` are required by compose), `BASE_PATH` (sub-path behind a reverse proxy, read at container start; empty or
`/segment(/segment)*` with `[A-Za-z0-9._-]`), `WDW_WEB_PORT` (host port, default 3000), `WDW_WEB_BIND` (host
interface of that port, default `0.0.0.0`; `127.0.0.1` when the reverse proxy runs on the same host), `WDW_UID` /
`WDW_GID` (UID/GID of both containers, default 10001). Both services use the `data` volume mounted
at `/data`: the SQLite database `whodidwhat.sqlite` (created and migrated by the worker, read by
the web app) and the worker's temporary `clones/`. Keep it on a local disk (SQLite WAL needs one);
the web service starts once the worker is healthy, migrations done. The worker port is not
published.

`scripts/smoke-compose.sh` starts the stack at the root and under `BASE_PATH=/whodidwhat` and checks
health, the sign-in page, its `_next` assets, the trailing-slash redirect, the Origin and allowlist
checks of the sign-in route, the shared database, the worker API refusing calls without the
secret (from inside the network) and its unpublished port, and that the web image refuses to start
without `SESSION_SECRET` and the worker without `WORKER_INTERNAL_SECRET` (run in CI).
