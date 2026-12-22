# Replay benchmark

Run from the repository root with Docker and the project's pnpm version.

```sh
pnpm --silent benchmark --verify-points 3 > result.json
```

This builds the worker's `engine-test` target, runs a fresh container and removes it
on exit. The scripts live only in that stage. The benchmark checks the installed
Git against the engine pin and imports the compiled core. Build logs, a summary and
individual oracle records go to stderr. Stdout holds one JSON object. For concurrent
checkouts set `WDW_BENCH_NAME` to a unique simple name such as `bench-local`.
It also prefixes the container name, so omit registry paths and tags. The
budget is checked after the run. If Ctrl-C leaves Node running as PID 1,
use `docker ps` to identify the container and `docker stop <name>` to stop it.

- `--seed 42` selects the unsigned 32-bit generator seed. The default is 42.
- `--jobs 4` sets the maximum number of concurrent blames.
- `--limit-seconds 600` sets the wall-time budget. An overrun exits nonzero after
  reporting results. Use `--smoke --limit-seconds 0.001` to exercise this failure.
- `--verify-points 3` runs a second replay on the same repository and compares
  every tracked line to full-history Git blame at the root, midpoint and tip.
  Mismatches fail the command and include the commit and sample paths on stderr.
  Omit the option to skip verification.
- `--smoke` selects 261 commits. CI uses the existing test image, checks the
  seed-42 head against a fixed SHA, checks counters and allows 60 seconds for
  replay and churn. Shared runner timings are unsuitable for regression tracking.

## Workload (generator version 1)

Git fast-import writes a bare SHA-1 repository. A fixed sequence of hourly
timestamps, 12 fictional authors and a seeded PRNG determine its contents.
The default 5,201 commits include a root, 3,200 topic commits, 1,600 two-parent
merges and 400 direct changes. Merges account for 80% of changes landing on main.
Each of 800 pairs of concurrent topics starts at the same main commit and splits
four edits between them (one to three files per topic). Every 25th pair also edits
the same version line on both sides. The second merge records a third value,
so the merger owns the resolution.

The initial 400 modules use TypeScript, JavaScript, Python and Ruby paths across
13 directories, with 20 vendored files. Most have 20–239 lines and four have
3,000. A quarter of file selections target the first 40 modules specifically
to give frequently edited files longer blame histories. Changes replace lines,
append new ones, rename files, delete and replace modules and update five binary
assets. This exercises repeated whole-file blames, tree traversal and ownership
transfers with a mix of file sizes. The regular branch pattern, mostly unique
assignment lines, small patches and few conflicts simplify real development.
Large refactors, repeated boilerplate, long-lived branches, huge generated files
and histories with many ambiguous moves can cost substantially more.

## Measurement

A monotonic clock covers `Replay.run()`, consumption of all deltas and final
ownership aggregation, followed by `computeChurn()`. The limit applies to their
sum. Generation, opening the repository, verification, serialization, cloning
and database writes are outside that budget. File caches may be warm after import.
`commits` includes the topics. `firstParentCommits` counts the replay timeline.
`lines` counts all tracked text, including `excludedLines`. The built-in rules
classify the generated paths. The net sum of deltas must equal the final count.

`nodePeakRssKiB` is the high-water mark of the measuring Node process through
churn. Generation runs in a separate process. Where a private cgroup v2 exposes
`memory.peak`, `containerPeakBytes` includes Node, Git children, generation and
charged file cache since container start up to that same point. Otherwise it
is null. Host CPU, RAM and 1/5/15-minute load averages are as visible inside
Docker. Parallelism reports Node's available CPU count.

## Reference runs

Two consecutive fresh imports on a shared Debian 13 VM with four Intel Core
i9-12900HK vCPUs, four available CPUs and 12,515,037,184 bytes of visible RAM.
The commands below used the same local image name on both runs.

```sh
export WDW_BENCH_NAME=whodidwhat-l13-96ad83
pnpm --silent benchmark --verify-points 3
pnpm --silent benchmark
```

Both runs used generator 1, seed 42, 800 pairs, algorithm 3, Git 2.52.1 and four
blame slots. Both produced head `a057faf95a9263832a4a58c8ad028c807f5c9748`,
5,201 reachable commits, 2,001 first-parent commits, 1,600 merges, 3,264 blames,
85 blob probes, 3,601 churn commits and 61,450 final lines (2,141 excluded).

| Metric | Run 1 | Run 2 |
| --- | ---: | ---: |
| Load before (1/5/15 min) | 2.23 / 1.59 / 1.45 | 3.83 / 2.01 / 1.59 |
| Load after (1/5/15 min) | 2.73 / 1.72 / 1.49 | 3.71 / 2.08 / 1.62 |
| Replay (ms) | 9,436.56 | 9,894.24 |
| Churn (ms) | 171.17 | 209.62 |
| Total (ms), budget 600,000 | 9,607.73 | 10,103.86 |
| Node peak RSS (KiB) | 143,820 | 163,464 |
| Container peak (bytes) | 131,350,528 | 141,176,832 |

Algorithm 2 took 10.06 s and 14.40 s for the same 3,264 blames. The one-minute
load was lower during the algorithm 3 runs, and two runs per version cannot
establish a speedup. This workload renames one file at a time, so it does
not trigger the extra blames for competing destinations.

Resident shared pages can count towards RSS while charged to another cgroup,
so the container peak can be lower. Run 1's separate oracle pass found zero
mismatches across 401 text files at each of first-parent indices 0, 1,000
and 2,000 (63,272, 62,396 and 61,450 lines respectively). Run 2 skipped the oracle.
