import type { DashboardData } from './types';
import {
  UNASSIGNED_KEY,
  emptyPeopleDoc,
  identityKey,
  peopleResolver,
  type IdentityRef,
  type ResolvedIdentity,
  type TeamDoc,
} from './people';
import { teamHierarchy, teamMatches, teamRollup } from './team-hierarchy';

/**
 * Shared dashboard analytics (PLAN §2): every project's surviving lines are resampled on time
 * buckets with carry-forward (a bucket holds the lines owned after the project's last commit at
 * or before the bucket's end, 0 before its first commit), then summed across projects; churn is
 * summed per bucket. Computed per request from the stored deltas; nothing is precomputed on disk.
 *
 * Carry-forward then sum equals the running total of every project's deltas bucketed by the day
 * of their commit (a project without commits in a bucket adds no delta, so it keeps its last
 * value), which is what `aggregate` computes in one pass over day-grouped rows.
 */

/**
 * `person`: the viewer's people (aliases applied; an identity in no person is shown as is),
 * `team`: the main team of each person ("Unassigned" otherwise), `identity`: mailmapped
 * identities (same name and email without case across projects).
 */
export type GroupBy =
  'person' | 'team' | 'identity' | 'language' | 'component' | 'project' | 'group';
export const GROUP_BYS: readonly GroupBy[] = [
  'person',
  'team',
  'identity',
  'language',
  'component',
  'project',
  'group',
];
export type BucketChoice = 'auto' | Bucket;
export const BUCKET_CHOICES: readonly BucketChoice[] = ['auto', 'day', 'week', 'month'];

export type Bucket = 'day' | 'week' | 'month';

export const DAY_MS = 86_400_000;

/** Bucket size for a period: daily bars up to ~3 months, weekly up to 2 years, then monthly. */
export function bucketFor(startMs: number, endMs: number): Bucket {
  const days = (endMs - startMs) / DAY_MS;
  if (days <= 92) return 'day';
  if (days <= 730) return 'week';
  return 'month';
}

/** Start (UTC, epoch ms) of the bucket holding `day` (epoch day); weeks start on Monday. */
export function bucketStart(day: number, bucket: Bucket): number {
  if (bucket === 'day') return day * DAY_MS;
  if (bucket === 'week') {
    const weekday = (((day + 3) % 7) + 7) % 7; // 1970-01-01 was a Thursday; Monday = 0
    return (day - weekday) * DAY_MS;
  }
  const d = new Date(day * DAY_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** At most this many buckets (about 11 years of days): a finer choice falls back to a coarser one. */
export const MAX_BUCKETS = 4000;
/** Categorical slots (same palette as the single-project dashboard). */
export const MAX_SLOTS = 8;
/** Summary rows sent at most (the rest is counted). */
export const MAX_SUMMARY_ROWS = 1000;
/**
 * Key of the series folding every entity outside the top N. Entity keys are names, emails, paths
 * or ids, which never hold a NUL (the unknown group's key is '').
 */
export const OTHERS_KEY = '\u0000others';

/** One published analysis, in the compact form the aggregation reads (immutable). */
interface CubeInput {
  analysisId?: number;
  /** Available only on a single project in the browser. */
  commits?: {
    time: number[];
    author: Int32Array;
    index: Int32Array;
    resolved: ResolvedIdentity[];
  };
  projectId: number;
  branch: string;
  /** `path_with_namespace` at analysis time, or `#<id>` when unknown. */
  path: string;
  /** Parent group (namespace) path; '' when unknown. */
  group: string;
  /** Epoch days (UTC) of the first and last first-parent commits; null without commits. */
  firstDay: number | null;
  lastDay: number | null;
  /** Mailmapped identities, indexed by the rows' person index. */
  people: { name: string; email: string }[];
  languages: string[];
  components?: string[];
  /** Non-excluded deltas in commit order, optionally compacted by day on the server. */
  own: { day: Int32Array; person: Int32Array; lang: Int32Array; delta: Float64Array };
  /** Non-excluded churn per (day clamped into the project's timeline, person, language). */
  churn: {
    day: Int32Array;
    person: Int32Array;
    lang: Int32Array;
    added: Float64Array;
    removed: Float64Array;
  };
  /** Surviving lines in excluded (vendored, generated, lock) files at the head. */
  excludedLines: number;
}

export interface AggregateFilters {
  components?: ReadonlySet<string>;
  languages?: ReadonlySet<string>;
  projects?: ReadonlySet<number>;
  groups?: ReadonlySet<string>;
  team?: string;
}

export type Dates = [number, number]; // UTC epoch days

export function comparisonDates(a: unknown, b: unknown): Dates | null {
  const day = (s: unknown) => {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
    const ms = Date.parse(s);
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(s) ? ms / DAY_MS : NaN;
  };
  const first = day(a);
  const last = day(b);
  return first < last ? [first, last] : null;
}

export interface AggregateOptions {
  compare?: Dates | null;
  /** Ownership points per first-parent commit or time bucket. Churn always uses days. */
  axis?: 'commit' | 'time';
  /** Exact millisecond window for a drag on the commit axis only. */
  commitWindow?: [number, number];
  groupBy: GroupBy;
  bucket: BucketChoice;
  top: number;
  /** Inclusive UTC epoch days; null = the whole timeline. */
  period: [number, number] | null;
  filters: AggregateFilters;
  /** The viewer's people & teams (read time only); none: every identity is its own person. */
  people?: (id: IdentityRef) => ResolvedIdentity;
  teams?: readonly TeamDoc[];
  teamLevel?: string;
}

export interface AggregateSeries {
  /** Entity key, or OTHERS_KEY. */
  key: string;
  name: string;
  detail: string | null;
  /** Colour slot 0..7 (rank among all entities at the head), null for Others. */
  slot: number | null;
  /** Surviving lines at each ownership point (commit or bucket end). */
  values: number[];
  /** Lines added and removed in each bucket. */
  added: number[];
  removed: number[];
}

export interface AggregateRow {
  commits?: number;
  key: string;
  name: string;
  detail: string | null;
  /** Key of the series this entity is drawn in (its own, or OTHERS_KEY). */
  series: string;
  /** Surviving lines at the end of the period. */
  lines: number;
  share: number;
  added: number;
  removed: number;
}

export interface Facet<T> {
  value: T;
  name: string;
  /** Surviving lines at the head with the other facets' filters applied. */
  lines: number;
}

interface Counts {
  a: number;
  b: number;
  added: number;
  removed: number;
  commits?: number;
}

export interface ComparisonRow extends EntityInfo, Counts {
  shareA: number;
  shareB: number;
  delta: number;
  relative: number | null;
}

export interface Comparison {
  dates: Dates;
  rows: ComparisonRow[];
  total: ComparisonRow;
  others: ComparisonRow | null;
  moreRows: number;
}

export interface AggregateData {
  concentration?: Concentration[];
  comparison?: Comparison;
  commitCount?: number;
  groupBy: GroupBy;
  teamLevel: string;
  teamFilter: string;
  teams: readonly TeamDoc[];
  bucket: Bucket;
  /** The requested bucket was too fine for the timeline and a coarser one is used. */
  bucketAdjusted: boolean;
  /** Bucket starts (epoch ms, UTC). */
  buckets: number[];
  /** First and last day of the timeline (epoch ms of their start); null when nothing to draw. */
  timeline: [number, number] | null;
  /** Period of the summary (epoch ms of its first and last days). */
  period: [number, number] | null;
  series: AggregateSeries[];
  rows: AggregateRow[];
  /** Entities left out of `rows` (beyond MAX_SUMMARY_ROWS). */
  moreRows: number;
  /** Lines at the end of the period of the entities left out of `rows`, per series key. */
  moreRowLines: Record<string, number>;
  facets: {
    components?: Facet<string>[];
    languages: Facet<string>[];
    projects: Facet<number>[];
    groups: Facet<string>[];
  };
  /** Surviving lines at the head (filters applied), and in excluded files (projects filter). */
  totalLines: number;
  excludedLines: number;
}

/** Parent namespace of a project path (`a/b/c` → `a/b`). */
export function parentGroup(path: string | null): string {
  if (!path) return '';
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/** `arr[i] += v` for typed arrays under noUncheckedIndexedAccess. */
function inc(arr: Float64Array, i: number, v: number): void {
  arr[i] = (arr[i] ?? 0) + v;
}

/** A class indexes a language and, when enabled, a component at the same position. */
export function fileClasses() {
  const languages: string[] = [];
  const components: string[] = [];
  const indexes = new Map<string, number>();
  function lang(language: string, component: string | null) {
    const key = component === null ? language : `${language}\0${component}`;
    let i = indexes.get(key);
    if (i === undefined) {
      i = languages.length;
      languages.push(language);
      if (component !== null) components.push(component);
      indexes.set(key, i);
    }
    return i;
  }
  return { languages, components, lang };
}

export interface ProjectCube extends Omit<CubeInput, 'own' | 'churn'> {
  /** Only observed identity/class pairs, encoded as person × width + class. */
  pairs: Float64Array;
  head: Float64Array;
  own: { day: Int32Array; pair: Int32Array; delta: Float64Array };
  churn: { day: Int32Array; pair: Int32Array; added: Float64Array; removed: Float64Array };
}

/** Avoid allocating identities × languages × components for sparse histories. */
export function buildCube(input: CubeInput): ProjectCube {
  const { own, churn, firstDay, lastDay, ...meta } = input;
  const days =
    firstDay === null || lastDay === null
      ? churn.day
      : churn.day.map((day) => Math.min(lastDay, Math.max(firstDay, day)));
  const width = input.languages.length;
  const indexes = new Map<number, number>();
  const key = (rows: CubeInput['own'] | CubeInput['churn'], i: number) =>
    (rows.person[i] ?? 0) * width + (rows.lang[i] ?? 0);
  for (const rows of [own, churn])
    for (let i = 0; i < rows.day.length; i++) indexes.set(key(rows, i), 0);
  const pairs = Float64Array.from(indexes.keys()).sort();
  pairs.forEach((value, i) => indexes.set(value, i));
  const head = new Float64Array(pairs.length);
  const pair = own.day.map((_, i) => {
    const at = indexes.get(key(own, i))!;
    inc(head, at, own.delta[i] ?? 0);
    return at;
  });
  return {
    ...meta,
    firstDay,
    lastDay,
    pairs,
    head,
    own: { day: own.day, pair, delta: own.delta },
    churn: {
      day: days,
      pair: churn.day.map((_, i) => indexes.get(key(churn, i))!),
      added: churn.added,
      removed: churn.removed,
    },
  };
}

/** Decode the compact API rows once per load. Keep commit indexes even for equal timestamps. */
export function dashboardCube(data: DashboardData): ProjectCube {
  const { analysis, identities, groups, commits, deltas, churn, languages, excludedLines } = data;
  const positions = new Map(identities.map((p, i) => [p.id, i]));
  const person = (id: number | undefined) => positions.get(id ?? -1) ?? -1;
  const day = (i: number) => Math.floor((commits.time[i] ?? 0) / 86400);
  const resolved = identities.map((_, i) => {
    const p = groups.people[groups.person[i] ?? -1];
    const t = groups.teams[groups.team[i] ?? -1];
    if (!p || !t) throw new Error('Missing identity grouping');
    return {
      personKey: p.key,
      personName: p.name,
      personDetail: p.detail,
      teamKey: t.key,
      teamName: t.name,
    };
  });
  return buildCube({
    projectId: analysis.projectId,
    branch: analysis.branch,
    path: '#' + String(analysis.projectId),
    group: '',
    firstDay: commits.time.length ? day(0) : null,
    lastDay: commits.time.length ? day(commits.time.length - 1) : null,
    people: identities,
    languages,
    components: data.components,
    excludedLines,
    commits: {
      time: commits.time,
      author: Int32Array.from(commits.author, person),
      index: Int32Array.from(deltas, (r) => r[0] ?? 0),
      resolved,
    },
    own: {
      day: Int32Array.from(deltas, (r) => day(r[0] ?? 0)),
      person: Int32Array.from(deltas, (r) => person(r[1])),
      lang: Int32Array.from(deltas, (r) => r[2] ?? 0),
      delta: Float64Array.from(deltas, (r) => r[3] ?? 0),
    },
    churn: {
      day: Int32Array.from(churn, (r) => r[0] ?? 0),
      person: Int32Array.from(churn, (r) => person(r[1])),
      lang: Int32Array.from(churn, (r) => r[2] ?? 0),
      added: Float64Array.from(churn, (r) => r[3] ?? 0),
      removed: Float64Array.from(churn, (r) => r[4] ?? 0),
    },
  });
}

/** Bucket index of each day on a timeline starting at `firstDay`. */
function bucketIndexer(firstDay: number, bucket: Bucket): (day: number) => number {
  if (bucket === 'day') return (d) => d - firstDay;
  if (bucket === 'week') {
    const w0 = bucketStart(firstDay, 'week') / DAY_MS;
    return (d) => Math.floor((bucketStart(d, 'week') / DAY_MS - w0) / 7);
  }
  const m = (d: number) => {
    const date = new Date(d * DAY_MS);
    return date.getUTCFullYear() * 12 + date.getUTCMonth();
  };
  const m0 = m(firstDay);
  return (d) => m(d) - m0;
}

function bucketStarts(firstDay: number, lastDay: number, bucket: Bucket): number[] {
  const starts: number[] = [];
  let t = bucketStart(firstDay, bucket);
  const end = lastDay * DAY_MS;
  while (t <= end) {
    starts.push(t);
    if (bucket === 'day') t += DAY_MS;
    else if (bucket === 'week') t += 7 * DAY_MS;
    else {
      const d = new Date(t);
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    }
  }
  return starts;
}

function bucketCount(firstDay: number, lastDay: number, bucket: Bucket): number {
  return bucketIndexer(firstDay, bucket)(lastDay) + 1;
}

const COARSER: Record<Bucket, Bucket | null> = { day: 'week', week: 'month', month: null };

interface EntityInfo {
  key: string;
  name: string;
  detail: string | null;
}

/** Entity of each (person, language) of a cube under the chosen grouping. */
function entityKeys(
  cube: ProjectCube,
  groupBy: GroupBy,
  resolved: ResolvedIdentity[],
  rollup: ReturnType<typeof teamRollup>,
): { ofRow: (person: number, lang: number) => string; info: (key: string) => EntityInfo } {
  switch (groupBy) {
    case 'person':
    case 'team': {
      const entities = resolved.map((r) =>
        groupBy === 'person'
          ? { key: r.personKey, name: r.personName, detail: r.personDetail }
          : { ...(rollup.get(r.teamKey) ?? { key: r.teamKey, name: r.teamName }), detail: null },
      );
      // Match groupIdentities: keep the first spelling of a loose person's email.
      const byKey = new Map<string, EntityInfo>();
      for (const entity of entities) if (!byKey.has(entity.key)) byKey.set(entity.key, entity);
      return {
        ofRow: (person) => entities[person]?.key ?? '',
        info: (key) => byKey.get(key) ?? { key, name: key, detail: null },
      };
    }
    case 'identity': {
      // The mailmapped identity: same name and email (emails compared without case, like git).
      const keys = cube.people.map(identityKey);
      const byKey = new Map(cube.people.map((p, i) => [keys[i] ?? '', p]));
      return {
        ofRow: (person) => keys[person] ?? '',
        info: (key) => {
          const p = byKey.get(key);
          return { key, name: p?.name ?? key, detail: p?.email ?? null };
        },
      };
    }
    case 'component':
      return {
        ofRow: (_p, l) => cube.components?.[l] ?? '',
        info: (key) => ({ key, name: key, detail: null }),
      };
    case 'language':
      return {
        ofRow: (_p, lang) => cube.languages[lang] ?? '',
        info: (key) => ({ key, name: key, detail: null }),
      };
    case 'project': {
      const key = String(cube.projectId);
      return {
        ofRow: () => key,
        info: () => ({ key, name: cube.path, detail: cube.branch }),
      };
    }
    case 'group': {
      const key = cube.group;
      return {
        ofRow: () => key,
        info: () => ({ key, name: key === '' ? '(unknown group)' : key, detail: null }),
      };
    }
  }
}

/** The aggregated dashboard of `cubes` (each one a project the viewer was granted). */
export function aggregate(cubes: readonly ProjectCube[], opts: AggregateOptions): AggregateData {
  const {
    components: componentFilter,
    languages: langFilter,
    projects: projectFilter,
    groups: groupFilter,
    team,
  } = opts.filters;
  const teams = opts.teams ?? [];
  const hierarchy = teamHierarchy(teams);
  const teamLevel =
    opts.groupBy === 'team' && hierarchy.get(opts.teamLevel ?? '')?.hasChildren
      ? (opts.teamLevel ?? '')
      : '';
  const rollup = teamRollup(hierarchy, teamLevel);
  const people = opts.people ?? peopleResolver(emptyPeopleDoc());
  const resolved = new Map<ProjectCube, ResolvedIdentity[]>();
  const resolve = (c: ProjectCube) => {
    const known = resolved.get(c);
    if (known) return known;
    const identities = c.commits?.resolved ?? c.people.map(people);
    resolved.set(c, identities);
    return identities;
  };
  const teamPass = new Map<ProjectCube, boolean[]>();
  if (team)
    for (const c of cubes)
      teamPass.set(
        c,
        resolve(c).map((id) => teamMatches(hierarchy, id.teamKey, team)),
      );
  const projectPass = (c: ProjectCube) => !projectFilter || projectFilter.has(c.projectId);
  const groupPass = (c: ProjectCube) => !groupFilter || groupFilter.has(c.group);
  const langPassOf = (c: ProjectCube) => c.languages.map((l) => !langFilter || langFilter.has(l));

  // Facets: lines at the head per value, with the other facets' filters applied (cross filters).
  const componentFacet = new Map<string, number>();
  const componentPass = (name?: string) => !name || !componentFilter || componentFilter.has(name);
  const langFacet = new Map<string, number>();
  const projectFacet = new Map<number, { name: string; lines: number }>();
  const groupFacet = new Map<string, number>();
  let excludedLines = 0;
  for (const c of cubes) {
    const pPass = projectPass(c);
    const gPass = groupPass(c);
    if (pPass && gPass) excludedLines += c.excludedLines;
    const langPass = langPassOf(c);
    const width = c.languages.length;
    const perLang = new Float64Array(width);
    const pass = teamPass.get(c);
    for (let i = 0; i < c.head.length; i++) {
      const pair = c.pairs[i]!;
      if (!pass || pass[Math.floor(pair / width)]) inc(perLang, pair % width, c.head[i] ?? 0);
    }
    let langLines = 0;
    c.languages.forEach((l, i) => {
      const lines = perLang[i] ?? 0;
      const name = c.components?.[i];
      if (name)
        componentFacet.set(
          name,
          (componentFacet.get(name) ?? 0) + (pPass && gPass && langPass[i] ? lines : 0),
        );
      const matches = componentPass(name);
      if (matches && langPass[i]) langLines += lines;
      langFacet.set(l, (langFacet.get(l) ?? 0) + (pPass && gPass && matches ? lines : 0));
    });
    const p = projectFacet.get(c.projectId) ?? { name: c.path, lines: 0 };
    if (gPass) p.lines += langLines;
    projectFacet.set(c.projectId, p);
    groupFacet.set(c.group, (groupFacet.get(c.group) ?? 0) + (pPass ? langLines : 0));
  }
  const byLines = <T>(a: Facet<T>, b: Facet<T>) =>
    b.lines - a.lines || a.name.localeCompare(b.name, 'en');
  const facets = {
    ...(componentFacet.size
      ? {
          components: [...componentFacet]
            .map(([value, lines]) => ({ value, name: value, lines }))
            .sort(byLines),
        }
      : {}),
    languages: [...langFacet]
      .map(([value, lines]) => ({ value, name: value, lines }))
      .sort(byLines),
    projects: [...projectFacet]
      .map(([value, p]) => ({ value, name: p.name, lines: p.lines }))
      .sort(byLines),
    groups: [...groupFacet]
      .map(([value, lines]) => ({ value, name: value === '' ? '(unknown group)' : value, lines }))
      .sort(byLines),
  };

  const selected = cubes.filter((c) => projectPass(c) && groupPass(c));
  let firstDay = Infinity;
  let lastDay = -Infinity;
  for (const c of selected) {
    if (c.firstDay !== null) firstDay = Math.min(firstDay, c.firstDay);
    if (c.lastDay !== null) lastDay = Math.max(lastDay, c.lastDay);
  }
  const empty = !Number.isFinite(firstDay);
  const pStart = empty ? 0 : Math.max(firstDay, Math.min(opts.period?.[0] ?? firstDay, lastDay));
  const pEnd = empty ? 0 : Math.min(lastDay, Math.max(opts.period?.[1] ?? lastDay, pStart));

  const clamp = (d: number) => Math.min(lastDay, Math.max(firstDay, d));
  const dates: Dates | null =
    opts.compare && opts.compare[0] < opts.compare[1] && !empty
      ? [clamp(opts.compare[0]), clamp(opts.compare[1])]
      : null;
  const comparing = dates && dates[0] < dates[1];
  const comparisonCommits = new Map<string, number>();
  const commits = selected.length === 1 ? selected[0]?.commits : undefined;
  // No network payload for a local zoom. Keep daily detail for long histories,
  // but still bound allocations for extreme committer dates.
  const bucketLimit = commits ? 40_000 : MAX_BUCKETS;
  let bucket: Bucket =
    opts.bucket === 'auto' ? bucketFor(pStart * DAY_MS, (pEnd + 1) * DAY_MS) : opts.bucket;
  let bucketAdjusted = false;
  if (!empty) {
    for (;;) {
      const coarser = COARSER[bucket];
      if (coarser === null || bucketCount(firstDay, lastDay, bucket) <= bucketLimit) break;
      bucket = coarser;
      bucketAdjusted = opts.bucket !== 'auto';
    }
  }
  const buckets = empty ? [] : bucketStarts(firstDay, lastDay, bucket);
  const nb = buckets.length;
  const perCommit = opts.axis === 'commit';
  if (perCommit && !commits) throw new Error('Commit axis requires a single commit history');
  const points = perCommit && commits ? commits.time.length : nb;
  const commitWindow = perCommit ? opts.commitWindow : undefined;
  const [from, to] = commitWindow ?? [pStart * DAY_MS, (pEnd + 1) * DAY_MS - 1];
  // Bucket of every day of the timeline (rows hold days).
  const bucketOfDay = new Int32Array(empty ? 0 : lastDay - firstDay + 1);
  if (!empty) {
    const indexOf = bucketIndexer(firstDay, bucket);
    for (let d = 0; d < bucketOfDay.length; d++) bucketOfDay[d] = indexOf(firstDay + d);
  }

  // Entities get dense indexes; each cube maps (person, language) to one, or -1 (filtered out).
  const entityIndex = new Map<string, number>();
  const entities: EntityInfo[] = [];
  // The storage format has no commit-to-language relation. A language filter
  // therefore suppresses commit counts instead of guessing them from ownership.
  const countCommits = !!commits && !langFilter && !(componentFacet.size && componentFilter);
  const fileGrouping = opts.groupBy === 'language' || opts.groupBy === 'component';
  const commitCounts = new Map<string, number>();
  let commitCount = 0;
  const commitOnly = new Map<string, EntityInfo>();
  const entityOf = selected.map((c) => {
    const identities = opts.groupBy === 'person' || opts.groupBy === 'team' ? resolve(c) : [];
    const keys = entityKeys(c, opts.groupBy, identities, rollup);
    const pass = teamPass.get(c);
    const langPass = langPassOf(c);
    const width = c.languages.length;
    const map = new Int32Array(c.pairs.length).fill(-1);
    c.pairs.forEach((pair, i) => {
      const person = Math.floor(pair / width);
      const l = pair % width;
      if ((pass && !pass[person]) || !langPass[l] || !componentPass(c.components?.[l])) return;
      const key = keys.ofRow(person, l);
      let e = entityIndex.get(key);
      if (e === undefined) {
        e = entities.length;
        entityIndex.set(key, e);
        entities.push(keys.info(key));
      }
      map[i] = e;
    });
    if (countCommits && commits) {
      for (let i = 0; i < commits.time.length; i++) {
        const ms = (commits.time[i] ?? 0) * 1000;
        const author = commits.author[i] ?? -1;
        if (pass && !pass[author]) continue;
        const day = Math.floor(ms / DAY_MS);
        if (comparing && day > dates[0] && day <= dates[1] && !fileGrouping) {
          const key = keys.ofRow(author, 0);
          comparisonCommits.set(key, (comparisonCommits.get(key) ?? 0) + 1);
          if (!entityIndex.has(key)) commitOnly.set(key, keys.info(key));
        }
        if (ms < from || ms > to) continue;
        commitCount++;
        if (fileGrouping) continue;
        const key = keys.ofRow(author, 0);
        commitCounts.set(key, (commitCounts.get(key) ?? 0) + 1);
        // Empty commits count in the table without displacing an active series.
        if (!entityIndex.has(key)) commitOnly.set(key, keys.info(key));
      }
    }
    return map;
  });
  const activeCount = entities.length;
  for (const entity of commitOnly.values()) entities.push(entity);
  const ne = entities.length;

  const distributions = new Map<string, Distribution>();
  // Lines per entity at the head and at the end of the period.
  const headLines = new Float64Array(ne);
  const endLines = new Float64Array(ne);
  selected.forEach((c, ci) => {
    const map = entityOf[ci];
    if (!map) return;
    for (let i = 0; i < c.head.length; i++) {
      const e = map[i] ?? -1;
      if (e >= 0) inc(headLines, e, c.head[i] ?? 0);
    }
    const owners = c.components ? resolve(c) : undefined;
    function addEnd(i: number, lines: number) {
      const e = map?.[i] ?? -1;
      if (e < 0) return;
      inc(endLines, e, lines);
      if (!owners || !c.components) return;
      const pair = c.pairs[i]!;
      const owner = owners[Math.floor(pair / c.languages.length)]!;
      const component = c.components[pair % c.languages.length]!;
      let dist = distributions.get(component);
      if (!dist) {
        dist = new Distribution(component);
        distributions.set(component, dist);
      }
      dist.add(owner, rollup.get(owner.teamKey)?.key ?? owner.teamKey, lines);
    }
    if (!commitWindow && c.lastDay !== null && c.lastDay <= pEnd) {
      for (let i = 0; i < c.head.length; i++) {
        addEnd(i, c.head[i] ?? 0);
      }
      return;
    }
    // Rows are sorted by day.
    for (let i = 0; i < c.own.day.length && (c.own.day[i] ?? 0) <= pEnd; i++) {
      if (commitWindow && commits && (commits.time[commits.index[i] ?? 0] ?? 0) * 1000 > to) break;
      addEnd(c.own.pair[i]!, c.own.delta[i] ?? 0);
    }
  });

  // Ranking at the head (colours follow the entity, not the period), ties by name.
  const ranked = Array.from({ length: activeCount }, (_, e) => e).sort(
    (a, b) =>
      (headLines[b] ?? 0) - (headLines[a] ?? 0) ||
      (entities[a]?.name ?? '').localeCompare(entities[b]?.name ?? '', 'en'),
  );
  const top = Math.max(1, Math.min(opts.top, MAX_SLOTS));
  const shown = ranked.slice(0, top);
  const others = shown.length;
  // Series of each entity: its own among the top N, else Others.
  const seriesOf = new Int32Array(ne).fill(others);
  shown.forEach((e, i) => (seriesOf[e] = i));
  const ns = others + 1;
  const deltaM = new Float64Array(ns * points);
  const addedM = new Float64Array(ns * nb);
  const removedM = new Float64Array(ns * nb);
  // Snapshot by entity before folding into chart series, independently of zoom and bucket.
  const compared = comparing
    ? entities.map(({ key }): Counts => ({
        a: 0,
        b: 0,
        added: 0,
        removed: 0,
        ...(countCommits && !fileGrouping ? { commits: comparisonCommits.get(key) ?? 0 } : {}),
      }))
    : [];
  const periodAdded = new Float64Array(ne);
  const periodRemoved = new Float64Array(ne);
  // The legend controls both charts and stays fixed when zooming past a churn-only series.
  const othersUsed = activeCount > shown.length;

  // Bucketed deltas and churn of the shown series (Others folds the rest).
  selected.forEach((c, ci) => {
    const map = entityOf[ci];
    if (!map) return;
    const own = c.own;
    for (let i = 0; i < own.day.length; i++) {
      const e = map[own.pair[i]!] ?? -1;
      if (e < 0) continue;
      const s = seriesOf[e] ?? others;
      const row = compared[e];
      if (row && dates) {
        const day = own.day[i] ?? 0;
        if (day <= dates[0]) row.a += own.delta[i] ?? 0;
        if (day <= dates[1]) row.b += own.delta[i] ?? 0;
      }
      const point =
        perCommit && commits ? commits.index[i] : bucketOfDay[(own.day[i] ?? 0) - firstDay];
      inc(deltaM, s * points + (point ?? 0), own.delta[i] ?? 0);
    }
    const churn = c.churn;
    for (let i = 0; i < churn.day.length; i++) {
      const e = map[churn.pair[i]!] ?? -1;
      if (e < 0) continue;
      const day = churn.day[i] ?? 0;
      const added = churn.added[i] ?? 0;
      const removed = churn.removed[i] ?? 0;
      const row = compared[e];
      if (row && dates && day > dates[0] && day <= dates[1]) {
        row.added += added;
        row.removed += removed;
      }
      // Only the period's days: a bucket straddling an edge shows what the table counts.
      if (day < pStart || day > pEnd) continue;
      const s = seriesOf[e] ?? others;
      const at = s * nb + (bucketOfDay[day - firstDay] ?? 0);
      inc(addedM, at, added);
      inc(removedM, at, removed);
      inc(periodAdded, e, added);
      inc(periodRemoved, e, removed);
    }
  });
  const info = (e: number): EntityInfo => entities[e] ?? { key: '', name: '', detail: null };
  const series: AggregateSeries[] = [];
  for (let s = 0; s < ns; s++) {
    if (s === others && !othersUsed) break;
    const e = shown[s];
    const values = new Array<number>(points);
    let total = 0;
    for (let b = 0; b < points; b++) values[b] = total += deltaM[s * points + b] ?? 0;
    series.push({
      ...(e === undefined
        ? { key: OTHERS_KEY, name: 'Others', detail: null, slot: null }
        : { ...info(e), slot: s }),
      values,
      added: Array.from(addedM.subarray(s * nb, (s + 1) * nb)),
      removed: Array.from(removedM.subarray(s * nb, (s + 1) * nb)),
    });
  }

  const periodTotal = endLines.reduce((a, b) => a + b, 0);
  const allRows = entities
    .map((entity, e): AggregateRow => {
      const lines = endLines[e] ?? 0;
      return {
        ...entity,
        ...(countCommits && !fileGrouping ? { commits: commitCounts.get(entity.key) ?? 0 } : {}),
        series: seriesOf[e] === others ? OTHERS_KEY : info(e).key,
        lines,
        share: periodTotal > 0 ? lines / periodTotal : 0,
        added: periodAdded[e] ?? 0,
        removed: periodRemoved[e] ?? 0,
      };
    })
    .filter((r) => r.lines !== 0 || r.added !== 0 || r.removed !== 0 || !!r.commits)
    .sort((a, b) => b.lines - a.lines || b.added - a.added || a.name.localeCompare(b.name, 'en'));
  const limit = commits ? allRows.length : MAX_SUMMARY_ROWS;
  const moreRowLines: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const r of allRows.slice(limit))
    moreRowLines[r.series] = (moreRowLines[r.series] ?? 0) + r.lines;

  return {
    ...(comparing
      ? {
          comparison: comparisonRows(
            dates,
            compared,
            info,
            seriesOf,
            othersUsed ? others : -1,
            commits ? ne : MAX_SUMMARY_ROWS,
          ),
        }
      : {}),
    ...(componentFacet.size
      ? {
          concentration: [...distributions.values()]
            .map((d) => d.result())
            .sort((a, b) => b.lines - a.lines || a.component.localeCompare(b.component, 'en')),
        }
      : {}),
    ...(countCommits ? { commitCount } : {}),
    groupBy: opts.groupBy,
    teamLevel,
    teamFilter: team ?? '',
    teams,
    bucket,
    bucketAdjusted,
    buckets,
    timeline: empty ? null : [firstDay * DAY_MS, lastDay * DAY_MS],
    period: empty ? null : [pStart * DAY_MS, pEnd * DAY_MS],
    series,
    rows: allRows.slice(0, limit),
    moreRows: Math.max(0, allRows.length - limit),
    moreRowLines,
    facets,
    totalLines: headLines.reduce((a, b) => a + b, 0),
    excludedLines,
  };
}

/** The legend hides whole series. Shares still refer to the unhidden period total. */
export function visibleSummary(data: AggregateData, hidden: ReadonlySet<string>) {
  const shown = data.series.filter((s) => !hidden.has(s.key));
  const bars: { time: number; added: number; removed: number }[] = [];
  data.buckets.forEach((time, i) => {
    let added = 0;
    let removed = 0;
    for (const s of shown) {
      added += s.added[i] ?? 0;
      removed += s.removed[i] ?? 0;
    }
    if (added || removed) bars.push({ time, added, removed });
  });
  const rows = data.rows.filter((r) => !hidden.has(r.series));
  const periodTotal =
    rows.reduce((a, r) => a + r.lines, 0) +
    Object.entries(data.moreRowLines).reduce((a, [k, v]) => (hidden.has(k) ? a : a + v), 0);
  return { bars, rows, periodTotal };
}

export function wholeDays(start: number, end: number): [number, number] {
  return [Math.floor(start / DAY_MS) * DAY_MS, (Math.floor(end / DAY_MS) + 1) * DAY_MS - 1];
}

/** Mirror the time axis exactly, including the first partial bucket. ECharts
 * rounds time coordinates to milliseconds, including fractional slider positions. */
export function timeWindow(
  xs: readonly number[],
  firstDayMs: number,
  start: number,
  end: number,
): [number, number] {
  const span = (xs.at(-1) ?? firstDayMs) - firstDayMs;
  const at = (pct: number) => firstDayMs + Math.round((span * pct) / 100);
  // Moving a whole-day selection by a fraction of a day must not widen it.
  // Snap the bar as a unit. Resizing a handle still includes both days touched.
  const width = Math.round((span * (end - start)) / 100) + 1;
  if (width % DAY_MS === 0) {
    const from = Math.round(at(start) / DAY_MS) * DAY_MS;
    return [from, from + width - 1];
  }
  return wholeDays(at(start), at(end));
}

/** Shares and rates use the complete filtered population, including rows beyond the wire limit. */
function comparisonRows(
  dates: Dates,
  counts: Counts[],
  info: (i: number) => EntityInfo,
  seriesOf: Int32Array,
  others: number,
  limit: number,
): Comparison {
  const sum = (rows: Counts[]): Counts =>
    rows.reduce<Counts>(
      (acc, row) => {
        acc.a += row.a;
        acc.b += row.b;
        acc.added += row.added;
        acc.removed += row.removed;
        if (row.commits !== undefined) acc.commits = (acc.commits ?? 0) + row.commits;
        return acc;
      },
      { a: 0, b: 0, added: 0, removed: 0 },
    );
  const total = sum(counts);
  const result = (entity: EntityInfo, row: Counts): ComparisonRow => ({
    ...entity,
    ...row,
    delta: row.b - row.a,
    relative: row.a ? (row.b - row.a) / row.a : null,
    shareA: total.a ? row.a / total.a : 0,
    shareB: total.b ? row.b / total.b : 0,
  });
  const folded: Counts[] = [];
  const rows = counts
    .flatMap((row, i) => {
      if (!row.a && !row.b && !row.added && !row.removed && !row.commits) return [];
      if (seriesOf[i] === others) folded.push(row);
      return [result(info(i), row)];
    })
    .sort((a, b) => b.b - a.b || b.a - a.a || a.name.localeCompare(b.name, 'en'));
  return {
    dates,
    rows: rows.slice(0, limit),
    moreRows: Math.max(0, rows.length - limit),
    total: result({ key: '', name: 'Total', detail: null }, total),
    others: folded.length
      ? result({ key: OTHERS_KEY, name: 'Of which Others', detail: null }, sum(folded))
      : null,
  };
}

export function concentration(counts: Iterable<number>) {
  const values = [...counts].filter((n) => n > 0).sort((a, b) => b - a);
  const total = values.reduce((sum, n) => sum + n, 0);
  if (!total) return null;
  let covered = 0;
  let half = 0;
  while (covered * 2 < total) covered += values[half++]!;
  return {
    top: values[0]! / total,
    half,
    hhi: values.reduce((sum, n) => sum + (n / total) ** 2, 0),
  };
}

export type Concentration = ReturnType<Distribution['result']>;
class Distribution {
  private people = new Map<string, number>();
  private teams = new Map<string, number>();
  private lines = 0;
  private ungrouped = 0;
  private unassigned = 0;
  constructor(private component: string) {}
  add(owner: ResolvedIdentity, team: string, n: number) {
    this.lines += n;
    if (owner.personKey.startsWith('i\n')) this.ungrouped += n;
    this.people.set(owner.personKey, (this.people.get(owner.personKey) ?? 0) + n);
    if (team === UNASSIGNED_KEY) this.unassigned += n;
    else this.teams.set(team, (this.teams.get(team) ?? 0) + n);
  }
  result() {
    return {
      component: this.component,
      lines: this.lines,
      ungrouped: this.ungrouped,
      unassigned: this.unassigned,
      people: concentration(this.people.values()),
      teams: concentration(this.teams.values()),
    };
  }
}
