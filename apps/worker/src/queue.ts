import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ALGO_VERSION, rulesHash } from '@whodidwhat/core/db';
import { CloneError, hardenedClone, type CloneOptions, type CloneRequest } from './clone.js';
import { AnalysisError, runAnalysis } from './runner.js';
import type { AnalysisKey, Store } from './store.js';

/**
 * In-memory job queue (PLAN §4): bounded concurrency, deduplication by key, status in SQLite.
 * The GitLab token stays in memory only until the clone ends, then the job forgets it.
 */

export interface JobRequest extends CloneRequest {
  projectId: number;
  /** Branch head seen by the requester: used to deduplicate before cloning. */
  expectedSha: string;
}

export interface EnqueueResult {
  jobId: string;
  /** `done`: an analysis of the expected sha already exists. */
  state: 'queued' | 'running' | 'done';
  analysisId: number | null;
  /** Whether this request joined a job already queued or running. */
  deduplicated: boolean;
}

/** The queue refuses a new job: too many queued in all, or active for this user. */
export class QueueFull extends Error {
  constructor(readonly scope: 'queue' | 'user') {
    super(scope === 'queue' ? 'too many queued analyses' : 'too many analyses for this user');
    this.name = 'QueueFull';
  }
}

export interface QueueOptions {
  store: Store;
  /** Root of the clone directories (wiped at start, one sub-directory per running job). */
  workDir: string;
  /** Measured for free space. */
  volumeDir: string;
  askpassPath: string;
  concurrency: number;
  jobTimeoutMs: number;
  maxRepoBytes: number;
  minFreeBytes: number;
  blameJobs: number;
  caFile?: string | undefined;
  /** Jobs waiting in all (default 50) and queued or running per GitLab user (default 3). */
  maxQueued?: number;
  maxActivePerUser?: number;
  /** Tests: replaces the clone and the analysis. */
  clone?: typeof hardenedClone;
  analyse?: typeof runAnalysis;
  cloneSpawn?: CloneOptions['spawn'];
  log?: (line: string) => void;
}

interface Job {
  id: string;
  key: string;
  /** Instance and username of the requester (kept after the token is dropped). */
  user: string;
  request: JobRequest | null;
  state: 'queued' | 'running';
}

export const CURRENT_RULES_HASH = rulesHash();

export class JobQueue {
  private readonly byKey = new Map<string, Job>();
  private readonly pending: Job[] = [];
  /** Analyses being built, by analysis key: a second job on the same sha waits for the first. */
  private readonly building = new Map<string, Promise<number | null>>();
  private running = 0;
  private readonly idle = new Set<() => void>();
  private closed = false;

  constructor(private readonly opts: QueueOptions) {}

  /** Empties the clone directory (worker start) and marks leftover jobs interrupted. */
  async start(): Promise<{ interrupted: number; discarded: number }> {
    await mkdir(this.opts.workDir, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(this.opts.workDir)) {
      await rm(join(this.opts.workDir, entry), { recursive: true, force: true });
    }
    return this.opts.store.recover();
  }

  static dedupKey(
    r: Pick<JobRequest, 'instance' | 'projectId' | 'branch' | 'expectedSha'>,
  ): string {
    return JSON.stringify([
      r.instance,
      r.projectId,
      r.branch,
      r.expectedSha,
      ALGO_VERSION,
      CURRENT_RULES_HASH,
    ]);
  }

  enqueue(request: JobRequest): EnqueueResult {
    if (this.closed) throw new Error('the worker is shutting down');
    const { store } = this.opts;
    const base = {
      instance: request.instance,
      projectId: request.projectId,
      branch: request.branch,
      expectedSha: request.expectedSha,
      algoVersion: ALGO_VERSION,
      rulesHash: CURRENT_RULES_HASH,
    };
    const existing = store.readyAnalysis({ ...base, sha: request.expectedSha });
    if (existing) {
      const id = randomUUID();
      store.createDoneJob({ id, ...base }, existing.id);
      return { jobId: id, state: 'done', analysisId: existing.id, deduplicated: false };
    }
    const key = JobQueue.dedupKey(request);
    const active = this.byKey.get(key);
    if (active) {
      return { jobId: active.id, state: active.state, analysisId: null, deduplicated: true };
    }
    const user = JSON.stringify([request.instance, request.username]);
    let mine = 0;
    for (const j of this.byKey.values()) if (j.user === user) mine++;
    if (mine >= (this.opts.maxActivePerUser ?? 3)) throw new QueueFull('user');
    if (this.pending.length >= (this.opts.maxQueued ?? 50)) throw new QueueFull('queue');
    const job: Job = { id: randomUUID(), key, user, request, state: 'queued' };
    store.createJob({ id: job.id, ...base });
    this.byKey.set(key, job);
    this.pending.push(job);
    queueMicrotask(() => this.pump());
    return { jobId: job.id, state: 'queued', analysisId: null, deduplicated: false };
  }

  /** Jobs queued or running in this process. */
  get size(): number {
    return this.byKey.size;
  }

  /** Resolves once no job is queued or running. */
  whenIdle(): Promise<void> {
    if (this.byKey.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.add(resolve));
  }

  close(): void {
    this.closed = true;
  }

  private pump(): void {
    while (this.running < this.opts.concurrency && this.pending.length > 0) {
      const job = this.pending.shift();
      if (!job) break;
      this.running++;
      job.state = 'running';
      void this.execute(job).finally(() => {
        this.running--;
        this.byKey.delete(job.key);
        if (this.byKey.size === 0) {
          for (const resolve of this.idle) resolve();
          this.idle.clear();
        }
        this.pump();
      });
    }
  }

  private async execute(job: Job): Promise<void> {
    const { store } = this.opts;
    const log = this.opts.log ?? ((line: string) => process.stdout.write(`${line}\n`));
    const request = job.request;
    if (!request) return;
    const jobDir = join(this.opts.workDir, job.id);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.jobTimeoutMs);
    const started = Date.now();
    store.startJob(job.id, started);
    try {
      let cloned: { gitDir: string; sha: string };
      try {
        cloned = await (this.opts.clone ?? hardenedClone)(request, {
          jobDir,
          volumeDir: this.opts.volumeDir,
          askpassPath: this.opts.askpassPath,
          signal: controller.signal,
          maxRepoBytes: this.opts.maxRepoBytes,
          minFreeBytes: this.opts.minFreeBytes,
          caFile: this.opts.caFile,
          spawn: this.opts.cloneSpawn,
        });
      } finally {
        // The token is no longer needed once the clone is over.
        request.token = '';
        job.request = null;
      }
      store.progress(job.id, 'replaying', 0, 0, { sha: cloned.sha });
      const key: AnalysisKey = {
        instance: request.instance,
        projectId: request.projectId,
        branch: request.branch,
        sha: cloned.sha,
        algoVersion: ALGO_VERSION,
        rulesHash: CURRENT_RULES_HASH,
      };
      const analysisKey = JSON.stringify(key);
      const ready = store.readyAnalysis(key);
      const inFlight = this.building.get(analysisKey);
      if (ready) {
        store.finishWithExisting(job.id, ready.id);
      } else if (inFlight) {
        const id = await inFlight;
        if (id === null)
          throw new AnalysisError('analysis_failed', 'The analysis of the repository failed.');
        store.finishWithExisting(job.id, id);
      } else {
        const run = (this.opts.analyse ?? runAnalysis)({
          jobId: job.id,
          gitDir: cloned.gitDir,
          tmpDir: jobDir,
          key,
          jobStartedAt: started,
          blameJobs: this.opts.blameJobs,
          signal: controller.signal,
          store,
        });
        const shared = run.then(
          (id) => id,
          () => null,
        );
        this.building.set(analysisKey, shared);
        try {
          await run;
        } finally {
          this.building.delete(analysisKey);
        }
      }
      log(`job ${job.id}: done in ${String(Date.now() - started)} ms`);
    } catch (err) {
      const timedOut = controller.signal.aborted;
      const code = timedOut
        ? 'timeout'
        : err instanceof CloneError || err instanceof AnalysisError
          ? err.code
          : 'internal_error';
      const message = timedOut
        ? 'The analysis took longer than the time limit.'
        : err instanceof CloneError || err instanceof AnalysisError
          ? err.message
          : 'Unexpected worker error.';
      store.failJob(job.id, code, message);
      const detail =
        err instanceof CloneError || err instanceof AnalysisError
          ? err.detail
          : (err as Error).name;
      log(`job ${job.id}: failed (${code}) ${detail}`.trim());
    } finally {
      clearTimeout(timer);
      await rm(jobDir, { recursive: true, force: true });
    }
  }
}
