import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALGO_VERSION, DB_FILE, openDatabase, rulesHash } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { describe, expect, it, vi } from 'vitest';
import {
  aggregate,
  buildCube,
  comparisonDates,
  type AggregateOptions,
  MAX_BUCKETS,
  MAX_SUMMARY_ROWS,
  OTHERS_KEY,
  parentGroup,
  type ProjectCube,
} from '../lib/aggregate';
import { cachedCube, clearCubeCache } from '../lib/cubes';

const DAY_MS = 86_400_000;
/** 2024-01-01 (a Monday) as an epoch day. */
const D0 = Date.UTC(2024, 0, 1) / DAY_MS;

interface Own {
  day: number;
  who: string;
  lang?: string;
  delta: number;
}
interface Churn {
  day: number;
  who: string;
  lang?: string;
  added: number;
  removed: number;
}

/** A cube from readable rows (days relative to D0, people by name). */
function cube(
  projectId: number,
  path: string,
  own: Own[],
  churn: Churn[] = [],
  bounds?: [number, number],
): ProjectCube {
  const people: { name: string; email: string }[] = [];
  const languages: string[] = [];
  const idx = <T>(list: T[], v: T) => {
    const i = list.indexOf(v);
    return i === -1 ? list.push(v) - 1 : i;
  };
  const person = (who: string) => {
    const i = people.findIndex((p) => p.name === who);
    return i === -1 ? people.push({ name: who, email: `${who.toLowerCase()}@example.com` }) - 1 : i;
  };
  const days = own.map((r) => r.day);
  const ownPerson = Int32Array.from(own, (r) => person(r.who));
  const ownLang = Int32Array.from(own, (r) => idx(languages, r.lang ?? 'Go'));
  const churnPerson = Int32Array.from(churn, (r) => person(r.who));
  const churnLang = Int32Array.from(churn, (r) => idx(languages, r.lang ?? 'Go'));
  const order = own.map((_, i) => i).sort((x, y) => (own[x]?.day ?? 0) - (own[y]?.day ?? 0));
  return buildCube({
    analysisId: projectId,
    projectId,
    branch: 'main',
    path,
    group: parentGroup(path),
    firstDay: bounds ? D0 + bounds[0] : days.length ? D0 + Math.min(...days) : null,
    lastDay: bounds ? D0 + bounds[1] : days.length ? D0 + Math.max(...days) : null,
    people,
    languages,
    own: {
      day: Int32Array.from(order, (i) => D0 + (own[i]?.day ?? 0)),
      person: Int32Array.from(order, (i) => ownPerson[i] ?? 0),
      lang: Int32Array.from(order, (i) => ownLang[i] ?? 0),
      delta: Float64Array.from(order, (i) => own[i]?.delta ?? 0),
    },
    churn: {
      day: Int32Array.from(churn, (r) => D0 + r.day),
      person: churnPerson,
      lang: churnLang,
      added: Float64Array.from(churn, (r) => r.added),
      removed: Float64Array.from(churn, (r) => r.removed),
    },
    excludedLines: 0,
  });
}

const opts = (over: Partial<AggregateOptions> = {}): AggregateOptions => ({
  groupBy: 'person',
  bucket: 'day',
  top: 8,
  period: null,
  filters: {},
  ...over,
});

const day = (d: number) => (D0 + d) * DAY_MS;
const valuesOf = (data: ReturnType<typeof aggregate>, key: string) =>
  data.series.find((s) => s.key === key)?.values;
const total = (data: ReturnType<typeof aggregate>) =>
  data.buckets.map((_, i) => data.series.reduce((a, s) => a + (s.values[i] ?? 0), 0));

describe('multi-project aggregation', () => {
  it('omits empty and churn-only components from period-end concentration', () => {
    const project = cube(
      1,
      'team/a',
      [
        { day: 0, who: 'Ann', delta: 1 },
        { day: 1, who: 'Ann', delta: -1 },
      ],
      [{ day: 0, who: 'Ann', lang: 'CSS', added: 1, removed: 1 }],
      [0, 2],
    );
    project.components = ['API', 'UI'];
    expect(aggregate([project], opts()).concentration).toEqual([]);
    expect(aggregate([project], opts({ period: [D0, D0 + 1] })).concentration).toEqual([]);
    expect(
      aggregate([project], opts({ period: [D0, D0] })).concentration?.map((r) => r.component),
    ).toEqual(['API']);
  });

  // Project A lives on days 0..3, project B starts later (days 2..5): offset histories.
  const a = cube(1, 'team/a', [
    { day: 0, who: 'Alice', delta: 10 },
    { day: 1, who: 'Alice', delta: -2 },
    { day: 3, who: 'Bob', delta: 5 },
  ]);
  const b = cube(2, 'team/b', [
    { day: 2, who: 'Alice', delta: 7 },
    { day: 5, who: 'Carol', delta: 4 },
  ]);

  it('carries each project forward on the buckets, then sums them', () => {
    const data = aggregate([a, b], opts({ groupBy: 'project' }));
    expect(data.bucket).toBe('day');
    expect(data.buckets).toEqual([0, 1, 2, 3, 4, 5].map(day));
    // B is 0 before its first commit; A keeps its last value after its last commit (days 4, 5).
    expect(valuesOf(data, '1')).toEqual([10, 8, 8, 13, 13, 13]);
    expect(valuesOf(data, '2')).toEqual([0, 0, 7, 7, 7, 11]);
    expect(total(data)).toEqual([10, 8, 15, 20, 20, 24]);
    expect(data.timeline).toEqual([day(0), day(5)]);
  });

  it('merges the same mailmapped person across projects', () => {
    const data = aggregate([a, b], opts());
    expect(data.series.map((s) => s.name)).toEqual(['Alice', 'Bob', 'Carol']);
    expect(valuesOf(data, 'i\nAlice\nalice@example.com')).toEqual([10, 8, 15, 15, 15, 15]);
    expect(data.series.every((s) => s.key !== OTHERS_KEY)).toBe(true);
    expect(data.totalLines).toBe(24);
  });

  it('keeps the last value through empty buckets', () => {
    const sparse = cube(3, 'x/c', [
      { day: 0, who: 'Alice', delta: 3 },
      { day: 21, who: 'Alice', delta: 2 }, // weeks 2 and 3 hold no commit
    ]);
    const data = aggregate([sparse], opts({ bucket: 'week' }));
    expect(data.buckets).toEqual([0, 7, 14, 21].map(day));
    expect(total(data)).toEqual([3, 3, 3, 5]);
  });

  it('counts a project without commits in the period at its carried value', () => {
    // Period = days 4..5: A has no commit in it, its 13 lines still count at the period's end.
    const churnA = cube(
      1,
      'team/a',
      [
        { day: 0, who: 'Alice', delta: 10 },
        { day: 3, who: 'Bob', delta: 3 },
      ],
      [
        { day: 0, who: 'Alice', added: 10, removed: 0 },
        { day: 3, who: 'Bob', added: 3, removed: 0 },
      ],
    );
    const later = cube(
      2,
      'team/b',
      [{ day: 5, who: 'Carol', delta: 4 }],
      [{ day: 5, who: 'Carol', added: 6, removed: 2 }],
    );
    const data = aggregate([churnA, later], opts({ period: [D0 + 4, D0 + 5] }));
    const rows = Object.fromEntries(data.rows.map((r) => [r.name, r]));
    expect(rows.Alice).toMatchObject({ lines: 10, added: 0, removed: 0 });
    expect(rows.Bob).toMatchObject({ lines: 3, added: 0, removed: 0 });
    expect(rows.Carol).toMatchObject({ lines: 4, added: 6, removed: 2 });
    expect(rows.Alice?.share).toBeCloseTo(10 / 17);
    expect(data.period).toEqual([day(4), day(5)]);
    // Ending before B's first commit: B is not there yet.
    const early = aggregate([churnA, later], opts({ period: [D0, D0 + 1] }));
    expect(early.rows.map((r) => [r.name, r.lines])).toEqual([['Alice', 10]]);
  });

  it('sums churn per bucket across projects', () => {
    const p1 = cube(
      1,
      'g/a',
      [{ day: 0, who: 'Alice', delta: 1 }],
      [
        { day: 0, who: 'Alice', added: 5, removed: 1 },
        { day: 8, who: 'Bob', added: 2, removed: 2 },
      ],
      [0, 9],
    );
    const p2 = cube(
      2,
      'g/b',
      [{ day: 1, who: 'Alice', delta: 1 }],
      [
        { day: 2, who: 'Alice', added: 4, removed: 0 },
        { day: 9, who: 'Carol', added: 1, removed: 3 },
      ],
      [1, 9],
    );
    const data = aggregate([p1, p2], opts({ bucket: 'week' }));
    const sum = (k: 'added' | 'removed') =>
      data.buckets.map((_, i) => data.series.reduce((a, s) => a + (s[k][i] ?? 0), 0));
    expect(sum('added')).toEqual([9, 3]);
    expect(sum('removed')).toEqual([1, 5]);
    // A week straddling the period's start counts the period's days only, like the table.
    const zoomed = aggregate([p1, p2], opts({ bucket: 'week', period: [D0 + 2, D0 + 9] }));
    const zoomedSum = zoomed.buckets.map((_, i) =>
      zoomed.series.reduce((a, s) => a + (s.added[i] ?? 0), 0),
    );
    expect(zoomedSum).toEqual([4, 3]);
    expect(zoomed.rows.reduce((a, r) => a + r.added, 0)).toBe(7);
  });

  it('clamps nothing across projects: churn stays in its own project timeline', () => {
    // Churn days are clamped per project when read; the aggregation only buckets them.
    const p = cube(
      1,
      'g/a',
      [{ day: 3, who: 'Alice', delta: 1 }],
      [{ day: 3, who: 'Alice', added: 1, removed: 0 }],
    );
    const q = cube(2, 'g/b', [{ day: 0, who: 'Bob', delta: 1 }], []);
    const data = aggregate([p, q], opts());
    expect(data.series.find((s) => s.name === 'Alice')?.added).toEqual([0, 0, 0, 1]);
  });

  it('folds entities beyond the top N into Others, colours by rank at the head', () => {
    const many = cube(
      1,
      'g/a',
      ['A', 'B', 'C', 'D', 'E'].map((who, i) => ({ day: i, who, delta: 10 - i })),
    );
    const data = aggregate([many], opts({ top: 3 }));
    expect(data.series.map((s) => [s.name, s.slot])).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['Others', null],
    ]);
    expect(valuesOf(data, OTHERS_KEY)?.at(-1)).toBe(7 + 6);
    expect(data.rows.find((r) => r.name === 'E')?.series).toBe(OTHERS_KEY);
    expect(data.rows.find((r) => r.name === 'A')?.series).toBe('i\nA\na@example.com');
  });

  it('keeps the period total exact beyond the summary row limit', () => {
    const n = MAX_SUMMARY_ROWS + 25;
    const crowd = cube(
      1,
      'g/a',
      Array.from({ length: n }, (_, i) => ({ day: 0, who: `P${String(i)}`, delta: n - i })),
    );
    crowd.firstDay = D0 - 1;
    const data = aggregate([crowd], opts({ top: 3, compare: [D0 - 1, D0] }));
    expect(data.comparison?.moreRows).toBe(25);
    expect(data.comparison?.total.delta).toBe((n * (n + 1)) / 2);
    expect(data.comparison?.others?.delta).toBe(((n - 3) * (n - 2)) / 2);
    expect(data.rows).toHaveLength(MAX_SUMMARY_ROWS);
    expect(data.moreRows).toBe(25);
    // The 25 smallest (1..25 lines) are all in Others: the footer adds them back.
    expect(data.moreRowLines).toEqual({ [OTHERS_KEY]: (25 * 26) / 2 });
    const shown = data.rows.reduce((a, r) => a + r.lines, 0);
    expect(shown + (data.moreRowLines[OTHERS_KEY] ?? 0)).toBe((n * (n + 1)) / 2);
  });

  it('groups by language and by parent group, and filters across facets', () => {
    const p1 = cube(1, 'org/web/app', [
      { day: 0, who: 'Alice', lang: 'TypeScript', delta: 10 },
      { day: 1, who: 'Bob', lang: 'CSS', delta: 4 },
    ]);
    const p2 = cube(2, 'org/api', [{ day: 0, who: 'Bob', lang: 'Go', delta: 6 }]);
    const p3 = cube(3, 'org/web/site', [{ day: 0, who: 'Carol', lang: 'TypeScript', delta: 1 }]);
    const byGroup = aggregate([p1, p2, p3], opts({ groupBy: 'group' }));
    expect(byGroup.rows.map((r) => [r.name, r.lines])).toEqual([
      ['org/web', 15],
      ['org', 6],
    ]);
    const ts = aggregate(
      [p1, p2, p3],
      opts({ groupBy: 'language', filters: { languages: new Set(['TypeScript']) } }),
    );
    expect(ts.rows.map((r) => [r.name, r.lines])).toEqual([['TypeScript', 11]]);
    // Language facet: other filters only (none) → every language with its lines.
    expect(ts.facets.languages).toEqual([
      { value: 'TypeScript', name: 'TypeScript', lines: 11 },
      { value: 'Go', name: 'Go', lines: 6 },
      { value: 'CSS', name: 'CSS', lines: 4 },
    ]);
    // Project and group facets follow the language filter.
    expect(ts.facets.projects.map((f) => [f.value, f.lines])).toEqual([
      [1, 10],
      [3, 1],
      [2, 0],
    ]);
    expect(ts.facets.groups.map((f) => [f.value, f.lines])).toEqual([
      ['org/web', 11],
      ['org', 0],
    ]);
    const web = aggregate(
      [p1, p2, p3],
      opts({
        groupBy: 'person',
        filters: { groups: new Set(['org/web']), projects: new Set([1, 2]) },
      }),
    );
    expect(web.rows.map((r) => [r.name, r.lines])).toEqual([
      ['Alice', 10],
      ['Bob', 4],
    ]);
  });

  it('chooses the bucket from the period and never draws too many', () => {
    const span = (days: number) =>
      cube(1, 'g/a', [
        { day: 0, who: 'A', delta: 1 },
        { day: days, who: 'A', delta: 1 },
      ]);
    const eightYears = span(3000);
    expect(aggregate([eightYears], opts({ bucket: 'auto' })).bucket).toBe('month');
    // Zoomed on a month: daily buckets over the whole timeline (3001 of them).
    const zoomed = aggregate([eightYears], opts({ bucket: 'auto', period: [D0, D0 + 30] }));
    expect(zoomed.bucket).toBe('day');
    expect(zoomed.buckets).toHaveLength(3001);
    expect(aggregate([eightYears], opts({ bucket: 'auto', period: [D0, D0 + 400] })).bucket).toBe(
      'week',
    );
    const forced = aggregate([span(5000)], opts({ bucket: 'day' }));
    expect(forced.bucket).toBe('week');
    expect(forced.bucketAdjusted).toBe(true);
    expect(forced.buckets.length).toBeLessThanOrEqual(MAX_BUCKETS);
  });

  it('months are calendar months', () => {
    const p = cube(1, 'g/a', [
      { day: 30, who: 'A', delta: 1 }, // Jan 31
      { day: 31, who: 'A', delta: 2 }, // Feb 1
      { day: 90, who: 'A', delta: 4 }, // Mar 31
    ]);
    const data = aggregate([p], opts({ bucket: 'month' }));
    expect(data.buckets).toEqual([
      Date.UTC(2024, 0, 1),
      Date.UTC(2024, 1, 1),
      Date.UTC(2024, 2, 1),
    ]);
    expect(total(data)).toEqual([1, 3, 7]);
  });

  it('handles projects without commits and an empty selection', () => {
    const none = cube(9, 'g/empty', []);
    expect(aggregate([none], opts())).toMatchObject({ buckets: [], timeline: null, rows: [] });
    const data = aggregate([a, none], opts({ groupBy: 'project' }));
    expect(data.facets.projects.map((f) => f.value)).toEqual([1, 9]);
    expect(data.rows.map((r) => r.key)).toEqual(['1']);
  });
});

describe('cube cache', () => {
  it('serves an analysis only to the same analysis row, and forgets it after the retention', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wdw-cube-'));
    const db = openDatabase(join(dir, DB_FILE));
    try {
      migrateDatabase(db);
      const now = Date.now();
      const id = Number(
        db.$client
          .prepare(
            `insert into analyses (instance, project_id, branch, sha, algo_version, rules_hash,
               state, git_version, first_parent_commits, created_at, published_at, project_path)
             values ('https://gitlab.example.com', 7, 'main', ?, ?, ?, 'ready', 't', 0, ?, ?, 'g/p')`,
          )
          .run('a'.repeat(40), ALGO_VERSION, rulesHash(), now, now).lastInsertRowid,
      );
      const row = {
        id,
        instance: 'https://gitlab.example.com',
        projectId: 7,
        branch: 'main',
        sha: 'a'.repeat(40),
        rulesHash: rulesHash(),
        createdAt: now,
        projectPath: 'g/p',
      };
      clearCubeCache();
      const retention = { analysisRetentionMs: 3_600_000, purgeIntervalMs: 10_000 };
      const first = cachedCube(db, row, retention, now);
      expect(cachedCube(db, row, retention, now)).toBe(first);
      expect(cachedCube(db, { ...row, rulesHash: 'changed' }, retention, now)).not.toBe(first);
      // Same id, another analysis (a replaced database file): read again.
      const other = cachedCube(db, { ...row, sha: 'b'.repeat(40) }, retention, now);
      expect(other).not.toBe(first);
      // Past the configured retention the cached form is dropped.
      expect(cachedCube(db, { ...row, sha: 'b'.repeat(40) }, retention, now)).toBe(other);
      expect(
        cachedCube(
          db,
          { ...row, sha: 'b'.repeat(40) },
          retention,
          now + retention.analysisRetentionMs + 1,
        ),
      ).not.toBe(other);
      // An analysis already past the retention is read but not kept.
      const old = { ...row, createdAt: now - retention.analysisRetentionMs - 1 };
      const read = cachedCube(db, old, retention, now);
      // Seen at its creation time it is not expired: a kept copy would be served here.
      expect(cachedCube(db, old, retention, old.createdAt)).not.toBe(read);
      clearCubeCache();
      vi.useFakeTimers();
      const never = { ...retention, analysisRetentionMs: null };
      const kept = cachedCube(db, old, never, now);
      vi.advanceTimersByTime(never.purgeIntervalMs);
      expect(cachedCube(db, old, never, now + 30 * DAY_MS)).toBe(kept);

      db.$client.prepare('delete from analyses where id = ?').run(id);
      vi.advanceTimersByTime(never.purgeIntervalMs);
      expect(cachedCube(db, old, never, now)).not.toBe(kept);
    } finally {
      clearCubeCache();
      vi.useRealTimers();
      db.$client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('UTC end-of-day comparison', () => {
  const a = cube(
    1,
    'team/a',
    [
      { day: 0, who: 'Ann', delta: 10 },
      { day: 0, who: 'Ann', delta: 2 },
      { day: 2, who: 'Ann', delta: -12 },
      { day: 2, who: 'Ben', delta: 8 },
      { day: 5, who: 'Ann', delta: 3 },
    ],
    [
      { day: 0, who: 'Ann', added: 12, removed: 0 },
      { day: 2, who: 'Ben', added: 8, removed: 12 },
      { day: 5, who: 'Ann', added: 3, removed: 0 },
    ],
  );
  const b = cube(2, 'team/b', [{ day: 1, who: 'Cal', delta: 4 }]);
  it('validates real dates and requires A strictly before B, even after clamping', () => {
    for (const start of ['2024-02-31', '2024-03-01', '2024-03-02', 'bad'])
      expect(comparisonDates(start, '2024-03-01')).toBeNull();
    expect(comparisonDates('2024-02-29', '2024-03-01')).not.toBeNull();
    for (const compare of [
      [0, 0],
      [1, 0],
      [D0 + 6, D0 + 8],
    ] as [number, number][])
      expect(aggregate([a], opts({ compare })).comparison).toBeUndefined();
  });
  it('counts (A,B] independently of zoom and buckets with complete totals and Others', () => {
    const compare: [number, number] = [D0 - 1, D0 + 2];
    const result = aggregate(
      [a, b],
      opts({ compare, bucket: 'month', top: 1, period: [D0 + 5, D0 + 5] }),
    ).comparison;
    expect(result?.dates).toEqual([D0, D0 + 2]);
    expect(result?.total).toMatchObject({
      a: 12,
      b: 12,
      delta: 0,
      relative: 0,
      added: 8,
      removed: 12,
    });
    expect(result?.others).toMatchObject({ a: 12, b: 4, delta: -8, relative: -8 / 12 });
    expect(result?.rows).toMatchObject([
      { name: 'Ben', a: 0, b: 8, relative: null, shareA: 0, shareB: 8 / 12 },
      { name: 'Cal', a: 0, b: 4, relative: null },
      { name: 'Ann', a: 12, b: 0, relative: -1, shareA: 1, shareB: 0 },
    ]);
    const filtered = aggregate(
      [a, b],
      opts({ compare, filters: { projects: new Set([1]) } }),
    ).comparison;
    expect(filtered?.total.delta).toBe(-12 + 8);
    expect(filtered?.rows.reduce((n, r) => n + r.delta, 0)).toBe(filtered?.total.delta);
    expect(aggregate([a], opts({ compare: [D0 + 2, D0 + 4] })).comparison?.total).toMatchObject({
      a: 8,
      b: 8,
      delta: 0,
      added: 0,
      removed: 0,
    });
  });
});
