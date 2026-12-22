# What the numbers mean, and what is stored

For the people who read the dashboards and the people who answer their questions. The design
rules behind it are in [PLAN.md](PLAN.md) §1–§3; this page says what they mean in practice.

## What whodidwhat measures

- **Surviving lines (ownership):** for every text line present in the branch at a point in time,
  the person who wrote it, as `git blame` would say. The chart shows, over time, how many of the
  lines still in the branch each person, team, language or project owns. A line rewritten by
  someone else changes owner; a deleted line no longer counts for anyone.
- **Churn:** lines added and removed per day, week or month by each author, whether or not they
  survived. It tells activity, not ownership.
- Numbers are **exact under the rules below**: the engine is checked line by line against
  `git blame` of the pinned git version on scripted repositories (renames, merges, conflicts,
  binaries, symlinks, CRLF…), in CI.

### How the history is read

- **One branch, its first-parent history.** The timeline follows the commits as they landed on
  the analysed branch (the "main line"); a merged feature branch appears at the date of its merge
  commit.
- **Merges are attributed like `git blame`:** when a merge commit changes a file, the file's
  owners are taken from `git blame` at that merge, so lines written in a feature branch keep their
  real author, and lines written while resolving a conflict belong to the person who merged. A
  squash merge is one commit by its author: everything in it belongs to that person.
- **Time axis:** the date of a point is the committer date of the first-parent commit, never
  earlier than the previous point (a commit with a clock in the past is drawn at the previous
  date). Periods and buckets are UTC days; weeks start on Monday. A single project can also be
  drawn per commit.
- **Churn dates** are author dates of every non-merge commit reachable from the analysed commit,
  kept inside the ownership timeline. Lines written to resolve merge conflicts are not in the
  churn. A renamed file counts only its modified lines.
- **Competing renames.** If one file is deleted and replaced by two similar files, `git blame`
  can trace both back to the same original author. Ownership follows that result for each file.
  Churn uses the commit-wide pairing from `git log -M`, so it can count the second file as
  entirely added.
- **The analysis is of one commit:** the branch head when it was analysed. When the branch
  moves (new commits, rebase, force-push) the dashboard offers a new analysis instead of showing
  stale numbers.

### Comparing two dates

*Compare dates* takes snapshots at the ends of two UTC days, A before B. Days outside
the selected projects' history move to the nearest boundary with a notice. Two distinct
days must remain. Each project starts at zero and keeps its last count between commits.
The change is B minus A, divided by A for the relative change (a dash when A is zero).
Shares use all filtered lines on each day. Hidden chart series still count and *Of which
Others* is already included in *Total*. Added and removed lines use the churn rules above,
after day A through day B inclusive. First-parent commits use the ownership clock over
that same interval and appear only for a single project without language or component grouping or filtering.

### Who is "who"

- **Author name and email of each commit, after the repository's `.mailmap`** (the mailmap of
  the analysed commit, applied to the whole history). A repository without a mailmap shows every
  spelling of a name or email separately.
- On top of that, each viewer can merge identities into people and put people in teams
  (*People & teams*). This is applied when a dashboard is read: the analyses themselves never
  change, and two viewers can group the same identities differently.
- Identities are matched across projects by exact name and lower-cased email.

### Which files and lines count

- **Text files only.** A file is binary when its content has a NUL byte in the first 8000 bytes
  (git's own test); binaries, symbolic links and submodules are never counted. `.gitattributes`
  is ignored on purpose (a file marked `-diff` or `binary` but containing text is still counted),
  so the result does not depend on attributes that can change over time.
- **Excluded from the totals, shown separately:** vendored directories (`vendor/`,
  `node_modules/`, `third_party/`, `external/`…), lockfiles (`package-lock.json`, `yarn.lock`,
  `pnpm-lock.yaml`, `Cargo.lock`, `go.sum`, `poetry.lock`…) and generated or minified code
  (`.min.js`, `.pb.go`, `_pb2.py`, `.generated.ts`…). The dashboards show how many lines were
  left out.
- **Excluded by default, configurable:** data, document, office, archive and package files:
  `*.csv`, `*.tsv`, `*.json`, `*.txt`, `*.svg`, `*.jmx`, `*.pdf`, `*.rtf`, `*.pickle`, `*.pkl`,
  Word (`*.doc`, `*.docm`, `*.docx`, `*.dotm`, `*.dotx`), Excel (`*.xls`, `*.xlsb`, `*.xlsm`,
  `*.xlsx`, `*.xltm`, `*.xltx`), PowerPoint (`*.ppt`, `*.pptm`, `*.pptx`, `*.pps`, `*.ppsm`,
  `*.ppsx`, `*.potm`, `*.potx`), OpenDocument (`*.odt`, `*.ods`, `*.odp`), `*.zip`, `*.deb`
  and `*.rpm`. This list applies when `WDW_EXCLUDE_PATHS` is unset or empty. Administrators
  can replace it with their own comma-separated list of case-sensitive, gitignore-style globs,
  or set `none` to keep only the built-in exclusions. For example, `*.csv` and `*.pem` match at
  any depth, `data/**` matches under the root's `data/`, and `docs/*.json` matches immediate
  children of the root's `docs/`. A leading slash anchors a pattern to the repository root.
  A trailing slash matches directories and their descendants. Use positive globs only and
  escape an initial literal `!` or `#` with a backslash. Spaces around patterns are trimmed
  unless a trailing space is escaped. Duplicate patterns and list order do not affect the rules.
- Excluded files are still replayed for ownership. A rename moves surviving lines into or out
  of the totals according to the new path. Churn omits changes to excluded files, using the
  destination path for a rename and the last path for a deletion.
- **Language** comes from the file name or extension (a table close to GitHub Linguist's);
  anything unknown is *Other*. The language of a line is the one of the file it is in now.
- The list is the same for every repository on a server, versioned as `rulesHash`; the footer of
  every page shows its first characters and lists any configured patterns. The patterns are
  also visible before sign-in in `excludePaths` at `<BASE_PATH>/api/health`.

### Components and ownership concentration

The optional [worker rules](deployment.md#component-rules) apply to all projects. The first
matching label wins, otherwise *Other*. A rename transfers surviving lines to the current
component, including across exclusions. Churn follows the same destination and deletion
rules as language. Exact label matches across projects are pooled so one server-wide
category such as *Backend* can be read across a selection. Use the project filter to isolate
one repository. *Others* in the chart groups series outside the top N.

The table uses filtered surviving lines at the end of the selected period, before hiding or
folding any series. People include each ungrouped Git identity as a separate contributor.
The *Ungrouped* column counts those lines. Multiple identities for the same person can
therefore make ownership look more dispersed until aliases are configured. Team shares
use only lines assigned to main teams, rolled up to the displayed level (top level outside
the team view). *Unassigned* shows how many lines that leaves out, including people with
no team. Those lines still count in the charts and in the people figures.

- **Top share** is the largest fraction of eligible lines owned by one person or team.
- **Half** is the minimum number of owners whose combined shares reach at least 50%.
- **HHI** (Herfindahl–Hirschman index) is the sum of squared shares on a 0–1 scale.
  Four equal owners give 25%, 2 and 0.25. One owner gives 100%, 1 and 1.
  A dash means no eligible lines.

These describe authorship of surviving text. Reviews, pairing, experience, availability
and actual knowledge are outside the calculation. There is no risk threshold or individual rating.

### What is deliberately not done

- **Whitespace-only changes count** (no `git blame -w`): re-indenting a block makes it yours.
- **Individual lines moved or copied between files are not followed** (no `git blame -C`/`-M`): moving a
  function to another file makes its lines new in that file. A renamed file keeps its owners.
- **Merge commits are not churn**, and **who reviewed or approved** a change is not measured.
- **Lines of code are not a measure of value.** Generated code that is not recognised as such,
  large data files in text form, or a bulk reformatting weigh a lot. Read the charts with that in
  mind, and use the language and project filters to look at what matters.

### Versions

- `algoVersion` is the version of the replay rules and of the exact git commands; `rulesHash`
  identifies exclusions, languages and ordered component rules. Both are part of the key of every analysis and
  appear in the page footer and at `<BASE_PATH>/api/health`. A new key, including after an
  exclusion change, triggers an analysis on demand when no matching result exists.

## Privacy: what is stored

whodidwhat stores as little as possible, on the server only (one SQLite file on the data volume,
`whodidwhat.sqlite`). Nothing is kept in the browser except the session cookie and the theme
choice (local storage).

| Data | Where | How long |
|---|---|---|
| Analyses: project id and path, branch and analysed commit; per commit of its history, the author's name and email (after mailmap), commit sha and dates; line counts per author, language and day | SQLite, tables written by the worker | `WDW_ANALYSIS_RETENTION` after creation once published (default `7d`, or `never` for no age limit), then deleted with all its rows on the next purge pass. Older heads of a branch: 15 minutes after a replacement head is seen. |
| Checkpoints with commit ids, dates, counts, per-line owner numbers, salted hashes of paths and identities and replay counters | SQLite, `checkpoints` | One final snapshot per branch follows the analysis. One intermediate snapshot follows its job until replaced, cleared on publication or purged. Both are subject to disk space limits. |
| Optional scheduled targets, last result, next deadline, failure count, fixed error code and retained analysis id | SQLite, `schedules` | Until removed from the worker configuration and restarted. Jobs record whether they were scheduled. |
| Analysis jobs (project, branch, state, progress, error reason; who asked is kept in the worker's memory only, for the per-user limits) | SQLite | Same configured retention, measured from job completion. |
| *People & teams* of each viewer: people names, team names, and the git names and emails merged into them, per GitLab user and instance | SQLite, table `people_configs` (written by the web app) | **Until the user clicks *Delete all*** (it is not purged with the analyses). The previous version is kept for *Undo* until the next change or *Delete all*. |
| Personal space per GitLab instance and user id, including selection names, project ids, branches, grouping, filters (including group paths and team keys), team level, axis, top count and bucket | SQLite, table `personal_spaces` | Until you remove items or choose *Delete personal space*. Independent of analysis retention, with no undo copy. |
| Session (GitLab instance, user id, username, display name, avatar URL, token rights, and the token) | Encrypted cookie in the viewer's browser only (`HttpOnly`, `Secure`) | 8 hours, or until sign-out |
| Logs | Container output (`docker compose logs`) | As configured for your container runtime |

[Scheduled refresh](deployment.md#scheduled-refresh) is off by default. It uses a separate
read-only credential supplied by the administrator in a mounted file or worker environment.
The application never saves a copy. Access to the schedule credential does not pass to
viewers. Each reader needs their own branch access to see the result and schedule status.
After every successful check, even on an unchanged head, the result stays protected from
age-based deletion through the next due time plus 15 minutes. Repeated successes can keep it
indefinitely. Failures do not renew protection. A later check recomputes missing results.
Superseded heads still expire after 15 minutes.

Components are off by default. When enabled, analyses and checkpoints also retain
administrator-chosen labels and *Other*. The worker never derives labels from directory
names. Matching paths and component patterns stay out of stored results. Component filters
can persist in personal spaces and appear in aggregate request URLs and proxy logs.
Disabling the setting stops new labels. Previously stored data follows the retention
and deletion rules above.

When a branch advances, the worker can reuse an earlier analysis after a fresh clone.
The same first-parent history, mailmap, rules and versions must still apply. A mismatch
or damaged checkpoint triggers a full calculation if no other valid snapshot exists. The worker saves progress every 250
first-parent commits, up to 8 MiB per checkpoint. After an interruption it needs another
authorised request or scheduled check. A forced refresh always starts from the
beginning. All readers keep seeing complete published results only.

The hashes carry a new random salt for each snapshot. Someone with the database can
still test guesses about file names and identities. Protect backups accordingly. With
`never`, even an interrupted job may keep its checkpoint indefinitely. The worker keeps at most 256 MiB
of checkpoint data across all projects, removing the oldest writes first. Low disk space
can clear checkpoints without affecting published analyses. When a new head is seen,
the old analysis and its snapshot expire together after 15 minutes.

A confirmed *Force refresh* checks your access again, clones the current branch and rebuilds
its results. During a queued or running refresh, deletion of the matching results for
the requested and cloned commits is deferred until a later purge pass. A successful
replacement immediately removes the old analysis of the same commit and rules. Failure leaves it subject to the usual retention. Jobs record whether
a refresh was forced. The worker keeps per-user refresh limits in memory.

The footer shows the effective retention. The age-based purge runs on worker startup and then
every `WDW_PURGE_INTERVAL` (default `1h`). The web app's derived analysis cache has the same age
limit and a 96 MB memory budget. It drops data for analyses deleted by the worker on the next
cache sweep, including with `never`. Each request looks up the analysis in SQLite before using
a cached copy.

With `never`, current analyses retain commit metadata and authors' names and emails
indefinitely. Finished jobs also accumulate, so the database and its backups can keep growing.
A new branch head observed by whodidwhat still starts the 15-minute cleanup of the older head.
Temporary clones and unfinished analyses are cleaned up independently, and the worker still
reclaims unused database pages. New clones are refused when free disk space drops below
`WDW_MIN_FREE_MB`. A branch that is never checked again can keep its last analysis.

**Never stored:**

- **GitLab tokens.** A viewer token lives in the encrypted session cookie and, while a job clones a
  repository, in the worker's memory; it is never written to the database, a file or a log
  (Git diagnostics are reduced to fixed categories and numeric exit codes).
- **Source code.** Repositories are cloned into a temporary directory of the data volume, used
  for the analysis, then deleted (the whole clone directory is also wiped when the worker starts).
  Analyses and checkpoints keep the metadata described above.
- File contents, file names from analysed repositories and commit messages are not stored.

Dashboards, *Analysed projects* and *People & teams* only show data from
branches the viewer's own GitLab token can read (the GitLab access check is reused for up to
5 minutes). Analyses are shared between viewers who can read the same branch. *People & teams*
are private to each GitLab user (every token of a group or project access token's bot user
shares one).

*Analysed projects* checks up to 200 distinct project and branch pairs with the most recent
retained published analyses in the session's instance, six at a time, with a 15-second deadline.
If the deadline is reached, the list only includes candidates whose checks finished in time.
An older readable analysis may fall outside this window. GitLab project names
and paths, analysed branches, dates and short commit IDs are returned only after access is
confirmed. Links and counts use those same rows. The API emits no totals or truncation flag
for the unchecked or unreadable candidates. A retained analysis of an older head can appear
with *Update available*. Dashboards still independently verify access and require an analysis
of the current head and rules. Purged analyses disappear from the list.
The window is shared by the whole instance: a viewer who watches their own analyses drop out of
it can infer roughly how many other branches were analysed since, never which ones. Project names
and paths read for a viewer are reused for that viewer for up to 5 minutes, like access checks.

A group or project token shares its bot user's personal space with other tokens of that bot.
Each saved item opens only for its owner. GitLab checks each branch afresh at opening.
A renamed project gets its current display name. Historical charts still use the path at
analysis time. A denied or missing branch remains saved by id and branch name. Sharing
projects and dates puts the instance, project ids, branches and dates in the URL, which
may appear in browser history and proxy logs. Private selection names and settings stay
out of shared links. Home's *Export personal data* downloads the saved items as JSON.
*Delete personal space* removes the entire row, independently of *People & teams*.
SQLite may retain traces in unused pages or its write-ahead log. Deleting a row does
not erase earlier backups.

**Export:** *Export JSON* on the *People & teams* page downloads the viewer's configuration (the
same names and emails); it is only created on that explicit click. Administrators can back up
the whole database (see [deployment.md](deployment.md#data-volume-backup-and-restore)); the backup holds the
same personal data and should be handled like it.

**Erasing data:** a viewer erases their *People & teams* with *Delete all*. To age out retained
analyses, an administrator can set a finite retention in `.env` and apply it with
`docker compose up -d --wait`. Removing the data volume (`docker compose down -v`) erases all data
in that volume, including personal spaces and *People & teams*. Backups must be managed separately.
