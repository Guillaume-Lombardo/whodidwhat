'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  aggregate,
  dashboardCube,
  visibleSummary,
  timeWindow,
  wholeDays,
  type Dates,
  type GroupBy,
} from '@/lib/aggregate';
import { teamKey, UNASSIGNED_KEY } from '@/lib/people';
import { selectionSearch } from '@/lib/selection';
import type {
  AnalysisStatus,
  DashboardData,
  ProjectDto,
  ProjectLookup,
  ScheduleStatus,
  ProjectAnalysisStatus,
} from '@/lib/types';
import {
  isActive,
  isComputing,
  launchAnalysis,
  POLL_ACTIVE_MS,
  POLL_RETRY_MS,
  Progress,
  StatusBadge,
  statusMessage,
} from '../analysis/status';
import { ForceRefresh } from '../analysis/ForceRefresh';
import { ApiError, apiFetch, isSessionEnded } from '../fetch-json';
import { Alert, Button, Card, cx, Spinner } from '../ui';
import {
  areaChart,
  FilterMenu,
  pointTimes,
  churnChart,
  DateField,
  DAY_MS,
  dateFmt,
  Segmented,
  useRefreshRulesFooter,
  whole,
} from './common';
import { SaveView, useSpace } from '../PersonalSpace';
import { ConcentrationTable } from './ConcentrationTable';
import { Compare } from './Compare';
import { EChart } from './EChart';
import { TeamSelect } from './TeamSelect';
import { slotColor, useChartTheme } from './theme';

interface View {
  schedule?: ScheduleStatus;
  status: AnalysisStatus;
  data: DashboardData | null;
}

type Load =
  | { state: 'loading' }
  | { state: 'error'; error: ApiError }
  | { state: 'session_ended' }
  | { state: 'loaded'; view: View };

/** Single-project dashboard: status (and launch) of the branch's analysis, then its charts. */
export function Dashboard({
  initialDates,
  instance,
  projectId,
  branch,
}: {
  initialDates: Dates | null;
  instance: string;
  projectId: number;
  branch: string;
}) {
  const query = selectionSearch('', [{ id: projectId, branch }], instance);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [project, setProject] = useState<ProjectDto | null>(null);
  const [round, setRound] = useState(0);
  const [launching, setLaunching] = useState(false);
  /** Last status known (read or returned by a launch): whether to keep following it. */
  const lastStatus = useRef<AnalysisStatus | null>(null);

  useEffect(() => {
    apiFetch<ProjectLookup[]>(`/api/gitlab/projects/lookup${query}`)
      .then((r) => setProject(r[0]?.project ?? null))
      .catch(() => setProject(null)); // only the title; the data route reports access itself
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    const read = async () => {
      try {
        // Poll progress without downloading the full history or resetting chart filters.
        if (
          polling &&
          lastStatus.current?.state === 'ready' &&
          isActive(lastStatus.current.refresh)
        ) {
          const [current] = await apiFetch<ProjectAnalysisStatus[]>(`/api/analyses${query}`);
          if (cancelled) return;
          const status = current?.status;
          if (
            status?.state === 'ready' &&
            isActive(status.refresh) &&
            status.sha === lastStatus.current.sha &&
            status.publishedAt === lastStatus.current.publishedAt
          ) {
            setLoad((prev) =>
              prev.state === 'loaded' && prev.view.data?.analysis.sha === status.sha
                ? { state: 'loaded', view: { ...prev.view, status } }
                : prev,
            );
            timer = setTimeout(() => void read(), POLL_ACTIVE_MS);
            return;
          }
        }
        const view = await apiFetch<View>(`/api/analyses/data${query}`);
        if (cancelled) return;
        polling = true;
        lastStatus.current = view.status;
        setLoad((prev) => {
          // A fresh check may have found a new head. Keep the already displayed charts
          // labelled with their original sha during the refresh and on job failure.
          if (
            !view.data &&
            (isActive(view.status) ||
              view.status.state === 'failed' ||
              view.status.state === 'interrupted') &&
            prev.state === 'loaded' &&
            prev.view.data
          )
            return { state: 'loaded', view: { ...view, data: prev.view.data } };
          return { state: 'loaded', view };
        });
        if (isComputing(view.status)) timer = setTimeout(() => void read(), POLL_ACTIVE_MS);
      } catch (err) {
        if (cancelled) return;
        const transient = !(err instanceof ApiError) || err.status === 0 || err.status >= 500;
        if (isSessionEnded(err)) setLoad({ state: 'session_ended' });
        // A transient failure while an analysis runs: keep its progress and read again later.
        else if (transient && lastStatus.current && isComputing(lastStatus.current))
          timer = setTimeout(() => void read(), POLL_RETRY_MS);
        else
          setLoad({
            state: 'error',
            error:
              err instanceof ApiError
                ? err
                : new ApiError(0, 'error', 'The dashboard could not be loaded.'),
          });
      }
    };
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, round]);

  const launch = useCallback(async () => {
    setLaunching(true);
    try {
      const status = await launchAnalysis(projectId, branch);
      lastStatus.current = status;
      setLoad((prev) => ({
        state: 'loaded',
        view: {
          status,
          data: null,
          schedule: prev.state === 'loaded' ? prev.view.schedule : undefined,
        },
      }));
      setRound((r) => r + 1);
    } catch (err) {
      if (isSessionEnded(err)) setLoad({ state: 'session_ended' });
      else
        setLoad({
          state: 'error',
          error:
            err instanceof ApiError
              ? err
              : new ApiError(0, 'error', 'The analysis could not be started.'),
        });
    } finally {
      setLaunching(false);
    }
  }, [projectId, branch]);

  const title = project?.nameWithNamespace ?? `Project #${String(projectId)}`;
  const status = load.state === 'loaded' ? load.view.status : undefined;
  const data = load.state === 'loaded' ? load.view.data : null;
  const refresh = status?.state === 'ready' ? status.refresh : data ? status : undefined;
  useRefreshRulesFooter(data === null ? undefined : status);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <Link
            href={`/${query}`}
            className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
          >
            ← Selection
          </Link>
          <h1 className="mt-1 truncate text-xl font-semibold tracking-tight" title={title}>
            {title}
          </h1>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-zinc-600 dark:text-zinc-400">
            <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs dark:bg-zinc-800">
              {branch}
            </span>
            {data && (
              <>
                <span>
                  at <span className="font-mono text-xs">{data.analysis.sha.slice(0, 12)}</span>
                </span>
                <span>· {data.analysis.commits.toLocaleString('en')} first-parent commits</span>
                <span>· analysed {new Date(data.analysis.publishedAt).toLocaleString('en')}</span>
                {data.analysis.durationMs !== null && (
                  <span>in {formatDuration(data.analysis.durationMs)}</span>
                )}
              </>
            )}
          </p>
        </div>
        {status && <StatusBadge status={status} />}
        {status && (
          <ForceRefresh
            instance={instance}
            projectId={projectId}
            name={title}
            branch={branch}
            disabled={isActive(refresh)}
            onStarted={(next) => {
              lastStatus.current = next;
              setLoad((prev) => ({
                state: 'loaded',
                view: {
                  status: next,
                  data,
                  schedule: prev.state === 'loaded' ? prev.view.schedule : undefined,
                },
              }));
              setRound((r) => r + 1);
            }}
          />
        )}
      </div>
      {load.state === 'loaded' && load.view.schedule && (
        <ScheduleInfo schedule={load.view.schedule} />
      )}
      {isActive(refresh) ? (
        <Alert tone="info">
          <p className="mb-1 font-medium">Refreshing analysis · showing the previous results</p>
          <Progress status={refresh} />
        </Alert>
      ) : refresh && statusMessage(refresh) ? (
        <Alert>Refresh failed. {statusMessage(refresh)} Showing the previous results.</Alert>
      ) : null}

      {load.state === 'loading' && (
        <Card className="flex h-64 items-center justify-center">
          <Spinner label="Checking access and loading the analysis" />
        </Card>
      )}
      {load.state === 'session_ended' && (
        <Alert>
          Your session has ended.{' '}
          <button className="font-medium underline" onClick={() => window.location.reload()}>
            Sign in again
          </button>
        </Alert>
      )}
      {load.state === 'error' && (
        <Alert>
          {load.error.message}{' '}
          <button className="font-medium underline" onClick={() => setRound((r) => r + 1)}>
            Try again
          </button>
        </Alert>
      )}
      {status && !data && (
        <PendingCard status={status} launching={launching} onLaunch={() => void launch()} />
      )}
      {data && (
        <Charts
          key={data.components ? 'components' : 'classic'}
          data={data}
          initialDates={initialDates}
          query={query}
        />
      )}
    </div>
  );
}

function ScheduleInfo({ schedule }: { schedule: ScheduleStatus }) {
  const format = (at: number) =>
    new Date(at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section
      aria-label="Scheduled refresh"
      className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
    >
      <span className="font-medium text-zinc-900 dark:text-zinc-100">
        Scheduled refresh{schedule.branch === null ? ' · default branch' : ''}
      </span>
      <span
        className={
          schedule.state === 'failed'
            ? 'font-medium text-red-700 dark:text-red-300'
            : 'font-medium text-indigo-700 dark:text-indigo-300'
        }
      >
        {schedule.state[0]?.toUpperCase()}
        {schedule.state.slice(1)}
        {schedule.error && ' · ' + schedule.error.replaceAll('_', ' ')}
      </span>
      <span>Last check {schedule.lastAt === null ? '—' : format(schedule.lastAt)}</span>
      <span>
        Next check {schedule.state === 'running' ? 'after completion' : format(schedule.nextAt)}
      </span>
    </section>
  );
}

function PendingCard({
  status,
  launching,
  onLaunch,
}: {
  status: AnalysisStatus;
  launching: boolean;
  onLaunch: () => void;
}) {
  const message = statusMessage(status);
  if (status.state === 'ready')
    return (
      <Card className="flex h-64 items-center justify-center">
        <Spinner label="Loading the analysis" />
      </Card>
    );
  return (
    <Card className="mx-auto max-w-xl space-y-4 p-6 text-center">
      {status.state === 'queued' || status.state === 'running' ? (
        <>
          <h2 className="font-semibold">Analysing the branch</h2>
          <Progress status={status} className="text-left" />
          <p className="text-xs text-zinc-500">
            The dashboard appears here as soon as the analysis is saved.
          </p>
        </>
      ) : (
        <>
          <h2 className="font-semibold">
            {status.state === 'missing'
              ? 'This branch needs an analysis for its current head and rules'
              : status.state === 'interrupted'
                ? 'The analysis was interrupted'
                : 'The analysis failed'}
          </h2>
          {message && <p className="text-sm text-red-600 dark:text-red-400">{message}</p>}
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            The analysis downloads the branch with your token, replays its history and keeps only
            the results.
          </p>
          <Button variant="primary" onClick={onLaunch} disabled={launching}>
            {launching ? 'Starting…' : status.state === 'missing' ? 'Analyze' : 'Retry'}
          </Button>
        </>
      )}
    </Card>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return 'under 1 s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${String(s)} s`;
  const m = Math.floor(s / 60);
  return `${String(m)} min ${String(s % 60).padStart(2, '0')} s`;
}

type Dimension = Exclude<GroupBy, 'project' | 'group'>;
type Axis = 'time' | 'commit';

/** Toolbar label, chart title word, table column and plural of each dimension. */
const DIM_LABELS: Record<Dimension, [string, string, string, string]> = {
  person: ['People', 'person', 'Person', 'people'],
  team: ['Teams', 'team', 'Team', 'teams'],
  identity: ['Identities', 'git identity', 'Identity', 'identities'],
  component: ['Components', 'component', 'Component', 'components'],
  language: ['Languages', 'language', 'Language', 'languages'],
};
const TOP_CHOICES = [3, 5, 8] as const;

/** Charts and summary table of a published analysis, sharing dimension, legend and period. */
function Charts({
  data,
  initialDates,
  query,
}: {
  data: DashboardData;
  initialDates: Dates | null;
  query: string;
}) {
  const { opened } = useSpace();
  const settings = opened?.item.settings;
  const [dates, setDates] = useState(initialDates);
  const theme = useChartTheme();
  const [dim, setDim] = useState<Dimension>(
    settings?.by === 'team' ||
      settings?.by === 'identity' ||
      settings?.by === 'language' ||
      (data.components && settings?.by === 'component')
      ? settings.by
      : 'person',
  );
  const [selectedLevel, setLevel] = useState(settings?.teamLevel ?? '');
  const level = data.groups.hierarchy.some(
    (t) => t.parent !== null && teamKey(t.parent) === selectedLevel,
  )
    ? selectedLevel
    : '';
  const [selectedTeam, setTeamFilter] = useState(settings?.teamFilter ?? '');
  const teamFilter =
    selectedTeam === UNASSIGNED_KEY ||
    data.groups.hierarchy.some((t) => teamKey(t.name) === selectedTeam)
      ? selectedTeam
      : '';
  const [components, setComponents] = useState<string[]>(
    data.components ? (settings?.filters.component ?? []) : [],
  );
  const [languages, setLanguages] = useState<string[]>(settings?.filters.lang ?? []);
  const cube = useMemo(() => dashboardCube(data), [data]);
  const [topN, setTopN] = useState<number>(settings?.top ?? 8);
  const [axis, setAxis] = useState<Axis>(settings?.axis ?? 'time');
  // Entity keys hidden through the legend; kept when N changes, cleared with the dimension.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const times = data.commits.time;
  const n = times.length;
  const full: [number, number] = [
    (cube.firstDay ?? 0) * DAY_MS,
    ((cube.lastDay ?? 0) + 1) * DAY_MS - 1,
  ];
  // Period in ms; a ref feeds the chart option (no rebuild while dragging), the state the rest.
  const [period, setPeriod] = useState<[number, number] | null>(null);
  const periodRef = useRef<[number, number] | null>(null);
  const [rebuild, setRebuild] = useState(0);
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(debounce.current), []);

  const options = useMemo(
    () => ({
      groupBy: dim,
      teamLevel: level,
      teams: data.groups.hierarchy,
      axis,
      top: topN,
      bucket: 'auto' as const,
      filters: {
        team: teamFilter,
        ...(components.length ? { components: new Set(components) } : {}),
        ...(languages.length ? { languages: new Set(languages) } : {}),
      },
    }),
    [axis, dim, level, data, teamFilter, components, languages, topN],
  );
  const result = useMemo(
    () =>
      aggregate([cube], {
        ...options,
        compare: dates,
        period: period ? [Math.floor(period[0] / DAY_MS), Math.floor(period[1] / DAY_MS)] : null,
        ...(period && axis === 'commit' ? { commitWindow: period } : {}),
      }),
    [cube, options, period, axis, dates],
  );
  const { totalLines, bucket, commitCount } = result;
  const countsCommits = dim !== 'language' && dim !== 'component' && commitCount !== undefined;
  const series = useMemo(
    () =>
      result.series.map((s, i) => ({ ...s, id: `s${String(i)}`, color: slotColor(theme, s.slot) })),
    [result, theme],
  );
  const xs = useMemo(() => pointTimes(result), [result]);
  const [start, end] = period ?? full;
  const choose =
    <T,>(set: (v: T) => void, keepHidden = false) =>
    (v: T) => {
      set(v);
      if (!keepHidden) setHidden(new Set());
      setShowAll(false);
    };
  const toggle = (key: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const choosePeriod = (next: [number, number] | null) => {
    clearTimeout(debounce.current);
    periodRef.current = next;
    setPeriod(next);
    setRebuild((r) => r + 1);
  };

  const chooseAxis = (next: Axis) => {
    const range = periodRef.current;
    if (next === 'time' && range) choosePeriod(wholeDays(range[0], range[1]));
    setAxis(next);
  };
  const onZoom = useCallback(
    (event: unknown) => {
      // Slider events carry start/end, scroll zooms a batch of them: percentages of the data
      // extent (whole UTC days, or commit 0 to n - 1).
      const e = event as {
        start?: number;
        end?: number;
        batch?: { start?: number; end?: number }[];
      };
      const z = e.batch?.[0] ?? e;
      if (z.start === undefined || z.end === undefined) return;
      const at = (pct: number) => ((n - 1) * pct) / 100;
      const first = Math.min(n - 1, Math.ceil(at(z.start)));
      const last = Math.max(0, Math.floor(at(z.end)));
      const next: [number, number] =
        axis === 'time'
          ? timeWindow(xs, (cube.firstDay ?? 0) * DAY_MS, z.start, z.end)
          : first <= last
            ? // Only the commits inside the window (rounded inwards).
              [(times[first] ?? 0) * 1000, (times[last] ?? 0) * 1000]
            : // A window between two commits: the time between them, holding neither.
              [
                (times[last] ?? 0) * 1000 + 1,
                Math.max((times[first] ?? 0) * 1000 - 1, (times[last] ?? 0) * 1000 + 1),
              ];
      const isFull = z.start <= 0 && z.end >= 100;
      periodRef.current = isFull ? null : next;
      clearTimeout(debounce.current);
      debounce.current = setTimeout(() => setPeriod(isFull ? null : next), 150);
    },
    [axis, times, n, xs, cube],
  );
  const handlers = useMemo(() => ({ datazoom: onZoom }), [onZoom]);

  // Snap the time chart to whole days after the debounce. Leave a commit drag untouched.
  const areaOption = useMemo(
    () =>
      areaChart(
        result,
        series,
        xs,
        theme,
        hidden,
        periodRef.current,
        axis === 'commit' ? data.commits : undefined,
      ),
    [cube, options, theme, hidden, rebuild, bucket, axis === 'time' ? period : null],
  );
  const { bars, rows, periodTotal } = useMemo(
    () => visibleSummary(result, hidden),
    [result, hidden],
  );
  const churnOption = useMemo(
    () => churnChart(bars, bucket, start, end, theme),
    [bars, bucket, start, end, theme],
  );
  const shownRows = showAll ? rows : rows.slice(0, 15);

  if (n === 0) {
    return (
      <Card className="p-8 text-center text-sm text-zinc-600 dark:text-zinc-400">
        This branch has no commits to chart.
      </Card>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start gap-2">
        <SaveView
          entries={[{ id: data.analysis.projectId, branch: data.analysis.branch }]}
          settings={{
            by: dim,
            top: topN,
            teamLevel: level,
            teamFilter,
            axis,
            bucket: 'auto',
            filters: {
              ...(components.length ? { component: components } : {}),
              lang: languages,
              project: [],
              group: [],
            },
          }}
        />
        <Compare data={result} dates={dates} onChange={setDates} selection={query} />
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3" role="toolbar">
        <Segmented
          label="Lines by"
          value={dim}
          options={(Object.keys(DIM_LABELS) as Dimension[])
            .filter((d) => d !== 'component' || data.components)
            .map((d) => [d, DIM_LABELS[d][0]])}
          onChange={choose(setDim)}
        />
        {dim === 'team' && (
          <TeamSelect
            teams={data.groups.hierarchy}
            mode="level"
            value={level}
            onChange={choose(setLevel)}
          />
        )}
        <TeamSelect
          teams={data.groups.hierarchy}
          mode="filter"
          value={teamFilter}
          onChange={choose(setTeamFilter)}
        />
        <FilterMenu
          label="Languages"
          facets={result.facets.languages}
          selected={languages}
          onChange={choose(setLanguages)}
        />
        {result.facets.components && (
          <FilterMenu
            label="Components"
            facets={result.facets.components}
            selected={components}
            onChange={choose(setComponents)}
          />
        )}
        {languages.length > 0 && (
          <Button variant="ghost" onClick={() => choose(setLanguages)([])}>
            Clear languages
          </Button>
        )}
        <Segmented
          label="Show"
          value={String(topN)}
          options={TOP_CHOICES.map((c) => [String(c), `Top ${String(c)}`] as [string, string])}
          onChange={choose((v: string) => setTopN(Number(v)), true)}
        />
        <Segmented
          label="Axis"
          value={axis}
          options={[
            ['time', 'Time'],
            ['commit', 'Commits'],
          ]}
          onChange={chooseAxis}
        />
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
          <DateField
            label="From"
            value={start}
            min={full[0]}
            max={end}
            onChange={(v) => choosePeriod([v, Math.max(v, end)])}
          />
          <DateField
            label="To"
            value={end}
            min={start}
            max={full[1]}
            onChange={(v) => choosePeriod([Math.min(start, v), v + DAY_MS - 1])}
          />
          <span data-testid="period">
            {dateFmt.format(start)} – {dateFmt.format(end)}
            {commitCount !== undefined && ` · ${whole.format(commitCount)} commits`}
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
      </div>

      <Card className="p-4">
        <div className="mb-1 flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold">Surviving lines by {DIM_LABELS[dim][1]}</h2>
          <span className="text-xs text-zinc-500">
            {whole.format(totalLines)} lines at the analysed head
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
        {series.length === 0 ? (
          <p className="py-16 text-center text-sm text-zinc-500">
            {teamFilter || components.length || languages.length
              ? 'No surviving lines match these filters.'
              : 'No surviving lines outside excluded files.'}
          </p>
        ) : (
          <EChart
            option={areaOption}
            handlers={handlers}
            className="h-[380px] w-full"
            label={`Stacked area chart of surviving lines by ${DIM_LABELS[dim][1]}; the table below lists the same values.`}
          />
        )}
        <p className="mt-2 text-xs text-zinc-500">
          Drag the bar under the chart (or scroll on it), or set the dates above, to choose a
          period. Click a legend entry to hide it; the churn chart and the table follow.
          {data.excludedLines > 0 &&
            ` ${whole.format(data.excludedLines)} lines in excluded files are not counted.`}
        </p>
      </Card>

      <Card className="p-4">
        <div className="mb-1 flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold">Churn: lines added and removed</h2>
          <span className="text-xs text-zinc-500">per {bucket}</span>
        </div>
        {axis === 'commit' ? (
          <p className="py-10 text-center text-sm text-zinc-500">
            Churn is shown on the time axis.{' '}
            <button
              className="font-medium text-indigo-600 underline dark:text-indigo-400"
              onClick={() => chooseAxis('time')}
            >
              Switch to time
            </button>
          </p>
        ) : bars.length === 0 ? (
          <p className="py-10 text-center text-sm text-zinc-500">
            No changes in this period for the shown {DIM_LABELS[dim][3]}.
          </p>
        ) : (
          <EChart
            option={churnOption}
            className="h-[240px] w-full"
            label="Diverging bar chart of lines added (up) and removed (down) per period"
          />
        )}
      </Card>

      <ConcentrationTable data={result} />
      <Card>
        <div className="flex items-baseline justify-between gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <h2 className="text-sm font-semibold">Summary</h2>
          <span className="text-xs text-zinc-500">
            Lines owned at the end of the period; changes within it
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="summary">
            <thead className="text-left text-xs text-zinc-500">
              <tr>
                <th className="px-4 py-2 font-medium">{DIM_LABELS[dim][2]}</th>
                <th className="px-4 py-2 text-right font-medium">Lines</th>
                <th className="px-4 py-2 font-medium">Share</th>
                <th className="px-4 py-2 text-right font-medium">Added</th>
                <th className="px-4 py-2 text-right font-medium">Removed</th>
                {countsCommits && <th className="px-4 py-2 text-right font-medium">Commits</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {shownRows.map((r) => {
                const color = series.find((s) => s.key === r.series)?.color ?? theme.others;
                return (
                  <tr key={r.key}>
                    <td className="max-w-72 px-4 py-1.5">
                      <span className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="size-2.5 shrink-0 rounded-sm"
                          style={{
                            background: color,
                          }}
                        />
                        <span className="truncate" title={r.detail ?? undefined}>
                          {r.name}
                        </span>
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
                      +{whole.format(r.added)}
                    </td>
                    <td className="px-4 py-1.5 text-right tabular-nums">
                      −{whole.format(r.removed)}
                    </td>
                    {countsCommits && (
                      <td className="px-4 py-1.5 text-right tabular-nums">
                        {whole.format(r.commits ?? 0)}
                      </td>
                    )}
                  </tr>
                );
              })}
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
                    `${String(rows.length)} ${DIM_LABELS[dim][3]}`
                  )}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">{whole.format(periodTotal)}</td>
                <td colSpan={countsCommits ? 4 : 3} />
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>
    </div>
  );
}
