import { createHmac } from 'node:crypto';
import { isFullSha } from '@whodidwhat/core/shared';
import { GitLabError, type GitLabClient } from './gitlab/client';

/**
 * Access check on every read of an analysis, its status or its progress (PLAN §3):
 * `GET /projects/:id/repository/branches/:branch` with the viewer's own token. The answer (the
 * branch head) is cached ~5 minutes under (HMAC(server key, instance + token), project id,
 * branch): a grant only ever answers for that exact viewer, project and branch. Failures are never
 * cached and always deny. Signing out drops the viewer's entries.
 */

export const ACCESS_CACHE_MS = 5 * 60_000;
/** A read that finds no analysis for a cached head re-checks the branch if the head is older. */
export const HEAD_REFRESH_AFTER_MS = 30_000;
const MAX_VIEWERS = 5000;
const MAX_ENTRIES_PER_VIEWER = 1000;

export interface BranchAccess {
  projectId: number;
  branch: string;
  /** Head commit GitLab returned to this viewer: selects the "current" analysis. */
  headSha: string;
  /** When GitLab answered (epoch ms). */
  checkedAt: number;
  /** Whether this answer came from the cache. */
  cached: boolean;
}

export type AccessDenial = 'not_found' | 'forbidden' | 'unauthorized' | 'unavailable';

export class AccessDenied extends Error {
  constructor(
    readonly reason: AccessDenial,
    message: string,
  ) {
    super(message);
    this.name = 'AccessDenied';
  }
}

interface Entry {
  headSha: string;
  checkedAt: number;
}

const cache = new Map<string, Map<string, Entry>>();
/**
 * Latest check started per (viewer, project, branch): only that one may cache its answer, so a
 * slow older check never re-grants after a newer denial or after sign-out.
 */
const latest = new Map<string, number>();
let checks = 0;

export function viewerKey(key: Uint8Array, instance: string, token: string): string {
  return createHmac('sha256', key).update(`${instance}\n${token}`).digest('base64url');
}

function entryKey(projectId: number, branch: string): string {
  return `${String(projectId)}\n${branch}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export interface CheckOptions {
  /** Ignore the cache (and refresh it). */
  fresh?: boolean;
  now?: number;
}

/**
 * Checks that the viewer can read `branch` of project `projectId` and returns its head.
 * Throws AccessDenied otherwise (any failure denies).
 */
export async function checkBranchAccess(
  client: GitLabClient,
  viewer: string,
  projectId: number,
  branch: string,
  opts: CheckOptions = {},
): Promise<BranchAccess> {
  const now = opts.now ?? Date.now();
  const k = entryKey(projectId, branch);
  const entries = cache.get(viewer);
  const hit = entries?.get(k);
  if (!opts.fresh && hit && now - hit.checkedAt < ACCESS_CACHE_MS) {
    return { projectId, branch, headSha: hit.headSha, checkedAt: hit.checkedAt, cached: true };
  }
  entries?.delete(k);
  const lk = `${viewer}\n${k}`;
  const id = ++checks;
  latest.set(lk, id);
  const settle = () => {
    const mine = latest.get(lk) === id;
    if (mine) latest.delete(lk);
    return mine;
  };
  let body: unknown;
  try {
    body = await client.get(
      `/projects/${String(projectId)}/repository/branches/${encodeURIComponent(branch)}`,
    );
  } catch (err) {
    settle();
    if (err instanceof GitLabError) {
      if (err.code === 'not_found') {
        throw new AccessDenied(
          'not_found',
          'This project or branch is not visible with your token.',
        );
      }
      if (err.code === 'forbidden') {
        throw new AccessDenied(
          'forbidden',
          'GitLab refused access to this project with your token.',
        );
      }
      if (err.code === 'unauthorized') {
        throw new AccessDenied('unauthorized', 'GitLab rejected your token. Sign in again.');
      }
      throw new AccessDenied('unavailable', `Access could not be checked: ${err.message}`);
    }
    throw new AccessDenied('unavailable', 'Access could not be checked.');
  }
  const mine = settle();
  const sha = isObject(body) && isObject(body.commit) ? body.commit.id : undefined;
  if (!isObject(body) || body.name !== branch || typeof sha !== 'string' || !isFullSha(sha)) {
    throw new AccessDenied('unavailable', 'GitLab returned an unexpected branch format.');
  }
  if (mine) store(viewer, k, { headSha: sha, checkedAt: now });
  return { projectId, branch, headSha: sha, checkedAt: now, cached: false };
}

function store(viewer: string, k: string, entry: Entry): void {
  let entries = cache.get(viewer);
  if (!entries) {
    if (cache.size >= MAX_VIEWERS) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    entries = new Map();
    cache.set(viewer, entries);
  }
  if (entries.size >= MAX_ENTRIES_PER_VIEWER) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
  entries.set(k, entry);
}

/** Sign-out: forget every grant of this viewer. */
export function forgetViewer(viewer: string): void {
  cache.delete(viewer);
  for (const lk of latest.keys()) if (lk.startsWith(`${viewer}\n`)) latest.delete(lk);
}

/** Tests only. */
export function resetAccessCache(): void {
  cache.clear();
  latest.clear();
}
