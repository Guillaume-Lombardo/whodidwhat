# Contributor rules

- Design source of truth: `docs/PLAN.md`. Progress: `docs/ROADMAP.md` (tick the lot in its PR).
- Code, identifiers, docs, commit messages and PR descriptions in English.
- Branches: `feat/`, `fix/`, `chore/`, `docs/` + short kebab-case. One lot = one PR, squash-merged.
- Never mention AI tools, assistants or models in commits, branches, PR titles/descriptions or
  comments. No `Co-Authored-By` trailers, no "Generated with" footers.
- Never commit secrets. GitLab test tokens come from the environment (`WDW_TEST_GITLAB_TOKEN`), never
  from files in the repo.
- Docker/Podman builds and heavy test suites run on the Linux dev host, not on a laptop.
