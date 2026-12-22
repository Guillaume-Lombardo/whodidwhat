import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, cpus, loadavg, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  ALGO_VERSION,
  Classifier,
  DEFAULT_RULES,
  IdentityTable,
  PINNED_GIT_VERSION,
  Replay,
  analyze,
  computeChurn,
  gitVersion,
  openRepository,
} from '../../packages/core/dist/index.js';

const { values } = parseArgs({
  options: {
    smoke: { type: 'boolean' },
    checkpoints: { type: 'boolean' },
    seed: { type: 'string', default: '42' },
    jobs: { type: 'string', default: '4' },
    'limit-seconds': { type: 'string', default: '600' },
    'verify-points': { type: 'string', default: '0' },
  },
});
const pairs = values.smoke ? 40 : 800;
const seed = Number(values.seed);
const jobs = Number(values.jobs);
const limitSeconds = Number(values['limit-seconds']);
const points = Number(values['verify-points']);
assert(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Expected a uint32 seed');
assert(Number.isSafeInteger(jobs) && jobs > 0, 'Expected a positive job count');
assert(Number.isFinite(limitSeconds) && limitSeconds > 0, 'Expected a positive time limit');
assert(Number.isSafeInteger(points) && points >= 0, 'Expected a non-negative point count');
const git = await gitVersion();
assert.equal(git, PINNED_GIT_VERSION, 'Use the engine-test image with the pinned Git');

function containerPeakBytes() {
  // cgroup v2 with a private cgroup namespace. Never report the host's peak.
  try {
    if (readFileSync('/proc/self/cgroup', 'utf8').trim() === '0::/')
      return Number(readFileSync('/sys/fs/cgroup/memory.peak', 'utf8'));
  } catch {
    // Older kernels and restricted cgroup mounts may not expose memory.peak.
  }
  return null;
}

async function measure(ctx) {
  const identities = new IdentityTable();
  const classifier = new Classifier(DEFAULT_RULES);
  const replay = new Replay({ ctx, identities, classifier, blameConcurrency: jobs });
  const churn = { commits: 0 };
  const loadBefore = loadavg();
  const start = performance.now();
  let netLines = 0;
  for await (const event of replay.run()) {
    for (const row of event.deltas) netLines += row.delta;
  }
  const ownership = replay.finalOwnership();
  const replayEnd = performance.now();
  const rows = await computeChurn({ ctx, identities, classifier }, churn);
  const end = performance.now();
  const nodePeakRssKiB = process.resourceUsage().maxRSS;
  const containerPeak = containerPeakBytes();
  const lines = ownership.reduce((n, row) => n + row.lines, 0);
  const excluded = ownership.reduce((n, row) => n + (row.excluded ? row.lines : 0), 0);
  const { commits, merges, blames, blobProbes } = replay.stats;
  assert.equal(merges, pairs * 2);
  assert.equal(commits, 1 + merges + pairs / 2);
  assert.equal(churn.commits, 1 + pairs * 4 + pairs / 2);
  assert(blames >= 4 * pairs && blobProbes > 0 && rows.length > 0);
  assert.equal(lines, netLines);
  assert(lines > excluded && excluded > 0);
  return {
    generatorVersion: 1,
    seed,
    pairs,
    head: ctx.sha,
    algoVersion: ALGO_VERSION,
    git,
    jobs,
    commits: merges + churn.commits,
    firstParentCommits: commits,
    merges,
    blames,
    blobProbes,
    churnCommits: churn.commits,
    lines,
    excludedLines: excluded,
    replayMs: replayEnd - start,
    churnMs: end - replayEnd,
    totalMs: end - start,
    limitSeconds,
    withinBudget: end - start <= limitSeconds * 1000,
    nodePeakRssKiB,
    containerPeakBytes: containerPeak,
    host: {
      cpu: cpus()[0].model,
      cpus: cpus().length,
      parallelism: availableParallelism(),
      memoryBytes: totalmem(),
      loadBefore,
      loadAfter: loadavg(),
    },
  };
}

const gitDir = mkdtempSync(join(tmpdir(), 'wdw-benchmark-'));
const branch = 'main';
try {
  execFileSync('git', ['init', '-q', '--bare', '--object-format=sha1', '-b', branch, gitDir]);
  // Keep the generator out of the replay process's RSS high-water mark.
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, 'generate.mjs'), String(seed), String(pairs)],
    { cwd: gitDir, stdio: 'inherit' },
  );
  const { ctx, dispose } = await openRepository(gitDir, branch);
  try {
    if (values.smoke && seed === 42)
      assert.equal(ctx.sha, '20a3e2deb3c1671e04895a72a3c6ebfcc75b8029');
    const result = await measure(ctx);
    if (values.smoke && seed === 42) {
      assert.equal(result.lines, 63260);
      assert.equal(result.excludedLines, 3143);
    }
    console.error(
      `${result.commits} commits, ${result.merges} merges, ${result.blames} blames, ${result.lines} lines, ` +
        `replay ${result.replayMs.toFixed(1)} ms + churn ${result.churnMs.toFixed(1)} ms, ` +
        `Node peak RSS ${result.nodePeakRssKiB} KiB, ${limitSeconds}s budget ${result.withinBudget ? 'OK' : 'EXCEEDED'}`,
    );
    if (!result.withinBudget) process.exitCode = 1;

    if (values.checkpoints) {
      assert(!values.smoke, 'Checkpoint measurements require the full history');
      function sample(sha, mode, source = '', target = 'result') {
        return JSON.parse(
          execFileSync(
            process.execPath,
            [
              join(import.meta.dirname, 'checkpoints.mjs'),
              gitDir,
              sha,
              String(jobs),
              mode,
              source,
              target,
            ],
            { encoding: 'utf8' },
          ),
        );
      }
      const baseline = sample(ctx.sha, 'off');
      result.checkpoints = [baseline, sample(ctx.sha, 'on')];
      const cuts = [500, 50, 1];
      let previous = '';
      for (const cut of cuts) {
        const sha = execFileSync('git', ['rev-parse', ctx.sha + '~' + cut], {
          cwd: gitDir,
          encoding: 'utf8',
        }).trim();
        sample(sha, 'prepare', previous, String(cut));
        previous = String(cut);
        result.checkpoints.push(sample(ctx.sha, 'suffix-' + cut, previous));
      }
      for (const run of result.checkpoints) assert.equal(run.digest, baseline.digest);
    }
    let verified = 0;
    let mismatches = 0;
    if (points) {
      for await (const record of analyze({
        gitDir,
        branch,
        jobs,
        churn: false,
        verify: { points },
      })) {
        if (record.type !== 'verify') continue;
        console.error(JSON.stringify(record));
        verified++;
        mismatches += record.mismatchCount;
      }
      assert.equal(verified, Math.min(points, result.firstParentCommits));
    }
    if (mismatches) process.exitCode = 1;
    console.log(JSON.stringify({ ...result, verified, mismatches }, null, 2));
  } finally {
    await dispose();
  }
} finally {
  rmSync(gitDir, { recursive: true, force: true });
}
