import { teamHierarchy, teamMatches, teamRollup } from './team-hierarchy';
import type { DashboardData } from './types';

/**
 * Pure transformations behind the single-project dashboard (no chart library here, so they are
 * unit-tested): series of surviving lines per person or language, the "others" fold, churn
 * buckets and the summary table, all for the same filters and period.
 */

/**
 * `person`: the viewer's people (aliases applied), `team`: their main team, `identity`: the
 * mailmapped identities of the analysis, `language`.
 */
export type Dimension = 'person' | 'team' | 'identity' | 'language';

/** Project the original team indexes to the selected level and filter all chart inputs alike. */
export function scopeDashboardTeams(
  data: DashboardData,
  level: string,
  filter: string,
): DashboardData {
  const { groups } = data;
  const hierarchy = teamHierarchy(groups.hierarchy);
  const rollup = teamRollup(hierarchy, level);
  const teams: typeof groups.teams = [];
  const indexes = new Map<string, number>();
  const slots = groups.teams.map((team) => {
    const bucket = rollup.get(team.key) ?? team;
    const i = indexes.get(bucket.key);
    if (i !== undefined) return i;
    const slot = teams.push(bucket) - 1;
    indexes.set(bucket.key, slot);
    return slot;
  });
  const result = {
    ...data,
    groups: { ...groups, teams, team: groups.team.map((i) => slots[i] ?? -2) },
  };
  if (filter === '') return result;
  const allowed = new Set(
    data.identities.flatMap(({ id }, i) => {
      const team = groups.teams[groups.team[i] ?? -1];
      return team && teamMatches(hierarchy, team.key, filter) ? [id] : [];
    }),
  );
  const matches = (id: number | undefined) => allowed.has(id ?? -1);
  return {
    ...result,
    identities: data.identities.filter(({ id }) => matches(id)),
    groups: {
      ...result.groups,
      person: groups.person.filter((_, i) => matches(data.identities[i]?.id)),
      team: result.groups.team.filter((_, i) => matches(data.identities[i]?.id)),
    },
    deltas: data.deltas.filter((row) => matches(row[1])),
    churn: data.churn.filter((row) => matches(row[1])),
    commits: { ...data.commits, author: data.commits.author.map((id) => (matches(id) ? id : -1)) },
  };
}

/** Entity key of an ownership or churn row under `dim` (-2 when unknown). */
export function keyOf(
  data: DashboardData,
  dim: Dimension,
): (identity: number | undefined, lang: number | undefined) => number {
  if (dim === 'language') return (_i, lang) => lang ?? -2;
  if (dim === 'identity') return (identity) => identity ?? -2;
  const position = new Map(data.identities.map((p, i) => [p.id, i]));
  const of = dim === 'person' ? data.groups.person : data.groups.team;
  return (identity) => of[position.get(identity ?? -1) ?? -1] ?? -2;
}

/** Whether commits are counted for `dim` (every dimension made of people). */
export const countsCommits = (dim: Dimension) => dim !== 'language';

/** Categorical slots in fixed order; a ninth entity is never a new hue, it folds into Others. */
export const MAX_SLOTS = 8;
export const OTHERS = -1;

export interface Entity {
  /** Identity id, person or team index (DashboardData.groups), or language index. */
  key: number;
  name: string;
  /** Email for a person. */
  detail: string | null;
  /** Surviving lines at the analysed head. */
  lines: number;
  /** Color slot (0..7) among the largest entities, fixed whatever N is; null beyond. */
  color: number | null;
}

/** Every entity of the dimension, largest first (ties by name, so the order is stable). */
export function entitiesOf(data: DashboardData, dim: Dimension): Entity[] {
  const key = keyOf(data, dim);
  const lines = new Map<number, number>();
  for (const row of data.deltas) {
    const k = key(row[1], row[2]);
    lines.set(k, (lines.get(k) ?? 0) + (row[3] ?? 0));
  }
  const base =
    dim === 'identity'
      ? data.identities.map((p) => ({ key: p.id, name: p.name, detail: p.email }))
      : dim === 'person'
        ? data.groups.people.map((p, key) => ({ key, name: p.name, detail: p.detail }))
        : dim === 'team'
          ? data.groups.teams.map((t, key) => ({ key, name: t.name, detail: null }))
          : data.languages.map((name, key) => ({ key, name, detail: null }));
  const active = dim === 'person' ? data.groups.person : dim === 'team' ? data.groups.team : null;
  const present = active && new Set(active);
  return base
    .filter((e) => !present || present.has(e.key))
    .map((e) => ({ ...e, lines: lines.get(e.key) ?? 0 }))
    .sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name))
    .map((e, rank) => ({ ...e, color: rank < MAX_SLOTS ? rank : null }));
}

export interface Series {
  /** Entity key, or OTHERS. */
  key: number;
  name: string;
  color: number | null;
  /** Surviving lines after each first-parent commit (index = commit idx). */
  values: number[];
}

/**
 * Stacked series: the `topN` largest entities (with surviving lines at some point) plus one
 * "Others" series holding everything else, only when it is not empty.
 */
export function stackedSeries(
  data: DashboardData,
  dim: Dimension,
  entities: Entity[],
  topN: number,
): Series[] {
  const n = data.commits.time.length;
  const shown = entities.filter((e) => e.color !== null).slice(0, Math.min(topN, MAX_SLOTS));
  const slotOf = new Map(shown.map((e, i) => [e.key, i]));
  const series: Series[] = shown.map((e) => ({
    key: e.key,
    name: e.name,
    color: e.color,
    values: new Array<number>(n).fill(0),
  }));
  const others: Series = {
    key: OTHERS,
    name: 'Others',
    color: null,
    values: new Array<number>(n).fill(0),
  };
  // Others exists as soon as a folded entity owns lines or has churn (its legend entry controls
  // both charts).
  const key = keyOf(data, dim);
  let othersUsed = data.churn.some((row) => !slotOf.has(key(row[1], row[2])));
  for (const row of data.deltas) {
    const [idx, identity, lang, delta] = row;
    if (idx === undefined || delta === undefined || idx < 0 || idx >= n) continue;
    const slot = slotOf.get(key(identity, lang));
    const target = slot === undefined ? others : series[slot];
    if (!target) continue;
    if (target === others) othersUsed = true;
    target.values[idx] = (target.values[idx] ?? 0) + delta;
  }
  const all = othersUsed ? [...series, others] : series;
  for (const s of all) {
    let total = 0;
    s.values = s.values.map((d) => (total += d));
  }
  return all;
}

export type Bucket = 'day' | 'week' | 'month';

const DAY_MS = 86_400_000;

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

/**
 * Churn is dated by author date; days outside the ownership timeline (first to last first-parent
 * commit) are clamped into it, so both charts share their bounds (PLAN §2).
 */
export function churnDay(data: DashboardData, day: number): number {
  const t = data.commits.time;
  if (t.length === 0) return day;
  const first = Math.floor((t[0] ?? 0) / 86_400);
  const last = Math.floor((t[t.length - 1] ?? 0) / 86_400);
  return Math.min(Math.max(day, first), last);
}

export interface ChurnBar {
  /** Bucket start (epoch ms, UTC). */
  time: number;
  added: number;
  removed: number;
}

/**
 * Lines added and removed per bucket in `[startMs, endMs]`, counting only the entities `visible`
 * keeps (the legend selection, OTHERS standing for every entity outside the shown series).
 */
export function churnBars(
  data: DashboardData,
  dim: Dimension,
  visible: (key: number) => boolean,
  startMs: number,
  endMs: number,
  bucket: Bucket,
): ChurnBar[] {
  const key = keyOf(data, dim);
  const bars = new Map<number, ChurnBar>();
  for (const [rawDay, identity, lang, added, removed] of data.churn) {
    if (rawDay === undefined) continue;
    const day = churnDay(data, rawDay);
    const time = day * DAY_MS;
    if (time + DAY_MS <= startMs || time > endMs) continue;
    if (!visible(key(identity, lang))) continue;
    const start = bucketStart(day, bucket);
    const bar = bars.get(start) ?? { time: start, added: 0, removed: 0 };
    bar.added += added ?? 0;
    bar.removed += removed ?? 0;
    bars.set(start, bar);
  }
  return [...bars.values()].sort((a, b) => a.time - b.time);
}

export interface SummaryRow {
  key: number;
  name: string;
  detail: string | null;
  color: number | null;
  /** Surviving lines at the end of the period. */
  lines: number;
  share: number;
  added: number;
  removed: number;
  /** First-parent commits authored in the period (null for languages). */
  commits: number | null;
}

/** First-parent commit range covered by `[startMs, endMs]` (inclusive), null when empty. */
export function commitRange(
  data: DashboardData,
  startMs: number,
  endMs: number,
): [number, number] | null {
  const t = data.commits.time;
  let first = -1;
  let last = -1;
  for (let i = 0; i < t.length; i++) {
    const ms = (t[i] ?? 0) * 1000;
    if (ms < startMs || ms > endMs) continue;
    if (first === -1) first = i;
    last = i;
  }
  return first === -1 ? null : [first, last];
}

/**
 * One row per entity with surviving lines at the end of the period or activity in it, largest
 * first: lines owned at the period's last commit, share of the total, churn and commits in it.
 */
export function summaryRows(
  data: DashboardData,
  dim: Dimension,
  entities: Entity[],
  startMs: number,
  endMs: number,
): SummaryRow[] {
  const range = commitRange(data, startMs, endMs);
  // Lines owned at the end of the period: after the last commit at or before it, even when the
  // period itself holds no commit.
  let lastIdx = -1;
  data.commits.time.forEach((t, i) => {
    if (t * 1000 <= endMs) lastIdx = i;
  });
  const keyFn = keyOf(data, dim);
  const lines = new Map<number, number>();
  for (const [idx, identity, lang, delta] of data.deltas) {
    if (idx === undefined || idx > lastIdx) continue;
    const key = keyFn(identity, lang);
    lines.set(key, (lines.get(key) ?? 0) + (delta ?? 0));
  }
  const churn = new Map<number, { added: number; removed: number }>();
  for (const [rawDay, identity, lang, added, removed] of data.churn) {
    if (rawDay === undefined) continue;
    const time = churnDay(data, rawDay) * DAY_MS;
    if (time + DAY_MS <= startMs || time > endMs) continue;
    const key = keyFn(identity, lang);
    const c = churn.get(key) ?? { added: 0, removed: 0 };
    c.added += added ?? 0;
    c.removed += removed ?? 0;
    churn.set(key, c);
  }
  const commits = new Map<number, number>();
  if (countsCommits(dim) && range) {
    for (let i = range[0]; i <= range[1]; i++) {
      const author = data.commits.author[i];
      if (author === undefined) continue;
      const key = keyFn(author, undefined);
      commits.set(key, (commits.get(key) ?? 0) + 1);
    }
  }
  const total = [...lines.values()].reduce((a, b) => a + b, 0);
  return entities
    .map((e) => {
      const owned = lines.get(e.key) ?? 0;
      const c = churn.get(e.key);
      return {
        key: e.key,
        name: e.name,
        detail: e.detail,
        color: e.color,
        lines: owned,
        share: total > 0 ? owned / total : 0,
        added: c?.added ?? 0,
        removed: c?.removed ?? 0,
        commits: countsCommits(dim) ? (commits.get(e.key) ?? 0) : null,
      };
    })
    .filter((r) => r.lines !== 0 || r.added !== 0 || r.removed !== 0 || (r.commits ?? 0) > 0)
    .sort((a, b) => b.lines - a.lines || b.added - a.added || a.name.localeCompare(b.name));
}
