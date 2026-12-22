import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { compatibility, Recorder, restore, type CheckpointOptions } from './checkpoint.js';
import { computeChurn } from './churn.js';
import { EMPTY_TREE, type GitContext } from './git/commands.js';
import { runGit } from './git/process.js';
import { IdentityTable } from './identities.js';
import { Replay, type ReplayStats } from './replay.js';
import { Classifier, DEFAULT_RULES, rulesHash, type Rules } from './rules.js';
import type {
  ChurnDayRow,
  CommitMeta,
  FinalOwnershipRow,
  Identity,
  OwnershipDeltaRow,
} from './types.js';
import { verifyOwnership, type VerifyResult } from './verify.js';
import { ALGO_VERSION } from './version.js';

export class LocalAttributesError extends Error {
  constructor() {
    super('Repository defines attributes: analyse a clean clone');
  }
}

export interface AnalyzeOptions {
  /** Bare repository path. */
  gitDir: string;
  /** Branch name (refs/heads/<branch>); used to resolve the sha when `sha` is not given. */
  branch: string;
  /** Exact commit to analyse; defaults to the branch head. */
  sha?: string;
  /** Concurrent blames (replay and oracle). */
  jobs?: number;
  /** First-parent commit indexes at which ownership is checked against `git blame`. */
  verify?: 'all' | { points: number } | number[];
  /** Compute churn (default true). */
  churn?: boolean;
  rules?: Rules;
  checkpoint?: CheckpointOptions;
}

export type AnalysisRecord =
  | {
      type: 'analysis';
      algoVersion: number;
      rulesHash: string;
      gitVersion: string;
      branch: string;
      sha: string;
      objectFormat: string;
      firstParentCommits: number;
    }
  | ({ type: 'identity' } & Identity)
  | ({ type: 'commit' } & CommitMeta)
  | ({ type: 'ownership_delta' } & OwnershipDeltaRow)
  | ({ type: 'verify'; commitIdx: number } & VerifyResult)
  | ({ type: 'churn_day' } & ChurnDayRow)
  | ({ type: 'final_ownership' } & FinalOwnershipRow)
  | ({
      type: 'stats';
      durationMs: number;
      churnCommits: number;
      verifiedCommits: number;
      verifyFailures: number;
    } & ReplayStats);

export async function gitVersion(): Promise<string> {
  const { stdout } = await promisify(execFile)('git', ['--version'], {
    env: { PATH: process.env.PATH },
  });
  return stdout.trim().replace(/^git version /, '');
}

const HEX_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Opens a bare repository: resolves the analysed sha and builds the git context. */
export async function openRepository(
  gitDir: string,
  branch: string,
  sha?: string,
): Promise<{ ctx: GitContext; objectFormat: string; dispose: () => Promise<void> }> {
  if (branch.startsWith('-') || branch.includes('..') || branch === '')
    throw new Error(`invalid branch "${branch}"`);
  if (sha !== undefined && !HEX_RE.test(sha)) throw new Error(`invalid sha "${sha}"`);
  const emptyHome = await mkdtemp(join(tmpdir(), 'wdw-home-'));
  try {
    const probe: GitContext = { gitDir, sha: 'HEAD', emptyTree: EMPTY_TREE.sha1 ?? '', emptyHome };
    const objectFormat = (await runGit(probe, ['rev-parse', '--show-object-format']))
      .toString()
      .trim();
    const emptyTree = EMPTY_TREE[objectFormat];
    if (!emptyTree) throw new Error(`unsupported object format ${objectFormat}`);
    // git always reads $GIT_DIR/info/attributes; attributes must not change the analysis (PLAN §1).
    const infoAttributes = (
      await runGit(probe, ['rev-parse', '--path-format=absolute', '--git-path', 'info/attributes'])
    )
      .toString()
      .replace(/\n$/, '');
    const attributes = await readFile(infoAttributes, 'utf8').catch(() => '');
    if (attributes.split('\n').some((l) => l.trim() !== '' && !l.trim().startsWith('#')))
      throw new LocalAttributesError();
    const ref = sha ?? `refs/heads/${branch}`;
    const resolved = (
      await runGit({ ...probe, emptyTree }, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${ref}^{commit}`,
      ])
    )
      .toString()
      .trim();
    return {
      ctx: { gitDir, sha: resolved, emptyTree, emptyHome },
      objectFormat,
      dispose: () => rm(emptyHome, { recursive: true, force: true }),
    };
  } catch (err) {
    await rm(emptyHome, { recursive: true, force: true });
    throw err;
  }
}

function verifyPoints(spec: AnalyzeOptions['verify'], total: number): Set<number> {
  if (!spec || total === 0) return new Set();
  if (spec === 'all') return new Set(Array.from({ length: total }, (_, i) => i));
  if (Array.isArray(spec)) return new Set(spec.map((i) => (i < 0 ? total + i : i)));
  const k = Math.max(1, Math.min(spec.points, total));
  if (k === 1) return new Set([total - 1]);
  return new Set(Array.from({ length: k }, (_, i) => Math.round((i * (total - 1)) / (k - 1))));
}

/**
 * Full analysis of one branch at one sha, streamed as records (NDJSON in the CLI): replay
 * (identities, commits, ownership deltas), optional oracle checks, churn, final ownership, stats.
 */
export async function* analyze(opts: AnalyzeOptions): AsyncGenerator<AnalysisRecord> {
  const started = Date.now();
  const rules = opts.rules ?? DEFAULT_RULES;
  const jobs = Math.max(1, opts.jobs ?? 4);
  const { ctx, objectFormat, dispose } = await openRepository(opts.gitDir, opts.branch, opts.sha);
  try {
    const total = Number(
      (await runGit(ctx, ['rev-list', '--first-parent', '--count', ctx.sha])).toString().trim(),
    );
    const version = await gitVersion();
    yield {
      type: 'analysis',
      algoVersion: ALGO_VERSION,
      rulesHash: rulesHash(rules),
      gitVersion: version,
      branch: opts.branch,
      sha: ctx.sha,
      objectFormat,
      firstParentCommits: total,
    };
    const checkpoint = opts.checkpoint;
    // Verification can ask for live file state at any prefix point.
    const key =
      checkpoint && !opts.verify && opts.churn !== false
        ? await compatibility(ctx, checkpoint.scope, version, rulesHash(rules), objectFormat).catch(
            () => {
              checkpoint.report('full replay: repository compatibility unavailable');
              return undefined;
            },
          )
        : undefined;
    const saved = key && checkpoint ? await restore(ctx, key, checkpoint, total) : undefined;
    const recorder = key && checkpoint ? new Recorder(key, checkpoint) : undefined;
    const identities = saved?.identities ?? new IdentityTable();
    const classifier = new Classifier(rules);
    const replay = new Replay({
      ctx,
      identities,
      classifier,
      blameConcurrency: jobs,
      prefix: saved?.prefix,
    });
    const points = verifyPoints(opts.verify, total);
    let verifiedCommits = 0;
    let verifyFailures = 0;
    for (const event of saved?.events ?? []) {
      recorder?.append(event);
      for (const identity of event.newIdentities) yield { type: 'identity', ...identity };
      yield { type: 'commit', ...event.commit };
      for (const row of event.deltas) yield { type: 'ownership_delta', ...row };
    }
    for await (const event of replay.run()) {
      recorder?.append(event);
      if (recorder && replay.stats.commits % 250 === 0 && replay.stats.commits < total) {
        await recorder.write(replay, identities.list);
      }
      for (const identity of event.newIdentities) yield { type: 'identity', ...identity };
      yield { type: 'commit', ...event.commit };
      for (const row of event.deltas) yield { type: 'ownership_delta', ...row };
      if (points.has(event.commit.idx)) {
        const result = await verifyOwnership(
          ctx,
          event.commit.sha,
          replay.snapshot(),
          identities,
          replay.limiter,
        );
        verifiedCommits++;
        if (result.mismatchCount > 0) verifyFailures++;
        yield { type: 'verify', commitIdx: event.commit.idx, ...result };
      }
    }
    if (replay.stats.commits !== total) {
      throw new Error(
        `replayed ${String(replay.stats.commits)} commits, expected ${String(total)}`,
      );
    }
    const churnStats = { commits: 0 };
    if (opts.churn !== false) {
      const rows = await computeChurn(
        { ctx, identities, classifier, prefix: saved?.churn?.remap() },
        churnStats,
      );
      if (saved?.churn && churnStats.commits !== saved.churn.total)
        throw new Error('incomplete churn range');
      await recorder?.write(replay, identities.list, { rows, commits: churnStats.commits });
      for (const identity of identities.drain()) yield { type: 'identity', ...identity };
      for (const row of rows) yield { type: 'churn_day', ...row };
    }
    for (const row of replay.finalOwnership()) yield { type: 'final_ownership', ...row };
    yield {
      type: 'stats',
      ...replay.stats,
      churnCommits: churnStats.commits,
      verifiedCommits,
      verifyFailures,
      durationMs: Date.now() - started,
    };
  } finally {
    await dispose();
  }
}
