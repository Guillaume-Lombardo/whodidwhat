import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyses, DB_FILE, jobs, openDatabase, type Db } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloneError, type hardenedClone } from '../src/clone.js';
import {
  CURRENT_RULES_HASH,
  FAILURE_COOLDOWN_MS,
  JobQueue,
  type JobRequest,
  QueueFull,
  type QueueOptions,
} from '../src/queue.js';
import type { runAnalysis } from '../src/runner.js';
import { startPurge } from '../src/purge.js';
import { Store, SUPERSEDED_TTL_MS } from '../src/store.js';
import { ALGO_VERSION } from '@whodidwhat/core/db';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const INSTANCE = 'https://gitlab.example.com';
const RETENTION_MS = 3_600_000;

function request(over: Partial<JobRequest> = {}): JobRequest {
  return {
    instance: INSTANCE,
    projectId: 7,
    projectPath: 'team/app',
    branch: 'main',
    expectedSha: SHA_A,
    username: 'alice',
    token: 'glpat-secret-token-value-0001',
    ...over,
  };
}

interface Gate {
  promise: Promise<void>;
  open: () => void;
}
function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/** Fake analysis: publishes an empty analysis of the key (through the real store). */
const fakeAnalyse: typeof runAnalysis = (opts) => {
  const id = opts.store.beginAnalysis(opts.key, { gitVersion: 'test', firstParentCommits: 0 });
  opts.store.publish(opts.jobId, id, 1);
  return Promise.resolve(id);
};

describe('job queue', () => {
  let dir: string;
  let db: Db;
  let store: Store;
  const queues: JobQueue[] = [];

  function makeQueue(over: Partial<QueueOptions> = {}): JobQueue {
    const q = new JobQueue({
      store,
      workDir: join(dir, 'clones'),
      volumeDir: dir,
      askpassPath: '/nonexistent',
      concurrency: 2,
      jobTimeoutMs: 10_000,
      maxRepoBytes: 1 << 30,
      minFreeBytes: 0,
      blameJobs: 1,
      analyse: fakeAnalyse,
      log: () => undefined,
      ...over,
    });
    queues.push(q);
    return q;
  }

  const jobRow = (id: string) => db.select().from(jobs).where(eq(jobs.id, id)).get();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wdw-queue-'));
    db = openDatabase(join(dir, DB_FILE));
    migrateDatabase(db);
    store = new Store(db);
  });
  afterEach(async () => {
    await Promise.all(queues.splice(0).map((q) => q.whenIdle()));
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('deduplicates requests with the same key and requester, and clones once', async () => {
    const release = gate();
    let clones = 0;
    const clone: typeof hardenedClone = async (req, opts) => {
      clones++;
      await release.promise;
      await mkdir(opts.jobDir, { recursive: true });
      return { gitDir: join(opts.jobDir, 'repo.git'), sha: req.branch === 'main' ? SHA_A : SHA_B };
    };
    const q = makeQueue({ clone });
    await q.start();
    const first = q.enqueue(request());
    expect(q.enqueue(request())).toMatchObject({ jobId: first.jobId, deduplicated: true });
    // Another user never joins Alice's clone (her token may be refused where Bob's works)...
    const bob = q.enqueue(request({ token: 'glpat-another-users-token-02', username: 'bob' }));
    expect(bob).toMatchObject({ deduplicated: false });
    expect(bob.jobId).not.toBe(first.jobId);
    const other = q.enqueue(request({ branch: 'dev', expectedSha: SHA_B }));
    expect(other.jobId).not.toBe(first.jobId);
    release.open();
    await q.whenIdle();
    expect(clones).toBe(3);
    expect(jobRow(first.jobId)).toMatchObject({ state: 'done', phase: 'done', sha: SHA_A });
    // ...but both clones of the same sha share one analysis.
    expect(jobRow(bob.jobId)?.analysisId).toBe(jobRow(first.jobId)?.analysisId);
    expect(store.count('jobs')).toBe(3);
    // Once published, the same request is answered from the stored analysis, without a clone.
    const again = q.enqueue(request());
    expect(again).toMatchObject({ state: 'done', deduplicated: false });
    expect(again.analysisId).toBe(jobRow(first.jobId)?.analysisId);
    expect(clones).toBe(3);
  });

  it('does not retry a permanent failure of the same head for a while, and caps retries per user', async () => {
    let clones = 0;
    let failure = new CloneError('repo_too_large');
    const clone: typeof hardenedClone = () => {
      clones++;
      return Promise.reject(failure);
    };
    const q = makeQueue({ clone, maxRetriesPerUser: 2 });
    await q.start();
    const first = q.enqueue(request());
    await q.whenIdle();
    expect(jobRow(first.jobId)).toMatchObject({ state: 'failed', errorCode: 'repo_too_large' });
    // Same head, any user: the failure is returned, nothing is cloned or recorded.
    const again = q.enqueue(request({ username: 'bob', token: 'glpat-another-users-token-02' }));
    expect(again).toMatchObject({ jobId: first.jobId, state: 'failed' });
    expect(clones).toBe(1);
    expect(store.count('jobs')).toBe(1);
    // A job created while the first still ran does not hide that failure.
    const late = Date.now() + 1;
    db.insert(jobs)
      .values({
        id: 'later-queued',
        instance: INSTANCE,
        projectId: 7,
        branch: 'main',
        expectedSha: SHA_A,
        algoVersion: ALGO_VERSION,
        rulesHash: CURRENT_RULES_HASH,
        state: 'queued',
        phase: 'queued',
        createdAt: late,
        updatedAt: late,
      })
      .run();
    expect(q.enqueue(request({ username: 'carol' }))).toMatchObject({
      jobId: first.jobId,
      state: 'failed',
    });
    db.delete(jobs).where(eq(jobs.id, 'later-queued')).run();
    // After the cooldown, a retry runs again.
    db.update(jobs)
      .set({ finishedAt: Date.now() - FAILURE_COOLDOWN_MS - 1 })
      .where(eq(jobs.id, first.jobId))
      .run();
    // A failure a retry may fix (here, a refused token) is retried at once, up to the cap.
    failure = new CloneError('clone_denied');
    q.enqueue(request());
    await q.whenIdle();
    q.enqueue(request());
    await q.whenIdle();
    expect(clones).toBe(3);
    expect(() => q.enqueue(request())).toThrow(
      expect.objectContaining({ scope: 'retries' }) as Error,
    );
    // Bob has his own retry budget.
    q.enqueue(request({ username: 'bob', token: 'glpat-another-users-token-02' }));
    await q.whenIdle();
    expect(clones).toBe(4);
  });

  it('expires a job that waits too long and forgets its token', async () => {
    const release = gate();
    const clone: typeof hardenedClone = async (req, opts) => {
      await release.promise;
      return { gitDir: join(opts.jobDir, 'repo.git'), sha: (req as JobRequest).expectedSha };
    };
    const q = makeQueue({ clone, concurrency: 1, maxQueueWaitMs: 30 });
    await q.start();
    q.enqueue(request());
    const waiting = request({ expectedSha: SHA_B });
    const { jobId } = q.enqueue(waiting);
    await new Promise((r) => setTimeout(r, 60));
    expect(jobRow(jobId)).toMatchObject({ state: 'failed', errorCode: 'expired' });
    expect(waiting.token).toBe('');
    // Expired, it is no longer active: the same request starts a new job.
    expect(q.enqueue(request({ expectedSha: SHA_B })).jobId).not.toBe(jobId);
    release.open();
    await q.whenIdle();
  });

  it('caps the jobs waiting in all and active per user', async () => {
    const release = gate();
    const clone: typeof hardenedClone = async (req, opts) => {
      await release.promise;
      return { gitDir: join(opts.jobDir, 'repo.git'), sha: (req as JobRequest).expectedSha };
    };
    const q = makeQueue({ clone, concurrency: 1, maxQueued: 2, maxActivePerUser: 2 });
    await q.start();
    const sha = (i: number) => String(i).repeat(40);
    q.enqueue(request({ expectedSha: sha(1) }));
    q.enqueue(request({ expectedSha: sha(2) }));
    // Alice has two active jobs: a third is refused, a duplicate of one of them is not.
    expect(() => q.enqueue(request({ expectedSha: sha(3) }))).toThrow(
      expect.objectContaining({ scope: 'user' }) as Error,
    );
    expect(() => q.enqueue(request({ expectedSha: sha(3) }))).toThrow(QueueFull);
    expect(q.enqueue(request({ expectedSha: sha(2) })).deduplicated).toBe(true);
    await Promise.resolve(); // the first job starts: one job waits
    q.enqueue(request({ expectedSha: sha(4), username: 'bob' }));
    // Two jobs wait: the queue is full for everyone.
    expect(() => q.enqueue(request({ expectedSha: sha(5), username: 'carol' }))).toThrow(
      expect.objectContaining({ scope: 'queue' }) as Error,
    );
    release.open();
    await q.whenIdle();
  });

  it('forgets the token as soon as the clone ends', async () => {
    let seen: JobRequest | undefined;
    const clone: typeof hardenedClone = (req, opts) => {
      seen = req as JobRequest;
      return Promise.resolve({ gitDir: join(opts.jobDir, 'repo.git'), sha: SHA_A });
    };
    const q = makeQueue({ clone });
    await q.start();
    const req = request();
    q.enqueue(req);
    await q.whenIdle();
    expect(seen).toBe(req);
    expect(req.token).toBe('');
    // Nothing written to the database holds it.
    const dump = JSON.stringify(db.$client.prepare('select * from jobs').all());
    expect(dump).not.toContain('glpat-');
  });

  it('runs at most `concurrency` jobs at a time', async () => {
    const release = gate();
    let active = 0;
    let peak = 0;
    const clone: typeof hardenedClone = async (req, opts) => {
      active++;
      peak = Math.max(peak, active);
      await release.promise;
      active--;
      return { gitDir: join(opts.jobDir, 'repo.git'), sha: SHA_A };
    };
    const q = makeQueue({ clone, concurrency: 1 });
    await q.start();
    const a = q.enqueue(request({ projectId: 1 }));
    q.enqueue(request({ projectId: 2 }));
    await new Promise((r) => setTimeout(r, 20));
    expect(jobRow(a.jobId)?.state).toBe('running');
    expect(peak).toBe(1);
    release.open();
    await q.whenIdle();
    expect(peak).toBe(1);
  });

  it('two jobs that clone the same sha build one analysis', async () => {
    const release = gate();
    let analyses_ = 0;
    const clone: typeof hardenedClone = (_req, opts) =>
      Promise.resolve({ gitDir: join(opts.jobDir, 'repo.git'), sha: SHA_B });
    const analyse: typeof runAnalysis = async (opts) => {
      analyses_++;
      await release.promise;
      return fakeAnalyse(opts);
    };
    const q = makeQueue({ clone, analyse });
    await q.start();
    // Two requesters saw different heads; both clones get the new head SHA_B.
    const a = q.enqueue(request({ expectedSha: SHA_A }));
    const b = q.enqueue(request({ expectedSha: SHA_B }));
    await new Promise((r) => setTimeout(r, 20));
    release.open();
    await q.whenIdle();
    expect(analyses_).toBe(1);
    expect(jobRow(a.jobId)?.analysisId).toBe(jobRow(b.jobId)?.analysisId);
    expect(store.count('analyses')).toBe(1);
  });

  it('records clone failures with their user-facing message only', async () => {
    const clone: typeof hardenedClone = () =>
      Promise.reject(new CloneError('clone_denied', 'raw git stderr'));
    const q = makeQueue({ clone });
    await q.start();
    const { jobId } = q.enqueue(request());
    await q.whenIdle();
    expect(jobRow(jobId)).toMatchObject({
      state: 'failed',
      errorCode: 'clone_denied',
      errorMessage: expect.stringContaining('read_repository') as string,
    });
    expect(jobRow(jobId)?.errorMessage).not.toContain('raw git stderr');
  });

  it('fails a job at the time limit', async () => {
    const clone: typeof hardenedClone = (_req, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new CloneError('timeout')));
      });
    const q = makeQueue({ clone, jobTimeoutMs: 50 });
    await q.start();
    const { jobId } = q.enqueue(request());
    await q.whenIdle();
    expect(jobRow(jobId)).toMatchObject({ state: 'failed', errorCode: 'timeout' });
  });

  it('after a restart, pending jobs are interrupted, unpublished analyses and clones removed, and the analysis can be requested again', async () => {
    // A previous worker process died with one running and one queued job.
    const never = gate();
    const crashed = makeQueue({
      clone: async (_req, opts) => {
        await mkdir(join(opts.jobDir, 'repo.git'), { recursive: true });
        await writeFile(join(opts.jobDir, 'repo.git', 'HEAD'), 'ref: refs/heads/main\n');
        await never.promise;
        throw new Error('unreachable');
      },
      concurrency: 1,
    });
    await crashed.start();
    const running = crashed.enqueue(request({ projectId: 1 }));
    const queued = crashed.enqueue(request({ projectId: 2 }));
    await new Promise((r) => setTimeout(r, 20));
    const building = store.beginAnalysis(
      {
        instance: INSTANCE,
        projectId: 3,
        branch: 'main',
        sha: SHA_A,
        algoVersion: ALGO_VERSION,
        rulesHash: CURRENT_RULES_HASH,
      },
      { gitVersion: 'test', firstParentCommits: 10 },
    );
    expect(await readdir(join(dir, 'clones'))).toHaveLength(1);
    queues.splice(queues.indexOf(crashed), 1); // the process is gone: never waited for

    const restarted = makeQueue({
      clone: (_req, opts) => Promise.resolve({ gitDir: join(opts.jobDir, 'repo.git'), sha: SHA_A }),
    });
    expect(await restarted.start()).toEqual({ interrupted: 2, discarded: 1 });
    expect(jobRow(running.jobId)).toMatchObject({ state: 'interrupted', errorCode: 'interrupted' });
    expect(jobRow(queued.jobId)?.state).toBe('interrupted');
    expect(db.select().from(analyses).where(eq(analyses.id, building)).get()).toBeUndefined();
    expect(await readdir(join(dir, 'clones'))).toEqual([]);

    const retry = restarted.enqueue(request({ projectId: 1 }));
    expect(retry.jobId).not.toBe(running.jobId);
    await restarted.whenIdle();
    expect(jobRow(retry.jobId)?.state).toBe('done');
  });
});

describe('store', () => {
  let dir: string;
  let db: Db;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wdw-store-'));
    db = openDatabase(join(dir, DB_FILE));
    migrateDatabase(db);
    store = new Store(db);
  });
  afterEach(async () => {
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });

  const key = (sha: string, branch = 'main') => ({
    instance: INSTANCE,
    projectId: 7,
    branch,
    sha,
    algoVersion: ALGO_VERSION,
    rulesHash: CURRENT_RULES_HASH,
  });

  it('publishes atomically: rows of a building analysis are never ready', () => {
    store.createJob({ id: 'j1', ...key(SHA_A), expectedSha: SHA_A });
    const id = store.beginAnalysis(key(SHA_A), { gitVersion: 'test', firstParentCommits: 1 });
    const w = store.writer(id);
    w.identity(0, 'Alice', 'alice@example.com');
    w.commit({
      idx: 0,
      sha: SHA_A,
      authorDate: 'x',
      committerDate: 'x',
      axisDate: 'x',
      identityId: 0,
      isMerge: false,
    });
    w.delta({ commitIdx: 0, identityId: 0, language: 'TypeScript', excluded: false, delta: 3 });
    w.flush();
    expect(store.readyAnalysis(key(SHA_A))).toBeUndefined();
    store.publish('j1', id, 5);
    expect(store.readyAnalysis(key(SHA_A))?.id).toBe(id);
    store.discardAnalysis(id);
    const counts = db.$client
      .prepare('select (select count(*) from ownership_delta) d, (select count(*) from commits) c')
      .get();
    expect(counts).toEqual({ d: 0, c: 0 });
  });

  it('keeps analyses and finished jobs by age with never, while sweeping superseded analyses', () => {
    const publish = (sha: string, branch = 'main') => {
      const id = store.beginAnalysis(key(sha, branch), { gitVersion: 't', firstParentCommits: 0 });
      store.publish('none', id, 0);
      return id;
    };
    const a = publish(SHA_A);
    const b = publish(SHA_B);
    const other = publish(SHA_A, 'dev');
    const t0 = Date.now() + 30 * 86_400_000;
    store.createJob({ id: 'old-done', ...key(SHA_B), expectedSha: SHA_B, now: 1 });
    store.finishWithExisting('old-done', b, 1);
    expect(store.purgeExpired(null, t0)).toMatchObject({ analyses: 0, jobs: 0 });
    expect(store.count('jobs')).toBe(1);
    store.observeHead({ instance: INSTANCE, projectId: 7, branch: 'main', sha: SHA_B }, t0);
    expect(store.sweep(t0 + SUPERSEDED_TTL_MS - 1)).toBe(0);
    // Seen again later: the deadline is not pushed back.
    store.observeHead(
      { instance: INSTANCE, projectId: 7, branch: 'main', sha: SHA_B },
      t0 + 60_000,
    );
    expect(store.sweep(t0 + SUPERSEDED_TTL_MS + 1)).toBe(1);
    const left = db
      .select({ id: analyses.id })
      .from(analyses)
      .all()
      .map((r) => r.id);
    expect(left.sort()).toEqual([b, other].sort());
    expect(left).not.toContain(a);
    // A head that moves back un-supersedes its analysis.
    store.observeHead({ instance: INSTANCE, projectId: 7, branch: 'main', sha: SHA_A }, t0);
    store.observeHead({ instance: INSTANCE, projectId: 7, branch: 'main', sha: SHA_B }, t0 + 1);
    expect(db.select().from(analyses).where(eq(analyses.id, b)).get()?.supersededAt).toBeNull();
  });

  it('deletes jobs finished before the configured cutoff, never active ones', () => {
    const t0 = 1_000_000_000;
    const job = (id: string) => store.createJob({ id, ...key(SHA_A), expectedSha: SHA_A, now: t0 });
    job('old-failed');
    store.failJob('old-failed', 'clone_failed', 'x', t0);
    job('recent-failed');
    store.failJob('recent-failed', 'clone_failed', 'x', t0 + 1000);
    job('queued');
    job('running');
    store.startJob('running', t0);
    expect(store.purgeExpired(RETENTION_MS, t0 + RETENTION_MS + 1).jobs).toBe(1);
    expect(
      db
        .select({ id: jobs.id })
        .from(jobs)
        .all()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['queued', 'recent-failed', 'running']);
  });

  it('purges analyses and their rows at the configured age and gives the space back', () => {
    expect(store.enableIncrementalVacuum()).toBe(true);
    expect(store.enableIncrementalVacuum()).toBe(false);
    expect(db.$client.pragma('auto_vacuum', { simple: true })).toBe(2);
    const t0 = 1_000_000_000;
    const analysis = (sha: string, createdAt: number, rows: number) => {
      const id = store.beginAnalysis(
        key(sha),
        { gitVersion: 't', firstParentCommits: rows, projectPath: 'team/app' },
        createdAt,
      );
      const w = store.writer(id);
      w.identity(0, 'Alice', 'alice@example.com');
      for (let i = 0; i < rows; i++) {
        w.commit({
          idx: i,
          sha,
          authorDate: '2024-01-01T00:00:00Z',
          committerDate: '2024-01-01T00:00:00Z',
          axisDate: '2024-01-01T00:00:00Z',
          identityId: 0,
          isMerge: false,
        });
        w.delta({ commitIdx: i, identityId: 0, language: 'Go', excluded: false, delta: 1 });
        w.churnDay({
          dayUtc: '2024-01-01',
          identityId: 0,
          language: 'Go',
          excluded: false,
          added: 1,
          removed: 0,
        });
      }
      w.flush();
      store.publish('none', id, 1, createdAt);
      return id;
    };
    const old = analysis(SHA_A, t0, 3000);
    const recent = analysis(SHA_B, t0 + 1000, 2);
    const building = store.beginAnalysis(
      key(SHA_A, 'building'),
      {
        gitVersion: 't',
        firstParentCommits: 0,
      },
      t0,
    );
    db.$client
      .prepare(
        "insert into people_configs (instance, user_id, revision, data, updated_at) values (?, 1, 0, '{}', ?)",
      )
      .run(INSTANCE, t0);
    store.createJob({ id: 'old-done', ...key(SHA_A), expectedSha: SHA_A, now: t0 });
    store.finishWithExisting('old-done', old, t0);
    store.createJob({ id: 'queued', ...key(SHA_A), expectedSha: SHA_A, now: t0 });
    // A row left behind by a write made without foreign keys.
    db.$client.pragma('foreign_keys = OFF');
    db.$client
      .prepare(
        "insert into identities (analysis_id, id, name, email) values (999, 0, 'Ghost', 'g@x')",
      )
      .run();
    db.$client.pragma('foreign_keys = ON');

    expect(store.purgeExpired(RETENTION_MS, t0 + RETENTION_MS - 1)).toMatchObject({
      analyses: 0,
      jobs: 0,
      orphans: 1,
    });
    const pagesBefore = db.$client.pragma('page_count', { simple: true }) as number;
    const result = store.purgeExpired(RETENTION_MS, t0 + RETENTION_MS + 1);
    expect(result).toMatchObject({ analyses: 1, orphans: 0, jobs: 1 });
    expect(result.freedPages).toBeGreaterThan(0);
    expect(db.$client.pragma('page_count', { simple: true })).toBeLessThan(pagesBefore);
    const count = (table: string) =>
      (
        db.$client.prepare(`select count(*) n from ${table} where analysis_id = ?`).get(old) as {
          n: number;
        }
      ).n;
    for (const table of ['identities', 'commits', 'ownership_delta', 'churn_day'])
      expect(count(table)).toBe(0);
    expect(db.select({ id: analyses.id }).from(analyses).orderBy(analyses.id).all()).toEqual([
      { id: recent },
      { id: building },
    ]);
    expect(
      db
        .select({ id: jobs.id })
        .from(jobs)
        .all()
        .map((r) => r.id),
    ).toEqual(['queued']);
    expect(store.purgeExpired(RETENTION_MS, t0 + 1000 + RETENTION_MS + 1).analyses).toBe(1);
    expect(store.count('analyses')).toBe(1);
    expect(db.$client.prepare('select data from people_configs').all()).toEqual([{ data: '{}' }]);
  });

  it('purges once at startup and again on the configured interval', () => {
    const interval = 10_000;
    const t0 = 1_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    const analysis = (sha: string, createdAt: number) => {
      const id = store.beginAnalysis(
        key(sha),
        { gitVersion: 't', firstParentCommits: 0 },
        createdAt,
      );
      store.publish('none', id, 1, createdAt);
    };
    analysis(SHA_A, t0 - RETENTION_MS - 1);
    analysis(SHA_B, t0 - RETENTION_MS + 1);
    const purge = startPurge(store, {
      analysisRetentionMs: RETENTION_MS,
      purgeIntervalMs: interval,
    });
    try {
      expect(store.count('analyses')).toBe(1);
      vi.advanceTimersByTime(interval - 1);
      expect(store.count('analyses')).toBe(1);
      vi.advanceTimersByTime(1);
      expect(store.count('analyses')).toBe(0);
    } finally {
      clearInterval(purge);
      vi.useRealTimers();
    }
  });
});
