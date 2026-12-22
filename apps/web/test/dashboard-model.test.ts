import { describe, expect, it } from 'vitest';
import { areaChart, pointTimes } from '../components/dashboard/common';
import { zoomPeriod } from '../components/dashboard/period';
import { LIGHT } from '../components/dashboard/theme';
import {
  bucketFor,
  timeWindow,
  bucketStart,
  aggregate,
  dashboardCube,
  visibleSummary,
  MAX_SLOTS,
  OTHERS_KEY,
  type AggregateOptions,
} from '../lib/aggregate';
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

function view(data: DashboardData, options: Partial<AggregateOptions> = {}) {
  return aggregate([dashboardCube(data)], {
    groupBy: 'person',
    axis: 'commit',
    bucket: 'day',
    period: null,
    top: 8,
    teams: data.groups.hierarchy,
    filters: {},
    ...options,
  });
}

it('keeps ranked colours, cumulative lines and a shared Others legend entry', () => {
  const data = sample();
  const top3 = view(data, { top: 3 });
  const top8 = view(data);
  expect(top3.series.map((s) => [s.name, s.slot])).toEqual([
    ['Person 0', 0],
    ['Person 1', 1],
    ['Person 2', 2],
    ['Others', null],
  ]);
  expect(top8.series.slice(0, 3)).toEqual(top3.series.slice(0, 3));
  expect(top8.series).toHaveLength(MAX_SLOTS + 1);
  expect(top3.series[0]?.values).toEqual(new Array(10).fill(100));
  expect(top3.series[1]?.values).toEqual([0, 90, 90, 90, 90, 90, 90, 90, 90, 90]);
  expect(top3.series.at(-1)?.values.at(-1)).toBe(280);
  expect(top3.totalLines).toBe(550);
  const shown = visibleSummary(top3, new Set([OTHERS_KEY]));
  expect(shown.periodTotal).toBe(270);
  expect(shown.rows[0]?.share).toBe(100 / 550);
  expect(shown.bars.map((b) => b.added)).toEqual([100, 90, 80]);
  data.deltas = data.deltas.slice(0, 1);
  expect(view(data, { top: 3 }).series.at(-1)?.key).toBe(OTHERS_KEY);
});

it('counts empty commits without giving their authors a colour slot', () => {
  const data = sample();
  data.deltas = [];
  data.churn = [];
  const result = view(data);
  expect(result.series).toEqual([]);
  expect(result.rows).toHaveLength(10);
  expect(result.commitCount).toBe(10);
  expect(result.rows.every((r) => r.commits === 1 && r.lines === 0)).toBe(true);
});

it('buckets churn and clamps outlier dates to this project', () => {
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

  const early = sample();
  early.churn.push([day('2020-05-05'), 0, 0, 7, 0], [day('2030-01-01'), 0, 0, 5, 0]);
  const { bars } = visibleSummary(view(early), new Set());
  expect(bars).toHaveLength(10);
  expect(bars[0]).toEqual({ time: day('2024-01-01') * DAY, added: 107, removed: 0 });
  expect(bars.at(-1)).toEqual({ time: day('2024-03-31') * DAY, added: 15, removed: 9 });
  const period = view(data, { period: [day('2024-01-11'), day('2024-01-21')] });
  expect(visibleSummary(period, new Set()).bars.map((b) => b.added)).toEqual([90, 80]);
  expect(period.rows.map((r) => [r.lines, r.commits])).toEqual([
    [100, 0],
    [90, 1],
    [80, 1],
  ]);
  expect(period.rows[0]?.share).toBe(100 / 270);
  const gap = view(data, { period: [day('2024-01-12'), day('2024-01-13')] });
  expect(gap.rows.map((r) => [r.lines, r.commits])).toEqual([
    [100, 0],
    [90, 0],
  ]);
  const languages = view(data, { groupBy: 'language' });
  expect(languages.rows.map((r) => [r.name, r.lines, r.commits])).toEqual([
    ['TypeScript', 300, undefined],
    ['Python', 250, undefined],
  ]);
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
  it('merges identities into people and counts each person in their main team only', () => {
    const data = sample(doc());
    const people = view(data).rows;
    expect(people[0]).toMatchObject({ name: 'Duo', lines: 190, detail: '2 identities' });
    expect(people.find((e) => e.name === 'Two')).toMatchObject({ lines: 80 });
    // Identities in no person stay as they are.
    expect(people.find((e) => e.name === 'Person 9')).toMatchObject({
      lines: 10,
      detail: 'p9@example.com',
    });
    expect(people).toHaveLength(9);
    const teams = view(data, { groupBy: 'team' }).rows;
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
      const { series, rows: summary } = view(raw, { groupBy: 'team', teamLevel: level });
      expect(summary.map(({ name, lines }) => [name, lines])).toEqual(rows);
      expect(
        series[0]?.values.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)),
      ).toEqual([100, 190, 270, 340, 400, 450, 490, 520, 540, 550]);

      expect(summary.reduce((sum, r) => sum + r.added, 0)).toBe(550);
      expect(summary.reduce((sum, r) => sum + (r.commits ?? 0), 0)).toBe(10);
    }

    for (const dim of ['person', 'team', 'identity', 'language'] as const) {
      const { rows } = view(raw, {
        groupBy: dim,
        teamLevel: teamKey('Core'),
        filters: { team: teamKey('Web') },
      });
      expect(rows.reduce((sum, row) => sum + row.lines, 0)).toBe(260);
      expect(rows.reduce((sum, row) => sum + row.added, 0)).toBe(260);
      expect(rows.reduce((sum, row) => sum + (row.commits ?? 0), 0)).toBe(
        dim === 'language' ? 0 : 3,
      );
    }
  });

  it('keeps every total unchanged whatever the grouping', () => {
    const data = sample(doc());
    for (const groupBy of ['person', 'team', 'identity', 'language'] as const) {
      const result = view(data, { groupBy, top: 3 });
      expect(result.totalLines).toBe(550);
      expect(result.rows.reduce((a, r) => a + r.added, 0)).toBe(550);
      expect(result.series.reduce((a, s) => a + (s.values.at(-1) ?? 0), 0)).toBe(550);
      expect(result.commitCount).toBe(10);
    }
    expect(view(data).rows.find((r) => r.name === 'Duo')).toMatchObject({
      lines: 190,
      commits: 2,
      share: 190 / 550,
    });
  });
});

it('keeps the first partial week and includes the end day of a time zoom', () => {
  const xs = [5 * DAY - 1, 12 * DAY - 1, 19 * DAY - 1];
  expect(timeWindow(xs, DAY, 0, 50)).toEqual([DAY, 11 * DAY - 1]);
  expect(timeWindow(xs, DAY, 25, 75)).toEqual([5 * DAY, 15 * DAY - 1]);
  // Drag a two-day selection just short of one day to the right.
  const pct = (offset: number) => (100 * offset) / (18 * DAY - 1);
  expect(timeWindow(xs, DAY, pct(0.9 * DAY), pct(2.9 * DAY - 1))).toEqual([2 * DAY, 4 * DAY - 1]);
});

describe('combined slider on a ten-day timeline', () => {
  const timeline: [number, number] = [0, 9 * DAY];
  const xs = [10 * DAY - 1];
  // Each pair gives the requested dates and the positions of their visible handles.
  describe.each([
    ['open', -Infinity, Infinity, 0, 100],
    ['interior', 2, 7, 20, 80],
    ['at the edge', 0, 9, 0, 100],
    ['hidden by a filter', -1, 10, 0, 100],
  ] as const)('%s', (_, from, to, start, end) => {
    const zoom = (a: number, b: number) =>
      zoomPeriod(xs, timeline, [from * DAY, to * DAY], a, b)?.map((ms) => Math.floor(ms / DAY));
    it('moves the right handle and preserves the left bound', () => {
      expect(zoom(start, 60)).toEqual([from, 5]);
    });
    it('moves the left handle and preserves the right bound', () => {
      expect(zoom(40, end)).toEqual([4, to]);
    });
  });
  it('opens each side when moving its handle from the interior to the edge', () => {
    const requested: [number, number] = [2 * DAY, 7 * DAY];
    expect(zoomPeriod(xs, timeline, requested, 0, 80)).toEqual([-Infinity, 8 * DAY - 1]);
    expect(zoomPeriod(xs, timeline, requested, 20, 100)).toEqual([2 * DAY, Infinity]);
    expect(zoomPeriod(xs, timeline, requested, 0, 100)).toBeNull();
  });
});

it('keeps daily detail for a local one-week zoom into a long history', () => {
  const data = sample();
  const last = day('2024-01-01');
  const days = [
    last - 7300,
    last - 100,
    last - 50,
    ...Array.from({ length: 7 }, (_, i) => last - 6 + i),
  ];
  data.commits.time = days.map((d) => d * 86400);
  data.churn.forEach((row, i) => {
    row[0] = days[i] ?? last;
  });
  const result = view(data, { axis: 'time', bucket: 'auto', period: [last - 6, last] });
  expect(result.bucket).toBe('day');
  expect(visibleSummary(result, new Set()).bars).toHaveLength(7);
  expect(result.series[3]?.values.slice(-7)).toEqual(new Array(7).fill(70));
});

it('draws a marker when a whole history fits in one time bucket', () => {
  const data = sample();
  const start = day('2024-01-01') * 86400;
  data.commits.time = data.commits.time.map((_, i) => start + i * 3600);
  // A churn-only author's zero would place a marker over the previous owner.
  data.deltas = data.deltas.slice(0, 1);
  const result = view(data, { axis: 'time' });
  const series = result.series.map((s, i) => ({ ...s, id: String(i), color: LIGHT.others }));
  const chart = areaChart(result, series, pointTimes(result), LIGHT, new Set(), null);
  expect(chart.series).toMatchObject([
    { symbol: 'circle', showSymbol: true },
    ...series.slice(1).map(() => ({ symbol: 'none', showSymbol: false })),
  ]);
});

it.each([
  ['day', 3, 0, 1, 2],
  ['day', 2, 0, 0, 1],
  ['day', 3, 1, 1, 2],
  ['day', 3, 2, 2, 3],
  ['week', 3, 0, 1, 2],
  ['month', 3, 1, 1, 2],
  ['week', 10, 4, 14, 2],
  ['month', 10, 4, 35, 5],
  ['month', 10, 0, 72, 10],
] as const)(
  'ends %s ownership for %i commits on days %i to %i at %i lines',
  (bucket, count, from, to, total) => {
    const data = sample();
    const first = day('2025-01-01');
    const days = Array.from({ length: count }, (_, i) => first + (count === 10 ? i * 8 : i));
    data.commits.time = days.map((d) => d * 86400);
    data.deltas = days.map((_, i) => [i, i, 0, 1]);
    data.churn = days.map((d, i) => [d, i, 0, 1, 0]);
    const result = view(data, { axis: 'time', period: [first + from, first + to], bucket, top: 1 });
    const summary = visibleSummary(result, new Set());
    expect(summary.periodTotal).toBe(total);
    expect(summary.bars.reduce((sum, b) => sum + b.added, 0)).toBe(
      days.filter((d) => d >= first + from && d <= first + to).length,
    );
    const series = result.series.map((s, i) => ({ ...s, id: String(i), color: LIGHT.others }));
    const xs = pointTimes(result);
    const start = (first + from) * DAY;
    const end = (first + to + 1) * DAY - 1;
    const chart = areaChart(result, series, xs, LIGHT, new Set());
    const points = chart.series as { data: number[][] }[];
    expect(points.map((s) => s.data.find(([x]) => x === end)?.[1])).toEqual([1, total - 1]);
    expect(chart.dataZoom).toMatchObject(Array(2).fill({ startValue: start, endValue: end }));
    const lo = first * DAY;
    const hi = ((days.at(-1) ?? first) + 1) * DAY - 1;
    expect(chart.xAxis).toMatchObject({ min: lo, max: hi });
    const pct = (x: number) => (100 * (x - lo)) / (hi - lo);
    expect(timeWindow(xs, lo, pct(start), pct(end))).toEqual([start, end]);
    if (from === to)
      expect(points.map((s) => s.data.find(([x]) => x === start)?.[1])).toEqual([1, total - 1]);
  },
);

it('keeps the exact commit zoom between two points on the same day', () => {
  const data = sample();
  const start = day('2025-01-01') * 86400;
  data.commits.time = data.commits.time.map((_, i) => start + i * 3600);
  const range: [number, number] = [(start + 3600) * 1000, (start + 7200) * 1000];
  const result = view(data, { commitWindow: range });
  const series = result.series.map((s, i) => ({ ...s, id: String(i), color: LIGHT.others }));
  const chart = areaChart(
    result,
    series,
    pointTimes(result),
    LIGHT,
    new Set(),
    range,
    data.commits,
  );
  expect(chart.dataZoom).toMatchObject(
    Array(2).fill({ startValue: 1, endValue: 2, filterMode: 'none' }),
  );
});
