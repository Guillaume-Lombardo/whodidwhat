# Roadmap

Each lot is one pull request. Details and rules: [PLAN.md](PLAN.md).

- [x] Lot 1 — Skeleton (pnpm monorepo, lint, tests, CI, Dockerfiles, compose) + replay engine CLI
  on scripted bare fixtures with the `git blame` oracle + performance criterion. No GitLab dependency.
- [ ] Lot 2 — Login & selection: instance allowlist, encrypted session, CSRF/origin checks, token
  scope detection, group/project picker, branch selector.
- [ ] Lot 3 — Worker & single-project dashboard: hardened clone, jobs, progress, analysis storage,
  access check on every read, stacked area + churn charts.
- [ ] Lot 4 — Groups & multi-project: time-bucket aggregation, language/project filters, 7-day purge.
- [ ] Lot 5 — Aliases & teams: merge identities / assign to team, suggestions, JSON import/export.
- [ ] Lot 6 — Polish: docs (rules, privacy), configuration, image publication.
