import { BadRequest, withGitLab } from '@/lib/api';
import {
  AccessDenied,
  checkInstanceParam,
  database,
  deniedError,
  statusFor,
} from '@/lib/analysis-api';
import { currentAnalysis, dashboardData } from '@/lib/analyses';
import { groupIdentities } from '@/lib/people';
import { readPeople } from '@/lib/people-store';
import { INSTANCE_PARAM, parseSelection, SELECTION_PARAM } from '@/lib/selection';
import type { AnalysisStatus, DashboardData } from '@/lib/types';

export const dynamic = 'force-dynamic';

/**
 * `GET ?i=<instance>&p=<id>:<branch>`: the dashboard data of the branch's current analysis (the
 * one of the head sha GitLab returns to this viewer), after the access check, with the viewer's
 * people and teams applied to its identities.
 */
export function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const [entry, ...rest] = parseSelection(url.searchParams.getAll(SELECTION_PARAM), 2);
  return withGitLab(
    request,
    async (client, session): Promise<{ status: AnalysisStatus; data: DashboardData | null }> => {
      if (!entry || entry.branch === null || rest.length > 0)
        throw new BadRequest('Select exactly one project and branch.');
      checkInstanceParam(url.searchParams.get(INSTANCE_PARAM), session);
      const db = database();
      let result;
      try {
        result = await statusFor(client, session, db, entry.id, entry.branch);
      } catch (err) {
        if (err instanceof AccessDenied) throw deniedError(err);
        throw err;
      }
      if (result.status.state !== 'ready') return { status: result.status, data: null };
      const { status } = result;
      const ref = { instance: session.instance, projectId: entry.id, branch: entry.branch };
      // One read transaction: a purge cannot remove the analysis between its reads.
      return db.transaction(
        (): { status: AnalysisStatus; data: DashboardData | null } => {
          const analysis = currentAnalysis(db, ref, result.access.headSha);
          if (!analysis)
            return {
              status: { state: 'missing', sha: result.access.headSha },
              data: null,
            };
          const rows = dashboardData(db, analysis.id);
          const people = readPeople(db, { instance: session.instance, userId: session.user.id });
          return {
            status,
            data: {
              analysis: {
                projectId: ref.projectId,
                branch: ref.branch,
                sha: analysis.sha,
                publishedAt: analysis.publishedAt ?? analysis.createdAt,
                durationMs: analysis.durationMs,
                commits: analysis.firstParentCommits,
              },
              ...rows,
              groups: groupIdentities(rows.identities, people.doc),
            },
          };
        },
        { behavior: 'deferred' },
      );
    },
  );
}
