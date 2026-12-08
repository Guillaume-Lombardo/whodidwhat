import { describe, expect, it } from 'vitest';
import {
  bucketFor,
  bucketStart,
  churnBars,
  entitiesOf,
  MAX_SLOTS,
  OTHERS,
  scopeDashboardTeams,
  stackedSeries,
  summaryRows,
} from '../lib/dashboard-model';
import { emptyPeopleDoc, groupIdentities, type PeopleDoc, teamKey } from '../lib/people';
import type { DashboardData } from '../lib/types';

const DAY = 86_400_000;
const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY;

/** Ten people; person i owns 10 * (10 - i) lines, written in commit i. */
function sample(doc: PeopleDoc = emptyPeopleDoc()): DashboardData {
  const people = Array.from({ length: 10 }, (_, i) => ({
    id: i,
    name: `Person ${String(i)}`,
    email: `p${String(i)}@example.com`,
  }));
  const start = day('2024-01-01');
  return {
    analysis: {
      projectId: 1,
      branch: 'main',
      sha: 'a'.repeat(40),
      publishedAt: 0,
      durationMs: 1,
      commits: 10,
    },
    identities: people,
    languages: ['TypeScript', 'Python'],
    commits: {
      time: people.map((_, i) => (start + i * 10) * 86_400),
      sha: people.map((_, i) => `sha${String(i)}`),
      author: people.map((p) => p.id),
      merge: people.map(() => 0),
    },
    deltas: people.map((p, i) => [i, p.id, i % 2, 10 * (10 - i)]),
    churn: people.map((p, i) => [start + i * 10, p.id, i % 2, 10 * (10 - i), i]),
    excludedLines: 0,
    groups: groupIdentities(people, doc),
  };
}

describe('dashboard model', () => {
  it('ranks entities and gives the largest fixed colour slots, whatever N is', () => {
    const data = sample();
    const people = entitiesOf(data, 'person');
    expect(people.map((e) => e.key)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(people.map((e) => e.color)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, null, null]);
    const top3 = stackedSeries(data, 'person', people, 3);
    const top8 = stackedSeries(data, 'person', people, 8);
    expect(top3.map((s) => [s.key, s.color])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
      [OTHERS, null],
    ]);
    // Survivors keep their colour when N changes; never more than 8 slots plus Others.
    expect(top8.slice(0, 3).map((s) => s.color)).toEqual([0, 1, 2]);
    expect(top8).toHaveLength(MAX_SLOTS + 1);
  });

  it('stacks cumulative surviving lines and folds the rest into Others', () => {
    const data = sample();
    const series = stackedSeries(data, 'person', entitiesOf(data, 'person'), 3);
    expect(series[0]?.values).toEqual(new Array(10).fill(100));
    expect(series[1]?.values).toEqual([0, 90, 90, 90, 90, 90, 90, 90, 90, 90]);
    const others = series.at(-1);
    expect(others?.values.at(-1)).toBe(70 + 60 + 50 + 40 + 30 + 20 + 10);
    // Per commit, the stack equals the total surviving lines.
    const total = series.reduce((a, s) => a + (s.values.at(-1) ?? 0), 0);
    expect(total).toBe(550);
    // No Others series when every entity is shown.
    const langs = stackedSeries(data, 'language', entitiesOf(data, 'language'), 8);
    expect(langs.map((s) => s.key)).toEqual([0, 1]);
    // A folded entity with churn but no surviving lines still gets an Others entry.
    const churnOnly = sample();
    churnOnly.deltas = churnOnly.deltas.filter((row) => row[1] === 0);
    expect(stackedSeries(churnOnly, 'person', entitiesOf(churnOnly, 'person'), 3).at(-1)?.key).toBe(
      OTHERS,
    );
  });

  it('buckets churn by period length and keeps only the visible entities', () => {
    expect(bucketFor(0, 60 * DAY)).toBe('day');
    expect(bucketFor(0, 400 * DAY)).toBe('week');
    expect(bucketFor(0, 1000 * DAY)).toBe('month');
    expect(new Date(bucketStart(day('2024-01-10'), 'week')).toISOString()).toBe(
      '2024-01-08T00:00:00.000Z',
    ); // Monday
    expect(new Date(bucketStart(day('2024-02-20'), 'month')).toISOString()).toBe(
      '2024-02-01T00:00:00.000Z',
    );
    const data = sample();
    const all = churnBars(data, 'person', () => true, 0, Number.MAX_SAFE_INTEGER, 'day');
    expect(all).toHaveLength(10);
    expect(all[0]).toEqual({ time: day('2024-01-01') * DAY, added: 100, removed: 0 });
    const onlyFirst = churnBars(
      data,
      'person',
      (k) => k === 0,
      0,
      Number.MAX_SAFE_INTEGER,
      'month',
    );
    expect(onlyFirst).toEqual([{ time: Date.UTC(2024, 0, 1), added: 100, removed: 0 }]);
    // Author dates outside the ownership timeline are clamped into it.
    const early = sample();
    early.churn.push([day('2020-05-05'), 0, 0, 7, 0], [day('2030-01-01'), 0, 0, 5, 0]);
    const clamped = churnBars(early, 'person', () => true, 0, Number.MAX_SAFE_INTEGER, 'day');
    expect(clamped[0]).toEqual({ time: day('2024-01-01') * DAY, added: 107, removed: 0 });
    expect(clamped.at(-1)).toEqual({ time: day('2024-03-31') * DAY, added: 15, removed: 9 });
    // Period limits.
    const period = churnBars(
      data,
      'person',
      () => true,
      day('2024-01-11') * DAY,
      day('2024-01-21') * DAY,
      'day',
    );
    expect(period.map((b) => b.added)).toEqual([90, 80]);
  });

  it('summarises lines at the end of the period and the activity within it', () => {
    const data = sample();
    const people = entitiesOf(data, 'person');
    const rows = summaryRows(
      data,
      'person',
      people,
      day('2024-01-11') * DAY,
      day('2024-01-21') * DAY,
    );
    // Lines owned at commit 2 (end of the period): persons 0, 1, 2.
    expect(rows.map((r) => [r.key, r.lines, r.added, r.commits])).toEqual([
      [0, 100, 0, 0],
      [1, 90, 90, 1],
      [2, 80, 80, 1],
    ]);
    expect(rows[0]?.share).toBeCloseTo(100 / 270);
    // A period between two commits keeps the lines owned at the commit before it.
    const between = summaryRows(
      data,
      'person',
      people,
      day('2024-01-12') * DAY,
      day('2024-01-13') * DAY,
    );
    expect(between.map((r) => [r.key, r.lines, r.commits])).toEqual([
      [0, 100, 0],
      [1, 90, 0],
    ]);
    const langs = summaryRows(
      data,
      'language',
      entitiesOf(data, 'language'),
      0,
      Number.MAX_SAFE_INTEGER,
    );
    expect(langs.map((r) => [r.name, r.lines, r.commits])).toEqual([
      ['TypeScript', 300, null],
      ['Python', 250, null],
    ]);
  });
});

describe('people and teams (read time)', () => {
  const doc = (): PeopleDoc => ({
    ...emptyPeopleDoc(),
    teams: [
      { name: 'Core', parent: null },
      { name: 'Web', parent: null },
    ],
    people: [
      {
        name: 'Duo',
        teams: ['Web', 'Core'],
        identities: [
          { name: 'Person 0', email: 'P0@example.com' },
          { name: 'Person 1', email: 'p1@example.com' },
        ],
      },
      { name: 'Two', teams: ['Core'], identities: [{ name: 'Person 2', email: 'p2@example.com' }] },
      { name: 'Three', teams: [], identities: [{ name: 'Person 3', email: 'p3@example.com' }] },
    ],
  });
  const all = () => (_key: number) => true;
  const end = (data: DashboardData) => (data.commits.time.at(-1) ?? 0) * 1000;

  it('merges identities into people and counts each person in their main team only', () => {
    const data = sample(doc());
    const people = entitiesOf(data, 'person');
    expect(people[0]).toMatchObject({ name: 'Duo', lines: 190, detail: '2 identities' });
    expect(people.find((e) => e.name === 'Two')).toMatchObject({ lines: 80 });
    // Identities in no person stay as they are.
    expect(people.find((e) => e.name === 'Person 9')).toMatchObject({
      lines: 10,
      detail: 'p9@example.com',
    });
    expect(people).toHaveLength(9);
    const teams = entitiesOf(data, 'team');
    expect(teams.map((e) => [e.name, e.lines])).toEqual([
      ['Unassigned', 280],
      ['Web', 190],
      ['Core', 80],
    ]);
  });

  it('rolls up each level without losing rows and filters to a subtree in every grouping', () => {
    const config = doc();
    config.teams[1] = { name: 'Web', parent: 'Core' };
    config.teams.push({ name: 'UI', parent: 'Web' });
    config.people[2] = {
      name: 'Three',
      teams: ['UI'],
      identities: [{ name: 'Person 3', email: 'p3@example.com' }],
    };
    const raw = sample(config);
    const expected = [
      {
        level: '',
        rows: [
          ['Core', 340],
          ['Unassigned', 210],
        ],
      },
      {
        level: teamKey('Core'),
        rows: [
          ['Web', 260],
          ['Unassigned', 210],
          ['Core (direct)', 80],
        ],
      },
      {
        level: teamKey('Web'),
        rows: [
          ['Unassigned', 210],
          ['Web (direct)', 190],
          ['Core (direct)', 80],
          ['UI', 70],
        ],
      },
    ];
    for (const { level, rows } of expected) {
      const data = scopeDashboardTeams(raw, level, '');
      const entities = entitiesOf(data, 'team');
      expect(entities.map(({ name, lines }) => [name, lines])).toEqual(rows);
      const series = stackedSeries(data, 'team', entities, 8);
      expect(
        series[0]?.values.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)),
      ).toEqual([100, 190, 270, 340, 400, 450, 490, 520, 540, 550]);
      const summary = summaryRows(data, 'team', entities, 0, end(data));
      expect(summary.reduce((sum, r) => sum + r.added, 0)).toBe(550);
      expect(summary.reduce((sum, r) => sum + (r.commits ?? 0), 0)).toBe(10);
    }
    const filtered = scopeDashboardTeams(raw, teamKey('Core'), teamKey('Web'));
    for (const dim of ['person', 'team', 'identity', 'language'] as const) {
      const rows = summaryRows(filtered, dim, entitiesOf(filtered, dim), 0, end(filtered));
      expect(rows.reduce((sum, row) => sum + row.lines, 0)).toBe(260);
      expect(rows.reduce((sum, row) => sum + row.added, 0)).toBe(260);
      expect(rows.reduce((sum, row) => sum + (row.commits ?? 0), 0)).toBe(
        dim === 'language' ? 0 : 3,
      );
    }
  });

  it('keeps every total unchanged whatever the grouping', () => {
    const data = sample(doc());
    const total = (dim: 'person' | 'team' | 'identity' | 'language') =>
      entitiesOf(data, dim).reduce((a, e) => a + e.lines, 0);
    expect(
      new Set(['person', 'team', 'identity', 'language'].map((d) => total(d as never))),
    ).toEqual(new Set([550]));
    for (const dim of ['person', 'team', 'identity'] as const) {
      const rows = summaryRows(data, dim, entitiesOf(data, dim), 0, end(data));
      expect(rows.reduce((a, r) => a + r.lines, 0)).toBe(550);
      expect(rows.reduce((a, r) => a + r.added, 0)).toBe(550);
      expect(rows.reduce((a, r) => a + (r.commits ?? 0), 0)).toBe(10);
      const bars = churnBars(data, dim, all(), 0, end(data) + DAY, 'month');
      expect(bars.reduce((a, b) => a + b.added, 0)).toBe(550);
      const series = stackedSeries(data, dim, entitiesOf(data, dim), 3);
      expect(series.reduce((a, s) => a + (s.values.at(-1) ?? 0), 0)).toBe(550);
    }
    const duo = summaryRows(data, 'person', entitiesOf(data, 'person'), 0, end(data)).find(
      (r) => r.name === 'Duo',
    );
    expect(duo).toMatchObject({ lines: 190, commits: 2, share: 190 / 550 });
  });
});
