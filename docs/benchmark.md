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

## Incremental replay (lot 17)

Run `pnpm --silent benchmark --checkpoints` with the full generator. The usual L13
measurement runs first. The additional samples run in fresh Node processes against
the same imported repository. They time `analyze()` through consumption of all
records, including opening the repository, hashing output, recovering saved state
and writing checkpoints. Each sample has its own peak RSS. The write column
measures only SQLite WAL upserts into a scratch table. Total time also includes
encoding, checksums and any intermediate snapshots. Cloning, worker IPC, writing
ordinary analysis rows and preparing the cuts are outside these samples.

Every run must have the same digest of all output records, including counters
and omitting only elapsed time. The suffix lengths count first-parent commits.
Git still reads metadata for the full history to restore identity order. The
first-parent patch and blame pass and the all-parent churn diff use only the suffix.

On the same four-vCPU host, Git 2.52.1, algorithm 3, generator 1, seed 42, four
blame slots and 5,201 reachable commits, the first measurement gave the following
results. A single run includes variation from host load and file caches.

| Sample | Total (ms) | SQLite writes | Write time (ms) | Node peak RSS (KiB) |
| --- | ---: | ---: | ---: | ---: |
| Full, disabled | 10,157.93 | 0 | 0 | 246,172 |
| Full, enabled | 10,884.49 | 9 | 56.43 | 252,264 |
| 1 commit | 223.57 | 1 | 13.05 | 238,076 |
| 50 commits | 580.15 | 2 | 12.25 | 237,172 |
| 500 commits | 3,981.89 | 3 | 35.89 | 237,096 |

The full run took 7.2% longer with checkpoints enabled. The final snapshot was
1.51 MiB. A separate pinned-Git differential campaign covered seeds 171700–171799
(`WDW_TEST_SEED=171700 WDW_TEST_HISTORIES=100`) at four cuts per history.

## Optional components

On the version 1 workload (seed 42, four jobs), three full replays per configuration
gave the following medians. Each run used a fresh repository in the pinned engine image,
the default exclusions and an empty checkpoint store. Timings include checkpoint creation
and one SQLite transaction for ownership and churn, excluding repository generation.
Database sizes cover the migrated schema and those two tables only. The final checkpoint
was measured separately in memory.

| Rules | Median | Delta rows | Churn rows | SQLite | Checkpoint bytes | Included lines |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Disabled | 11.15 s | 5,908 | 2,758 | 480 KiB | 1,584,317 | 59,309 |
| 13 components | 11.19 s | 7,131 | 3,602 | 620 KiB | 1,985,907 | 59,309 |

The rules ran from `Area0=src/module0/**` through `Area12=src/module12/**`.
Splitting classes increased row counts and storage. The time difference was smaller
than the variation between runs.
