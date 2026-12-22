import { type Db, jobs } from '@whodidwhat/core/db';
import { and, eq, gt, ne, or } from 'drizzle-orm';
import {
  AccessDenied,
  type BranchAccess,
  checkBranchAccess,
  HEAD_REFRESH_AFTER_MS,
  viewerKey,
} from './access';
import { analysisStatus, type BranchRef } from './analyses';
import { RequestError } from './api';
import { getConfig } from './config';
import { getDb } from './db';
import type { GitLabClient } from './gitlab/client';
import { InstanceError, normalizeInstanceUrl } from './instance';
import type { SessionData } from './session';
import { mapLimit } from './gitlab/api';
import type { AnalysisStatus, BranchAccessStatus } from './types';
import { reportHead } from './worker';

/** Helpers of the analysis routes: access check first, then the database. */

export function viewerOf(session: SessionData): string {
  return viewerKey(getConfig().accessCacheKey, session.instance, session.token);
}

/** The read-only database, or a 503 when the worker has not created it yet. */
export function database(): Db {
  try {
    return getDb(getConfig().dataDir);
  } catch {
    throw new RequestError(
      503,
      'storage_unavailable',
      'Analyses are not available yet: the worker has not started.',
    );
  }
}

/** Rejects a selection made on another instance (project ids are per instance). */
export function checkInstanceParam(value: string | null, session: SessionData): void {
  if (value === null) return;
  let same = false;
  try {
    same = normalizeInstanceUrl(value, getConfig().allowHttp) === session.instance;
  } catch (err) {
    if (!(err instanceof InstanceError)) throw err;
  }
  if (!same) {
    throw new RequestError(
      409,
      'instance_mismatch',
      'This selection was made on another GitLab instance than the one you are signed in to.',
    );
  }
}

/** Access check, reporting a newly seen head to the worker (old analyses then expire). */
export async function access(
  client: GitLabClient,
  session: SessionData,
  projectId: number,
  branch: string,
  fresh = false,
): Promise<BranchAccess> {
  const result = await checkBranchAccess(client, viewerOf(session), projectId, branch, { fresh });
  if (!result.cached) {
    reportHead(getConfig().worker, {
      instance: session.instance,
      projectId,
      branch,
      sha: result.headSha,
    });
  }
  return result;
}

/**
 * Status of one branch for this viewer. A miss on a cached head re-checks the branch once (it may
 * have moved) when the head is a while old or a job for it already ended.
 */
export async function statusFor(
  client: GitLabClient,
  session: SessionData,
  db: Db,
  projectId: number,
  branch: string,
): Promise<{ access: BranchAccess; status: AnalysisStatus }> {
  const ref: BranchRef = { instance: session.instance, projectId, branch };
  let granted = await access(client, session, projectId, branch);
  // Another viewer (or web process) may have refreshed a moved branch while our old
  // head still has a ready analysis. Only GitLab can tell this viewer the new head.
  if (
    granted.cached &&
    db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.instance, session.instance),
          eq(jobs.projectId, projectId),
          eq(jobs.branch, branch),
          or(eq(jobs.force, true), eq(jobs.scheduled, true)),
          or(
            and(gt(jobs.createdAt, granted.checkedAt), ne(jobs.expectedSha, granted.headSha)),
            and(gt(jobs.finishedAt, granted.checkedAt), ne(jobs.sha, granted.headSha)),
          ),
        ),
      )
      .get()
  )
    granted = await access(client, session, projectId, branch, true);
  let status = analysisStatus(db, ref, granted.headSha);
  if (
    status.state === 'missing' &&
    granted.cached &&
    (status.jobEnded === true || Date.now() - granted.checkedAt > HEAD_REFRESH_AFTER_MS)
  ) {
    granted = await access(client, session, projectId, branch, true);
    status = analysisStatus(db, ref, granted.headSha);
  }
  return { access: granted, status };
}

/** An access refusal as a request error (no data is ever returned with it). */
export function deniedError(err: AccessDenied): RequestError {
  const status = err.reason === 'unauthorized' ? 401 : err.reason === 'unavailable' ? 502 : 403;
  return new RequestError(status, `access_${err.reason}`, err.message);
}

export { AccessDenied };

/** Access checks of a selection run this many at a time... */
const ACCESS_CONCURRENCY = 6;
/** ...and all of them within this deadline (the route's GitLab calls stop at 20 s). */
export const ACCESS_DEADLINE_MS = 15_000;

const TIMED_OUT: BranchAccessStatus = {
  state: 'denied',
  reason: 'unavailable',
  message: 'Access could not be checked in time. Reload to try again.',
};

export interface CheckedBranch {
  id: number;
  branch: string;
  status: BranchAccessStatus;
  /** Head GitLab returned to the viewer; null when access was refused or not checked in time. */
  headSha: string | null;
}

/**
 * Status of every branch of a selection for this viewer: each one passes the access check with
 * the viewer's token (bounded concurrency, one deadline for all). A refused, failed or late check
 * is reported as `denied`, never read; a token GitLab refuses ends the request (401).
 */
export async function checkProjects(
  client: GitLabClient,
  session: SessionData,
  db: Db,
  named: readonly { id: number; branch: string }[],
): Promise<CheckedBranch[]> {
  const deadline = Date.now() + ACCESS_DEADLINE_MS;
  return mapLimit([...named], ACCESS_CONCURRENCY, async ({ id, branch }) => {
    const left = deadline - Date.now();
    if (left <= 0) return { id, branch, status: TIMED_OUT, headSha: null };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        statusFor(client, session, db, id, branch),
        new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), left))),
      ]);
      if (result === null) return { id, branch, status: TIMED_OUT, headSha: null };
      return { id, branch, status: result.status, headSha: result.access.headSha };
    } catch (err) {
      if (err instanceof AccessDenied) {
        if (err.reason === 'unauthorized') throw deniedError(err);
        const status: BranchAccessStatus = {
          state: 'denied',
          reason: err.reason,
          message: err.message,
        };
        return { id, branch, status, headSha: null };
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  });
}
