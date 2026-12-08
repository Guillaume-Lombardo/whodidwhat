import type { Db } from '@whodidwhat/core/db';
import { getConfig } from './config';
import { type Bucket, bucketFor, bucketStart } from './dashboard-model';
import {
  emptyPeopleDoc,
  peopleResolver,
  type IdentityRef,
  type ResolvedIdentity,
  type TeamDoc,
} from './people';
import { teamHierarchy, teamMatches, teamRollup } from './team-hierarchy';

/**
 * Multi-project aggregation (PLAN §2): every project's surviving lines are resampled on time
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
export type GroupBy = 'person' | 'team' | 'identity' | 'language' | 'project' | 'group';
export const GROUP_BYS: readonly GroupBy[] = [
  'person',
  'team',
  'identity',
  'language',
  'project',
  'group',
];
export type BucketChoice = 'auto' | Bucket;
export const BUCKET_CHOICES: readonly BucketChoice[] = ['auto', 'day', 'week', 'month'];

const DAY_MS = 86_400_000;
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
export interface ProjectCube {
  analysisId: number;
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
  /** Surviving lines at the head per (person × languages.length + language). */
  head: Float64Array;
  /** Whether a (person, language) pair has any ownership or churn row (same layout as head). */
  present: Uint8Array;
  /** Non-excluded ownership deltas summed per (axis day, person, language), sorted by day. */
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
  languages?: ReadonlySet<string>;
  projects?: ReadonlySet<number>;
  groups?: ReadonlySet<string>;
  team?: string;
}

export interface AggregateOptions {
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
  /** Surviving lines at the end of each bucket. */
  values: number[];
  /** Lines added and removed in each bucket. */
  added: number[];
  removed: number[];
}

export interface AggregateRow {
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

export interface AggregateData {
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

const dayOf = (iso: string): number =>
  Math.floor(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / DAY_MS);

/** Reads one published analysis into its compact form (a handful of grouped queries). */
export function readCube(
  db: Db,
  analysis: { id: number; projectId: number; branch: string; projectPath: string | null },
): ProjectCube {
  const client = db.$client;
  const people: { name: string; email: string }[] = [];
  const personIndex = new Map<number, number>();
  for (const row of client
    .prepare('select id, name, email from identities where analysis_id = ? order by id')
    .all(analysis.id) as { id: number; name: string; email: string }[]) {
    personIndex.set(row.id, people.length);
    people.push({ name: row.name, email: row.email });
  }
  const person = (id: number): number => {
    let i = personIndex.get(id);
    if (i === undefined) {
      // Never expected (every identity is written), but never drop lines either.
      i = people.length;
      personIndex.set(id, i);
      people.push({ name: `Identity ${String(id)}`, email: '' });
    }
    return i;
  };
  const languages: string[] = [];
  const langIndex = new Map<string, number>();
  const lang = (name: string): number => {
    let i = langIndex.get(name);
    if (i === undefined) {
      i = languages.length;
      languages.push(name);
      langIndex.set(name, i);
    }
    return i;
  };
  const bounds = client
    .prepare('select min(axis_date) first, max(axis_date) last from commits where analysis_id = ?')
    .get(analysis.id) as { first: string | null; last: string | null };
  const firstDay = bounds.first === null ? null : dayOf(bounds.first);
  const lastDay = bounds.last === null ? null : dayOf(bounds.last);

  // Commit axis days by index (the axis is monotonic, so deltas read in commit order are in day
  // order), then the deltas summed per (day, person, language) while streaming them.
  const commitDay: number[] = [];
  const days = new Map<string, number>();
  const day = (iso: string): number => {
    const key = iso.slice(0, 10);
    let d = days.get(key);
    if (d === undefined) {
      d = dayOf(key);
      days.set(key, d);
    }
    return d;
  };
  for (const [idx, axis] of client
    .prepare('select idx, axis_date from commits where analysis_id = ? order by idx')
    .raw()
    .iterate(analysis.id) as Iterable<[number, string]>) {
    commitDay[idx] = day(axis);
  }
  const ownDay: number[] = [];
  const ownPerson: number[] = [];
  const ownLang: number[] = [];
  const ownDelta: number[] = [];
  let current = NaN;
  const pending = new Map<number, number>();
  const flush = () => {
    for (const [pl, delta] of pending) {
      if (delta === 0) continue;
      ownDay.push(current);
      ownPerson.push(Math.floor(pl / 65_536));
      ownLang.push(pl % 65_536);
      ownDelta.push(delta);
    }
    pending.clear();
  };
  for (const [idx, id, l, delta] of client
    .prepare(
      `select commit_idx, identity_id, language, delta from ownership_delta
       where analysis_id = ? and excluded = 0 order by commit_idx`,
    )
    .raw()
    .iterate(analysis.id) as Iterable<[number, number, string, number]>) {
    const d = commitDay[idx] ?? firstDay ?? 0;
    if (d !== current) {
      flush();
      current = d;
    }
    // The language table has a few hundred entries (far below 65,536).
    const pl = person(id) * 65_536 + lang(l);
    pending.set(pl, (pending.get(pl) ?? 0) + delta);
  }
  flush();
  const own = {
    day: Int32Array.from(ownDay),
    person: Int32Array.from(ownPerson),
    lang: Int32Array.from(ownLang),
    delta: Float64Array.from(ownDelta),
  };

  const churnRows = client
    .prepare(
      `select day_utc, identity_id, language, sum(added), sum(removed)
       from churn_day where analysis_id = ? and excluded = 0
       group by 1, 2, 3`,
    )
    .raw()
    .all(analysis.id) as [string, number, string, number, number][];
  const churn = {
    day: new Int32Array(churnRows.length),
    person: new Int32Array(churnRows.length),
    lang: new Int32Array(churnRows.length),
    added: new Float64Array(churnRows.length),
    removed: new Float64Array(churnRows.length),
  };
  churnRows.forEach(([d, id, l, added, removed], i) => {
    // Author dates outside the ownership timeline are clamped into it (PLAN §2), per project.
    let cd = day(d);
    if (firstDay !== null && lastDay !== null) cd = Math.min(Math.max(cd, firstDay), lastDay);
    churn.day[i] = cd;
    churn.person[i] = person(id);
    churn.lang[i] = lang(l);
    churn.added[i] = added;
    churn.removed[i] = removed;
  });

  const width = languages.length;
  const head = new Float64Array(people.length * width);
  const present = new Uint8Array(people.length * width);
  for (let i = 0; i < own.day.length; i++) {
    const at = (own.person[i] ?? 0) * width + (own.lang[i] ?? 0);
    inc(head, at, own.delta[i] ?? 0);
    present[at] = 1;
  }
  for (let i = 0; i < churn.day.length; i++)
    present[(churn.person[i] ?? 0) * width + (churn.lang[i] ?? 0)] = 1;

  const excluded = client
    .prepare(
      'select coalesce(sum(delta), 0) n from ownership_delta where analysis_id = ? and excluded = 1',
    )
    .get(analysis.id) as { n: number };

  return {
    analysisId: analysis.id,
    projectId: analysis.projectId,
    branch: analysis.branch,
    path: analysis.projectPath ?? `#${String(analysis.projectId)}`,
    group: parentGroup(analysis.projectPath),
    firstDay,
    lastDay,
    people,
    languages,
    head,
    present,
    own,
    churn,
    excludedLines: excluded.n,
  };
}

/**
 * Published analyses never change (a new head is a new analysis, ids are never reused), so their
 * compact form is kept in memory, bounded by an approximate size. Callers look the analysis up in
 * the database first: a purged analysis is never served from here.
 */
const CACHE_BUDGET_BYTES = 96 * 1024 * 1024;

interface CachedAnalysis {
  id: number;
  instance: string;
  projectId: number;
  branch: string;
  sha: string;
  createdAt: number;
  projectPath: string | null;
}

const cache = new Map<number, { cube: ProjectCube; bytes: number; analysis: CachedAnalysis }>();
let cachedBytes = 0;
let cacheSweep: NodeJS.Timeout | undefined;

function sizeOf(cube: ProjectCube): number {
  return (
    cube.own.day.length * 20 +
    cube.head.length * 9 +
    cube.churn.day.length * 28 +
    cube.people.reduce((a, p) => a + 64 + 2 * (p.name.length + p.email.length), 0) +
    1024
  );
}

function drop(id: number): void {
  const entry = cache.get(id);
  if (!entry) return;
  cache.delete(id);
  cachedBytes -= entry.bytes;
}

const sameAnalysis = (a: CachedAnalysis, b: CachedAnalysis) =>
  a.instance === b.instance &&
  a.projectId === b.projectId &&
  a.branch === b.branch &&
  a.sha === b.sha &&
  a.createdAt === b.createdAt &&
  a.projectPath === b.projectPath;

/** Drops age-expired cubes, including their names and email addresses. */
function evictExpired(cutoff: number): void {
  for (const [id, entry] of cache) if (entry.analysis.createdAt < cutoff) drop(id);
}

/** Also forget superseded analyses that the worker has deleted, including with `never`. */
function evictDeleted(db: Db): void {
  if (cache.size === 0) return;
  try {
    // Bind one value so the query works even when the cache has more entries than SQLite's
    // parameter limit.
    const liveIds = db.$client
      .prepare('select id from analyses where id in (select value from json_each(?))')
      .pluck()
      .all(JSON.stringify([...cache.keys()])) as number[];
    const live = new Set(liveIds);
    for (const id of cache.keys()) if (!live.has(id)) drop(id);
  } catch {
    // If the database is unavailable, the next successful read starts with an empty cache.
    clearCubeCache();
  }
}

export function cachedCube(
  db: Db,
  analysis: CachedAnalysis,
  { analysisRetentionMs, purgeIntervalMs } = getConfig().retention,
  now = Date.now(),
): ProjectCube {
  const cutoff = analysisRetentionMs === null ? -Infinity : now - analysisRetentionMs;
  if (analysisRetentionMs !== null) evictExpired(cutoff);
  cacheSweep ??= setInterval(() => {
    if (analysisRetentionMs !== null) evictExpired(Date.now() - analysisRetentionMs);
    evictDeleted(db);
  }, purgeIntervalMs).unref();
  const hit = cache.get(analysis.id);
  // An id names one analysis for the life of a database file; a replaced file may reuse it.
  if (hit && sameAnalysis(hit.analysis, analysis)) {
    cache.delete(analysis.id);
    cache.set(analysis.id, hit); // most recently used last
    return hit.cube;
  }
  drop(analysis.id);
  const cube = readCube(db, analysis);
  const bytes = sizeOf(cube);
  if (bytes <= CACHE_BUDGET_BYTES && analysis.createdAt >= cutoff) {
    const { id, instance, projectId, branch, sha, createdAt, projectPath } = analysis;
    cache.set(id, {
      cube,
      bytes,
      analysis: { id, instance, projectId, branch, sha, createdAt, projectPath },
    });
    cachedBytes += bytes;
    for (const [old] of cache) {
      if (cachedBytes <= CACHE_BUDGET_BYTES) break;
      drop(old);
    }
  }
  return cube;
}

export function clearCubeCache(): void {
  cache.clear();
  cachedBytes = 0;
  clearInterval(cacheSweep);
  cacheSweep = undefined;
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
      const byKey = new Map(entities.map((e) => [e.key, e]));
      return {
        ofRow: (person) => entities[person]?.key ?? '',
        info: (key) => byKey.get(key) ?? { key, name: key, detail: null },
      };
    }
    case 'identity': {
      // The mailmapped identity: same name and email (emails compared without case, like git).
      const keys = cube.people.map((p) => `${p.name}\n${p.email.toLowerCase()}`);
      const byKey = new Map(cube.people.map((p, i) => [keys[i] ?? '', p]));
      return {
        ofRow: (person) => keys[person] ?? '',
        info: (key) => {
          const p = byKey.get(key);
          return { key, name: p?.name ?? key, detail: p?.email ?? null };
        },
      };
    }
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
    const identities = c.people.map(people);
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
    for (let i = 0; i < c.head.length; i++)
      if (!pass || pass[Math.floor(i / width)]) inc(perLang, i % width, c.head[i] ?? 0);
    let langLines = 0;
    c.languages.forEach((l, i) => {
      const lines = perLang[i] ?? 0;
      if (langPass[i]) langLines += lines;
      langFacet.set(l, (langFacet.get(l) ?? 0) + (pPass && gPass ? lines : 0));
    });
    const p = projectFacet.get(c.projectId) ?? { name: c.path, lines: 0 };
    if (gPass) p.lines += langLines;
    projectFacet.set(c.projectId, p);
    groupFacet.set(c.group, (groupFacet.get(c.group) ?? 0) + (pPass ? langLines : 0));
  }
  const byLines = <T>(a: Facet<T>, b: Facet<T>) =>
    b.lines - a.lines || a.name.localeCompare(b.name);
  const facets = {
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

  let bucket: Bucket =
    opts.bucket === 'auto' ? bucketFor(pStart * DAY_MS, (pEnd + 1) * DAY_MS) : opts.bucket;
  let bucketAdjusted = false;
  if (!empty) {
    for (;;) {
      const coarser = COARSER[bucket];
      if (coarser === null || bucketCount(firstDay, lastDay, bucket) <= MAX_BUCKETS) break;
      bucket = coarser;
      bucketAdjusted = opts.bucket !== 'auto';
    }
  }
  const buckets = empty ? [] : bucketStarts(firstDay, lastDay, bucket);
  const nb = buckets.length;
  // Bucket of every day of the timeline (rows hold days).
  const bucketOfDay = new Int32Array(empty ? 0 : lastDay - firstDay + 1);
  if (!empty) {
    const indexOf = bucketIndexer(firstDay, bucket);
    for (let d = 0; d < bucketOfDay.length; d++) bucketOfDay[d] = indexOf(firstDay + d);
  }

  // Entities get dense indexes; each cube maps (person, language) to one, or -1 (filtered out).
  const entityIndex = new Map<string, number>();
  const entities: EntityInfo[] = [];
  const entityOf = selected.map((c) => {
    const identities = opts.groupBy === 'person' || opts.groupBy === 'team' ? resolve(c) : [];
    const keys = entityKeys(c, opts.groupBy, identities, rollup);
    const pass = teamPass.get(c);
    const langPass = langPassOf(c);
    const width = c.languages.length;
    const map = new Int32Array(c.people.length * width);
    for (let person = 0; person < c.people.length; person++) {
      for (let l = 0; l < width; l++) {
        if ((pass && !pass[person]) || !langPass[l] || !c.present[person * width + l]) {
          map[person * width + l] = -1;
          continue;
        }
        const key = keys.ofRow(person, l);
        let e = entityIndex.get(key);
        if (e === undefined) {
          e = entities.length;
          entityIndex.set(key, e);
          entities.push(keys.info(key));
        }
        map[person * width + l] = e;
      }
    }
    return map;
  });
  const ne = entities.length;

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
    if (c.lastDay !== null && c.lastDay <= pEnd) {
      for (let i = 0; i < c.head.length; i++) {
        const e = map[i] ?? -1;
        if (e >= 0) inc(endLines, e, c.head[i] ?? 0);
      }
      return;
    }
    const width = c.languages.length;
    // Rows are sorted by day.
    for (let i = 0; i < c.own.day.length && (c.own.day[i] ?? 0) <= pEnd; i++) {
      const e = map[(c.own.person[i] ?? 0) * width + (c.own.lang[i] ?? 0)] ?? -1;
      if (e >= 0) inc(endLines, e, c.own.delta[i] ?? 0);
    }
  });

  // Ranking at the head (colours follow the entity, not the period), ties by name.
  const ranked = Array.from({ length: ne }, (_, e) => e).sort(
    (a, b) =>
      (headLines[b] ?? 0) - (headLines[a] ?? 0) ||
      (entities[a]?.name ?? '').localeCompare(entities[b]?.name ?? ''),
  );
  const top = Math.max(1, Math.min(opts.top, MAX_SLOTS));
  const shown = ranked.slice(0, top);
  const others = shown.length;
  // Series of each entity: its own among the top N, else Others.
  const seriesOf = new Int32Array(ne).fill(others);
  shown.forEach((e, i) => (seriesOf[e] = i));
  const slotOf = new Map(ranked.slice(0, MAX_SLOTS).map((e, i) => [e, i]));
  const ns = others + 1;
  const deltaM = new Float64Array(ns * nb);
  const addedM = new Float64Array(ns * nb);
  const removedM = new Float64Array(ns * nb);
  const periodAdded = new Float64Array(ne);
  const periodRemoved = new Float64Array(ne);
  let othersUsed = false;

  // Bucketed deltas and churn of the shown series (Others folds the rest).
  selected.forEach((c, ci) => {
    const map = entityOf[ci];
    if (!map) return;
    const width = c.languages.length;
    const own = c.own;
    for (let i = 0; i < own.day.length; i++) {
      const e = map[(own.person[i] ?? 0) * width + (own.lang[i] ?? 0)] ?? -1;
      if (e < 0) continue;
      const s = seriesOf[e] ?? others;
      if (s === others) othersUsed = true;
      inc(deltaM, s * nb + (bucketOfDay[(own.day[i] ?? 0) - firstDay] ?? 0), own.delta[i] ?? 0);
    }
    const churn = c.churn;
    for (let i = 0; i < churn.day.length; i++) {
      const e = map[(churn.person[i] ?? 0) * width + (churn.lang[i] ?? 0)] ?? -1;
      if (e < 0) continue;
      const day = churn.day[i] ?? 0;
      const added = churn.added[i] ?? 0;
      const removed = churn.removed[i] ?? 0;
      // Only the period's days: a bucket straddling an edge shows what the table counts.
      if (day < pStart || day > pEnd) continue;
      const s = seriesOf[e] ?? others;
      if (s === others) othersUsed = true;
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
    const values = new Array<number>(nb);
    let total = 0;
    for (let b = 0; b < nb; b++) values[b] = total += deltaM[s * nb + b] ?? 0;
    series.push({
      ...(e === undefined
        ? { key: OTHERS_KEY, name: 'Others', detail: null, slot: null }
        : { ...info(e), slot: slotOf.get(e) ?? null }),
      values,
      added: Array.from(addedM.subarray(s * nb, (s + 1) * nb)),
      removed: Array.from(removedM.subarray(s * nb, (s + 1) * nb)),
    });
  }

  const periodTotal = endLines.reduce((a, b) => a + b, 0);
  const allRows = ranked
    .map((e): AggregateRow => {
      const lines = endLines[e] ?? 0;
      return {
        ...info(e),
        series: seriesOf[e] === others ? OTHERS_KEY : info(e).key,
        lines,
        share: periodTotal > 0 ? lines / periodTotal : 0,
        added: periodAdded[e] ?? 0,
        removed: periodRemoved[e] ?? 0,
      };
    })
    .filter((r) => r.lines !== 0 || r.added !== 0 || r.removed !== 0)
    .sort((a, b) => b.lines - a.lines || b.added - a.added || a.name.localeCompare(b.name));
  const moreRowLines: Record<string, number> = {};
  for (const r of allRows.slice(MAX_SUMMARY_ROWS))
    moreRowLines[r.series] = (moreRowLines[r.series] ?? 0) + r.lines;

  return {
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
    rows: allRows.slice(0, MAX_SUMMARY_ROWS),
    moreRows: Math.max(0, allRows.length - MAX_SUMMARY_ROWS),
    moreRowLines,
    facets,
    totalLines: headLines.reduce((a, b) => a + b, 0),
    excludedLines,
  };
}
