import { analyses, type Db } from '@whodidwhat/core/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { AccessDenied, checkBranchAccess, recentlyDenied, rememberDenial } from './access';
import { deniedError, viewerOf } from './analysis-api';
import { currentAnalysis } from './analyses';
import { mapLimit, toProject } from './gitlab/api';
import { GitLabError, type GitLabClient } from './gitlab/client';
import type { SessionData } from './session';
import type { RecentAnalysis } from './types';

export const MAX_RECENT_BRANCHES = 500;

/** Limit the candidates before checking access. No candidate count or truncation flag is returned. */
export async function recentAnalyses(
  client: GitLabClient,
  session: SessionData,
  db: Db,
): Promise<RecentAnalysis[]> {
  const candidates = db.all<{ id: number; branch: string }>(sql`
    select project_id as id, branch from analyses
    where instance = ${session.instance} and state = 'ready'
    group by project_id, branch
    order by max(coalesce(published_at, created_at)) desc, project_id, branch
    limit ${MAX_RECENT_BRANCHES}
  `);
  const viewer = viewerOf(session);
  const projects = new Map<number, Promise<{ name: string; path: string } | null>>();
  function projectInfo(id: number) {
    const cached = projects.get(id);
    if (cached) return cached;
    const pending = client.get(`/projects/${String(id)}`).then(
      (body) => {
        const project = toProject(body);
        if (project.id !== id) {
          throw new GitLabError('bad_response', 'GitLab returned an unexpected project.');
        }
        return { name: project.name, path: project.pathWithNamespace };
      },
      (err: unknown) => {
        if (err instanceof GitLabError && (err.code === 'not_found' || err.code === 'forbidden')) {
          return null;
        }
        throw err;
      },
    );
    projects.set(id, pending);
    return pending;
  }

  const checked = await mapLimit(candidates, 6, async ({ id, branch }) => {
    if (recentlyDenied(viewer, id, branch)) return null;
    let head: string;
    try {
      head = (await checkBranchAccess(client, viewer, id, branch)).headSha;
    } catch (err) {
      if (!(err instanceof AccessDenied)) throw err;
      if (err.reason !== 'not_found' && err.reason !== 'forbidden') throw deniedError(err);
      rememberDenial(viewer, id, branch);
      return null;
    }
    const project = await projectInfo(id);
    return project && { id, branch, head, project };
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
