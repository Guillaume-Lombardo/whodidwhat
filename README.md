# whodidwhat

Self-hosted web app to see quickly who wrote what in GitLab repositories and groups:
surviving lines (line ownership) over time per author, team, language and project, plus churn.

Status: feature-complete for its first version (all lots of [docs/ROADMAP.md](docs/ROADMAP.md)
done). Documentation:

- [docs/deployment.md](docs/deployment.md): install, configuration (every variable), images,
  Docker/Podman, backup, upgrade, reverse proxy, GitLab side, troubleshooting;
- [docs/accuracy-and-privacy.md](docs/accuracy-and-privacy.md): what the numbers mean, what is
  stored and for how long;
- [docs/PLAN.md](docs/PLAN.md): the design.

## Components

To see which parts of a repository account for surviving lines, set the worker's
`WDW_COMPONENTS=Backend=apps/api/**,Frontend=apps/web/**` and request a new analysis.
Leave it empty to keep the default behaviour. The first matching label wins, with
*Other* for everything else. Equal labels combine across projects. Both dashboards can
filter, group and compare by component. The concentration table shows how ownership
is distributed among people and teams. See [definitions and limits](docs/accuracy-and-privacy.md#components-and-ownership-concentration)
and [configuration](docs/deployment.md#component-rules).

## Layout

| Path | Content |
|---|---|
| `packages/core` | Replay engine (ownership per line, churn, rules, `git blame` oracle) and the `wdw-replay` CLI |
| `apps/worker` | Worker service: internal API, job queue, hardened clone, analysis, SQLite storage (owns the migrations); its image pins git |
| `apps/web` | Next.js App Router web app: GitLab sign-in, group/project picker, branch selector, analysis status and launch, single-project dashboard |
| `compose.yaml` | web + worker from the published images, shared data volume, same UID/GID |
| `compose.build.yaml` | Overlay building the images locally instead |
| `deploy/` | Reverse proxy examples under `/whodidwhat` (Caddy, nginx, Traefik) as compose overlays |
| `.env.example` | Common Compose variables, secrets left empty |
| `.github/workflows` | `ci.yml` (lint, types, tests, e2e, engine, compose smoke), `images.yml` (multi-arch images to GHCR) |
| `docs/` | Plan, roadmap, deployment, accuracy and privacy |

Requirements: Node 24, pnpm (via `corepack enable`), git, Docker or Podman for the images.

```sh
corepack enable
pnpm install
pnpm lint && pnpm typecheck && pnpm build && pnpm test
```

## Replay engine CLI

Run `pnpm --silent benchmark` to reproduce the [replay benchmark](docs/benchmark.md) with the pinned Git.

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

The engine applies the rules of PLAN §1 exactly (first-parent timeline, full-file blame on merges,
competing rename destinations and binary → text transitions, mailmap of the analysed revision, attributes disabled, binary =
NUL in the first 8000 bytes, symlinks and submodules never tracked). All git commands live in
`packages/core/src/git/commands.ts`; a test pins their fingerprint to `ALGO_VERSION`, so changing a
command requires bumping the version. Documented approximations: in churn, a type change
(symlink ↔ file) counts only the regular-file side of git's numstat; blobs over
`core.bigFileThreshold` (pinned to git's default, 512 MiB) are binary for git and therefore for the
engine and the oracle. git always reads `$GIT_DIR/info/attributes`, so the CLI refuses a repository
whose `info/attributes` defines attributes: analyse a clean clone.

## Web app home, sign-in and selection

![Analysed projects (light)](docs/screenshots/home-light.png)
![Project picker (dark)](docs/screenshots/picker-dark.png)

The same fictional data appears in [sign-in (light)](docs/screenshots/login-light.png),
[sign-in (dark)](docs/screenshots/login-dark.png), [analysed projects (dark)](docs/screenshots/home-dark.png)
and [project picker (light)](docs/screenshots/picker-light.png).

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
- **Analysed projects** lists retained analyses of the branches you can read.
  Open a branch dashboard, select projects for a combined dashboard, or open a namespace dashboard
  covering its subgroups. The group link covers the whole group even while a search is active.
  Each dashboard includes one branch per project. Group links take the latest listed analysis
  for each project. *Select all matching projects* keeps any selected branches that match and adds
  one matching branch per project. The dashboard limit is 200 projects and an 8,000-character
  selection query. *Update available* means the latest stored analysis no longer matches the
  current branch head or rules. Open its dashboard to analyse the current head.
- Open the picker below the analysed projects with **Choose projects to analyse**. It opens
  automatically when you have no visible analyses or follow a shared selection. Check a group
  to add its projects (up to 200), or pick projects individually and choose a branch.
  Subgroups shared without their parent appear as roots. The selection lives in the URL
  (`?i=<instance>&p=<project id>:<branch>&p=...`). Each viewer opens the link with their own
  token. Links to another GitLab instance prompt the viewer to switch instances.
- To **search**, type characters in order from a project or group name or full path.
  For example, `pl/cl` matches `platform/tools/cli` in the project picker.
  Fuzzy search ignores case and accents, ranks matches and highlights matching characters.
  In *Groups*, search matches all loaded namespaces and the projects of expanded groups.
  The picker fetches up to 500 visible groups and 500 member projects per tab. Each expanded
  group loads up to 500 direct subgroups and 500 direct projects. When a list is larger,
  GitLab search supplements local matches and *Load more* appears when more results are
  available. The branch selector uses GitLab search.

## Analyses and dashboard

![Dashboard (light)](docs/screenshots/dashboard-light.png)
![Dashboard (dark)](docs/screenshots/dashboard-dark.png)

- **Status per branch** in the selection: *Ready* (an analysis of the branch's current head is
  stored; "Open dashboard"), *Queued* / *Computing* (phase and commits replayed, refreshed every
  2 s), *To compute* ("Analyze"), *Failed* (with the reason, "Retry"), *Interrupted* (the worker
  restarted), *No access*.
- **Analyze** sends the job to the worker with the viewer's token. The worker clones the branch
  (see Security below), reads the cloned sha, runs the replay engine on exactly that sha and
  publishes the result atomically. Ordinary requests reuse an analysis of the same head, whoever
  asks (each requester's job clones with their own token, then joins the shared analysis).
- **[Scheduled refresh](docs/deployment.md#scheduled-refresh)** is off by default.
  Administrators can set `WDW_SCHEDULE` and mount one read-only credential per instance.
  The worker checks selected branches in the background. Your own GitLab access controls
  whether you see the result, last check, next deadline and errors on a branch dashboard.
  Each successful check protects that result from age-based deletion through the next
  deadline plus 15 minutes. An unchanged head with matching rules skips analysis.
- **Force refresh** on a project dashboard or in *Analysed projects* asks for confirmation
  before rebuilding that one branch. GitLab checks your access and the current head again.
  The worker clones the repository and recomputes ownership and churn even for an unchanged
  commit. You can follow progress above the charts. A successful refresh replaces the matching
  result for all viewers in one step. A failure leaves it available under normal retention.
  Each user can start 10 refreshes per hour, including up to 3 per project branch.
  *Analyze selection* never forces a refresh.
- **Access check on every read** of a status, a progress or a dashboard:
  `GET /projects/:id/repository/branches/:branch` with the viewer's own token, cached 5 minutes
  per (HMAC of instance and token, project, branch) and dropped at sign-out; any failure denies.
  The analysis shown is the one of the head sha that call returns, never "the latest one": after a
  rebase or force-push the dashboard offers a new analysis instead of showing another commit's
  data. Analyses of older heads are deleted 15 minutes after a newer head is seen (an analysis
  published after its branch already moved waits for the next head report or the age-based purge, when enabled).
- **Dashboard** (`/dashboard?i=<instance>&p=<project id>:<branch>`): stacked areas of surviving
  lines by person, team, git identity (mailmapped author) or language (people and teams: see
  [People & teams](#people--teams)), top 3/5/8 plus "Others", on a time axis or a
  per-commit axis; drag or scroll to zoom on a period; click a legend entry to hide it. Below, the
  churn (lines added up, removed down, per day, week or month depending on the period; time axis
  only) and a summary table (lines owned at the end of the period, share, lines added and removed
  and commits in it) follow the same dimension, legend and period. The language filter applies
  to both charts and the table. Commit counts are unavailable with a language filter because
  the stored data cannot identify every language changed by a commit. Colours follow the
  ranking at the filtered head and stay fixed when zooming. Lines in vendored, generated and lock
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

## Personal space and comparison

Use **Save selection** in the picker or a dashboard. A dashboard also saves grouping,
filters, team level, top count, axis and bucket size. Select an existing name in the form
to replace it. **Pin branch** adds a single favourite. Reopen, rename, delete, export or
erase from **Personal space** on the home page. Up to 50 named selections (80 characters
per name), 200 favourites and 512 KiB in total. The existing per-selection URL limits apply.

Opening a saved view checks every branch again with your current token. Unavailable entries
stay saved and are listed separately. A project or group token shares its bot user's space.
These settings survive sign-out and analysis purges. See [privacy](docs/accuracy-and-privacy.md).

Use **Compare dates** on either dashboard to compare ownership at the ends of UTC days
A and B. Pick A before B. Activity starts the day after A and includes B. Dates are limited
to the timeline with a notice. A zero base shows a dash for relative change.
**Share projects and dates** creates a dashboard link with `a=YYYY-MM-DD&b=YYYY-MM-DD`.
Recipients use their own token, aliases and teams. Saved item links are private.

## People & teams

![People & teams (light)](docs/screenshots/people-light.png)
![People & teams (dark)](docs/screenshots/people-dark.png)
![Combined dashboard by top-level teams (light)](docs/screenshots/team-dashboard-root-light.png)
![Combined dashboard by top-level teams (dark)](docs/screenshots/team-dashboard-root-dark.png)
![Combined dashboard within Engineering (light)](docs/screenshots/team-dashboard-light.png)
![Combined dashboard within Engineering (dark)](docs/screenshots/team-dashboard-dark.png)

The *People & teams* screen (`/people`) merges git identities into people and puts people in
teams. Model: git identity (name and email, after the repository's mailmap) → person (0 or 1) →
teams (0 to 20).

- **What you see:** the identities of every analysed branch of the instance your token can read
  (each branch passes the same access check as a dashboard, at most the 200 most recently
  analysed; refusals are remembered 5 minutes too), with their surviving lines. Identities of projects you cannot read never leave the
  server. People whose identities are in no analysis you can read right now stay in your list,
  marked *not seen*.
- **Actions:** select rows (search ignores accents and case), then *Merge into one person* or
  *Assign to team…* (a new name creates the team; identities in no person become a person each);
  rename a person or a team, detach an identity, remove a person from a team, delete a person
  (its identities stay, in no person) or a team. *Suggestions* offer one-click merges of
  identities and people with the same name, or the same email local part (`+tag`, dots, dashes
  and underscores ignored; generic local parts such as `noreply` or `root` are not matched),
  ignoring accents and case. *Undo last change* reverts the last change or import, once.
- **Sub-teams:** use *Add sub-team* on a team or choose a parent when creating it. Use *Move*
  to change its parent or bring it to the top level. A team has at most one parent, cycles are
  refused, and a branch can contain at most five teams including the root. Counts show direct
  memberships, including secondary teams. Deleting a team moves its children to its parent (or
  to the top level) and removes the deleted team from its members. Undo restores the previous tree.
- **Dashboards apply it when they are read**; analyses never change. *People* groups by person
  (an identity in no person is shown as it is), *Teams* by team, *Identities* by raw git
  identity. A person in several teams is counted in their **main team** only (the first one,
  marked *main*; *Make it the main team* changes it), so the team areas add up to the same total
  as the other views. Identities and people in no team count as *Unassigned*. The *Team level*
  selector starts at the top level. Open a team to see its child teams and its own lines as
  *Team name (direct)*. Other branches stay rolled up so the total stays the same. *Filter by
  team* includes the selected team and all its descendants, based on each person's main team,
  across the available groupings.
- **Storage:** one configuration per GitLab user per instance (normalized instance URL, numeric
  user id), on the server in the shared SQLite database (table `people_configs`, written by the
  web app only), never in the browser. Two tabs editing at once, or a page left open after signing
  in as someone else: the change is refused and the page reloads. A group or project access token signs in as its bot user, so every token of
  that bot user shares one configuration.
- **Personal data:** the configuration holds git names and email addresses and is **not
  purged** with the analyses. It stays until you click *Delete all*, which erases the
  whole configuration from the server (the copy kept for *Undo* included; deleting people one by
  one, or importing an empty file in *Replace* mode, can still be undone, so it keeps that copy). Exporting it is an explicit action (*Export JSON*); the file
  holds the same personal data.
- **Rate limit:** 60 changes per minute per GitLab user (undo, import and *Delete all*
  included), 600 overall; beyond it `429` with `Retry-After`. Reading is not limited.

### JSON import and export

*Export JSON* downloads `whodidwhat-people-<host>-<date>.json`:

```json
{
  "format": "whodidwhat-people",
  "version": 2,
  "exportedAt": "2026-12-08T10:00:00.000Z",
  "instance": "https://gitlab.example.com",
  "teams": [
    { "name": "Engineering", "parent": null },
    { "name": "Core", "parent": "Engineering" }
  ],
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

- Version 2 requires a `parent` on every team, either `null` for a root or a listed team name.
  Version 1 files still import with all teams at the top level. Unknown parents, cycles, and
  branches deeper than five teams are rejected. Validation also rejects unknown or missing
  fields and control characters. `exportedAt` and `instance` are optional and ignored on import.
  Team and person names are unique ignoring case. Every person has at least one identity and all
  referenced teams must be listed. `teams[0]` of a person is their main team. An identity belongs
  to one person at most, matched by exact name and email (email compared in lower case).
- Limits are 1,007,000 bytes for the stored document, 1,008,024 bytes per upload (including
  export metadata), 500 teams, 5,000 people, 20,000 identities, 500 identities and 20 teams per person.
  Names are limited to 200 (person), 100 (team) and 256 (identity) characters, and emails to 320.
- **Merge** (default) adds the file's teams and people to yours: a person with the same name
  (ignoring case) gets the file's identities and teams added. An identity already in another of
  your people stays there and is listed in the conflict report; a person left with no identity
  is skipped. An existing team keeps its parent when an import gives it a different one. The
  conflict report lists both parents for up to 100 teams and counts any further conflicts. New teams
  keep their imported parent. If the combined tree exceeds the depth limit, the entire import is
  refused. **Replace** makes the file your configuration. Both can be undone once.

### Retention

Set `WDW_ANALYSIS_RETENTION` to a duration (e.g. `12h` or `30d`, default `7d`) or `never` to
disable deletion by age. The worker purges expired analyses with their identities, commits,
ownership deltas and churn, plus expired finished jobs. It runs on startup and then every
`WDW_PURGE_INTERVAL` (default `1h`) and reclaims unused database pages. The footer shows the
effective retention. Superseded branch heads still expire 15 minutes after a replacement head
is seen. Personal spaces and *People & teams* configurations stay until the user deletes them.

With `never`, the database and backups can grow as more branches are analysed and jobs finish.
Current analyses retain authors’ names and emails until replaced or erased. See the
[configuration table](docs/deployment.md#configuration) and the
[privacy policy](docs/accuracy-and-privacy.md#privacy-what-is-stored).

### Security of the worker

- The web app calls the worker over the compose network only (its port is not published), with
  `Authorization: Bearer <WORKER_INTERNAL_SECRET>`. The token travels in the request body, stays in
  memory for the clone and is erased afterwards; it is never written to the database or the logs.
- The clone URL is built from the allowed instance and the project's `path_with_namespace` (each
  segment URL-encoded), never from `http_url_to_repo`. The command is
  `git clone --bare --single-branch --branch <b> --no-tags --template=` with `GIT_ASKPASS` (user =
  the token's username or `oauth2` for scheduled jobs), `credential.helper=`, `GIT_TERMINAL_PROMPT=0`, `GIT_ALLOW_PROTOCOL=https`,
  `protocol.allow=never` except https, `http.followRedirects=false`, `core.hooksPath=/dev/null`, no
  system or global git configuration, no LFS, no submodules, no bundle URIs. Only fixed diagnostic
  categories and numeric exit codes reach the log. The `GIT_ASKPASS` script lives in the
  worker's private temporary directory, not on the shared volume.
- Limits: job duration (`WDW_JOB_TIMEOUT_MINUTES`), clone size (`WDW_MAX_REPO_MB`, watched while
  cloning), free space left on the data volume (`WDW_MIN_FREE_MB`), 1 or 2 analyses at a time,
  at most 50 jobs waiting and 3 queued or running per GitLab user (beyond: HTTP 429, "try again
  later"). A job still waiting after 15 minutes expires and forgets the token (signing out does
  not cancel a waiting job: revoke the token in GitLab to cut it sooner). A head that failed for a
  reason a retry cannot fix (repository too large, not found, branch gone, time limit, analysis
  error) has a 15-minute cooldown unless you explicitly force a refresh or a partial checkpoint
  from that job or a newer attempt on the same head is still available. Each user may retry failed or
  interrupted analyses 10 times an hour. Finished jobs follow the configured retention.
  Compose caps the worker container's memory (`WDW_WORKER_MEM_LIMIT`, default `2g`) and
  processes (256).
  Each clone lives in its own directory under `/data/clones`, deleted after the analysis; the whole
  directory is wiped when the worker starts, and jobs left `queued` or `running` by a restart
  become `interrupted`.

## Configuration and deployment

Every setting (web, worker and compose), the images, Docker/Podman, backup, upgrade, reverse
proxy, GitLab side and troubleshooting: [docs/deployment.md](docs/deployment.md). Security
notes that matter when deploying:

- Sessions are stateless: signing out clears the cookie in that browser, but a copy of the cookie
  stays valid until it expires (8 h). Revoke the GitLab token to cut access immediately; rotating
  `SESSION_SECRET` signs everybody out.
- The cookie is scoped to `BASE_PATH` (a path, not an origin boundary): give whodidwhat its own
  host, or share the host only with applications you trust.
- Sign-in is rate limited in memory (10 attempts per minute per client, 30 overall). The sign-in
  may check code access over git HTTP (at most 3 repositories, answers cached 5 minutes per
  token), and every clone comes from the server's IP: allow it in GitLab's Rack::Attack
  `git_basic_auth` settings.
- GitLab calls are bounded: 10 s per request, 20 s per sign-in or API route overall.
- The web app reads the analyses through a read-only connection; its second, writable
  connection is used only for the `people_configs` table (by convention in the code, not
  enforced by SQLite).
- Every page footer and `<BASE_PATH>/api/health` show the build's version and commit, the
  engine's `algoVersion` and the classification rules' `rulesHash`.

## Tests

- `pnpm test` runs every package's Vitest suite. The web suite runs the API routes, the GitLab
  client and the token checks against a fake GitLab (`apps/web/test/support/fake-gitlab.ts`,
  served under a sub-path).
- `pnpm test:e2e` builds the web app with `BASE_PATH=/whodidwhat` and the worker, and runs the
  Playwright suite (Chromium; `pnpm --filter @whodidwhat/web exec playwright install chromium`
  once) against the same fake GitLab. `WDW_SCREENSHOTS_DIR=<absolute dir>` also writes all 16
  documentation screenshots using the fixtures in light and dark themes. The production builds
  carry no test mode: the fake GitLab is served over HTTPS with a throwaway self-signed
  certificate and serves real bare repositories through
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
  and only run when the local git is the pinned version (2.52.1); otherwise they are skipped.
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
  every first-parent commit, including competing renames and seeded random histories.

## Running with Docker / Podman Compose

```sh
cp .env.example .env        # fill in SESSION_SECRET, WORKER_INTERNAL_SECRET, GITLAB_DEFAULT_URL
docker compose up -d --wait # published images (public, no login needed)
# or build them here:
docker compose -f compose.yaml -f compose.build.yaml up -d --build --wait
```

Served on `http://localhost:3000` (`BASE_PATH=/whodidwhat` serves it under that path). The
session cookie carries `Secure`: browse over HTTPS (a TLS reverse proxy, see `deploy/`) or on
`localhost` (the port is published on the host's loopback only, `WDW_WEB_BIND`). Details: [docs/deployment.md](docs/deployment.md).

The web, worker and engine-test images use digest-pinned Red Hat UBI 10 Node.js 24 Minimal.
See the [base image and update instructions](docs/deployment.md#base-image-and-updates).

`.github/workflows/images.yml` builds `ghcr.io/guillaume-lombardo/whodidwhat-web` and
`-worker` for `linux/amd64` and `linux/arm64` on every pull request (build only), publishes them
as `main` and `sha-<short>` on every push to `main`, and as `<version>`, `<major>.<minor>`,
`<major>` and `latest` for a `v*` tag.

`scripts/smoke-compose.sh` builds the images (`compose.build.yaml`), starts the stack at the root
and under `BASE_PATH=/whodidwhat` and checks health (with the build's version, `algoVersion` and
`rulesHash`), the sign-in page, its `_next` assets, the trailing-slash redirect, the Origin and
allowlist checks of the sign-in route, the shared database, the worker API refusing calls without
the secret (from inside the network) and its unpublished port, and that the web image refuses to
start without `SESSION_SECRET` or with an invalid `BASE_PATH`, and the worker without
`WORKER_INTERNAL_SECRET` (run in CI).

## License

Copyright 2026 Guillaume Lombardo. Licensed under the [Apache License, Version 2.0](LICENSE).
