import { fileClasses } from './aggregate';
import {
  ALGO_VERSION,
  analyses,
  analysisRules,
  churnDay,
  commits,
  type Db,
  identities,
  jobs,
  ownershipDelta,
  rulesHash,
} from '@whodidwhat/core/db';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import type { AnalysisStatus, DashboardData, JobStatus } from './types';

/**
 * Reads of analyses. Callers pass the head sha returned by the viewer's access check: the
 * "current" analysis is the published one of exactly that sha (PLAN §2), never the latest one,
 * so rebases, force-pushes and jobs finishing out of order cannot show another commit's data.
 */

export const DEFAULT_RULES_HASH = rulesHash();
// Use the worker's rules from the same SQLite snapshot as the analysis or job.
export const currentRulesHash = sql<string>`coalesce(
  (select ${analysisRules.rulesHash} from ${analysisRules} where ${analysisRules.id} = 1),
  ${DEFAULT_RULES_HASH}
)`;

export interface BranchRef {
  instance: string;
  projectId: number;
  branch: string;
}

/** The published analysis of `headSha` (current algorithm and rules), if any. */
export function currentAnalysis(db: Db, ref: BranchRef, headSha: string) {
  return db
    .select()
    .from(analyses)
    .where(
      and(
        eq(analyses.instance, ref.instance),
        eq(analyses.projectId, ref.projectId),
        eq(analyses.branch, ref.branch),
        eq(analyses.sha, headSha),
        eq(analyses.algoVersion, ALGO_VERSION),
        eq(analyses.rulesHash, currentRulesHash),
        eq(analyses.state, 'ready'),
      ),
    )
    .get();
}

/** Both status and dashboard reads describe the same published analysis. */
export function readyStatus(
  db: Db,
  analysis: typeof analyses.$inferSelect,
): Extract<AnalysisStatus, { state: 'ready' }> {
  const job = latestJob(db, analysis, analysis.sha, true);
  const refresh =
    job &&
    (job.finishedAt === null || job.finishedAt >= (analysis.publishedAt ?? analysis.createdAt))
      ? jobStatus(job, analysis.sha)
      : null;
  return {
    state: 'ready',
    ...(refresh && { refresh }),
    sha: analysis.sha,
    rulesHash: analysis.rulesHash,
    publishedAt: analysis.publishedAt ?? analysis.createdAt,
    commits: analysis.firstParentCommits,
    durationMs: analysis.durationMs,
  };
}

/**
 * Status of the branch at `headSha`: published analysis, else a pending job for that head, else
 * the latest one.
 * Read in one transaction, so a publication between the two queries is never missed.
 */
export function analysisStatus(db: Db, ref: BranchRef, headSha: string): AnalysisStatus {
  return db.transaction(() => readStatus(db, ref, headSha), { behavior: 'deferred' });
}

function readStatus(db: Db, ref: BranchRef, headSha: string): AnalysisStatus {
  const ready = currentAnalysis(db, ref, headSha);
  if (ready) return readyStatus(db, ready);
  const job = latestJob(db, ref, headSha, false);
  if (!job) return { state: 'missing', sha: headSha };
  return jobStatus(job, headSha) ?? { state: 'missing', sha: headSha, jobEnded: true };
}

function latestJob(db: Db, ref: BranchRef, headSha: string, forcedOnly: boolean) {
  return (
    db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.scheduled, false),
          forcedOnly ? eq(jobs.force, true) : undefined,
          eq(jobs.instance, ref.instance),
          eq(jobs.projectId, ref.projectId),
          eq(jobs.branch, ref.branch),
          eq(jobs.algoVersion, ALGO_VERSION),
          eq(jobs.rulesHash, currentRulesHash),
          or(eq(jobs.expectedSha, headSha), eq(jobs.sha, headSha)),
        ),
      )
      // Jobs are per requester: one still queued or running wins over a newer one that already
      // failed (maybe another user's token), so nobody is shown a failure while a job is pending.
      .orderBy(
        desc(sql`${jobs.state} in ('queued', 'running')`),
        desc(jobs.createdAt),
        desc(sql`rowid`),
      )
      .get()
  );
}

function jobStatus(job: typeof jobs.$inferSelect, headSha: string): JobStatus | null {
  switch (job.state) {
    case 'queued':
    case 'running':
      return {
        state: job.state,
        sha: headSha,
        phase: job.phase,
        done: job.progressDone,
        total: job.progressTotal,
        startedAt: job.startedAt,
      };
    case 'failed':
      return {
        state: 'failed',
        sha: headSha,
        code: job.errorCode ?? 'failed',
        message: job.errorMessage ?? 'The analysis failed.',
      };
    case 'interrupted':
      return { state: 'interrupted', sha: headSha };
    default:
      return null;
  }
}

/** A failed job the worker named (it refused to retry the head): its reason, not another job's. */
export function failedJobStatus(db: Db, jobId: string, headSha: string): AnalysisStatus | null {
  const job = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.id, jobId), eq(jobs.rulesHash, currentRulesHash)))
    .get();
  if (job?.state !== 'failed') return null;
  return {
    state: 'failed',
    sha: headSha,
    code: job.errorCode ?? 'failed',
    message: job.errorMessage ?? 'The analysis failed.',
  };
}

/** Everything the single-project dashboard draws, excluded (vendored/generated) lines left out. */
export function dashboardData(
  db: Db,
  analysisId: number,
): Omit<DashboardData, 'analysis' | 'groups'> {
  const people = db
    .select({ id: identities.id, name: identities.name, email: identities.email })
    .from(identities)
    .where(eq(identities.analysisId, analysisId))
    .orderBy(identities.id)
    .all();
  const commitRows = db
    .select({
      idx: commits.idx,
      sha: commits.sha,
      axisDate: commits.axisDate,
      identityId: commits.identityId,
      isMerge: commits.isMerge,
    })
    .from(commits)
    .where(eq(commits.analysisId, analysisId))
    .orderBy(commits.idx)
    .all();
  const { languages, components, lang } = fileClasses();
  const deltas = db
    .select({
      commitIdx: ownershipDelta.commitIdx,
      identityId: ownershipDelta.identityId,
      language: ownershipDelta.language,
      component: ownershipDelta.component,
      delta: sql<number>`sum(${ownershipDelta.delta})`,
    })
    .from(ownershipDelta)
    .where(and(eq(ownershipDelta.analysisId, analysisId), eq(ownershipDelta.excluded, false)))
    .groupBy(
      ownershipDelta.commitIdx,
      ownershipDelta.identityId,
      ownershipDelta.language,
      ownershipDelta.component,
    )
    .orderBy(ownershipDelta.commitIdx)
    .all()
    // A zero net delta still marks a pair present, just as in the day-grouped reader.
    .map((r) => [r.commitIdx, r.identityId, lang(r.language, r.component), r.delta]);
  const churn = db
    .select({
      day: churnDay.dayUtc,
      identityId: churnDay.identityId,
      language: churnDay.language,
      component: churnDay.component,
      added: sql<number>`sum(${churnDay.added})`,
      removed: sql<number>`sum(${churnDay.removed})`,
    })
    .from(churnDay)
    .where(and(eq(churnDay.analysisId, analysisId), eq(churnDay.excluded, false)))
    .groupBy(churnDay.dayUtc, churnDay.identityId, churnDay.language, churnDay.component)
    .orderBy(churnDay.dayUtc)
    .all()
    .map((r) => [
      Date.parse(`${r.day}T00:00:00Z`) / 86_400_000,
      r.identityId,
      lang(r.language, r.component),
      r.added,
      r.removed,
    ]);
  const excluded = db
    .select({ n: sql<number>`coalesce(sum(${ownershipDelta.delta}), 0)` })
    .from(ownershipDelta)
    .where(and(eq(ownershipDelta.analysisId, analysisId), eq(ownershipDelta.excluded, true)))
    .get();
  return {
    identities: people,
    languages,
    ...(components.length ? { components } : {}),
    commits: {
      time: commitRows.map((c) => Math.floor(Date.parse(c.axisDate) / 1000)),
      sha: commitRows.map((c) => c.sha.slice(0, 12)),
      author: commitRows.map((c) => c.identityId),
      merge: commitRows.map((c) => (c.isMerge ? 1 : 0)),
    },
    deltas,
    churn,
    excludedLines: excluded?.n ?? 0,
  };
}
