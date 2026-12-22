import type { Db } from '@whodidwhat/core/db';
import { getConfig } from './config';
import { fileClasses, buildCube, parentGroup, DAY_MS, type ProjectCube } from './aggregate';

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
  const { languages, components, lang } = fileClasses();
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
      // Keep pairs whose changes cancel within the day for the same ranking on both axes.
      ownDay.push(current);
      ownPerson.push(Math.floor(pl / 65_536));
      ownLang.push(pl % 65_536);
      ownDelta.push(delta);
    }
    pending.clear();
  };
  for (const [idx, id, l, delta, component] of client
    .prepare(
      `select commit_idx, identity_id, language, delta, component from ownership_delta
       where analysis_id = ? and excluded = 0 order by commit_idx`,
    )
    .raw()
    .iterate(analysis.id) as Iterable<[number, number, string, number, string | null]>) {
    const d = commitDay[idx] ?? firstDay ?? 0;
    if (d !== current) {
      flush();
      current = d;
    }
    // Fewer than 200 languages × at most 101 labels fit in 16 bits.
    const pl = person(id) * 65_536 + lang(l, component);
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
      `select day_utc, identity_id, language, sum(added), sum(removed), component
       from churn_day where analysis_id = ? and excluded = 0
       group by 1, 2, 3, 6`,
    )
    .raw()
    .all(analysis.id) as [string, number, string, number, number, string | null][];
  const churn = {
    day: new Int32Array(churnRows.length),
    person: new Int32Array(churnRows.length),
    lang: new Int32Array(churnRows.length),
    added: new Float64Array(churnRows.length),
    removed: new Float64Array(churnRows.length),
  };
  churnRows.forEach(([d, id, l, added, removed, component], i) => {
    churn.day[i] = day(d);
    churn.person[i] = person(id);
    churn.lang[i] = lang(l, component);
    churn.added[i] = added;
    churn.removed[i] = removed;
  });

  const excluded = client
    .prepare(
      'select coalesce(sum(delta), 0) n from ownership_delta where analysis_id = ? and excluded = 1',
    )
    .get(analysis.id) as { n: number };

  return buildCube({
    analysisId: analysis.id,
    projectId: analysis.projectId,
    branch: analysis.branch,
    path: analysis.projectPath ?? `#${String(analysis.projectId)}`,
    group: parentGroup(analysis.projectPath),
    firstDay,
    lastDay,
    people,
    languages,
    ...(components.length ? { components } : {}),
    own,
    churn,
    excludedLines: excluded.n,
  });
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
  rulesHash: string;
  createdAt: number;
  projectPath: string | null;
}

const cache = new Map<number, { cube: ProjectCube; bytes: number; analysis: CachedAnalysis }>();
let cachedBytes = 0;
let cacheSweep: NodeJS.Timeout | undefined;

function sizeOf(cube: ProjectCube): number {
  return (
    cube.own.day.length * 16 +
    cube.head.length * 16 +
    cube.languages.length * 256 +
    cube.churn.day.length * 24 +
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
  a.rulesHash === b.rulesHash &&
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
    const { id, instance, projectId, branch, sha, rulesHash, createdAt, projectPath } = analysis;
    cache.set(id, {
      cube,
      bytes,
      analysis: { id, instance, projectId, branch, sha, rulesHash, createdAt, projectPath },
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
