import { BadRequest, positiveInt, withGitLab } from '@/lib/api';
import {
  aggregate,
  BUCKET_CHOICES,
  type BucketChoice,
  cachedCube,
  GROUP_BYS,
  type GroupBy,
  MAX_SLOTS,
  type ProjectCube,
} from '@/lib/aggregate';
import {
  AccessDenied,
  checkInstanceParam,
  database,
  deniedError,
  statusFor,
} from '@/lib/analysis-api';
import { currentAnalysis } from '@/lib/analyses';
import { mapLimit, MAX_SELECTION } from '@/lib/gitlab/api';
import { INSTANCE_PARAM, parseSelection, SELECTION_PARAM } from '@/lib/selection';
import type { AggregateProject, AggregateView, BranchAccessStatus } from '@/lib/types';

export const dynamic = 'force-dynamic';

/** Access checks run this many at a time... */
const ACCESS_CONCURRENCY = 6;
/** ...and all of them within this deadline (the route's GitLab calls stop at 20 s). */
export const ACCESS_DEADLINE_MS = 15_000;
const MAX_FILTER_VALUES = MAX_SELECTION;

const DAY_MS = 86_400_000;

function dayParam(value: string | null, name: string): number | null {
  if (value === null || value === '') return null;
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (!Number.isFinite(ms)) throw new BadRequest(`${name} must be a date (YYYY-MM-DD).`);
  return Math.floor(ms / DAY_MS);
}

function setParam(url: URL, name: string): Set<string> | undefined {
  const values = url.searchParams.getAll(name);
  if (values.length === 0) return undefined;
  if (values.length > MAX_FILTER_VALUES || values.some((v) => v.length > 255))
    throw new BadRequest(`Too many or too long ${name} filters.`);
  return new Set(values);
}

const TIMED_OUT: BranchAccessStatus = {
  state: 'denied',
  reason: 'unavailable',
  message: 'Access could not be checked in time. Reload to try again.',
};

/**
 * `GET ?i=<instance>&p=<id>:<branch>&p=...&by=person|language|project|group&top=1..8
 * &bucket=auto|day|week|month&from=YYYY-MM-DD&to=YYYY-MM-DD&lang=..&project=<id>&group=<path>`:
 * the aggregated dashboard of the selection. Every project passes the access check with the
 * viewer's token first (bounded concurrency, one deadline for all); a refused project is left out
 * of the data and reported in `projects`, never counted silently.
 */
export function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const q = url.searchParams;
  const entries = parseSelection(q.getAll(SELECTION_PARAM), MAX_SELECTION);
  const by = (q.get('by') ?? 'person') as GroupBy;
  const bucket = (q.get('bucket') ?? 'auto') as BucketChoice;
  return withGitLab(request, async (client, session): Promise<AggregateView> => {
    if (!GROUP_BYS.includes(by)) throw new BadRequest('Invalid grouping.');
    if (!BUCKET_CHOICES.includes(bucket)) throw new BadRequest('Invalid bucket.');
    const top = q.has('top') ? Math.min(positiveInt(q.get('top'), 'top'), MAX_SLOTS) : MAX_SLOTS;
    const from = dayParam(q.get('from'), 'from');
    const to = dayParam(q.get('to'), 'to');
    const projectValues = setParam(url, 'project');
    const filters = {
      languages: setParam(url, 'lang'),
      groups: setParam(url, 'group'),
      projects: projectValues && new Set([...projectValues].map((v) => positiveInt(v, 'project'))),
    };
    checkInstanceParam(q.get(INSTANCE_PARAM), session);
    const named = entries.flatMap((e) =>
      e.branch === null ? [] : [{ id: e.id, branch: e.branch }],
    );
    if (named.length === 0) throw new BadRequest('Select at least one project and branch.');
    const db = database();

    const deadline = Date.now() + ACCESS_DEADLINE_MS;
    const checked = await mapLimit(named, ACCESS_CONCURRENCY, async ({ id, branch }) => {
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

    // One read transaction: a purge cannot remove an analysis between its lookup and its rows.
    return db.transaction(
      (): AggregateView => {
        const cubes: ProjectCube[] = [];
        const projects = checked.map(({ id, branch, status, headSha }): AggregateProject => {
          if (status.state !== 'ready' || headSha === null)
            return { id, branch, path: null, included: false, status };
          const analysis = currentAnalysis(
            db,
            { instance: session.instance, projectId: id, branch },
            headSha,
          );
          if (!analysis)
            return {
              id,
              branch,
              path: null,
              included: false,
              status: { state: 'missing', sha: headSha },
            };
          const cube = cachedCube(db, analysis);
          cubes.push(cube);
          return { id, branch, path: analysis.projectPath, included: true, status };
        });
        const data =
          cubes.length === 0
            ? null
            : aggregate(cubes, {
                groupBy: by,
                bucket,
                top,
                period: from === null && to === null ? null : [from ?? -Infinity, to ?? Infinity],
                filters,
              });
        return { projects, data };
      },
      { behavior: 'deferred' },
    );
  });
}
