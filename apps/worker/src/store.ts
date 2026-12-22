import { statfsSync } from 'node:fs';
import { checkpointScope, CHECKPOINT_LIMIT } from '@whodidwhat/core';
import {
  analyses,
  checkpoints,
  churnDay,
  commits,
  type Db,
  identities,
  type JobPhase,
  jobs,
  ownershipDelta,
  schedules,
} from '@whodidwhat/core/db';
import { and, desc, eq, gte, inArray, isNull, lt, ne, notInArray, sql } from 'drizzle-orm';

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
/** Tables whose rows belong to one analysis (removed with it by ON DELETE CASCADE). */
const ANALYSIS_TABLES = ['identities', 'commits', 'ownership_delta', 'churn_day'] as const;

export interface PurgeResult {
  analyses: number;
  /** Rows left without their analysis (only possible if foreign keys were ever off). */
  orphans: number;
  jobs: number;
  /** Database pages given back to the file system by `incremental_vacuum`. */
  freedPages: number;
}

// Protect only the requested and cloned revisions, not unrelated history of the branch.
const notRefreshing = sql`not exists (
  select 1 from jobs j where j.instance = analyses.instance and j.project_id = analyses.project_id
  and j.branch = analyses.branch and analyses.sha in (j.expected_sha, j.sha)
  and j.algo_version = analyses.algo_version and j.rules_hash = analyses.rules_hash
  and j.force = 1 and j.state in ('queued', 'running')
)`;

const BATCH_ROWS = 2000;

interface HeadKey {
  scheduled?: boolean;
  instance: string;
  projectId: number;
  branch: string;
  expectedSha: string;
  algoVersion: number;
  rulesHash: string;
}

export class Store {
  constructor(
    readonly db: Db,
    private readonly minFreeBytes = 0,
    private readonly checkpointBudget = 256 * 1024 * 1024,
  ) {}

  /** Allow for both the WAL and database pages, including replacement. */
  checkpointSpace(bytes = 0): boolean {
    const file = this.db.$client.name;
    if (file === ':memory:') return true;
    try {
      const fs = statfsSync(file);
      if (fs.bavail * fs.bsize >= this.minFreeBytes + bytes * 3) return true;
      this.db.delete(checkpoints).run();
    } catch {
      /* Optional cache. */
    }
    return false;
  }

  loadCheckpoints(scope: string): string[] {
    // Limit in SQLite before materialising even a damaged row in the worker.
    return this.db
      .select({ payload: checkpoints.payload })
      .from(checkpoints)
      .where(and(eq(checkpoints.scope, scope), sql`octet_length(payload) <= ${CHECKPOINT_LIMIT}`))
      .limit(2)
      .all()
      .map((row) => row.payload);
  }

  /** Share the payload budget across branches and slots. SQLite reads the byte
   * lengths without fetching the contents. Evict in the writing transaction. */
  private trimCheckpoints(): void {
    this.db.run(sql`delete from checkpoints where rowid in (
      select id from (
        select rowid as id, sum(octet_length(payload)) over (order by rowid desc) as bytes
        from checkpoints
      ) where bytes > ${this.checkpointBudget}
    )`);
  }

  /** A later attempt may replace the failed job's partial before being interrupted.
   * Match the same head and use the same ordering as lastJob, including timestamp ties. */
  hasPartialSince(key: HeadKey, jobId: string): boolean {
    const scope = checkpointScope(key.instance, key.projectId, key.branch);
    return !!this.db.get(sql`select 1 from checkpoints c
      join jobs owner on owner.id=c.job_id
      join jobs failed on failed.id=${jobId}
      where c.scope=${scope} and c.stage='partial'
        and owner.instance=failed.instance and owner.project_id=failed.project_id
        and owner.branch=failed.branch and owner.expected_sha=failed.expected_sha
        and owner.algo_version=failed.algo_version and owner.rules_hash=failed.rules_hash
        and (owner.created_at, owner.rowid) >= (failed.created_at, failed.rowid)`);
  }

  savePartial(scope: string, jobId: string, payload: string): boolean {
    const size = Buffer.byteLength(payload);
    if (size > CHECKPOINT_LIMIT || !this.checkpointSpace(size)) return false;
    this.db.transaction((tx) => {
      // REPLACE allocates a fresh rowid even for an existing slot.
      tx.run(sql`insert or replace into checkpoints (scope,stage,job_id,payload)
        values (${scope},'partial',${jobId},${payload})`);
      this.trimCheckpoints();
    });
    return true;
  }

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
    force?: boolean;
    scheduled?: boolean;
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

  /** Latest job requested for this branch head and origin, optionally a failure. */
  lastJob(key: HeadKey, failure?: { codes: string[]; since: number }) {
    return this.db
      .select({ id: jobs.id, state: jobs.state })
      .from(jobs)
      .where(
        and(
          // Keep the scheduler's cooldowns and retry budget independent of user failures.
          eq(jobs.scheduled, key.scheduled ?? false),
          eq(jobs.instance, key.instance),
          eq(jobs.projectId, key.projectId),
          eq(jobs.branch, key.branch),
          eq(jobs.expectedSha, key.expectedSha),
          eq(jobs.algoVersion, key.algoVersion),
          eq(jobs.rulesHash, key.rulesHash),
          failure &&
            and(
              eq(jobs.state, 'failed'),
              inArray(jobs.errorCode, failure.codes),
              gte(jobs.finishedAt, failure.since),
            ),
        ),
      )
      .orderBy(desc(jobs.createdAt), desc(sql`rowid`))
      .get();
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
    meta: { gitVersion: string; firstParentCommits: number; projectPath?: string | null },
    now = Date.now(),
  ): number {
    return this.db
      .insert(analyses)
      .values({ ...key, ...meta, state: 'building', createdAt: now })
      .returning({ id: analyses.id })
      .get().id;
  }

  writer(analysisId: number): AnalysisWriter {
    return new AnalysisWriter(this.db, analysisId);
  }

  /** Atomic publication: the analysis becomes visible and its job done, in one transaction. */
  publish(
    jobId: string,
    analysisId: number,
    durationMs: number,
    now = Date.now(),
    payload?: string,
  ): void {
    this.db.transaction(
      (tx) => {
        const building = tx
          .select()
          .from(analyses)
          .where(and(eq(analyses.id, analysisId), eq(analyses.state, 'building')))
          .get();
        if (!building) throw new Error('Missing analysis to publish');
        const scope = checkpointScope(building.instance, building.projectId, building.branch);
        // Keep another running job's progress when two heads finish out of order.
        tx.delete(checkpoints)
          .where(
            and(
              eq(checkpoints.scope, scope),
              sql`(stage = 'final' or job_id = ${jobId} or job_id not in (select id from jobs where state = 'running'))`,
            ),
          )
          .run();
        if (payload && Buffer.byteLength(payload) <= CHECKPOINT_LIMIT) {
          tx.insert(checkpoints).values({ scope, stage: 'final', analysisId, payload }).run();
          this.trimCheckpoints();
        }
        const previous = this.readyAnalysis(building);
        if (previous) {
          tx.update(schedules)
            .set({ analysisId })
            .where(eq(schedules.analysisId, previous.id))
            .run();
          tx.delete(analyses).where(eq(analyses.id, previous.id)).run();
        }
        tx.update(analyses)
          .set({ state: 'ready', publishedAt: now, durationMs })
          .where(eq(analyses.id, analysisId))
          .run();
        tx.update(jobs)
          .set({ state: 'done', phase: 'done', analysisId, finishedAt: now, updatedAt: now })
          .where(eq(jobs.id, jobId))
          .run();
      },
      { behavior: 'immediate' },
    );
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
      .where(
        and(
          eq(analyses.state, 'ready'),
          notRefreshing,
          lt(analyses.supersededAt, now - SUPERSEDED_TTL_MS),
        ),
      )
      .run().changes;
  }

  /**
   * Deletes expired published analyses and finished jobs when an age limit is configured.
   * Active jobs and their building analyses can outlast a short retention period.
   * Orphan cleanup and incremental vacuum also run when deletion by age is disabled.
   */
  purgeExpired(retentionMs: number | null, now = Date.now()): PurgeResult {
    this.checkpointSpace();
    const { removed, orphans, oldJobs } = this.db.transaction((tx) => {
      let removed = 0;
      let oldJobs = 0;
      if (retentionMs !== null) {
        const cutoff = now - retentionMs;
        removed = tx
          .delete(analyses)
          .where(
            and(
              eq(analyses.state, 'ready'),
              notRefreshing,
              lt(analyses.createdAt, cutoff),
              sql`analyses.id not in (select analysis_id from schedules where analysis_id is not null and keep_until >= ${now})`,
            ),
          )
          .run().changes;
        oldJobs = tx
          .delete(jobs)
          .where(and(notInArray(jobs.state, ['queued', 'running']), lt(jobs.finishedAt, cutoff)))
          .run().changes;
      }
      let orphans = tx.run(sql`delete from checkpoints where
        (stage='final' and not exists (select 1 from analyses where id=checkpoints.analysis_id))
        or (stage='partial' and not exists (select 1 from jobs where id=checkpoints.job_id))`).changes;
      for (const table of ANALYSIS_TABLES) {
        orphans += tx.run(
          sql`delete from ${sql.identifier(table)} where analysis_id not in (select id from analyses)`,
        ).changes;
      }
      return { removed, orphans, oldJobs };
    });
    let freedPages = 0;
    const client = this.db.$client;
    // Also pages freed since the last pass (the per-minute expiry of older heads deletes too).
    if ((client.pragma('freelist_count', { simple: true }) as number) > 0) {
      const before = client.pragma('page_count', { simple: true }) as number;
      client.pragma('incremental_vacuum');
      freedPages = before - (client.pragma('page_count', { simple: true }) as number);
    }
    return { analyses: removed, orphans, jobs: oldJobs, freedPages };
  }

  /**
   * Turns on incremental auto-vacuum (once: a full VACUUM rebuilds the file), so that the purge
   * can give space back without rewriting the whole database every time. Returns whether the
   * VACUUM ran.
   */
  enableIncrementalVacuum(): boolean {
    const client = this.db.$client;
    if (client.pragma('auto_vacuum', { simple: true }) === 2) return false;
    client.pragma('auto_vacuum = INCREMENTAL');
    client.exec('VACUUM');
    return true;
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
