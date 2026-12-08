import type { Db } from '@whodidwhat/core/db';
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
import type { AnalysisStatus } from './types';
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
