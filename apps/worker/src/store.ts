import {
  analyses,
  churnDay,
  commits,
  type Db,
  identities,
  type JobPhase,
  jobs,
  ownershipDelta,
} from '@whodidwhat/core/db';
import { and, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm';

/**
 * Every write of the worker (the only writer of the shared database). Transactions stay short:
 * analysis rows are written in batches while the analysis is `building`, then publish() flips it
 * to `ready` in one transaction, together with its job.
 */

export interface AnalysisKey {
  instance: string;
  projectId: number;
  branch: string;
  sha: string;
  algoVersion: number;
  rulesHash: string;
}

/** Superseded analyses are deleted this long after the branch head moved away (PLAN §2). */
export const SUPERSEDED_TTL_MS = 15 * 60_000;

const BATCH_ROWS = 2000;

const branchOf = (k: { instance: string; projectId: number; branch: string }) =>
  JSON.stringify([k.instance, k.projectId, k.branch]);

export class Store {
  /**
   * Last head reported per branch, with when it was last seen: an analysis of another sha created
   * later starts superseded, if that head was seen after its job started.
   */
  private readonly heads = new Map<string, { sha: string; at: number }>();

  constructor(readonly db: Db) {}

  /**
   * Worker start: jobs left `queued`/`running` by a previous process become `interrupted`, and
   * unpublished analyses are removed (their rows were never visible).
   */
  recover(now = Date.now()): { interrupted: number; discarded: number } {
    return this.db.transaction((tx) => {
      const interrupted = tx
        .update(jobs)
        .set({
          state: 'interrupted',
          errorCode: 'interrupted',
          errorMessage: 'The worker restarted while this analysis was pending.',
          finishedAt: now,
          updatedAt: now,
        })
        .where(inArray(jobs.state, ['queued', 'running']))
        .run().changes;
      const discarded = tx.delete(analyses).where(eq(analyses.state, 'building')).run().changes;
      return { interrupted, discarded };
    });
  }

  readyAnalysis(key: AnalysisKey): { id: number } | undefined {
    return this.db
      .select({ id: analyses.id })
      .from(analyses)
      .where(
        and(
          eq(analyses.instance, key.instance),
          eq(analyses.projectId, key.projectId),
          eq(analyses.branch, key.branch),
          eq(analyses.sha, key.sha),
          eq(analyses.algoVersion, key.algoVersion),
          eq(analyses.rulesHash, key.rulesHash),
          eq(analyses.state, 'ready'),
        ),
      )
      .get();
  }

  createJob(job: {
    id: string;
    instance: string;
    projectId: number;
    branch: string;
    expectedSha: string;
    algoVersion: number;
    rulesHash: string;
    now?: number;
  }): void {
    const now = job.now ?? Date.now();
    const { now: _now, ...row } = job;
    this.db
      .insert(jobs)
      .values({ ...row, state: 'queued', phase: 'queued', createdAt: now, updatedAt: now })
      .run();
  }

  /** A request answered by an existing analysis: recorded as an already finished job. */
  createDoneJob(job: Parameters<Store['createJob']>[0], analysisId: number): void {
    const now = job.now ?? Date.now();
    const { now: _now, ...row } = job;
    this.db
      .insert(jobs)
      .values({
        ...row,
        state: 'done',
        phase: 'done',
        sha: job.expectedSha,
        analysisId,
        createdAt: now,
        startedAt: now,
        finishedAt: now,
        updatedAt: now,
      })
      .run();
  }

  startJob(id: string, now = Date.now()): void {
    this.db
      .update(jobs)
      .set({ state: 'running', phase: 'cloning', startedAt: now, updatedAt: now })
      .where(eq(jobs.id, id))
      .run();
  }

  progress(
    id: string,
    phase: JobPhase,
    done: number,
    total: number,
    extra: { sha?: string } = {},
  ): void {
    this.db
      .update(jobs)
      .set({ phase, progressDone: done, progressTotal: total, updatedAt: Date.now(), ...extra })
      .where(eq(jobs.id, id))
      .run();
  }

  failJob(id: string, code: string, message: string, now = Date.now()): void {
    this.db
      .update(jobs)
      .set({
        state: 'failed',
        errorCode: code,
        errorMessage: message,
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(jobs.id, id))
      .run();
  }

  /** The job's analysed sha already has a published analysis: link it. */
  finishWithExisting(id: string, analysisId: number, now = Date.now()): void {
    this.db
      .update(jobs)
      .set({ state: 'done', phase: 'done', analysisId, finishedAt: now, updatedAt: now })
      .where(eq(jobs.id, id))
      .run();
  }

  /** Creates the (invisible) analysis row; throws on a duplicate key. */
  beginAnalysis(
    key: AnalysisKey,
    meta: { gitVersion: string; firstParentCommits: number },
    now = Date.now(),
    /** Start of the job: older head observations predate its clone and say nothing about it. */
    since = 0,
  ): number {
    const head = this.heads.get(branchOf(key));
    const supersededAt = head && head.sha !== key.sha && head.at >= since ? head.at : null;
    return this.db
      .insert(analyses)
      .values({ ...key, ...meta, state: 'building', createdAt: now, supersededAt })
      .returning({ id: analyses.id })
      .get().id;
  }

  writer(analysisId: number): AnalysisWriter {
    return new AnalysisWriter(this.db, analysisId);
  }

  /** Atomic publication: the analysis becomes visible and its job done, in one transaction. */
  publish(jobId: string, analysisId: number, durationMs: number, now = Date.now()): void {
    this.db.transaction((tx) => {
      tx.update(analyses)
        .set({ state: 'ready', publishedAt: now, durationMs })
        .where(eq(analyses.id, analysisId))
        .run();
      tx.update(jobs)
        .set({ state: 'done', phase: 'done', analysisId, finishedAt: now, updatedAt: now })
        .where(eq(jobs.id, jobId))
        .run();
    });
  }

  discardAnalysis(analysisId: number): void {
    this.db.delete(analyses).where(eq(analyses.id, analysisId)).run();
  }

  /**
   * The branch head was seen at `sha`: other analyses of the branch are marked superseded (once),
   * the head's own analysis is not.
   */
  observeHead(
    head: { instance: string; projectId: number; branch: string; sha: string },
    now = Date.now(),
  ): void {
    this.heads.delete(branchOf(head));
    if (this.heads.size >= 10_000) this.heads.delete(this.heads.keys().next().value ?? '');
    this.heads.set(branchOf(head), { sha: head.sha, at: now });
    const branch = and(
      eq(analyses.instance, head.instance),
      eq(analyses.projectId, head.projectId),
      eq(analyses.branch, head.branch),
    );
    this.db.transaction((tx) => {
      tx.update(analyses)
        .set({ supersededAt: now })
        .where(and(branch, ne(analyses.sha, head.sha), isNull(analyses.supersededAt)))
        .run();
      tx.update(analyses)
        .set({ supersededAt: null })
        .where(and(branch, eq(analyses.sha, head.sha)))
        .run();
    });
  }

  /** Deletes analyses superseded for longer than SUPERSEDED_TTL_MS. */
  sweep(now = Date.now()): number {
    return this.db
      .delete(analyses)
      .where(and(eq(analyses.state, 'ready'), lt(analyses.supersededAt, now - SUPERSEDED_TTL_MS)))
      .run().changes;
  }

  /** Tests and diagnostics. */
  count(table: 'analyses' | 'jobs'): number {
    const t = table === 'analyses' ? analyses : jobs;
    return (
      this.db
        .select({ n: sql<number>`count(*)` })
        .from(t)
        .get()?.n ?? 0
    );
  }
}

type DeltaRow = typeof ownershipDelta.$inferInsert;
type ChurnRow = typeof churnDay.$inferInsert;
type CommitRow = typeof commits.$inferInsert;
type IdentityRow = typeof identities.$inferInsert;

/** Buffers the rows of one analysis and writes them in short batched transactions. */
export class AnalysisWriter {
  private identities: IdentityRow[] = [];
  private commits: CommitRow[] = [];
  private deltas: DeltaRow[] = [];
  private churn: ChurnRow[] = [];
  private pending = 0;

  constructor(
    private readonly db: Db,
    readonly analysisId: number,
  ) {}

  identity(id: number, name: string, email: string): void {
    this.identities.push({ analysisId: this.analysisId, id, name, email });
    this.bump();
  }

  commit(row: Omit<CommitRow, 'analysisId'>): void {
    this.commits.push({ ...row, analysisId: this.analysisId });
    this.bump();
  }

  delta(row: Omit<DeltaRow, 'analysisId'>): void {
    this.deltas.push({ ...row, analysisId: this.analysisId });
    this.bump();
  }

  churnDay(row: Omit<ChurnRow, 'analysisId'>): void {
    this.churn.push({ ...row, analysisId: this.analysisId });
    this.bump();
  }

  private bump(): void {
    if (++this.pending >= BATCH_ROWS) this.flush();
  }

  flush(): void {
    if (this.pending === 0) return;
    const { identities: ids, commits: cs, deltas, churn } = this;
    this.identities = [];
    this.commits = [];
    this.deltas = [];
    this.churn = [];
    this.pending = 0;
    this.db.transaction((tx) => {
      // SQLite binds at most 32766 variables per statement: 500 rows of ≤ 8 columns.
      for (let i = 0; i < ids.length; i += 500)
        tx.insert(identities)
          .values(ids.slice(i, i + 500))
          .run();
      for (let i = 0; i < cs.length; i += 500)
        tx.insert(commits)
          .values(cs.slice(i, i + 500))
          .run();
      for (let i = 0; i < deltas.length; i += 500)
        tx.insert(ownershipDelta)
          .values(deltas.slice(i, i + 500))
          .run();
      for (let i = 0; i < churn.length; i += 500)
        tx.insert(churnDay)
          .values(churn.slice(i, i + 500))
          .run();
    });
  }
}
