import { ALGO_VERSION, openDatabase, rulesHash, type Db } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { expect, it } from 'vitest';
import { dashboardData } from '../lib/analyses';
import { readCube } from '../lib/cubes';
import {
  concentration,
  aggregate,
  dashboardCube,
  OTHERS_KEY,
  type AggregateOptions,
} from '../lib/aggregate';
import { emptyPeopleDoc, groupIdentities, peopleResolver, teamKey } from '../lib/people';
import type { DashboardData } from '../lib/types';

const DAY = 86_400_000;
const first = Date.UTC(2024, 0, 29) / DAY;
const identities = [
  { name: 'Ana', email: 'a@example.org' },
  { name: 'Ben', email: 'b@example.org' },
  { name: 'Ana', email: 'A@example.org' },
  { name: 'Dan', email: 'd@example.org' },
];
const doc = {
  ...emptyPeopleDoc(),
  teams: [
    { name: 'Root', parent: null },
    { name: 'Web', parent: 'Root' },
    { name: 'UI', parent: 'Web' },
  ],
  people: [
    { name: 'A', identities: identities.slice(0, 1), teams: ['UI'] },
    { name: 'B', identities: identities.slice(1, 2), teams: ['Web'] },
  ],
};

// Read the same stored history through both production readers. Sparse ids, simultaneous
// commits, idle days, excluded files and author dates outside each project's own timeline.
function project(db: Db, projectId: number, days: number[], components = false) {
  const branch = 'main';
  const sha = String(projectId).repeat(40);
  const projectPath = 'org/' + String(projectId);
  const sql = db.$client;
  const id = Number(
    sql
      .prepare(
        `insert into analyses (instance,project_id,branch,sha,algo_version,rules_hash,state,git_version,first_parent_commits,created_at,published_at,project_path)
 values ('https://gitlab.example.org',?,?,?,?,?,'ready','test',?,0,0,?)`,
      )
      .run(projectId, branch, sha, ALGO_VERSION, rulesHash(), days.length, projectPath)
      .lastInsertRowid,
  );
  if (days.length)
    identities.forEach(({ name, email }, i) =>
      sql
        .prepare('insert into identities (analysis_id,id,name,email) values (?,?,?,?)')
        .run(id, i + 7, name, email),
    );
  let seed = 12345 + projectId;
  const random = (max: number) => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return Math.floor((seed * max) / 2 ** 32);
  };
  const iso = (d: number) => new Date((first + d) * DAY).toISOString();
  days.forEach((day, i) => {
    const who = 7 + (i % 4);
    const t = iso(day);
    sql
      .prepare(
        `insert into commits (analysis_id,idx,sha,author_date,committer_date,axis_date,identity_id,is_merge) values (?,?,?,?,?,?,?,0)`,
      )
      .run(id, i, i.toString(16).padStart(40, '0'), t, t, t, who);
    const lang = random(2) ? 'Go' : 'Python';
    const add = 1 + random(20);
    const delta = sql.prepare(
      'insert into ownership_delta (analysis_id,commit_idx,identity_id,language,excluded,delta) values (?,?,?,?,?,?)',
    );
    delta.run(id, i, who, lang, 0, add);
    delta.run(id, i, who, 'Other', 1, 3);
    const authorDay = iso(i === 0 ? -10 : i === days.length - 1 ? 80 : day).slice(0, 10);
    const churn = sql.prepare(
      'insert into churn_day (analysis_id,day_utc,identity_id,language,excluded,added,removed) values (?,?,?,?,?,?,?)',
    );
    churn.run(id, authorDay, who, lang, 0, add, random(5));
    churn.run(id, authorDay, who, 'Other', 1, 3, 0);
  });
  if (components) {
    for (const table of ['ownership_delta', 'churn_day'])
      sql
        .prepare(
          `update ${table} set component=case when identity_id=8 then 'Web' else 'API' end where analysis_id=?`,
        )
        .run(id);
  }
  const rows = dashboardData(db, id);
  const data: DashboardData = {
    ...rows,
    groups: groupIdentities(rows.identities, doc),
    analysis: { projectId, branch, sha, commits: days.length, publishedAt: 0, durationMs: 0 },
  };
  return { data, cube: readCube(db, { id, projectId, branch, projectPath }) };
}
const options: AggregateOptions = {
  groupBy: 'person',
  bucket: 'day',
  period: null,
  top: 2,
  filters: {},
  teams: doc.teams,
  people: peopleResolver(doc),
  teamLevel: teamKey('Web'),
};
function fixtures(db: Db) {
  migrateDatabase(db);
  return [
    project(db, 1, [0, 0, 0.5, 2, 5, 9]),
    project(
      db,
      2,
      Array.from({ length: 36 }, (_, i) => 3 + Math.floor(i / 3)),
    ),
    project(db, 3, []),
  ];
}

it('matches both readers and the sum of individual histories at every bucket end', () => {
  const db = openDatabase(':memory:');
  try {
    const projects = fixtures(db).map((p) => ({ ...p, local: dashboardCube(p.data) }));
    const cubes = projects.map((p) => p.cube);
    const locals = projects.map((p) => p.local);
    for (const groupBy of ['person', 'team', 'identity', 'language'] as const)
      for (const bucket of ['day', 'week', 'month'] as const)
        for (const filters of [{}, { team: teamKey('Web'), languages: new Set(['Go']) }]) {
          const opts = { ...options, groupBy, bucket, filters };
          const combined = aggregate(cubes, opts);
          expect(combined.excludedLines).toBe(126);
          const localSum = aggregate(locals, opts);
          expect(localSum.series).toEqual(combined.series);
          expect(localSum.rows).toEqual(combined.rows);
          expect(localSum.totalLines).toBe(combined.totalLines);
          expect(localSum.facets.languages).toEqual(combined.facets.languages);
          for (const { data, cube, local } of projects) {
            const server = aggregate([cube], opts);
            const time = aggregate([local], opts);
            const commits = aggregate([local], { ...opts, axis: 'commit' });
            expect(time.series).toEqual(server.series);
            expect(time.totalLines).toBe(server.totalLines);
            expect(commits.totalLines).toBe(server.totalLines);
            expect(commits.series.map((s) => s.values.length)).toEqual(
              server.series.map(() => data.commits.time.length),
            );
            expect(commits.series.map((s) => s.key)).toEqual(server.series.map((s) => s.key));
            expect(commits.facets.languages).toEqual(server.facets.languages);
            for (const [i, t] of server.buckets.entries()) {
              const end = (server.buckets[i + 1] ?? ((cube.lastDay ?? 0) + 1) * DAY) / DAY - 1;
              const period: [number, number] = [t / DAY, end];
              const rows = aggregate([cube], { ...opts, period }).rows;
              for (const axis of ['commit', 'time'] as const) {
                const result = aggregate([local], { ...opts, period, axis });
                expect(result.rows.map(({ commits: _, ...row }) => row)).toEqual(rows);
              }
              const last = data.commits.time.findLastIndex((time) => time < (end + 1) * 86400);
              for (const [j, s] of server.series.entries()) {
                expect(commits.series[j]?.values[last]).toBe(s.values[i]);
                expect(commits.series[j]?.added[i]).toBe(s.added[i]);
                expect(commits.series[j]?.removed[i]).toBe(s.removed[i]);
              }
            }
          }
          for (const [i, t] of combined.buckets.entries()) {
            const end = (combined.buckets[i + 1] ?? (combined.timeline?.[1] ?? 0) + DAY) / DAY - 1;
            const period: [number, number] = [t / DAY, end];
            const result = aggregate(cubes, { ...opts, period });
            const sums = new Map<string, number[]>();
            // A finished project's lines carry forward, but its final churn must not repeat.
            for (const { data, local } of projects) {
              const single = aggregate([local], { ...opts, axis: 'commit', period });
              if (local.firstDay === null || local.firstDay > end) continue;
              const last = data.commits.time.findLastIndex((time) => time < (end + 1) * 86400);
              const total = single.series.reduce((a, s) => a + (s.values[last] ?? 0), 0);
              expect(single.rows.reduce((a, r) => a + r.lines, 0)).toBe(total);
              for (const row of single.rows) {
                const counts = sums.get(row.key) ?? [0, 0, 0];
                const active = (local.lastDay ?? 0) >= period[0];
                sums.set(row.key, [
                  (counts[0] ?? 0) + row.lines,
                  (counts[1] ?? 0) + (active ? row.added : 0),
                  (counts[2] ?? 0) + (active ? row.removed : 0),
                ]);
              }
            }
            const total = combined.series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0);
            expect(result.rows.reduce((a, r) => a + r.lines, 0)).toBe(total);
            for (const r of result.rows) {
              expect([r.lines, r.added, r.removed]).toEqual(sums.get(r.key));
              expect(r.share).toBe(total ? r.lines / total : 0);
              sums.delete(r.key);
            }
            expect([...sums.values()].flat().every((v) => v === 0)).toBe(true);
          }
        }
  } finally {
    db.$client.close();
  }
});

it('preserves simultaneous commits and the old totals while merging email case variants', () => {
  const db = openDatabase(':memory:');
  try {
    const [p] = fixtures(db);
    if (!p) throw new Error('Missing fixture');
    const cube = dashboardCube(p.data);
    const result = aggregate([cube], { ...options, axis: 'commit', groupBy: 'identity' });
    expect(result.totalLines).toBe(47);
    expect(result.series.map((s) => s.values)).toEqual([
      [0, 12, 12, 12, 12, 23],
      [3, 3, 13, 13, 14, 14],
      [0, 0, 0, 10, 10, 10],
    ]);
    // The former id-based rows had 10 and 4 lines for Ana.
    expect(
      result.rows.map((r) => [r.name, r.lines, r.share, r.added, r.removed, r.commits]),
    ).toEqual([
      ['Ben', 23, 23 / 47, 23, 8, 2],
      ['Ana', 14, 14 / 47, 14, 5, 3],
      ['Dan', 10, 10 / 47, 10, 2, 1],
    ]);
    const exact = aggregate([cube], {
      ...options,
      axis: 'commit',
      period: [first, first],
      commitWindow: [first * DAY, first * DAY],
    });
    expect(exact.commitCount).toBe(2);
    expect(exact.rows.reduce((a, r) => a + r.lines, 0)).toBe(15);
  } finally {
    db.$client.close();
  }
});

it('uses the same email spelling for an unaliased person in both readers', () => {
  const db = openDatabase(':memory:');
  try {
    const [p] = fixtures(db);
    if (!p) throw new Error('Missing fixture');
    const local = dashboardCube({
      ...p.data,
      groups: groupIdentities(p.data.identities, emptyPeopleDoc()),
    });
    for (const cube of [local, p.cube]) {
      const result = aggregate([cube], { ...options, people: peopleResolver(emptyPeopleDoc()) });
      expect(result.rows.find((r) => r.name === 'Ana')?.detail).toBe('a@example.org');
    }
  } finally {
    db.$client.close();
  }
});

it('counts empty commits without inventing an Others subtotal when all series fit', () => {
  const db = openDatabase(':memory:');
  try {
    const [p] = fixtures(db);
    if (!p) throw new Error('Missing fixture');
    // Dan committed on day two but changed only excluded files.
    const local = dashboardCube({
      ...p.data,
      deltas: p.data.deltas.filter((r) => r[1] !== 10),
      churn: p.data.churn.filter((r) => r[1] !== 10),
    });
    const { series, comparison } = aggregate([local], {
      ...options,
      groupBy: 'identity',
      top: 8,
      compare: [first, first + 5],
    });
    expect(series.map((s) => s.key)).not.toContain(OTHERS_KEY);
    expect(comparison?.others).toBeNull();
    expect(comparison?.total.commits).toBe(2);
    expect(comparison?.rows.find((r) => r.name === 'Dan')).toMatchObject({
      a: 0,
      b: 0,
      commits: 1,
    });
  } finally {
    db.$client.close();
  }
});

it('compares the same snapshots from daily and commit rows including simultaneous commits', () => {
  const db = openDatabase(':memory:');
  try {
    const [p] = fixtures(db);
    if (!p) throw new Error('Missing fixture');
    const local = dashboardCube(p.data);
    for (const groupBy of ['person', 'team', 'identity', 'language'] as const) {
      const opts: AggregateOptions = { ...options, groupBy, compare: [first, first + 5] };
      const server = aggregate([p.cube], opts).comparison;
      const single = aggregate([local], {
        ...opts,
        axis: 'commit',
        period: [first, first],
      }).comparison;
      expect(single?.rows.map(({ commits: _, ...row }) => row)).toEqual(server?.rows);
      expect(single?.total).toMatchObject({ a: 25, b: 36, delta: 11 });
      expect(single?.total.commits).toBe(groupBy === 'language' ? undefined : 2);
      expect(
        aggregate([local], { ...opts, filters: { languages: new Set(['Go']) } }).comparison?.total
          .commits,
      ).toBeUndefined();
    }
  } finally {
    db.$client.close();
  }
});

it('counts people after aliases, separates ungrouped identities and leaves unassigned lines out of team metrics', () => {
  expect(concentration([])).toBeNull();
  expect(concentration([1, 0])).toEqual({ top: 1, half: 1, hhi: 1 });
  expect(concentration([3, 3, 3, 3])).toEqual({ top: 0.25, half: 2, hhi: 0.25 });
  const db = openDatabase(':memory:');
  try {
    migrateDatabase(db);
    const { data } = project(db, 1, [0, 1, 2, 3], true);
    const alias = { name: 'Another Ana', email: 'alias@example.org' };
    const people = [
      { ...doc.people[0]!, identities: [identities[0]!, alias] },
      doc.people[1]!,
      { name: 'No team', identities: [{ name: 'Extra', email: 'extra@example.org' }], teams: [] },
    ];
    const ids = [
      ...data.identities.map((id) => (id.id === 9 ? { id: 9, ...alias } : id)),
      { id: 11, ...people[2]!.identities[0]! },
    ];
    const local = dashboardCube({
      ...data,
      identities: ids,
      groups: groupIdentities(ids, { ...doc, people }),
      languages: ['Go'],
      components: ['Backend'],
      deltas: [
        [0, 7, 0, 1],
        [1, 8, 0, 2],
        [2, 9, 0, 1],
        [3, 10, 0, 2],
        [3, 11, 0, 2],
      ],
      churn: [],
    });
    const result = aggregate([local], options);
    expect(result.concentration).toEqual([
      {
        component: 'Backend',
        lines: 8,
        ungrouped: 2,
        unassigned: 4,
        people: { top: 0.25, half: 2, hhi: 0.25 },
        teams: { top: 1, half: 1, hhi: 1 },
      },
    ]);
    expect(aggregate([local], { ...options, groupBy: 'team' }).concentration?.[0]?.teams).toEqual({
      top: 0.5,
      half: 1,
      hhi: 0.5,
    });
    expect(
      aggregate([local], { ...options, period: [first, first] }).concentration?.[0],
    ).toMatchObject({ lines: 1, people: { top: 1, half: 1, hhi: 1 } });
    expect(
      aggregate([local], { ...options, filters: { team: 'u' } }).concentration?.[0],
    ).toMatchObject({ lines: 4, teams: null });
  } finally {
    db.$client.close();
  }
});

it('cross filters components before ranking, comparing and combining identical names', () => {
  const db = openDatabase(':memory:');
  try {
    migrateDatabase(db);
    const projects = [1, 2].map((id) => project(db, id, [0, 1, 2, 3, 4, 5], true));
    const cubes = projects.map((p) => p.cube);
    const locals = projects.map((p) => dashboardCube(p.data));
    const all = aggregate(cubes, { ...options, groupBy: 'component' });
    expect(all.facets.components?.map((f) => f.value).sort()).toEqual(['API', 'Web']);
    expect(all.concentration?.reduce((n, r) => n + r.lines, 0)).toEqual(all.totalLines);
    for (const groupBy of ['component', 'language', 'team', 'person', 'project'] as const) {
      const opts: AggregateOptions = {
        ...options,
        groupBy,
        compare: [first, first + 5],
        filters: {
          components: new Set(['API']),
          languages: new Set(['Go']),
          team: teamKey('Root'),
          projects: new Set([1]),
        },
      };
      const server = aggregate(cubes, opts);
      const local = aggregate([locals[0]!], opts);
      expect(server.totalLines).toBeGreaterThan(0);
      expect(server.totalLines).toBe(server.comparison?.total.b);
      expect(server.concentration).toEqual(local.concentration);
      expect(server.concentration?.map((r) => r.component)).toEqual(['API']);
      expect(server.facets.components).toEqual(local.facets.components);
      expect(server.facets.languages).toEqual(local.facets.languages);
      expect(server.comparison?.total).toEqual(local.comparison?.total);
      expect(server.series.map((s) => s.values)).toEqual(local.series.map((s) => s.values));
      if (groupBy !== 'project') expect(server.comparison).toEqual(local.comparison);
    }
  } finally {
    db.$client.close();
  }
});
