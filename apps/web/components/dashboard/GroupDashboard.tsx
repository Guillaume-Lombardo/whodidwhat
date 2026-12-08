'use client';

import * as Popover from '@radix-ui/react-popover';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AggregateData, AggregateSeries, BucketChoice, Facet, GroupBy } from '@/lib/aggregate';
import { teamKey, UNASSIGNED_KEY } from '@/lib/people';
import { selectionSearch } from '@/lib/selection';
import type { AggregateProject, AggregateView, ProjectLookup } from '@/lib/types';
import { needsLaunch, useBulkLaunch } from '../analysis/bulk';
import {
  type BranchStatus,
  isActive,
  Progress,
  StatusBadge,
  useAnalysisStatuses,
} from '../analysis/status';
import { ApiError, apiFetch, isSessionEnded } from '../fetch-json';
import { Alert, Button, Card, Checkbox, cx, Spinner } from '../ui';
import {
  axisStyle,
  bucketLabel,
  churnChart,
  compact,
  DateField,
  DAY_MS,
  dateFmt,
  escapeHtml,
  isoDay,
  Segmented,
  swatch,
  tooltipStyle,
  useRefreshRulesFooter,
  whole,
} from './common';
import { type ChartOption, EChart } from './EChart';
import { TeamSelect } from './TeamSelect';
import { type ChartTheme, slotColor, useChartTheme } from './theme';

type Load =
  | { state: 'loading' }
  | { state: 'error'; error: ApiError }
  | { state: 'session_ended' }
  | { state: 'loaded'; view: AggregateView };

const TOP_CHOICES = [3, 5, 8] as const;
const GROUP_LABELS: Record<GroupBy, [string, string, string]> = {
  // [toolbar, chart title, table column]
  person: ['People', 'person', 'Person'],
  team: ['Teams', 'team', 'Team'],
  identity: ['Identities', 'git identity', 'Identity'],
  language: ['Languages', 'language', 'Language'],
  project: ['Projects', 'project', 'Project'],
  group: ['Groups', 'GitLab group', 'Group'],
};

interface Filters {
  lang: string[];
  project: string[];
  group: string[];
}
const NO_FILTERS: Filters = { lang: [], project: [], group: [] };

/**
 * Aggregated dashboard of several projects: every project is checked with the viewer's token on
 * each read; the ready ones are combined, the others are listed with what they are waiting for.
 */
export function GroupDashboard({
  instance,
  entries,
  ignored,
}: {
  instance: string;
  entries: { id: number; branch: string }[];
  /** Entries of the link without a branch (left out). */
  ignored: number;
}) {
  const selection = selectionSearch('', entries, instance);
  const [by, setBy] = useState<GroupBy>('person');
  const [teamLevel, setTeamLevel] = useState('');
  const [teamFilter, setTeamFilter] = useState('');
  const [top, setTop] = useState<number>(8);
  const [bucket, setBucket] = useState<BucketChoice>('auto');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [period, setPeriod] = useState<[number, number] | null>(null);
  const [round, setRound] = useState(0);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [names, setNames] = useState<Map<number, string>>(new Map());
  const [sessionEnded, setSessionEnded] = useState(false);
  const onSessionEnded = useCallback(() => setSessionEnded(true), []);

  useEffect(() => {
    apiFetch<ProjectLookup[]>(`/api/gitlab/projects/lookup${selection}`)
      .then((list) =>
        setNames(
          new Map(
            list.flatMap((r) => (r.project ? [[r.id, r.project.nameWithNamespace] as const] : [])),
          ),
        ),
      )
      .catch(() => undefined); // names only; the data route reports access itself
  }, [selection]);

  const query = useMemo(() => {
    const params = new URLSearchParams(selection.slice(1));
    params.set('by', by);
    params.set('top', String(top));
    params.set('bucket', bucket);
    if (by === 'team' && teamLevel) params.set('teamLevel', JSON.stringify(teamLevel));
    if (teamFilter) params.set('team', JSON.stringify(teamFilter));
    if (period) {
      params.set('from', isoDay(period[0]));
      params.set('to', isoDay(period[1]));
    }
    for (const [name, values] of Object.entries(filters) as [keyof Filters, string[]][])
      for (const v of values) params.append(name, v);
    return `?${params.toString()}`;
  }, [selection, by, top, bucket, period, filters, teamLevel, teamFilter]);

  useEffect(() => {
    let cancelled = false;
    setRefreshing(true);
    apiFetch<AggregateView>(`/api/analyses/aggregate${query}`)
      .then((view) => {
        if (cancelled) return;
        const data = view.data;
        if (
          data &&
          teamFilter &&
          teamFilter !== UNASSIGNED_KEY &&
          !data.teams.some((t) => teamKey(t.name) === teamFilter)
        )
          setTeamFilter('');
        if (data?.groupBy === 'team') setTeamLevel(data.teamLevel);
        setLoad({ state: 'loaded', view });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isSessionEnded(err)) setLoad({ state: 'session_ended' });
        else
          setLoad({
            state: 'error',
            error:
              err instanceof ApiError
                ? err
                : new ApiError(0, 'error', 'The dashboard could not be loaded.'),
          });
      })
      .finally(() => {
        if (!cancelled) setRefreshing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [query, round, teamFilter]);

  // Live statuses of the selection: progress of the missing projects, and a new read of the
  // aggregate whenever one more becomes ready.
  const statuses = useAnalysisStatuses(instance, entries, onSessionEnded);
  const bulk = useBulkLaunch(statuses, entries);
  const view = load.state === 'loaded' ? load.view : null;
  const included = view?.projects.find((project) => project.included);
  useRefreshRulesFooter(included?.status);
  const liveStatus = useCallback(
    (p: AggregateProject): AggregateProject['status'] => {
      // A refusal from the aggregate read wins (the status route would refuse the same way).
      if (p.status.state === 'denied') return p.status;
      return statuses.get(p.id, p.branch) ?? p.status;
    },
    [statuses],
  );
  // Read the aggregate again when a project's readiness, head or access differs from the one
  // read (once per difference: the two reads may briefly disagree).
  const liveSig = entries.map((e) => accessSig(statuses.get(e.id, e.branch))).join('|');
  const viewSig = view
    ? view.projects
        .map((p) => (p.included || p.status.state === 'denied' ? accessSig(p.status) : 'o'))
        .join('|')
    : null;
  const requested = useRef<string | null>(null);
  useEffect(() => {
    if (viewSig === null || liveSig.includes('?')) return;
    if (liveSig === viewSig) {
      requested.current = null; // in agreement: a later difference reads again
      return;
    }
    if (liveSig === requested.current) return;
    requested.current = liveSig;
    setRound((r) => r + 1);
  }, [liveSig, viewSig]);

  if (sessionEnded || load.state === 'session_ended')
    return (
      <Alert>
        Your session has ended.{' '}
        <button className="font-medium underline" onClick={() => window.location.reload()}>
          Sign in again
        </button>
      </Alert>
    );

  const projects = view?.projects ?? [];
  const nameOf = (p: AggregateProject) => names.get(p.id) ?? p.path ?? `Project #${String(p.id)}`;
  const toLaunch = projects.flatMap((p) =>
    needsLaunch(liveStatus(p)?.state) ? [{ id: p.id, branch: p.branch }] : [],
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <Link
            href={`/${selection}`}
            className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
          >
            ← Selection
          </Link>
          <h1 className="mt-1 text-xl font-semibold tracking-tight">
            {entries.length} projects combined
          </h1>
          <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">
            Each project&apos;s lines are carried forward between its commits, then summed per{' '}
            {view?.data?.bucket ?? 'period'}.
          </p>
        </div>
        {refreshing && load.state === 'loaded' && <Spinner label="Updating" />}
      </div>

      {ignored > 0 && (
        <Alert tone="warning">
          {ignored === 1
            ? '1 project of the link has'
            : `${String(ignored)} projects of the link have`}{' '}
          no branch and {ignored === 1 ? 'is' : 'are'} left out. Pick its branch in the selection.
        </Alert>
      )}

      {load.state === 'loading' && (
        <Card className="flex h-64 items-center justify-center">
          <Spinner label="Checking access to every project and combining the analyses" />
        </Card>
      )}
      {load.state === 'error' && (
        <Alert>
          {load.error.message}{' '}
          <button className="font-medium underline" onClick={() => setRound((r) => r + 1)}>
            Try again
          </button>
        </Alert>
      )}

      {view && (
        <Coverage
          projects={projects}
          nameOf={nameOf}
          liveStatus={liveStatus}
          toLaunch={toLaunch}
          bulk={bulk}
          selection={selection}
        />
      )}

      {view && view.data === null && (
        <Card className="p-8 text-center text-sm text-zinc-600 dark:text-zinc-400">
          No project of the selection is ready yet: the charts appear as soon as one is.
        </Card>
      )}
      {view?.data && (
        <Charts
          key={JSON.stringify([view.data.groupBy, view.data.teamLevel, view.data.teamFilter])}
          data={view.data}
          by={by}
          teamLevel={teamLevel}
          teamFilter={teamFilter}
          onTeamLevel={setTeamLevel}
          onTeamFilter={setTeamFilter}
          top={top}
          bucket={bucket}
          filters={filters}
          period={period}
          onBy={setBy}
          onTop={setTop}
          onBucket={setBucket}
          onFilters={setFilters}
          onPeriod={setPeriod}
        />
      )}
    </div>
  );
}

/** Identify the published analysis in a status, including replacements at the same head. */
function accessSig(s: BranchStatus | undefined): string {
  if (!s) return '?';
  if (s.state === 'ready') return `r:${s.sha}:${String(s.publishedAt)}`;
  return s.state === 'denied' ? 'd' : 'o';
}

type ProjectState = 'included' | 'computing' | 'to_compute' | 'failed' | 'denied' | 'checking';

function projectState(p: AggregateProject, status: BranchStatus): ProjectState {
  if (p.included) return 'included';
  if (status.state === 'denied') return 'denied';
  if (isActive(status)) return 'computing';
  if (status.state === 'failed') return 'failed';
  if (needsLaunch(status.state)) return 'to_compute';
  return 'checking'; // ready since this read: the next one includes it
}

/** Which projects are in the charts, and why the others are not. */
function Coverage({
  projects,
  nameOf,
  liveStatus,
  toLaunch,
  bulk,
  selection,
}: {
  projects: AggregateProject[];
  nameOf: (p: AggregateProject) => string;
  liveStatus: (p: AggregateProject) => BranchStatus;
  toLaunch: { id: number; branch: string }[];
  bulk: ReturnType<typeof useBulkLaunch>;
  selection: string;
}) {
  const included = projects.filter((p) => p.included).length;
  const out = projects.filter((p) => !p.included);
  const [open, setOpen] = useState(false);
  const counts = new Map<ProjectState, number>();
  for (const p of out) {
    const s = projectState(p, liveStatus(p));
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const label: Record<ProjectState, string> = {
    included: 'included',
    computing: 'computing',
    to_compute: 'not analysed yet',
    failed: 'failed',
    denied: 'without access',
    checking: 'ready since this read',
  };
  const parts = [...counts].map(([s, n]) => `${String(n)} ${label[s]}`);
  const shown = open || out.length <= 6 ? out : out.slice(0, 6);
  return (
    <Card className={cx('p-4', out.length > 0 && 'border-amber-300 dark:border-amber-800')}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="text-sm" data-testid="coverage" aria-live="polite">
          <span className="font-semibold tabular-nums">
            {included}/{projects.length}
          </span>{' '}
          projects in the charts
          {parts.length > 0 && (
            <span className="text-zinc-600 dark:text-zinc-400"> · {parts.join(' · ')}</span>
          )}
        </p>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {bulk.running ? (
            <>
              <span className="text-xs text-zinc-600 dark:text-zinc-400">
                {bulk.waiting ? 'Waiting for a free slot' : 'Starting'} · {bulk.left} left to start
              </span>
              <Button variant="ghost" className="px-2.5 py-1 text-xs" onClick={bulk.stop}>
                Stop
              </Button>
            </>
          ) : (
            toLaunch.length > 0 && (
              <Button
                variant="primary"
                className="px-2.5 py-1 text-xs"
                onClick={() => bulk.start(toLaunch)}
              >
                Analyze missing ({toLaunch.length})
              </Button>
            )
          )}
          {out.length > 0 && (
            <Link
              href={`/${selection}`}
              className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
            >
              Manage the selection
            </Link>
          )}
        </div>
      </div>
      {out.length > 0 && (
        <>
          <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
            The charts and the table only count the projects included; the ones below are left out
            until they are ready and readable with your token.
          </p>
          <ul
            aria-label="Projects left out"
            className="mt-2 divide-y divide-zinc-100 text-sm dark:divide-zinc-800"
          >
            {shown.map((p) => {
              const status = liveStatus(p);
              const message =
                status.state === 'denied' || status.state === 'failed'
                  ? status.message
                  : status.state === 'interrupted'
                    ? 'Interrupted when the worker restarted.'
                    : null;
              return (
                <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                  <span className="min-w-0 truncate font-medium">{nameOf(p)}</span>
                  <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs dark:bg-zinc-800">
                    {p.branch}
                  </span>
                  <StatusBadge status={status} />
                  {message && (
                    <span className="text-xs text-red-600 dark:text-red-400">{message}</span>
                  )}
                  {isActive(status) && <Progress status={status} className="max-w-xs" />}
                </li>
              );
            })}
          </ul>
          {out.length > shown.length && (
            <button
              className="mt-1 text-xs font-medium text-indigo-600 underline dark:text-indigo-400"
              onClick={() => setOpen(true)}
            >
              Show all {out.length}
            </button>
          )}
        </>
      )}
    </Card>
  );
}

interface ShownSeries extends AggregateSeries {
  /** Internal ECharts series name (keys are untrusted text). */
  id: string;
  color: string;
}

/** Charts, filters and summary of the combined data; every control reads the server again. */
function Charts({
  data,
  by,
  teamLevel,
  teamFilter,
  onTeamLevel,
  onTeamFilter,
  top,
  bucket,
  filters,
  period,
  onBy,
  onTop,
  onBucket,
  onFilters,
  onPeriod,
}: {
  data: AggregateData;
  by: GroupBy;
  teamLevel: string;
  teamFilter: string;
  onTeamLevel: (team: string) => void;
  onTeamFilter: (team: string) => void;
  top: number;
  bucket: BucketChoice;
  filters: Filters;
  period: [number, number] | null;
  onBy: (v: GroupBy) => void;
  onTop: (v: number) => void;
  onBucket: (v: BucketChoice) => void;
  onFilters: (f: Filters) => void;
  onPeriod: (p: [number, number] | null) => void;
}) {
  const theme = useChartTheme();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const periodRef = useRef<[number, number] | null>(period);
  const [rebuild, setRebuild] = useState(0);
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(debounce.current), []);

  const series = useMemo(
    (): ShownSeries[] =>
      data.series.map((s, i) => ({ ...s, id: `s${String(i)}`, color: slotColor(theme, s.slot) })),
    [data, theme],
  );
  const timeline = data.timeline;
  const [start, end] = data.period ?? [0, 0];
  const endMs = end + DAY_MS - 1;

  const choosePeriod = (next: [number, number] | null) => {
    clearTimeout(debounce.current);
    periodRef.current = next;
    onPeriod(next);
    setRebuild((r) => r + 1);
  };
  const toggle = (key: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const xs = useMemo(() => pointTimes(data), [data]);
  const onZoom = useCallback(
    (event: unknown) => {
      const e = event as {
        start?: number;
        end?: number;
        batch?: { start?: number; end?: number }[];
      };
      const z = e.batch?.[0] ?? e;
      if (z.start === undefined || z.end === undefined || xs.length === 0) return;
      const lo = xs[0] ?? 0;
      const hi = xs[xs.length - 1] ?? 0;
      const at = (pct: number) => lo + ((hi - lo) * pct) / 100;
      const isFull = z.start <= 0 && z.end >= 100;
      const next: [number, number] | null = isFull ? null : [at(z.start), at(z.end)];
      periodRef.current = next;
      clearTimeout(debounce.current);
      // The server recomputes the summary (and possibly the bucket) for the period.
      debounce.current = setTimeout(() => onPeriod(next), 400);
    },
    [xs, onPeriod],
  );
  const handlers = useMemo(() => ({ datazoom: onZoom }), [onZoom]);

  const areaOption = useMemo(
    () => areaChart(data, series, xs, theme, hidden, periodRef.current),
    // `rebuild` re-applies a period set from the date fields (read from the ref).
    [data, series, xs, theme, hidden, rebuild],
  );

  const bars = useMemo(() => {
    const shown = series.filter((s) => !hidden.has(s.key));
    const out: { time: number; added: number; removed: number }[] = [];
    data.buckets.forEach((t, i) => {
      const next = data.buckets[i + 1] ?? Infinity;
      if (next <= start || t > endMs) return;
      let added = 0;
      let removed = 0;
      for (const s of shown) {
        added += s.added[i] ?? 0;
        removed += s.removed[i] ?? 0;
      }
      if (added !== 0 || removed !== 0) out.push({ time: t, added, removed });
    });
    return out;
  }, [data, series, hidden, start, endMs]);
  const churnOption = useMemo(
    () => churnChart(bars, data.bucket, start, endMs, theme),
    [bars, data.bucket, start, endMs, theme],
  );

  const rows = useMemo(() => data.rows.filter((r) => !hidden.has(r.series)), [data.rows, hidden]);
  const shownRows = showAll ? rows : rows.slice(0, 15);
  // Exact even beyond the table's 1000 rows: the rows left out are summed per series.
  const periodTotal =
    rows.reduce((a, r) => a + r.lines, 0) +
    Object.entries(data.moreRowLines).reduce((a, [k, v]) => (hidden.has(k) ? a : a + v), 0);
  const [, title, column] = GROUP_LABELS[data.groupBy];
  const filtered =
    !!teamFilter || filters.lang.length + filters.project.length + filters.group.length > 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3" role="toolbar">
        <Segmented
          label="Lines by"
          value={by}
          options={(Object.keys(GROUP_LABELS) as GroupBy[]).map((g) => [g, GROUP_LABELS[g][0]])}
          onChange={(v) => {
            setShowAll(false);
            onBy(v);
          }}
        />
        {by === 'team' && (
          <TeamSelect teams={data.teams} mode="level" value={teamLevel} onChange={onTeamLevel} />
        )}
        <Segmented
          label="Show"
          value={String(top)}
          options={TOP_CHOICES.map((c) => [String(c), `Top ${String(c)}`] as [string, string])}
          onChange={(v) => onTop(Number(v))}
        />
        <Segmented
          label="Per"
          value={bucket}
          options={[
            ['auto', 'Auto'],
            ['day', 'Day'],
            ['week', 'Week'],
            ['month', 'Month'],
          ]}
          onChange={onBucket}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-zinc-500">Filter</span>
        <FilterMenu
          label="Languages"
          facets={data.facets.languages}
          selected={filters.lang}
          onChange={(lang) => onFilters({ ...filters, lang })}
        />
        <FilterMenu
          label="Projects"
          facets={data.facets.projects.map((f) => ({ ...f, value: String(f.value) }))}
          selected={filters.project}
          onChange={(project) => onFilters({ ...filters, project })}
        />
        <FilterMenu
          label="Groups"
          facets={data.facets.groups}
          selected={filters.group}
          onChange={(group) => onFilters({ ...filters, group })}
        />
        <TeamSelect teams={data.teams} mode="filter" value={teamFilter} onChange={onTeamFilter} />
        {filtered && (
          <Button
            variant="ghost"
            className="px-2 py-1 text-xs"
            onClick={() => {
              onFilters(NO_FILTERS);
              onTeamFilter('');
            }}
          >
            Clear filters
          </Button>
        )}
        {timeline && (
          <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
            <DateField
              label="From"
              value={start}
              min={timeline[0]}
              max={end}
              onChange={(v) => choosePeriod([v, Math.max(v, end)])}
            />
            <DateField
              label="To"
              value={end}
              min={start}
              max={timeline[1]}
              onChange={(v) => choosePeriod([Math.min(start, v), v])}
            />
            <span data-testid="period">
              {dateFmt.format(start)} – {dateFmt.format(end)}
            </span>
            {period && (
              <Button
                variant="ghost"
                className="px-2 py-1 text-xs"
                onClick={() => choosePeriod(null)}
              >
                Reset period
              </Button>
            )}
          </div>
        )}
      </div>

      <Card className="p-4">
        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold">Surviving lines by {title}</h2>
          <span className="text-xs text-zinc-500">
            {whole.format(data.totalLines)} lines at the analysed heads
          </span>
        </div>
        <div role="group" aria-label="Series shown" className="mb-1 flex flex-wrap gap-1">
          {series.map((s) => (
            <button
              key={s.id}
              aria-pressed={!hidden.has(s.key)}
              title={s.detail ?? undefined}
              onClick={() => toggle(s.key)}
              className={cx(
                'flex max-w-56 items-center gap-1.5 rounded px-1.5 py-0.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800',
                hidden.has(s.key) ? 'text-zinc-400 line-through dark:text-zinc-600' : '',
              )}
            >
              <span
                aria-hidden="true"
                className="h-2 w-3 shrink-0 rounded-sm"
                style={{ background: hidden.has(s.key) ? theme.grid : s.color }}
              />
              <span className="truncate">{s.name}</span>
            </button>
          ))}
        </div>
        {series.length === 0 || xs.length === 0 ? (
          <p className="py-16 text-center text-sm text-zinc-500">
            {filtered
              ? 'No surviving lines match these filters.'
              : 'No surviving lines outside excluded files.'}
          </p>
        ) : (
          <EChart
            option={areaOption}
            handlers={handlers}
            className="h-[380px] w-full"
            label={`Stacked area chart of surviving lines by ${title}, summed over the included projects; the table below lists the same values.`}
          />
        )}
        <p className="mt-2 text-xs text-zinc-500">
          One point per {data.bucket}: the lines owned at its end. Drag the bar under the chart, or
          set the dates above, to choose a period; the churn chart and the table follow.
          {data.bucketAdjusted &&
            ` The timeline is too long for the size asked: ${data.bucket}s are used.`}
          {data.excludedLines > 0 &&
            ` ${whole.format(data.excludedLines)} lines in excluded files are not counted.`}
        </p>
      </Card>

      <Card className="p-4">
        <div className="mb-1 flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold">Churn: lines added and removed</h2>
          <span className="text-xs text-zinc-500">per {data.bucket}</span>
        </div>
        {bars.length === 0 ? (
          <p className="py-10 text-center text-sm text-zinc-500">
            No changes in this period for the series shown.
          </p>
        ) : (
          <EChart
            option={churnOption}
            className="h-[240px] w-full"
            label={`Diverging bar chart of lines added (up) and removed (down) per ${data.bucket}`}
          />
        )}
      </Card>

      <Card>
        <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <h2 className="text-sm font-semibold">Summary</h2>
          <span className="text-xs text-zinc-500">
            Lines owned at the end of the period; changes within it
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="summary">
            <thead className="text-left text-xs text-zinc-500">
              <tr>
                <th className="px-4 py-2 font-medium">{column}</th>
                <th className="px-4 py-2 text-right font-medium">Lines</th>
                <th className="px-4 py-2 font-medium">Share</th>
                <th className="px-4 py-2 text-right font-medium">Added</th>
                <th className="px-4 py-2 text-right font-medium">Removed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {shownRows.map((r) => {
                const s = series.find((x) => x.key === r.series);
                return (
                  <tr key={r.key}>
                    <td className="max-w-80 px-4 py-1.5">
                      <span className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="size-2.5 shrink-0 rounded-sm"
                          style={{ background: s?.color ?? theme.others }}
                        />
                        <span className="truncate" title={r.detail ?? undefined}>
                          {r.name}
                        </span>
                        {data.groupBy === 'project' && r.detail && (
                          <span className="shrink-0 font-mono text-xs text-zinc-500">
                            {r.detail}
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="px-4 py-1.5 text-right tabular-nums">{whole.format(r.lines)}</td>
                    <td className="px-4 py-1.5">
                      <span className="flex items-center gap-2">
                        <span className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                          <span
                            className="block h-full rounded-full bg-zinc-400 dark:bg-zinc-500"
                            style={{ width: `${String(Math.max(0, r.share * 100))}%` }}
                          />
                        </span>
                        <span className="w-12 text-right text-xs tabular-nums text-zinc-600 dark:text-zinc-400">
                          {(r.share * 100).toFixed(1)}%
                        </span>
                      </span>
                    </td>
                    <td className="px-4 py-1.5 text-right tabular-nums">
                      {r.added > 0 ? `+${whole.format(r.added)}` : '0'}
                    </td>
                    <td className="px-4 py-1.5 text-right tabular-nums">
                      {r.removed > 0 ? `−${whole.format(r.removed)}` : '0'}
                    </td>
                  </tr>
                );
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-zinc-500">
                    Nothing in this period for the series shown.
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot className="border-t border-zinc-200 text-xs text-zinc-500 dark:border-zinc-800">
              <tr>
                <td className="px-4 py-2">
                  {rows.length > shownRows.length ? (
                    <button
                      className="font-medium text-indigo-600 underline dark:text-indigo-400"
                      onClick={() => setShowAll(true)}
                    >
                      Show all {rows.length}
                    </button>
                  ) : (
                    `${String(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`
                  )}
                  {data.moreRows > 0 && ` (and ${whole.format(data.moreRows)} smaller ones)`}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">{whole.format(periodTotal)}</td>
                <td colSpan={3} />
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>
    </div>
  );
}

/** A filter on one facet: values with their lines (the other filters applied). */
function FilterMenu({
  label,
  facets,
  selected,
  onChange,
}: {
  label: string;
  facets: Facet<string>[];
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  const [draft, setDraft] = useState<string[]>(selected);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const chosen = new Set(draft);
  const q = query.trim().toLowerCase();
  const list = q === '' ? facets : facets.filter((f) => f.name.toLowerCase().includes(q));
  return (
    <Popover.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setDraft(selected);
        else {
          setQuery('');
          // Applied on close: one server read for a set of choices.
          if (JSON.stringify(draft) !== JSON.stringify(selected)) onChange(draft);
        }
      }}
    >
      <Popover.Trigger
        className={cx(
          'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium',
          selected.length > 0
            ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950 dark:text-indigo-300'
            : 'border-zinc-300 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800',
        )}
      >
        {label}
        {selected.length > 0 && ` (${String(selected.length)})`}
        <svg viewBox="0 0 16 16" className="size-3 shrink-0" aria-hidden="true">
          <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          aria-label={`${label} filter`}
          className="z-50 w-80 rounded-lg border border-zinc-200 bg-white p-2 shadow-lg dark:border-zinc-700 dark:bg-zinc-900"
        >
          {facets.length > 8 && (
            <input
              type="search"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${label.toLowerCase()}`}
              aria-label={`Search ${label.toLowerCase()}`}
              className="mb-2 w-full rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          )}
          <ul className="max-h-72 overflow-y-auto">
            {list.map((f) => (
              <li key={f.value}>
                <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800">
                  <Checkbox
                    label={f.name}
                    checked={chosen.has(f.value)}
                    onChange={(c) =>
                      setDraft((d) => (c ? [...d, f.value] : d.filter((v) => v !== f.value)))
                    }
                  />
                  <span className="min-w-0 flex-1 truncate" title={f.name}>
                    {f.name}
                  </span>
                  <span className="tabular-nums text-zinc-500">{compact.format(f.lines)}</span>
                </label>
              </li>
            ))}
            {list.length === 0 && <li className="px-2 py-1 text-xs text-zinc-500">No match.</li>}
          </ul>
          <div className="mt-2 flex justify-between border-t border-zinc-200 pt-2 dark:border-zinc-800">
            <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => setDraft([])}>
              All
            </Button>
            <Popover.Close asChild>
              <Button variant="primary" className="px-2.5 py-1 text-xs">
                Apply
              </Button>
            </Popover.Close>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * x of each bucket's point: its last day inside the timeline (the value is the lines owned at the
 * end of the bucket).
 */
function pointTimes(data: AggregateData): number[] {
  if (!data.timeline) return [];
  const last = data.timeline[1];
  return data.buckets.map((t, i) => Math.min((data.buckets[i + 1] ?? Infinity) - DAY_MS, last));
}

function areaChart(
  data: AggregateData,
  series: ShownSeries[],
  xs: number[],
  theme: ChartTheme,
  hidden: ReadonlySet<string>,
  period: [number, number] | null,
): ChartOption {
  const zoom = period ? { startValue: period[0], endValue: period[1] } : {};
  return {
    animation: false,
    useUTC: true,
    color: series.map((s) => s.color),
    grid: { left: 8, right: 16, top: 16, bottom: 56, containLabel: true },
    legend: {
      show: false,
      selected: Object.fromEntries(series.map((s) => [s.id, !hidden.has(s.key)])),
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: theme.muted, type: 'dashed' } },
      ...tooltipStyle(theme),
      formatter: (params: unknown) => {
        const list = params as { seriesIndex: number; value: [number, number, number] }[];
        const idx = list[0]?.value[2] ?? 0;
        const head = `<div style="margin-bottom:4px"><b>End of ${escapeHtml(bucketLabel(data.buckets[idx] ?? 0, data.bucket))}</b></div>`;
        let total = 0;
        const lines = [...list]
          .reverse()
          .map((p) => {
            const s = series[p.seriesIndex];
            const v = p.value[1];
            total += v;
            return `<div style="display:flex;justify-content:space-between;gap:16px"><span>${swatch(s?.color ?? theme.others)}${escapeHtml(s?.name ?? '')}</span><span style="font-variant-numeric:tabular-nums">${whole.format(v)}</span></div>`;
          })
          .join('');
        return `${head}${lines}<div style="display:flex;justify-content:space-between;gap:16px;margin-top:4px;border-top:1px solid ${theme.grid};padding-top:4px"><span>Total shown</span><span style="font-variant-numeric:tabular-nums">${whole.format(total)}</span></div>`;
      },
    },
    xAxis: { type: 'time', ...axisStyle(theme), splitLine: { show: false } },
    yAxis: {
      type: 'value',
      ...axisStyle(theme),
      axisLabel: { color: theme.muted, formatter: (v: number) => compact.format(v) },
    },
    dataZoom: [
      { type: 'inside', filterMode: 'none', ...zoom },
      {
        type: 'slider',
        filterMode: 'none',
        height: 20,
        bottom: 8,
        ...zoom,
        borderColor: theme.grid,
        fillerColor: theme.zoomFill,
        backgroundColor: 'transparent',
        handleStyle: { color: theme.surface, borderColor: theme.muted },
        moveHandleStyle: { color: theme.muted },
        textStyle: { color: theme.muted },
        dataBackground: { lineStyle: { color: theme.muted }, areaStyle: { color: theme.grid } },
        selectedDataBackground: {
          lineStyle: { color: theme.muted },
          areaStyle: { color: theme.grid },
        },
        labelFormatter: (v: number) => dateFmt.format(v),
      },
    ],
    series: series.map((s) => ({
      type: 'line',
      name: s.id,
      stack: 'lines',
      symbol: 'none',
      showSymbol: false,
      lineStyle: { width: 1.5, color: theme.surface },
      areaStyle: { color: s.color, opacity: 1 },
      itemStyle: { color: s.color },
      emphasis: { disabled: true },
      // [x, lines at the end of the bucket, bucket index]
      data: s.values.map((v, i) => [xs[i] ?? 0, v, i]),
    })),
  };
}
