# Roadmap

Each lot is one pull request. Details and rules: [PLAN.md](PLAN.md).

- [x] Lot 1 — Skeleton (pnpm monorepo, lint, tests, CI, Dockerfiles, compose) + replay engine CLI
  on scripted bare fixtures with the `git blame` oracle + performance criterion. No GitLab dependency.
- [x] Lot 2 — Login & selection: instance allowlist, encrypted session, CSRF/origin checks, token
  scope detection, group/project picker, branch selector.
- [x] Lot 3 — Worker & single-project dashboard: hardened clone, jobs, progress, analysis storage,
  access check on every read, stacked area + churn charts.
- [x] Lot 4 — Groups & multi-project: time-bucket aggregation, language/project filters, scheduled purge.
- [x] Lot 5 — Aliases & teams: merge identities / assign to team, suggestions, JSON import/export.
- [x] Lot 6 — Polish: docs (rules, privacy, deployment), configuration, image publication.
- [x] Lot 7 — Configurable file exclusions (`WDW_EXCLUDE_PATHS`, part of `rulesHash`).
- [x] Lot 8 — UBI 10 base images for web, worker and engine tests.
- [x] Lot 9 — Configurable analysis retention and purge schedule (or no purge).
- [x] Lot 10 — Team hierarchy (sub-teams, roll-up by level, import/export v2).
- [x] Version 0.2.0.
- [x] Lot 11 — Analysed projects on the home page, group dashboard links and fuzzy project search.
- [x] Version 0.3.0.
- [x] Lot 12 — Git attribution parity and differential tests.
- [x] Lot 13 — Reproducible replay benchmark.
- [x] Lot 14 — Shared analytics engine for single and multi-project dashboards.
- [x] Lot 15 — Force refresh of an analysis.
- [x] Lot 16 — Personal spaces: saved selections, favourites and date comparison.
- [x] Lot 17 — Incremental analysis and resume.
- [x] Lot 18 — Components and knowledge concentration.
- [x] Lot 19 — Scheduled refreshes.
- [x] Version 0.3.1.
