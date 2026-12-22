import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import {
  checkpointScope,
  NO_EXCLUDE_PATHS,
  type ComponentRule,
  type AnalysisRecord,
} from '@whodidwhat/core';
import type { AnalysisKey, Store } from './store.js';

/**
 * Runs the replay engine (`wdw-replay`, packages/core) in a child process on the cloned bare
 * repository and streams its NDJSON records into the database. A child process keeps the
 * worker's HTTP API responsive and lets a timeout kill the whole process group (git included).
 * The child receives only PATH, TMPDIR and the configured classification rules.
 */

const require = createRequire(import.meta.url);
export const CLI_PATH = require.resolve('@whodidwhat/core/cli');

/**
 * The list as the child parses it back: empty would mean the default list, and a lone literal
 * `none` pattern would mean no pattern, so both are spelled explicitly.
 */
export function childExcludePaths(patterns: readonly string[]): string {
  const value = patterns.join(',');
  if (value === '') return NO_EXCLUDE_PATHS;
  return value === NO_EXCLUDE_PATHS ? `${value},${value}` : value;
}

export class AnalysisError extends Error {
  constructor(
    readonly code: 'analysis_failed' | 'timeout' | 'interrupted',
    message: string,
    readonly detail = '',
  ) {
    super(message);
    this.name = 'AnalysisError';
  }
}

export interface RunAnalysisOptions {
  jobId: string;
  log?: (line: string) => void;
  /** Always replay from scratch. */
  force: boolean;
  gitDir: string;
  /** Directory for the engine's temporary files. */
  tmpDir: string;
  key: AnalysisKey;
  /** `path_with_namespace` of the project, stored with the analysis. */
  projectPath?: string;
  blameJobs: number;
  components?: readonly ComponentRule[];
  excludePaths: readonly string[];
  signal: AbortSignal;
  store: Store;
  /** Progress rows are written at most this often. */
  progressIntervalMs?: number;
}

/** Analyses `key.sha` and publishes it atomically; returns the analysis id. */
export async function runAnalysis(opts: RunAnalysisOptions): Promise<number> {
  const { store, key } = opts;
  const started = Date.now();
  const scope = checkpointScope(key.instance, key.projectId, key.branch);
  const report = (reason: string) => opts.log?.(`job ${opts.jobId}: ${reason}`);
  let input: string[] = [];
  if (opts.force) report('full replay: forced');
  else {
    try {
      input = store.loadCheckpoints(scope);
    } catch {
      report('checkpoint read failed');
    }
    if (!input.length) report('full replay: no checkpoint');
  }
  try {
    return await attempt(opts, scope, input, report, started);
  } catch (error) {
    if (
      !input.length ||
      opts.signal.aborted ||
      !(error instanceof AnalysisError) ||
      error.code !== 'analysis_failed'
    )
      throw error;
    report('full replay: incremental attempt failed');
    return attempt(opts, scope, [], report, started);
  }
}

async function attempt(
  opts: RunAnalysisOptions,
  scope: string,
  input: string[],
  report: (reason: string) => void,
  started: number,
): Promise<number> {
  const { store, key } = opts;
  let finalPayload: string | undefined;
  const child = spawn(
    process.execPath,
    [
      CLI_PATH,
      '--checkpoint-scope',
      scope,
      opts.gitDir,
      '--branch',
      key.branch,
      '--sha',
      key.sha,
      '--jobs',
      String(opts.blameJobs),
    ],
    {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        TMPDIR: opts.tmpDir,
        WDW_COMPONENTS:
          opts.components?.map(({ name, pattern }) => `${name}=${pattern}`).join(',') ?? '',
        WDW_EXCLUDE_PATHS: childExcludePaths(opts.excludePaths),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    },
  );
  child.stdin.on('error', () => undefined); // A child killed before reading can close the pipe.
  child.stdin.end(JSON.stringify(input));
  const kill = () => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  opts.signal.addEventListener('abort', kill, { once: true });
  // Git diagnostics and malformed records can contain private paths.
  child.stderr.resume();
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  exited.catch(() => undefined);

  let analysisId: number | null = null;
  let total = 0;
  let lastProgress = 0;
  let stats = false;
  const interval = opts.progressIntervalMs ?? 500;
  try {
    const writer = () => {
      if (analysisId === null) throw new Error('record before the analysis header');
      return writerRef;
    };
    let writerRef!: ReturnType<Store['writer']>;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (line === '') continue;
      const record = JSON.parse(line) as
        | AnalysisRecord
        | { type: 'checkpoint'; payload: string | null; final: boolean }
        | { type: 'checkpoint_status'; reason: string };
      switch (record.type) {
        case 'checkpoint_status':
          report(record.reason);
          break;
        case 'checkpoint': {
          if (record.payload) {
            if (record.final) finalPayload = record.payload;
            else
              try {
                if (!store.savePartial(scope, opts.jobId, record.payload))
                  report('checkpoint skipped: storage limit');
              } catch {
                report('checkpoint write failed');
              }
          }
          break;
        }
        case 'analysis':
          if (
            record.sha !== key.sha ||
            record.algoVersion !== key.algoVersion ||
            record.rulesHash !== key.rulesHash
          ) {
            throw new Error('the engine analysed another commit or version than requested');
          }
          total = record.firstParentCommits;
          analysisId = store.beginAnalysis(key, {
            gitVersion: record.gitVersion,
            firstParentCommits: total,
            projectPath: opts.projectPath ?? null,
          });
          writerRef = store.writer(analysisId);
          store.progress(opts.jobId, 'replaying', 0, total);
          break;
        case 'identity':
          writer().identity(record.id, record.name, record.email);
          break;
        case 'commit': {
          writer().commit({
            idx: record.idx,
            sha: record.sha,
            authorDate: record.authorDate,
            committerDate: record.committerDate,
            axisDate: record.axisDate,
            identityId: record.identityId,
            isMerge: record.isMerge,
          });
          const now = Date.now();
          const last = record.idx + 1 === total;
          if (last || now - lastProgress >= interval) {
            lastProgress = now;
            store.progress(opts.jobId, last ? 'churn' : 'replaying', record.idx + 1, total);
          }
          break;
        }
        case 'ownership_delta':
          writer().delta({
            commitIdx: record.commitIdx,
            identityId: record.identityId,
            language: record.language,
            component: record.component,
            excluded: record.excluded,
            delta: record.delta,
          });
          break;
        case 'churn_day':
          writer().churnDay({
            dayUtc: record.dayUtc,
            identityId: record.identityId,
            language: record.language,
            component: record.component,
            excluded: record.excluded,
            added: record.added,
            removed: record.removed,
          });
          break;
        case 'stats':
          stats = true;
          break;
        default:
          break;
      }
    }
    const code = await exited;
    if (opts.signal.aborted)
      throw new AnalysisError('timeout', 'The analysis took longer than the time limit.');
    if (code !== 0 || !stats || analysisId === null) {
      throw new AnalysisError(
        'analysis_failed',
        'The analysis of the repository failed.',
        `engine exit ${String(code)}`,
      );
    }
    store.progress(opts.jobId, 'publishing', total, total);
    writer().flush();
    if (finalPayload && store.checkpointSpace(Buffer.byteLength(finalPayload))) {
      try {
        store.publish(opts.jobId, analysisId, Date.now() - started, Date.now(), finalPayload);
        return analysisId;
      } catch {
        report('retrying publication without checkpoint');
      }
    } else if (finalPayload) report('checkpoint skipped: storage limit');
    store.publish(opts.jobId, analysisId, Date.now() - started);
    return analysisId;
  } catch (err) {
    const eof = child.stdout.readableEnded;
    kill();
    await exited.catch(() => undefined);
    if (analysisId !== null) store.discardAnalysis(analysisId);
    if (opts.signal.aborted)
      throw new AnalysisError('timeout', 'The analysis took longer than the time limit.');
    // An external kill may leave a truncated last NDJSON line. Do not mistake
    // our own cleanup after a writer error for an interrupted engine.
    if (
      (child.signalCode === 'SIGKILL' || child.signalCode === 'SIGTERM') &&
      (err instanceof AnalysisError || (eof && err instanceof SyntaxError))
    )
      throw new AnalysisError('interrupted', 'The replay engine was interrupted.');
    if (err instanceof AnalysisError) throw err;
    // Only SQLite codes are safe to log. Messages can include repository data.
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new AnalysisError(
      'analysis_failed',
      'The analysis of the repository failed.',
      typeof code === 'string' && /^SQLITE_[A-Z_]+$/.test(code) ? code : '',
    );
  } finally {
    opts.signal.removeEventListener('abort', kill);
  }
}
