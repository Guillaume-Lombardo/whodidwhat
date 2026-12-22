import {
  BadRequest,
  BodyTooLarge,
  positiveInt,
  readLimitedText,
  RequestError,
  withGitLab,
} from '@/lib/api';
import {
  access,
  AccessDenied,
  checkInstanceParam,
  database,
  deniedError,
  statusFor,
} from '@/lib/analysis-api';
import { analysisStatus, failedJobStatus } from '@/lib/analyses';
import { getConfig } from '@/lib/config';
import { mapLimit, MAX_SELECTION, toProject } from '@/lib/gitlab/api';
import { withOriginCheck } from '@/lib/origin';
import {
  INSTANCE_PARAM,
  isValidBranchName,
  parseSelection,
  SELECTION_PARAM,
} from '@/lib/selection';
import type { ProjectAnalysisStatus } from '@/lib/types';
import { enqueueAnalysis, WorkerBusy, WorkerUnavailable } from '@/lib/worker';

export const dynamic = 'force-dynamic';

/**
 * `GET ?i=<instance>&p=<id>:<branch>&p=...`: analysis status of each selected branch, each one
 * behind its own access check with the viewer's token (a refused project gets `denied`, nothing
 * else).
 */
export function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const entries = parseSelection(url.searchParams.getAll(SELECTION_PARAM), MAX_SELECTION);
  return withGitLab(request, async (client, session) => {
    checkInstanceParam(url.searchParams.get(INSTANCE_PARAM), session);
    const db = database();
    return mapLimit(entries, 6, async ({ id, branch }): Promise<ProjectAnalysisStatus | null> => {
      if (branch === null) return null;
      try {
        return { id, branch, status: (await statusFor(client, session, db, id, branch)).status };
      } catch (err) {
        if (err instanceof AccessDenied) {
          if (err.reason === 'unauthorized') throw deniedError(err);
          return {
            id,
            branch,
            status: { state: 'denied', reason: err.reason, message: err.message },
          };
        }
        throw err;
      }
    }).then((list) => list.filter((s): s is ProjectAnalysisStatus => s !== null));
  });
}

const MAX_BODY = 2048;

/** `POST {projectId, branch, force?, instance?}`: starts (or joins) the analysis of the branch's current head. */
export const POST = withOriginCheck((request: Request): Promise<Response> =>
  withGitLab(request, async (client, session) => {
    let text: string;
    try {
      text = await readLimitedText(request, MAX_BODY);
    } catch (err) {
      if (err instanceof BodyTooLarge)
        throw new RequestError(413, 'bad_request', 'Request too large.');
      throw err;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new BadRequest('Malformed request.');
    }
    const {
      projectId: rawId,
      branch,
      force,
      instance,
    } = (body ?? {}) as {
      projectId?: unknown;
      branch?: unknown;
      force?: unknown;
      instance?: unknown;
    };
    if (force !== undefined && typeof force !== 'boolean')
      throw new BadRequest('Invalid force flag.');
    if (instance !== undefined && typeof instance !== 'string')
      throw new BadRequest('Invalid instance.');
    checkInstanceParam(instance ?? null, session);
    checkInstanceParam(new URL(request.url).searchParams.get(INSTANCE_PARAM), session);
    const projectId = positiveInt(typeof rawId === 'number' ? String(rawId) : null, 'projectId');
    if (typeof branch !== 'string' || !isValidBranchName(branch))
      throw new BadRequest('Invalid branch.');
    const worker = getConfig().worker;
    if (!worker) {
      throw new RequestError(
        503,
        'worker_not_configured',
        'Analyses are disabled: WORKER_INTERNAL_SECRET is not set.',
      );
    }
    const db = database();
    let granted;
    try {
      // Starting a clone is always checked against GitLab, never from the cache.
      granted = await access(client, session, projectId, branch, true);
    } catch (err) {
      if (err instanceof AccessDenied) throw deniedError(err);
      throw err;
    }
    const ref = { instance: session.instance, projectId, branch };
    const before = analysisStatus(db, ref, granted.headSha);
    // Queued or running jobs are joined by the worker, per requester (their token may fail).
    if (!force && before.state === 'ready') return before;
    // Clone URL built by the worker from the allowed instance and this path (never http_url_to_repo).
    const project = toProject(await client.get(`/projects/${String(projectId)}`));
    if (project.id !== projectId)
      throw new RequestError(502, 'bad_response', 'GitLab returned an unexpected project.');
    let queued;
    try {
      queued = await enqueueAnalysis(worker, {
        instance: session.instance,
        projectId,
        projectPath: project.pathWithNamespace,
        branch,
        expectedSha: granted.headSha,
        userId: session.user.id,
        username: session.user.username,
        token: session.token,
        ...(force && { force }),
      });
    } catch (err) {
      if (err instanceof WorkerBusy)
        throw new RequestError(
          429,
          err.scope === 'retries'
            ? 'retry_limit'
            : err.scope === 'branch' || err.scope === 'refresh'
              ? 'refresh_limit'
              : 'worker_busy',
          err.message,
          { 'Retry-After': String(err.retryAfter) },
        );
      if (err instanceof WorkerUnavailable)
        throw new RequestError(503, 'worker_unavailable', err.message);
      throw err;
    }
    const refused = queued.failedJobId && failedJobStatus(db, queued.failedJobId, granted.headSha);
    return refused || analysisStatus(db, ref, granted.headSha);
  }),
);
