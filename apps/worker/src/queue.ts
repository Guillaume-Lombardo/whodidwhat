import type { ComponentRule } from '@whodidwhat/core';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ALGO_VERSION, DEFAULT_RULES, rulesHash } from '@whodidwhat/core/db';
import { CloneError, hardenedClone, type CloneOptions, type CloneRequest } from './clone.js';
import { AnalysisError, runAnalysis } from './runner.js';
import type { AnalysisKey, Store } from './store.js';

/**
 * In-memory job queue (PLAN §4): bounded concurrency, deduplication by key, status in SQLite.
 * The GitLab token stays in memory only until the clone ends, then the job forgets it.
 */

export interface JobRequest extends CloneRequest {
  projectId: number;
  userId: number;
  force?: boolean;
  /** Branch head seen by the requester: used to deduplicate before cloning. */
  expectedSha: string;
}

type ScheduledRequest = Omit<JobRequest, 'userId' | 'force'> & {
  origin: 'schedule';
  userId?: never;
  force?: never;
};
type Request = JobRequest | ScheduledRequest;

export interface EnqueueResult {
  jobId: string;
  /**
   * `done`: an analysis of the expected sha already exists. `failed`: this head failed for a
   * reason a retry cannot fix, less than FAILURE_COOLDOWN_MS ago; no new job.
   */
  state: 'queued' | 'running' | 'done' | 'failed';
  analysisId: number | null;
  /** Whether this request joined a job already queued or running. */
  deduplicated: boolean;
}

/** The queue refuses a new job: too many queued in all, active for this user, or retries. */
export class QueueFull extends Error {
  constructor(
    readonly scope: 'queue' | 'user' | 'retries' | 'refresh' | 'branch',
    readonly retryAfter = 30,
  ) {
    super(`queue full (${scope})`);
    this.name = 'QueueFull';
  }
}

/** Failures that a retry of the same head cannot fix (whatever the requester's token). */
const PERMANENT_FAILURES = [
  'invalid_request',
  'protocol_refused',
  'redirect',
  'clone_not_found',
  'branch_not_found',
  'repo_too_large',
  'timeout',
  'analysis_failed',
];
/** A permanent failure answers new requests for the same head this long. */
export const FAILURE_COOLDOWN_MS = 15 * 60_000;
const RETRY_WINDOW_MS = 3_600_000;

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
  components?: readonly ComponentRule[];
  excludePaths?: readonly string[];
  caFile?: string | undefined;
  /** Jobs waiting in all (default 50) and queued or running per GitLab user (default 3). */
  maxQueued?: number;
  maxActivePerUser?: number;
  /** Retries of a failed or interrupted head per GitLab user and hour (default 10). */
  maxRetriesPerUser?: number;
  /** A job still waiting after this long expires and forgets its token (default 15 min). */
  maxQueueWaitMs?: number;
  /** Tests: replaces the clone and the analysis. */
  clone?: typeof hardenedClone;
  analyse?: typeof runAnalysis;
  cloneSpawn?: CloneOptions['spawn'];
  log?: (line: string) => void;
}

interface Job {
  id: string;
  key: string;
  /** Instance and numeric id of the requester (kept after the token is dropped). */
  user: string;
  request: Request | null;
  scheduled: boolean;
  onRelease?: () => void;
  state: 'queued' | 'running';
  expiry?: NodeJS.Timeout;
  /** Epoch ms after which the job may no longer start. */
  deadline: number;
}

export class JobQueue {
  private readonly byKey = new Map<string, Job>();
  private readonly pending: Job[] = [];
  /** Analyses being built, by analysis key: a second job on the same sha waits for the first. */
  private readonly building = new Map<string, { force: boolean; result: Promise<number | null> }>();
  private running = 0;
  /** Times of the recent retries, per user. */
  private readonly retries = new Map<string, number[]>();
  private readonly refreshes = new Map<string, { branch: string; at: number }[]>();
  private readonly idle = new Set<() => void>();
  private closed = false;

  readonly rulesHash: string;

  constructor(private readonly opts: QueueOptions) {
    this.rulesHash = rulesHash({
      ...DEFAULT_RULES,
      components: opts.components,
      excludePaths: opts.excludePaths ?? [],
    });
  }

  /** Empties the clone directory (worker start) and marks leftover jobs interrupted. */
  async start(): Promise<{ interrupted: number; discarded: number }> {
    await mkdir(this.opts.workDir, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(this.opts.workDir)) {
      await rm(join(this.opts.workDir, entry), { recursive: true, force: true });
    }
    return this.opts.store.recover();
  }

  /**
   * Requests are deduplicated per requester before the clone (another user's token may fail where
   * theirs works); jobs of different users that clone the same sha still build one analysis.
   */
  private dedupKey(r: Request, force: boolean): string {
    return JSON.stringify([
      r.instance,
      r.userId ?? 'schedule',
      force,
      r.projectId,
      r.branch,
      r.expectedSha,
      ALGO_VERSION,
      this.rulesHash,
    ]);
  }

  enqueue(request: JobRequest): EnqueueResult {
    return this.submit(request);
  }

  /** Internal only. The scheduler waits for this job, never for the whole queue. */
  async enqueueScheduled(request: ScheduledRequest): Promise<string> {
    const result = this.submit(request);
    const job = this.byKey.get(this.dedupKey(request, false));
    if (job?.request !== request) request.token = '';
    if (job) {
      await new Promise<void>((resolve) => {
        const previous = job.onRelease;
        job.onRelease = () => {
          previous?.();
          resolve();
        };
      });
    }
    return result.jobId;
  }

  private submit(request: Request): EnqueueResult {
    const scheduled = 'origin' in request && request.origin === 'schedule';
    if (this.closed) throw new Error('the worker is shutting down');
    const { store } = this.opts;
    const base = {
      scheduled,
      instance: request.instance,
      projectId: request.projectId,
      branch: request.branch,
      expectedSha: request.expectedSha,
      algoVersion: ALGO_VERSION,
      rulesHash: this.rulesHash,
    };
    const force = request.force === true;
    const existing = !force && store.readyAnalysis({ ...base, sha: request.expectedSha });
    if (existing) {
      const id = randomUUID();
      store.createDoneJob({ id, ...base }, existing.id);
      return { jobId: id, state: 'done', analysisId: existing.id, deduplicated: false };
    }
    const key = this.dedupKey(request, force);
    const active = this.byKey.get(key) ?? this.byKey.get(this.dedupKey(request, true));
    if (active) {
      return { jobId: active.id, state: active.state, analysisId: null, deduplicated: true };
    }
    const now = Date.now();
    const permanent =
      !force &&
      store.lastJob(base, {
        codes: PERMANENT_FAILURES,
        since: now - FAILURE_COOLDOWN_MS,
      });
    // A job that made durable progress can resume. Normal retry limits still apply.
    if (permanent && !store.hasPartialSince(base, permanent.id)) {
      return { jobId: permanent.id, state: 'failed', analysisId: null, deduplicated: true };
    }
    const last = store.lastJob(base);
    const retry = last?.state === 'failed' || last?.state === 'interrupted';
    const user = JSON.stringify([request.instance, request.userId ?? 'schedule']);
    let mine = 0;
    for (const j of this.byKey.values()) if (j.user === user) mine++;
    if (mine >= (this.opts.maxActivePerUser ?? 3)) throw new QueueFull('user');
    const recent = (this.retries.get(user) ?? []).filter((t) => now - t < RETRY_WINDOW_MS);
    if (recent.length > 0) this.retries.set(user, recent);
    else this.retries.delete(user);
    if (retry && recent.length >= (this.opts.maxRetriesPerUser ?? 10)) {
      throw new QueueFull(
        'retries',
        Math.ceil(((recent[0] ?? now) + RETRY_WINDOW_MS - now) / 1000),
      );
    }

    const branch = JSON.stringify([request.projectId, request.branch]);
    const refreshes = (this.refreshes.get(user) ?? []).filter((r) => now - r.at < RETRY_WINDOW_MS);
    if (force) {
      const same = refreshes.filter((r) => r.branch === branch);
      const full = refreshes.length >= 10 ? refreshes[0] : same.length >= 3 ? same[0] : null;
      if (full)
        throw new QueueFull(
          refreshes.length >= 10 ? 'refresh' : 'branch',
          Math.ceil((full.at + RETRY_WINDOW_MS - now) / 1000),
        );
    }
    if (this.pending.length >= (this.opts.maxQueued ?? 50)) {
      const background = this.pending.find((j) => j.scheduled);
      if (scheduled || !background) throw new QueueFull('queue');
      this.expire(background, true);
    }
    const wait = this.opts.maxQueueWaitMs ?? 15 * 60_000;
    const job: Job = {
      id: randomUUID(),
      key,
      scheduled,
      user,
      request,
      state: 'queued',
      deadline: now + wait,
    };
    store.createJob({ id: job.id, ...base, force });
    if (force) {
      const entries = [...refreshes, { branch, at: now }];
      this.refreshes.set(user, entries);
      setTimeout(() => {
        if (this.refreshes.get(user) === entries) this.refreshes.delete(user);
      }, RETRY_WINDOW_MS).unref();
    }
    if (retry) this.retries.set(user, [...recent, now]);
    this.byKey.set(key, job);
    const background = this.pending.findIndex((j) => j.scheduled);
    if (!scheduled && background !== -1) this.pending.splice(background, 0, job);
    else this.pending.push(job);
    job.expiry = setTimeout(() => this.expire(job), Math.max(0, job.deadline - Date.now()));
    job.expiry.unref();
    queueMicrotask(() => this.pump());
    return { jobId: job.id, state: 'queued', analysisId: null, deduplicated: false };
  }

  /** A job that waited too long: failed, and its token forgotten. */
  private expire(job: Job, displaced = false): void {
    if (job.state !== 'queued') return;
    clearTimeout(job.expiry);
    const i = this.pending.indexOf(job);
    if (i >= 0) this.pending.splice(i, 1);
    if (job.request) job.request.token = '';
    job.request = null;
    this.opts.store.failJob(
      job.id,
      displaced ? 'displaced' : 'expired',
      displaced
        ? 'A user request took the last queue slot.'
        : 'The analysis waited too long in the queue. Start it again.',
    );
    this.release(job);
  }

  private release(job: Job): void {
    job.onRelease?.();
    if (this.byKey.get(job.key) === job) this.byKey.delete(job.key);
    if (this.byKey.size === 0 && this.running === 0) {
      for (const resolve of this.idle) resolve();
      this.idle.clear();
    }
  }

  /** Jobs queued or running in this process. */
  get size(): number {
    return this.byKey.size;
  }

  /** Resolves once no job is queued or running. */
  whenIdle(): Promise<void> {
    if (this.byKey.size === 0 && this.running === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.add(resolve));
  }

  close(): void {
    this.closed = true;
  }

  private pump(): void {
    while (this.running < this.opts.concurrency && this.pending.length > 0) {
      const job = this.pending.shift();
      if (!job) break;
      if (Date.now() >= job.deadline) {
        this.expire(job);
        continue;
      }
      this.running++;
      job.state = 'running';
      clearTimeout(job.expiry);
      void this.execute(job).finally(() => {
        this.running--;
        this.release(job);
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
    let waitingForReplay = false;
    store.startJob(job.id, started);
    try {
      // An interactive request may have overtaken us while we waited.
      if (job.scheduled) {
        const ready = store.readyAnalysis({
          instance: request.instance,
          projectId: request.projectId,
          branch: request.branch,
          sha: request.expectedSha,
          algoVersion: ALGO_VERSION,
          rulesHash: this.rulesHash,
        });
        if (ready) {
          request.token = '';
          job.request = null;
          store.finishWithExisting(job.id, ready.id);
          return;
        }
      }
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
      if (job.scheduled && cloned.sha !== request.expectedSha) throw new CloneError('head_changed');
      store.progress(job.id, 'replaying', 0, 0, { sha: cloned.sha });
      const key: AnalysisKey = {
        instance: request.instance,
        projectId: request.projectId,
        branch: request.branch,
        sha: cloned.sha,
        algoVersion: ALGO_VERSION,
        rulesHash: this.rulesHash,
      };
      const analysisKey = JSON.stringify(key);
      const force = request.force === true;
      const ready = !force && store.readyAnalysis(key);
      let inFlight = this.building.get(analysisKey);
      // An ordinary replay may use checkpoints. Wait for it to leave the key,
      // then start a full replay or join a concurrent full replay of the same cloned sha.
      const waitFor = async (result: Promise<number | null>) => {
        waitingForReplay = true;
        const id = await Promise.race([
          result,
          new Promise<never>((_, reject) => {
            controller.signal.throwIfAborted();
            controller.signal.addEventListener('abort', () => reject(new CloneError('timeout')), {
              once: true,
            });
          }),
        ]);
        waitingForReplay = false;
        return id;
      };
      while (force && inFlight && !inFlight.force) {
        await waitFor(inFlight.result);
        inFlight = this.building.get(analysisKey);
      }
      controller.signal.throwIfAborted();
      if (ready) {
        store.finishWithExisting(job.id, ready.id);
      } else if (inFlight) {
        const id = await waitFor(inFlight.result);
        controller.signal.throwIfAborted();
        if (id === null)
          throw new AnalysisError('interrupted', 'The shared analysis did not finish.');
        store.finishWithExisting(job.id, id);
      } else {
        const run = (this.opts.analyse ?? runAnalysis)({
          jobId: job.id,
          force,
          gitDir: cloned.gitDir,
          tmpDir: jobDir,
          key,
          projectPath: request.projectPath,
          blameJobs: this.opts.blameJobs,
          components: this.opts.components,
          excludePaths: this.opts.excludePaths ?? [],
          signal: controller.signal,
          store,
          log,
        });
        const shared = run.then(
          (id) => id,
          () => null,
        );
        this.building.set(analysisKey, { force, result: shared });
        try {
          await run;
        } finally {
          this.building.delete(analysisKey);
        }
      }
      log(`job ${job.id}: done in ${String(Date.now() - started)} ms`);
    } catch (err) {
      const timedOut = controller.signal.aborted;
      // Only the job doing the work can establish a permanent failure for the head.
      const code = waitingForReplay
        ? 'interrupted'
        : timedOut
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
      // Clone diagnostics can contain arbitrary remote output.
      const detail =
        err instanceof CloneError ? err.diagnostic : err instanceof AnalysisError ? err.detail : '';
      log(`job ${job.id}: failed (${code}) ${detail}`.trim());
    } finally {
      clearTimeout(timer);
      // The job is terminal in SQLite. A new refresh during clone cleanup must get a new job.
      this.byKey.delete(job.key);
      await rm(jobDir, { recursive: true, force: true });
    }
  }
}
