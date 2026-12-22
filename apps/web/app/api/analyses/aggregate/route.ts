import { BadRequest, positiveInt, withGitLab } from '@/lib/api';
import {
  aggregate,
  BUCKET_CHOICES,
  comparisonDates,
  type BucketChoice,
  GROUP_BYS,
  type GroupBy,
  MAX_SLOTS,
  type ProjectCube,
} from '@/lib/aggregate';
import { cachedCube } from '@/lib/cubes';
import { checkInstanceParam, checkProjects, database } from '@/lib/analysis-api';
import { currentAnalysis, readyStatus } from '@/lib/analyses';
import { PEOPLE_LIMITS, peopleResolver } from '@/lib/people';
import { readPeople } from '@/lib/people-store';
import { MAX_SELECTION } from '@/lib/gitlab/api';
import { INSTANCE_PARAM, parseSelection, SELECTION_PARAM } from '@/lib/selection';
import type { AggregateProject, AggregateView } from '@/lib/types';

export const dynamic = 'force-dynamic';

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

/** JSON quoting preserves even team keys containing an unpaired UTF-16 surrogate. */
function teamParam(q: URLSearchParams, name: string): string {
  const value = q.get(name);
  if (value === null) return '';
  const error = new BadRequest(`Invalid ${name}.`);
  if (value.length > 6 * PEOPLE_LIMITS.teamName + 16) throw error;
  let key: unknown;
  try {
    key = JSON.parse(value);
  } catch {
    throw error;
  }
  if (typeof key !== 'string') throw error;
  return key;
}

/**
 * `GET ?i=<instance>&p=<id>:<branch>&p=...&by=person|team|identity|language|component|project|group&top=1..8
 * &bucket=auto|day|week|month&from=YYYY-MM-DD&to=YYYY-MM-DD&component=..&lang=..&project=<id>&group=<path>&team=<key>&teamLevel=<key>`:
 * the aggregated dashboard of the selection. Every project passes the access check with the
 * viewer's token first (bounded concurrency, one deadline for all); a refused project is left out
 * of the data and reported in `projects`, never counted silently. People and teams are the
 * viewer's own configuration, applied here (the cached cubes stay per identity).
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
    const compare = comparisonDates(q.get('a'), q.get('b'));
    if ((q.has('a') || q.has('b')) && !compare)
      throw new BadRequest('Choose valid dates with A before B.');
    const from = dayParam(q.get('from'), 'from');
    const to = dayParam(q.get('to'), 'to');
    const projectValues = setParam(url, 'project');
    const team = teamParam(q, 'team');
    const teamLevel = teamParam(q, 'teamLevel');
    const filters = {
      team,
      components: setParam(url, 'component'),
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

    const checked = await checkProjects(client, session, db, named);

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
          return {
            id,
            branch,
            path: analysis.projectPath,
            included: true,
            status: readyStatus(db, analysis),
          };
        });
        if (cubes.length === 0) return { projects, data: null };
        const doc = readPeople(db, { instance: session.instance, userId: session.user.id }).doc;
        const data = aggregate(cubes, {
          groupBy: by === 'component' && !cubes.some((c) => c.components) ? 'person' : by,
          compare,
          bucket,
          top,
          period: from === null && to === null ? null : [from ?? -Infinity, to ?? Infinity],
          filters,
          people: peopleResolver(doc),
          teams: doc.teams,
          teamLevel,
        });
        return { projects, data };
      },
      { behavior: 'deferred' },
    );
  });
}
