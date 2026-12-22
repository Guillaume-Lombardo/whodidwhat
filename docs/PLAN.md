# whodidwhat — plan

## Goal
Self-hosted web app (Next.js) for a work team to quickly see "who did what" in GitLab repos and groups:
surviving lines (line ownership) over time per author, cumulative stacked chart, split by language,
project, project group and user-defined teams; plus a churn chart. Quick visualisation, exact under
documented and versioned rules, not enterprise-critical. Repos < 10k commits each.

## 1. Ownership algorithm (core)
- Worker clones the branch (bare), replays first-parent history once, oldest → newest, maintaining
  per-file arrays of line owners (interned identity ids). `--root`: root commit diffed against the
  empty tree. Output streams to the worker. Checkpoint recording buffers a bounded prefix.
- **Incremental replay (lot 17).** After a fresh clone, require a full history, identical
  instance, project id, branch, algorithm, Git, object format, rules and checkpoint format.
  Compare the analysed head's exact `.mailmap` tree entry (including absence) with the saved
  one, even for an intermediate checkpoint. Require every saved commit in order from the root
  of the new first-parent chain. Choose the longest compatible snapshot, preferring one
  with churn on ties. Restore the axis maximum, dense replay identities, ownership
  arrays, applied blame count and distinct probe object ids. Ignore work still in lookahead.
  Send saved events through the usual writer and replay only `base..head` with the same
  first-parent flags. Recompute file classes from the restored paths. Verification and
  churn-disabled runs always start at the root. Reject incompatible or damaged data with a
  reason in the worker log. On failure of an incremental attempt discard the building rows
  and try once from scratch within the original timeout. SIGKILL and SIGTERM end the attempt
  without restarting it. A partial checkpoint from the failed job or a later attempt on
  that head allows an immediate retry within the per-user limit. Only the job running
  the shared replay can impose a cooldown on the head.
- Ordinary non-merge patch: added lines → commit author; removed lines → removed from their
  current owner.
- **Competing renames.** `log -M` uses each deleted source once. Blame follows one destination
  at a time and may reuse that source. With a regular rename and multiple destinations
  (R or A), run full-file blame on text additions and on text renames with multiple possible
  regular sources (R or D). Count every destination because even symlinks affect basename
  uniqueness in Git's rename detection. A matched rename with a single source is safe. So is
  an exact match to a unique source blob, since Git matches identical blobs before comparing
  similarity. Count source blob IDs from the raw entries in O(entries) time and space. A bulk
  move of distinct, unchanged files needs no extra blames. Churn keeps the global `log -M` pairing.
- **Merge commit M:** first-parent gives the timeline (when lines land on the branch), not the
  attribution. For every tracked text file that M changes relative to its first parent, run ONE
  full-file `git blame --incremental M -- <path>` (full history, no `--first-parent`) and replace that
  file's owner array with the result, emitting the resulting re-attribution deltas. This matches
  blame even when the merge result is identical to a second-parent blob (blame passes the whole file
  to that parent). Conflict-resolution lines stay with the merger, as in blame.
  Blames run with bounded parallelism.
- **Performance budget (acceptance criterion of lot 1):** a realistic repo of 5–10k commits
  with merge-commit MRs analysed in ≤ 10 min on the target host. If not met, revisit the plan before
  lot 3.
- **Exact commands fixed and versioned** (`algoVersion`): git version pinned in the image (oracle
  runs in that same image in CI and locally), `GIT_CONFIG_NOSYSTEM=1`, empty `HOME`,
  `--no-ext-diff --no-textconv --no-color`, `-c core.quotePath=false`, `-c diff.renameLimit=0`,
  explicit `--diff-merges=first-parent`, explicit `--diff-algorithm` shared with blame. Paths/modes
  parsed from raw `-z` output; never split `diff --git` on spaces; a type change (`T`) yields two
  patch blocks (delete + add).
- **Mailmap applied everywhere** (blame cannot disable it): log uses `%aN`/`%aE`; every command
  (replay, blame, churn, oracle) gets an explicit `-c mailmap.blob=<analysed sha>:.mailmap`, so all
  history is resolved with the analysed revision's mailmap. Our alias layer works on top of mailmapped
  identities.
- **Attributes disabled everywhere** (no `-diff`/`.gitattributes` influence, in replay, churn
  and oracle): binary = git's content heuristic only, so binaryness only changes when content
  changes. Fixtures are tested on bare clones exactly like production. Mechanism: every git command
  runs with the attribute source set to the empty tree (`GIT_ATTR_SOURCE` / `attr.tree`, per the
  pinned git version), `GIT_ATTR_NOSYSTEM=1` and `core.attributesFile=/dev/null`; a fixture marks a text file
  `-diff`/`binary` in `.gitattributes` and asserts it is still tracked.
- **Rules** (global to the server, hashed as `rulesHash`): ownership tracked for ALL text files.
  **Language and excluded flag are determined during replay from the line's current path; a
  rename emits transfer deltas (−n source class / +n target class).** Excluded from totals:
  vendored/generated/lockfiles. Never tracked: binaries, symlinks `120000`, submodules `160000`.
  Git emits no hunks when either side is binary, so binaryness of the post-image is checked from its
  blob (persistent `git cat-file --batch`, NUL in the first 8000 bytes, as git does).
  Text → binary transition: all tracked lines of the file removed. Binary → text transition: owners
  rebuilt with one full-file `git blame` at that commit (like merges, on merge and non-merge commits,
  to stay consistent with the oracle); fixture with both transitions
  and a line common to all three versions.
  Mode-only change: no line change. No-EOL and CRLF handled. Empty commit: a point with zero delta.
  Language by extension (Linguist-like table).
- **Out of scope v1:** ignore-whitespace (`-w`), cross-file line moves (blame `-C`), blame `-M`.
- **Oracle / tests (lot 1):** scripted fixture repos (renames, merge-commit MRs, conflicts, merge
  result equal to the second-parent blob, same line added on both sides, squash, binaries, symlinks,
  submodules, type changes, mode changes, no-EOL, CRLF, quoted/non-UTF-8 paths, empty commits,
  exclusion-crossing renames, `.mailmap`). On all fixtures, including competing renames, ownership
  must equal `git blame --porcelain <commit>` (no `--first-parent`) for every text file and line
  at every first-parent commit.

## 2. Time model & data model
- Per first-parent commit: sha, first-parent rank, author date, committer date, mailmapped identity.
- Ownership x-axis: committer date of the first-parent commit, made monotonic
  (`max(previous, current)`), documented. Per-commit axis available for a single repo.
- Ownership storage: `ownership_delta(analysis_id, commit_idx, identity_id, language, component, excluded,
  delta)`; cumulative at read; multi-project aggregation resamples on time buckets with
  carry-forward.
- **Shared dashboard analytics (lot 14).** One pure calculation runs locally on a single
  project's commit rows and on the server over compact daily rows for a selection. The browser
  keeps every first-parent point, including commits with identical timestamps. On the time axis
  both dashboards show bucket-end ownership and use inclusive UTC days, including both days
  touched when resizing the zoom. Moving the bar preserves its number of days. If the period
  ends partway through a week or month, the last point shows ownership on the selected day.
  A commit-axis drag retains its exact time range for ownership and commit counts. Commits at
  the same second count together at a boundary. Churn has day precision on either axis and
  counts only days inside the period, even for partial weeks or months. A period with no
  commit carries forward the last ownership and counts no commits. Local zoom keeps daily
  detail for histories over 4,000 days because no chart payload crosses the network. The
  browser falls back to coarser buckets above 40,000 points to bound the cost of extreme
  committer dates. A single time bucket is drawn with markers.
- **Grouping and filters.** Both views merge identities by exact name and lower-cased email
  (§5), including case variants formerly split by local id in a single project's identity view.
  After filtering, rank entities with ownership or churn rows by head lines, breaking ties by
  name (English collation). Keep pairs whose changes cancel within a day. A folded entity with
  only churn keeps the Others legend entry even outside its active period. A commit alone adds
  a summary row without taking a colour slot. Shares use all filtered lines at period end,
  before hiding series. Legend choices hide the same series from the visible total and churn.
  Language filters select both ownership and churn. Excluded lines stay a separate project
  count. The single-project commit column counts first-parent authors, including merges and
  empty commits. It is omitted by language or with a language filter since stored deltas do
  not identify all languages touched by a commit.
- **Multi-project aggregation (lot 4):** computed per request from the stored deltas, nothing
  precomputed on disk. Buckets are UTC days, ISO weeks (Monday) or calendar months; `auto` picks
  them from the period (day ≤ 92 days, week ≤ 730 days, month beyond), the viewer may force one,
  and a choice giving more than 4000 buckets over the timeline falls back to a coarser one (said
  in the UI). Each project's lines at the end of a bucket are carried forward from its last commit
  at or before it (0 before its first commit), then summed across projects; this equals the
  running sum of every project's deltas bucketed by commit day. Churn is summed per bucket, each
  project's author dates clamped into its own timeline. Groupings: person and team (the viewer's
  aliases and teams, §5), git identity (mailmapped identity, merged across projects by name and
  lower-cased email), language, project, parent GitLab group
  (namespace of `path_with_namespace` recorded at analysis time). Cross filters on language,
  project and group (each facet counted with the other filters applied); top N + "Others" ranked
  by lines at the heads; summary of the period (lines at its end, share, added, removed). The
  per-commit axis stays single-project. Published analyses are immutable, so a compact per-analysis
  form is cached in memory (LRU, 96 MB) after its row was looked up in the request's read
  transaction. Measured on 50 projects × 10k commits (2.1 M delta rows): 1.9 s to read them cold,
  4–23 ms per aggregation afterwards.
- **Components (lot 18).** Migration 0007 adds nullable labels to ownership and churn.
  Ordered worker rules classify each current path during replay. The first match wins,
  falling back to Other. Include ordered rules in the fingerprint only when configured.
  Store observed identity and file class pairs sparsely. Filter and group by component
  alongside language, with the same commit-count restrictions. Combine identical labels
  across projects because the rules are server-wide. Compare dates after filtering.
  Compute people and team concentration at period end before folding chart series,
  using §5 mappings. Include ungrouped identities individually and omit Unassigned from
  team denominators, reporting both line counts. See [definitions](accuracy-and-privacy.md#components-and-ownership-concentration).
- **Purge:** at startup and every `WDW_PURGE_INTERVAL` (default `1h`), the worker deletes
  published analyses and finished jobs older than `WDW_ANALYSIS_RETENTION` (default `7d`), with
  their analysis rows (identities, commits, deltas, churn). With `never`, only orphan cleanup and
  `PRAGMA incremental_vacuum` run on this schedule. The web cache uses the same age limit.
- **Churn storage (separate):** `churn_day(analysis_id, day_utc, identity_id, language, component,
  excluded, added, removed)` from `--raw --numstat -z` over all non-merge commits reachable from the
  analysed sha, attributed to the commit author, dated by author date; symlinks/submodules/binaries
  skipped; same exclusion rules; same `-M`, `diff.renameLimit=0` and `--diff-algorithm` as the
  replay, so a rename counts only its modified lines (fixture assertion). Merge conflict-resolution
  lines are not counted in churn (documented).
- **Incremental churn.** For an accepted base B and new head H, reach(B) is a subset
  of reach(H). The disjoint union of reach(B) and `B..H` is reach(H), also after removing
  merges. Each remaining commit has the same parent and patch, author day, mailmap and
  rules in both runs. Sum by day, remapped identity, language and exclusion before any
  date clamping. The range has no date or first-parent restriction, so a newly merged old
  topic contributes exactly once. A metadata-only log recovers names and the new traversal
  order of churn-only identities after replay ids, including authors of empty commits.
  Intermediate snapshots precede churn and run that pass once in full on recovery.
- **Churn display:** shown only in time mode (hidden in per-commit mode); chart bounds anchored
  to the ownership timeline (outlier author dates clamped into it).
- Aliases/teams applied at read time: the per-analysis data stays per identity (and so do the
  lot 4 compact forms); each read maps identities to the viewer's people and teams afterwards.
- **Analysis key** `(normalized instance host, numeric project id, branch, analysed sha,
  algoVersion, rulesHash)`. The expected sha (from the branches API) is only used to dedup before
  cloning; the worker clones, reads the cloned sha, analyses exactly that immutable sha and publishes
  it atomically under its own immutable key. The "current" analysis is selected at read time by the
  head sha GitLab returns in the access check (no ancestry comparison, so rebases/force-pushes and
  jobs finishing out of order are safe; tested). Analyses not matching the current head are deleted
  after 15 min once a different head is observed; a read miss refreshes the branch head once.

- **Same-key replacement (lot 15).** Migration 0004 includes state in the unique key. One
  building analysis can coexist with one ready analysis. The worker deletes the matching ready
  row and its children, promotes the new row and finishes the job in a single transaction.
  WAL readers keep their snapshot. The new autoincrement id selects a new cube and the new
  publication time triggers a combined dashboard read. Both purge passes protect only the expected and
  cloned revisions of a queued or running refresh under the matching algorithm and rules. Normal retention
  resumes after completion, expiry, failure or recovery.

## 3. Security
- **Scheduled access (lot 19).** Only the worker reads administrator-supplied token
  references, one per allowed HTTPS instance. Every target reads its credential again,
  checks project id and validated path, resolves the branch and checks its head without
  a cache. Cap response bodies and reject redirects, unexpected branches and clone races.
  Use the private token header for the API and askpass for Git. Never retain the token in
  job rows, checkpoints, logs or arguments. The internal jobs API accepts only numeric user
  ids. The single-project dashboard exposes timing, outcome and a fixed error code only
  after the usual viewer access check. No schedule listing is exposed.
- **Instance allowlist** `GITLAB_ALLOWED_HOSTS` (hosts or base URLs; default: `GITLAB_DEFAULT_URL`);
  an instance is a normalized base URL (scheme, host, port, optional sub-path), matched exactly;
  HTTPS only (http only with `WDW_ALLOW_HTTP_GITLAB=true`, tests and local development); no HTTP redirects followed
  (the API client uses `redirect: 'manual'` and reports a redirect as an error); git
  `http.followRedirects=false`, `GIT_ALLOW_PROTOCOL=https`. **Clone URL built from the allowed
  host + project path, never taken from API responses (`http_url_to_repo`).**
- **Token:** AEAD-encrypted httpOnly cookie (JWE `dir` + A256GCM, key = HKDF of the mandatory
  `SESSION_SECRET`, ≥ 32 characters, start refused otherwise), `Secure` (dropped only by the local
  development flag `WDW_INSECURE_COOKIE`), `SameSite=Lax`, 8 h TTL; Origin check on mutations (`Origin` host = `X-Forwarded-Host` /
  `Host`, scheme = `X-Forwarded-Proto` when present, `Sec-Fetch-Site` same-origin when sent);
  never logged. Scopes from `GET /personal_access_tokens/self` (graceful fallback);
  required `read_api` + `read_repository` (fine-grained PAT equivalents incl. code download),
  verified in lot 2.
- **Sign-in throttling:** in-memory limit on `POST /api/session` (10/min per client, 30/min overall;
  client = `X-Forwarded-For` entry behind `WDW_TRUSTED_PROXY_HOPS` trusted proxies, one shared
  budget otherwise); git code-download probe on at most 3 repositories, sent as the token's user,
  answers cached 5 min by HMAC(token); 20 s overall deadline per sign-in and per GitLab-backed
  route. Deployments whitelist the server IP in GitLab's Rack::Attack `git_basic_auth`.
- **Web → worker:** compose-internal network (worker port never published),
  `WORKER_INTERNAL_SECRET` (≥ 32 characters, mandatory for the worker, compared in constant time)
  as a Bearer token on `POST /jobs` (instance from the allowlist, project id and path, branch,
  expected sha, numeric user id, username, token, optional force flag) and `POST /heads`
  (head seen by an access check, starts the 15-min expiry of other analyses). The token travels
  in the request body and stays in memory only until the clone ends.
- **Clone hygiene:** `git clone --bare --single-branch --branch <b> --no-tags`, no LFS, no submodules;
  auth via `GIT_ASKPASS` env; `credential.helper=`, `GIT_TERMINAL_PROMPT=0`,
  `core.hooksPath=/dev/null`; `protocol.allow=never` except https, no system/global config, empty
  template, no bundle URIs; stderr discarded after classification into fixed causes, with numeric exit status when available; clone dir deleted
  after analysis and wiped at worker start; job timeout (`WDW_JOB_TIMEOUT_MINUTES`), clone size
  (`WDW_MAX_REPO_MB`) and free-space floor (`WDW_MIN_FREE_MB`) watched during the clone,
  concurrency 1–2 (`WDW_WORKER_CONCURRENCY`), at most 50 jobs waiting and 3 active per GitLab user
  (429 beyond), 15 min maximum wait in the queue (then `expired`, token dropped), permanent
  failures of a head not retried for 15 min, 10 retries per user and hour, container memory and PID limits in compose. A private CA is trusted with `WDW_GIT_CA_FILE`
  (`GIT_SSL_CAINFO`), never by disabling verification.
- **Force refresh.** A same-origin `POST /api/analyses` with `force: true` names a single project
  and branch. The web app checks the session instance, reads branch access and head without
  the cache and resolves the project path from GitLab. The flag bypasses the permanent failure
  cooldown. Queue and retry caps still apply. The worker also allows each GitLab user (instance
  and numeric id) 10 forced jobs per rolling hour, at most 3 on one project branch across all heads.
  Deduplicated requests do not consume additional slots. The worker keeps these counters in
  memory and returns HTTP 429 with `Retry-After` in seconds when full.
- **Access check on every read** of an analysis, status or progress:
  `GET /projects/:id/repository/branches/:branch` with the viewer's token. **Cached ~5 min keyed
  by (HMAC(server secret, instance + token), project id, branch), cleared on logout; tested that a
  cached grant on one project never allows reading another.** Failure → deny.
  A combined dashboard checks every project of the selection that way (6 at a time, one 15 s
  deadline for all); a refused, failed or late check leaves that project out of the data and lists
  it with its reason, never counted silently; a token GitLab refuses ends the session (401).
- **Checkpoint privacy.** The worker sends a digest of the branch scope and a bounded
  snapshot to the engine after clone authentication. The engine gets no token. Format 2
  stores commit metadata, deltas, owner ids, counters and optional churn, including the
  configured component labels when enabled. No component pattern is published. Only
  authorised analysis reads expose the labels. Saved component filters belong to the
  viewer's private space. Git diagnostics can contain paths and stay out of worker logs. SHA-256
  keys with a fresh random salt identify raw-byte paths and mailmapped identity pairs.
  Rebuild them from the authorised tree and log. No raw paths, author names, email addresses, blob
  contents, credentials or commit messages enter the snapshot. A SHA-256 checksum detects
  accidental corruption. As with published rows, database writers are trusted.
- **Personal data:** analyses (git names/emails) follow the configured retention. Alias/team configurations
  contain names/emails and are NOT purged — documented ([accuracy-and-privacy.md](accuracy-and-privacy.md)); exporting them is an explicit
  action whose button says the file holds personal data.
- **People & teams:** every mutation (change, undo, import) passes the Origin check; request
  bodies are size-limited (512 kB change, 1 MB import) and the stored document too (1 MB, counts
  per kind). The identity list only holds identities of analyses the viewer's token can read
  (each analysed branch of the instance passes the access check above). A configuration is only
  ever read or written for the signed-in (instance, user id). Refused branches are remembered
  for the same 5 minutes (per viewer, cleared on logout or by a later grant) so a reload does not
  ask GitLab again. Mutations are rate limited in memory: 60/min per GitLab user, 600/min overall
  (429 with `Retry-After`).
- **Personal spaces.** Every `/api/space` read or write checks the session owner against
  the page and GitLab's current user. Only the session supplies the database key. Opening a
  saved item checks each branch without reusing grants and fetches its label with the same
  token, six at a time under the route deadline. Missing or denied entries keep only the
  viewer's saved id and branch. No shared cache holds saved items. Origin checks, 64 KiB
  mutation bodies (4 KiB for deletion), 60 changes per minute per user and 600 overall
  protect writes. Stale revisions return 409 and rate limits return 429 with Retry-After.
- **Configuration validated at start:** the web app exits (78) and the worker exits (1) with a
  message naming the variable; no secret has a default; `WORKER_INTERNAL_SECRET` must differ from
  `SESSION_SECRET`. Every variable: [deployment.md](deployment.md#configuration).

## 4. Architecture
- **Scheduler (lot 19).** Migration 0008 distinguishes unattended jobs and records one
  deadline and outcome per configured target. One worker serializes background checks and
  gives queued users priority, including the last queue slot. Scheduled and interactive failures
  have separate cooldowns and retry budgets. Both origins use the same replay and limits, with separate
  requester keys. User-forced jobs still require full replay. A successful scheduled check
  protects the matching analysis from age-based purge until the next deadline plus 15 minutes.
  Same-key replacements inherit protection. Superseded heads still expire.
  Use elapsed intervals independent of local time, bounded jitter and exponential failure
  delays up to one day. Recheck wall time at least once a minute when idle, clamp excessive
  waits after clock rollback and run only one check per overdue target after restart.
- pnpm monorepo: `apps/web` (Next.js App Router, UI + API/BFF), `apps/worker` (Node/TS: clone +
  analysis, internal HTTP API), `packages/core` (replay engine, types, Drizzle schema).
- SQLite WAL on a local volume shared by web and worker (`/data/whodidwhat.sqlite`, Drizzle schema
  in `packages/core/src/db`); worker owns migrations and writes the analyses; web reads
  them through a read-only connection and writes only `people_configs` (the viewers' people and
  teams, §5) through a second connection that never creates the file (a code convention: that connection could technically write any table); `busy_timeout` on both sides; rows written in short batched transactions while the
  analysis is `building`, published (`ready` + job `done`) in one transaction. **compose: same pinned UID/GID for both containers; web
  starts after worker is healthy (migrations done).**
- Jobs: in-memory queue in the worker, status in SQLite, dedup by key and requester before the
  clone, by analysed sha after it; on worker start, `queued`/`running` → `interrupted`; finished
  jobs follow the configured retention from their finish time.
- **Refresh execution.** Repeated forced requests by the same requester join their pending
  forced job. Each requester clones with their own token. Overlapping full refreshes of the
  same analysis key can share an in-flight replay. A refresh waits out an ordinary replay
  and runs again because an ordinary job may use checkpoints. Ordinary requests
  can use a ready result during refresh or join the full calculation if no result exists.
  Forced jobs never read a checkpoint and write a fresh one when it fits. Recovery
  discards only unfinished analyses. A ready status can include a separate `refresh` job
  with progress, failure or interruption.
- **Checkpoint storage.** Migration 0006 adds two SQLite slots per branch scope.
  Every 250 applied first-parent commits before the tip, replace the partial slot in one
  transaction. It belongs to the job and survives loss of its building analysis. A restart
  needs a new request and token. Publication replaces the final slot in the same transaction
  as the analysis and removes obsolete partial state, preserving another running job's
  progress. Jobs and analyses cascade on deletion. Checkpoints over 8 MiB are skipped.
  The worker evicts the oldest writes first to keep all snapshot payloads within 256 MiB.
  A purge below the free-space floor or insufficient headroom for database and WAL writes
  evicts the cache. SQLite can reuse freed pages before incremental vacuum returns space.
- Charts: ECharts. One image per app + `compose.yaml` (Docker & Podman).
- **Images:** `ghcr.io/guillaume-lombardo/whodidwhat-{web,worker}` (public, `linux/amd64` +
  `linux/arm64`), built by GitHub Actions on every PR (no push), published on push to `main`
  (`main`, `sha-<short>`) and on `v*` tags (semver tags, `latest` for releases), with OCI labels;
  only the publishing job has `packages: write`. `compose.yaml` runs the published images
  (`WDW_IMAGE_TAG`); `compose.build.yaml` builds them locally. The build passes `WDW_VERSION` and
  `WDW_REVISION`, shown with `algoVersion` and `rulesHash` in the page footer and `/api/health`.
  Operations: [deployment.md](deployment.md); user-facing rules and privacy:
  [accuracy-and-privacy.md](accuracy-and-privacy.md).
- **No test hooks in production builds:** end-to-end tests serve a fake GitLab over HTTPS with a
  throwaway certificate and real repositories through `git http-backend`; the apps trust it
  through standard settings (`NODE_EXTRA_CA_CERTS`, `WDW_GIT_CA_FILE`). No `file://` clone, no
  authentication bypass.
- **Sub-path deployment:** `BASE_PATH` (e.g. `/whodidwhat`, empty = root), read at container start,
  not at build: the web image is built with a placeholder `basePath` that the entrypoint rewrites
  (strict validation: empty or `/segment(/segment)*` in `[A-Za-z0-9._-]`, no trailing slash), so one
  published image serves any sub-path. Pages, assets, API routes, healthcheck and redirects live
  under it. The session cookie (lot 2) gets `Path=<BASE_PATH>` (`/` at the root): RFC 6265 path
  matching scopes it to `<BASE_PATH>` and `<BASE_PATH>/…` only (never `<BASE_PATH>x`), and a
  trailing slash would keep it from the home page, served at `<BASE_PATH>` without one; Origin checks and redirects take
  `BASE_PATH` into account. The worker is internal and unaffected.

## 5. Aliases & teams
- User configuration, not purged, stored server-side keyed by (instance, GitLab user id), JSON
  import/export. No browser mirroring. Group/project tokens share their bot user's configuration
  (documented).
- Model: git identity (name + lower-cased email, after the mailmap) → person (0..1) → teams
  (0..n). The first team of a person is their **main team**: the team view counts the person
  there only. Teams form a forest of up to five levels; the team view rolls main teams
  up to the visible level and keeps every other branch in the total. Expanding a parent shows
  a direct bucket for its own lines. Team filters include descendants of the selected team.
  Identities in no person are shown as they are; people and identities in no team count as
  "Unassigned".
- One JSON document per (normalized instance, user id) in `people_configs`, with a revision
  (a change made from a stale page is refused with 409 and the page reloads) and the previous
  document (one-step undo). *Delete all* (`DELETE /api/people`) removes the whole row, undo copy
  included. The same document is the import/export format
  (`whodidwhat-people`, version 2 with a nullable parent name per team; version 1 imports as a
  flat list). See the README for strict validation and limits. Merge adds teams and people by
  name and reports conflicting parents or identity owners, keeping the existing ones. Replace
  uses the imported tree.
- UI: multi-select merge identities into a person / assign to team; rename, detach, delete;
  a team tree with create, move and delete (children are promoted and direct memberships are
  removed); search; one-click suggestions (same normalized name, or same email local part, accents and
  case ignored); one-step undo. No drag and drop.
- Identities listed: those of the analyses the viewer can read (each analysed branch of the
  instance, at most the 200 most recent, passes the viewer's access check).

- Migration 0005 adds `personal_spaces`, one JSON document and opaque revision per normalized
  instance and GitLab user id. Limit each document to 512 KiB, 50 named views and 200 pinned
  branches. Store numeric project ids, branches, user-chosen names and display settings.
  Resolve aliases and the team tree at read time. An immediate transaction checks the revision,
  including on full erasure. No purge or undo copy. Bot tokens share the bot's space.

## 6. UX
1. Login: instance (from allowlist) + token; detected scopes shown.
2. Home: analysed projects with single, selection and namespace dashboard links. The picker below
   them browses groups and projects, supports fuzzy search and opens for shared selections. A group
   check selects its projects. Each project shows its status and has a branch selector with the
   default branch preselected. A shareable URL holds up to 200 projects
   (`?i=<instance>&p=<project id>:<branch>`). Every viewer opens it with their own token.
3. Dashboard: stacked area of surviving lines over time; group by person / team / language /
   project / parent group; cross filters; period zoom shared by both charts; summary table; churn
   chart below (time mode). Several projects: "Analyze selection" starts the missing ones within
   the per-user limit (n/N ready, problems listed per project), and the combined dashboard shows
   the ready ones and lists the others with their state.
4. People & teams screen (`/people`).
5. Personal space on the home page. Pin a branch or save a selection from the picker or
   dashboard. Replace a named view with the current selection and controls. Rename, remove,
   export or erase from home. Opening an unavailable entry leaves it saved and reports it.
6. Compare dates on either dashboard. Share the branches and UTC dates with `a` and `b`
   parameters. Each recipient uses their own access and display settings.

## 7. Lots
1. Skeleton (monorepo, lint, tests, CI, Dockerfiles, compose) + replay engine CLI on scripted bare
   fixtures with the blame oracle + performance criterion. No GitLab dependency.
2. Login & selection: allowlist, session, CSRF/origin, scopes, picker, branch selector.
3. Worker & single-project dashboard: hardened clone, jobs, progress, storage, access check on every
   read, stacked area + churn.
4. Groups & multi-project: time-bucket aggregation, filters, purge.
5. Aliases & teams: merge/assign, suggestions, JSON import/export.
6. Polish: docs (rules, privacy, deployment, troubleshooting), configuration validation,
   image publication, footer version.

### Version 0.2 (lots 7–10)
7. **Configurable exclusions.** `WDW_EXCLUDE_PATHS` (worker): comma-separated glob patterns
   matched against the line's current path (gitignore-like: `*.csv`, `*.pem`, `data/**`), added to
   the built-in vendored/generated/lockfile rules. Matching files are classified *excluded*
   exactly like the built-in exclusions (still replayed, so renames across the boundary stay
   exact; left out of ownership totals and churn). The patterns are part of `rulesHash`.
   Unset or empty, it defaults to a list of data, document, office, archive and package globs
   (`*.csv`, `*.json`, `*.txt`, `*.docx`, `*.xlsx`, `*.pptx`, `*.zip`…, `DEFAULT_EXCLUDE_PATHS`);
   `none` disables it. An analysis is reused when its key matches. Otherwise, the next request can start a fresh
   analysis. The active patterns are shown to users.
8. **UBI 10 base images.** Web and worker images (and the engine test image) built from Red Hat
   UBI 10 (`registry.access.redhat.com/ubi10/...`), non-root, git from the UBI packages with its
   version pinned and checked at build time; `algoVersion` bumped if the git version changes.
9. **Configurable retention.** `WDW_ANALYSIS_RETENTION` (duration such as `12h`, `7d`, `30d`,
   default `7d`, or `never` to keep analyses until they are replaced) and `WDW_PURGE_INTERVAL`
   (how often the purge runs). Superseded analyses (not the branch head) are still deleted after
   15 minutes. The privacy docs and the UI state the configured retention.
10. **Team hierarchy.** A team may have a parent team (a forest, no cycles, bounded depth). A
    person's main team may be any team; the team view rolls lines up to ancestors and lets the
    viewer pick the level (top-level teams, or the sub-teams of a chosen team), with the same total
    at every level. Deleting a team moves its sub-teams to its parent. Import/export format
    version 2 (version 1 files still import).

Lots 7–10 shipped as version 0.2.0.


### Version 0.3 (lot 11)

11. **Analysed projects on the home page.** `GET /api/analyses/recent` checks up to the 200 most
    recently analysed project and branch pairs for the signed-in instance. It uses six concurrent
    checks, a 15-second deadline and the shared branch access cache. Only retained analyses with confirmed access are
    returned, with the current GitLab project name and path, branch, publication date and short
    commit. The list opens project dashboards and combines selected projects or an entire GitLab
    namespace with its subgroups. Dashboard links keep one branch per project and use the existing
    project count and URL length limits. A retained analysis of an older head is marked for update.
    The picker opens on an empty home or when a shared selection is present.
    Fuzzy matching runs locally for names and full paths with case and accent folding, subsequence
    scoring and highlights. Member projects, visible groups and each expanded group's subgroups
    and projects load in batches of at most 500, using GitLab pages of 100. Lists with further
    results can also search GitLab and load another batch.


### Version 0.3.1 (lots 12–19)

12. **Git attribution parity and differential tests.** Algorithm version 3 uses targeted blame
    for competing rename destinations (§1). Scripted cases cover identical and edited copies
    of a deleted file, competing sources and exclusion or language changes. The pinned Git
    image also checks four generated histories starting at seed 12345. Set `WDW_TEST_SEED`
    (unsigned 32-bit) and `WDW_TEST_HISTORIES` (positive count) for consecutive seeds. Each
    differential test names the command to replay that seed in the engine test image.
13. **Reproducible replay benchmark.** Measure replay plus churn against the ten-minute
    budget (§1) on a [synthetic repository](benchmark.md) with 5,201 commits using the
    pinned Git. CI checks a smaller history for deterministic output and consistent counters.
    Run the full benchmark on the target host when changing the engine or the Git pin.

14. **Shared analytics engine.** Both dashboards use the same grouping, team roll-up,
    cross filters, ranking, colours, cumulative series, churn, facets and period summaries (§2).
    A single project supports the language filter and local zoom on either axis. Access checks
    precede reads and the server cache remains independent of the viewer. Fixed-seed tests read
    the same SQLite histories through both readers and compare every day, week and month end,
    including the sum of staggered projects.
15. **Force refresh of one branch.** Confirm *Force refresh* on its dashboard or in
    *Analysed projects*. A new clone, full replay and churn calculation replace the result
    even at the same sha. The dashboard keeps the charts visible during refresh and shows
    errors alongside the previous result. Loading a page and analysing a selection never
    request a forced refresh.
16. **Personal spaces and date comparison.** See §3, §5 and §6. The shared aggregation
    counts filtered ownership through the ends of A and B independently of chart zoom,
    buckets and legend visibility. Clamp to the selected timeline and require A < B before
    and after clamping. Carry forward from zero. Count churn and available first-parent
    commits in (A, B]. Compute change relative to A only for a nonzero base. Shares use
    each date's full filtered total. The Others subtotal follows chart ranking. Both
    subtotals and totals include entities beyond the combined view's 1,000-row limit.
17. **Incremental analysis and resume.** Reuse a compatible first-parent prefix and
    compute churn over newly reachable commits (§1–§4). Compare complete outputs and
    per-file owners across fixture and generated history cuts. Exercise process death,
    forced replacement, corruption and retention. See [measurements](benchmark.md).
18. **Components and ownership concentration.** Opt in with `WDW_COMPONENTS` (§2–§3).
    Transfer ownership on renames and preserve exclusions. Support both dashboards,
    saved selections and date comparisons. Report largest share, minimum owners covering
    half the lines and sum of squared shares, without inferring personal risk.
19. **Scheduled refresh.** Optional worker [configuration](deployment.md#scheduled-refresh)
    checks selected GitLab branches without user sessions (§3–§4). Reuse unchanged heads
    under matching rules and resume incremental analysis for new heads. Display the outcome
    and deadlines on the authorised single-project dashboard.
