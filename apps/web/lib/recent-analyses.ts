import { analyses, type Db } from '@whodidwhat/core/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  AccessDenied,
  cachedProjectLabel,
  type ProjectLabel,
  recentlyDenied,
  rememberDenial,
  rememberProjectLabel,
} from './access';
import { access, ACCESS_DEADLINE_MS, deniedError, viewerOf } from './analysis-api';
import { clientFor } from './api';
import { currentAnalysis } from './analyses';
import { mapLimit, toProject } from './gitlab/api';
import { GitLabError } from './gitlab/client';
import type { SessionData } from './session';
import type { RecentAnalysis } from './types';

const MAX_RECENT_BRANCHES = 200;
const inFlight = new Map<string, Promise<RecentAnalysis[]>>();

/** Concurrent home loads for the same viewer share the checks and one independent deadline. */
export function recentAnalyses(session: SessionData, db: Db): Promise<RecentAnalysis[]> {
  const viewer = viewerOf(session);
  const existing = inFlight.get(viewer);
  if (existing) return existing;
  const pending = loadRecentAnalyses(session, db, viewer).finally(() => inFlight.delete(viewer));
  inFlight.set(viewer, pending);
  return pending;
}

/** Limit the candidates before checking access. No candidate count or truncation flag is returned. */
async function loadRecentAnalyses(
  session: SessionData,
  db: Db,
  viewer: string,
): Promise<RecentAnalysis[]> {
  const deadline = AbortSignal.timeout(ACCESS_DEADLINE_MS);
  const stop = new AbortController();
  const signal = AbortSignal.any([deadline, stop.signal]);
  const client = clientFor(session, signal);
  const candidates = db.all<{ id: number; branch: string }>(sql`
    select project_id as id, branch from analyses
    where instance = ${session.instance} and state = 'ready'
    group by project_id, branch
    order by max(coalesce(published_at, created_at)) desc, project_id, branch
    limit ${MAX_RECENT_BRANCHES}
  `);
  const projects = new Map<number, Promise<ProjectLabel | null>>();
  function projectInfo(id: number): Promise<ProjectLabel | null> {
    const cached = projects.get(id);
    if (cached) return cached;
    const known = cachedProjectLabel(viewer, id);
    if (known) return Promise.resolve(known);
    const pending = client.get(`/projects/${String(id)}`).then(
      (body) => {
        const project = toProject(body);
        if (project.id !== id) {
          throw new GitLabError('bad_response', 'GitLab returned an unexpected project.');
        }
        const label = { name: project.name, path: project.pathWithNamespace };
        rememberProjectLabel(viewer, id, label);
        return label;
      },
      (err: unknown) => {
        if (
          err instanceof GitLabError &&
          (err.code === 'not_found' ||
            err.code === 'forbidden' ||
            (err.code === 'timeout' && deadline.aborted))
        )
          return null;
        throw err;
      },
    );
    projects.set(id, pending);
    return pending;
  }

  const checked = await mapLimit(candidates, 6, async ({ id, branch }) => {
    if (signal.aborted || recentlyDenied(viewer, id, branch)) return null;
    let head: string;
    try {
      head = (await access(client, session, id, branch)).headSha;
    } catch (err) {
      if (!(err instanceof AccessDenied)) throw err;
      if (err.reason === 'unavailable' && deadline.aborted) return null;
      if (err.reason !== 'not_found' && err.reason !== 'forbidden') throw deniedError(err);
      rememberDenial(viewer, id, branch);
      return null;
    }
    if (signal.aborted) return null;
    const project = await projectInfo(id);
    return project && { id, branch, head, project };
  }).catch((err: unknown) => {
    // Cancel the other GitLab calls before releasing the shared request for this viewer.
    stop.abort();
    throw err;
  });

  // Check storage again after the network requests, in case the worker purged an analysis.
  const result = db.transaction(() =>
    checked.flatMap((entry): RecentAnalysis[] => {
      if (!entry) return [];
      const { id, branch, head, project } = entry;
      const ref = { instance: session.instance, projectId: id, branch };
      const current = currentAnalysis(db, ref, head);
      const stored =
        current ??
        db
          .select()
          .from(analyses)
          .where(
            and(
              eq(analyses.instance, session.instance),
              eq(analyses.projectId, id),
              eq(analyses.branch, branch),
              eq(analyses.state, 'ready'),
            ),
          )
          .orderBy(
            desc(sql`coalesce(${analyses.publishedAt}, ${analyses.createdAt})`),
            desc(analyses.id),
          )
          .get();
      if (!stored) return [];
      return [
        {
          id,
          ...project,
          branch,
          analysedAt: stored.publishedAt ?? stored.createdAt,
          shortSha: stored.sha.slice(0, 8),
          current: current !== undefined,
        },
      ];
    }),
  );
  return result.sort((a, b) => b.analysedAt - a.analysedAt);
}
