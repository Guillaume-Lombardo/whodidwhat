'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type Bucket,
  bucketFor,
  churnBars,
  commitRange,
  type Dimension,
  entitiesOf,
  OTHERS,
  stackedSeries,
  summaryRows,
} from '@/lib/dashboard-model';
import { selectionSearch } from '@/lib/selection';
import type { AnalysisStatus, DashboardData, ProjectDto, ProjectLookup } from '@/lib/types';
import {
  isActive,
  launchAnalysis,
  POLL_ACTIVE_MS,
  POLL_RETRY_MS,
  Progress,
  StatusBadge,
  statusMessage,
} from '../analysis/status';
import { ApiError, apiFetch, isSessionEnded } from '../fetch-json';
import { Alert, Button, Card, cx, Spinner } from '../ui';
import { type ChartOption, EChart } from './EChart';
import { type ChartTheme, slotColor, useChartTheme } from './theme';

interface View {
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
  instance,
  projectId,
  branch,
}: {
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
    const read = async () => {
      try {
        const view = await apiFetch<View>(`/api/analyses/data${query}`);
        if (cancelled) return;
        lastStatus.current = view.status;
        setLoad({ state: 'loaded', view });
        if (isActive(view.status)) timer = setTimeout(() => void read(), POLL_ACTIVE_MS);
      } catch (err) {
        if (cancelled) return;
        const transient = !(err instanceof ApiError) || err.status === 0 || err.status >= 500;
        if (isSessionEnded(err)) setLoad({ state: 'session_ended' });
        // A transient failure while an analysis runs: keep its progress and read again later.
        else if (transient && lastStatus.current && isActive(lastStatus.current))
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
      setLoad({ state: 'loaded', view: { status, data: null } });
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
      </div>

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
      {data && <Charts data={data} />}
    </div>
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
              ? 'This branch has not been analysed at its current head'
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

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat('en');
const DAY_MS = 86_400_000;

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

// Days are UTC days everywhere (period fields, labels, axes), like the churn buckets.
const dateFmt = new Intl.DateTimeFormat('en', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});
const monthFmt = new Intl.DateTimeFormat('en', { year: 'numeric', month: 'long', timeZone: 'UTC' });
const dayFmtUtc = new Intl.DateTimeFormat('en', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

function bucketLabel(time: number, bucket: Bucket): string {
  if (bucket === 'month') return monthFmt.format(time);
  if (bucket === 'week') return `Week of ${dayFmtUtc.format(time)}`;
  return dayFmtUtc.format(time);
}

type Axis = 'time' | 'commit';
const TOP_CHOICES = [3, 5, 8] as const;

interface ShownSeries {
  key: number;
  /** Internal ECharts series name (git names are untrusted and may collide). */
  id: string;
  name: string;
  detail: string | null;
  color: string;
  values: number[];
}

/** Charts and summary table of a published analysis, sharing dimension, legend and period. */
function Charts({ data }: { data: DashboardData }) {
  const theme = useChartTheme();
  const [dim, setDim] = useState<Dimension>('person');
  const [topN, setTopN] = useState<number>(8);
  const [axis, setAxis] = useState<Axis>('time');
  // Entity keys hidden through the legend; kept when N changes, cleared with the dimension.
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const times = data.commits.time;
  const n = times.length;
  const full = useMemo((): [number, number] => {
    const first = (times[0] ?? 0) * 1000;
    const last = (times[n - 1] ?? 0) * 1000;
    return last > first ? [first, last] : [first - DAY_MS, last + DAY_MS];
  }, [times, n]);
  // Period in ms; a ref feeds the chart option (no rebuild while dragging), the state the rest.
  const [period, setPeriod] = useState<[number, number] | null>(null);
  const periodRef = useRef<[number, number] | null>(null);
  const [rebuild, setRebuild] = useState(0);
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(debounce.current), []);

  const entities = useMemo(() => entitiesOf(data, dim), [data, dim]);
  const series = useMemo((): ShownSeries[] => {
    const byKey = new Map(entities.map((e) => [e.key, e]));
    return stackedSeries(data, dim, entities, topN).map((s) => ({
      key: s.key,
      id: `s${String(s.key)}`,
      name: s.name,
      detail: byKey.get(s.key)?.detail ?? null,
      color: slotColor(theme, s.color),
      values: s.values,
    }));
  }, [data, dim, entities, topN, theme]);

  const totalLines = useMemo(() => entities.reduce((a, e) => a + e.lines, 0), [entities]);
  const [start, end] = period ?? full;

  const choose =
    <T,>(set: (v: T) => void, keepHidden = false) =>
    (v: T) => {
      set(v);
      if (!keepHidden) setHidden(new Set());
      setShowAll(false);
    };
  const toggle = (key: number) =>
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const choosePeriod = (next: [number, number] | null) => {
    periodRef.current = next;
    setPeriod(next);
    setRebuild((r) => r + 1);
  };

  const onZoom = useCallback(
    (event: unknown) => {
      // Slider events carry start/end, scroll zooms a batch of them: percentages of the data
      // extent (first to last commit, or commit 0 to n - 1).
      const e = event as {
        start?: number;
        end?: number;
        batch?: { start?: number; end?: number }[];
      };
      const z = e.batch?.[0] ?? e;
      if (z.start === undefined || z.end === undefined) return;
      const [lo, hi] =
        axis === 'time' ? [(times[0] ?? 0) * 1000, (times[n - 1] ?? 0) * 1000] : [0, n - 1];
      const at = (pct: number) => lo + ((hi - lo) * pct) / 100;
      const first = Math.min(n - 1, Math.ceil(at(z.start)));
      const last = Math.max(0, Math.floor(at(z.end)));
      const next: [number, number] =
        axis === 'time'
          ? [at(z.start), at(z.end)]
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
    [axis, times, n],
  );
  const handlers = useMemo(() => ({ datazoom: onZoom }), [onZoom]);

  const areaOption = useMemo(
    () => areaChart(data, series, axis, theme, hidden, periodRef.current),
    // `rebuild` re-applies a reset period (read from the ref).
    [data, series, axis, theme, hidden, rebuild],
  );

  const visible = useCallback(
    (key: number) => !hidden.has(series.some((s) => s.key === key) ? key : OTHERS),
    [series, hidden],
  );
  const bucket = bucketFor(start, end);
  const bars = useMemo(
    () => churnBars(data, dim, visible, start, end, bucket),
    [data, dim, visible, start, end, bucket],
  );
  const churnOption = useMemo(
    () => churnChart(bars, bucket, start, end, theme),
    [bars, bucket, start, end, theme],
  );
  const rows = useMemo(
    () => summaryRows(data, dim, entities, start, end).filter((r) => visible(r.key)),
    [data, dim, entities, start, end, visible],
  );
  const range = commitRange(data, start, end);
  const periodTotal = rows.reduce((a, r) => a + r.lines, 0);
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
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3" role="toolbar">
        <Segmented
          label="Lines by"
          value={dim}
          options={[
            ['person', 'People'],
            ['language', 'Languages'],
          ]}
          onChange={choose(setDim)}
        />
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
          onChange={(v) => setAxis(v)}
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
            {range && ` · ${whole.format(range[1] - range[0] + 1)} commits`}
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
          <h2 className="text-sm font-semibold">
            Surviving lines by {dim === 'person' ? 'author' : 'language'}
          </h2>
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
        {totalLines === 0 && data.deltas.length === 0 ? (
          <p className="py-16 text-center text-sm text-zinc-500">
            No surviving lines outside excluded files.
          </p>
        ) : (
          <EChart
            option={areaOption}
            handlers={handlers}
            className="h-[380px] w-full"
            label={`Stacked area chart of surviving lines by ${dim === 'person' ? 'author' : 'language'}; the table below lists the same values.`}
          />
        )}
        <p className="mt-2 text-xs text-zinc-500">
          Drag the bar under the chart (or scroll on it), or set the dates above, to choose a
          period. Click a legend entry to hide it; the churn chart and the table follow.
          {data.excludedLines > 0 &&
            ` ${whole.format(data.excludedLines)} lines in vendored, generated or lock files are not counted.`}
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
              onClick={() => setAxis('time')}
            >
              Switch to time
            </button>
          </p>
        ) : bars.length === 0 ? (
          <p className="py-10 text-center text-sm text-zinc-500">
            No changes in this period for the shown {dim === 'person' ? 'authors' : 'languages'}.
          </p>
        ) : (
          <EChart
            option={churnOption}
            className="h-[240px] w-full"
            label="Diverging bar chart of lines added (up) and removed (down) per period"
          />
        )}
      </Card>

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
                <th className="px-4 py-2 font-medium">
                  {dim === 'person' ? 'Author' : 'Language'}
                </th>
                <th className="px-4 py-2 text-right font-medium">Lines</th>
                <th className="px-4 py-2 font-medium">Share</th>
                <th className="px-4 py-2 text-right font-medium">Added</th>
                <th className="px-4 py-2 text-right font-medium">Removed</th>
                {dim === 'person' && <th className="px-4 py-2 text-right font-medium">Commits</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {shownRows.map((r) => {
                const inSeries = series.some((s) => s.key === r.key);
                return (
                  <tr key={r.key}>
                    <td className="max-w-72 px-4 py-1.5">
                      <span className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="size-2.5 shrink-0 rounded-sm"
                          style={{
                            background: inSeries ? slotColor(theme, r.color) : theme.others,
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
                    {dim === 'person' && (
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
                    `${String(rows.length)} ${dim === 'person' ? 'authors' : 'languages'}`
                  )}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">{whole.format(periodTotal)}</td>
                <td colSpan={dim === 'person' ? 4 : 3} />
              </tr>
            </tfoot>
          </table>
        </div>
      </Card>
    </div>
  );
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: [T, string][];
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs font-medium text-zinc-500">{label}</span>
      <div
        role="radiogroup"
        aria-label={label}
        className="flex rounded-md border border-zinc-200 bg-white p-0.5 dark:border-zinc-800 dark:bg-zinc-900"
      >
        {options.map(([v, text]) => (
          <button
            key={v}
            role="radio"
            aria-checked={v === value}
            onClick={() => onChange(v)}
            className={cx(
              'rounded px-2.5 py-1 text-xs font-medium',
              v === value
                ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                : 'text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800',
            )}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A day picker for one end of the period (UTC days, like the charts' buckets). */
function DateField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (ms: number) => void;
}) {
  return (
    <label className="flex items-center gap-1">
      <span>{label}</span>
      <input
        type="date"
        value={isoDay(value)}
        min={isoDay(min)}
        max={isoDay(max)}
        onChange={(e) => {
          const ms = Date.parse(`${e.target.value}T00:00:00Z`);
          if (Number.isFinite(ms)) onChange(ms);
        }}
        className="rounded border border-zinc-200 bg-white px-1 py-0.5 text-xs dark:border-zinc-800 dark:bg-zinc-900"
      />
    </label>
  );
}

function axisStyle(theme: ChartTheme) {
  return {
    axisLine: { lineStyle: { color: theme.grid } },
    axisTick: { lineStyle: { color: theme.grid } },
    axisLabel: { color: theme.muted },
    splitLine: { lineStyle: { color: theme.grid } },
  };
}

function tooltipStyle(theme: ChartTheme) {
  return {
    confine: true,
    backgroundColor: theme.surface,
    borderColor: theme.grid,
    textStyle: { color: theme.text, fontSize: 12 },
    extraCssText: 'box-shadow: 0 4px 16px rgba(0,0,0,0.12); border-radius: 8px;',
  };
}

function swatch(color: string): string {
  return `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:${color}"></span>`;
}

function areaChart(
  data: DashboardData,
  series: ShownSeries[],
  axis: Axis,
  theme: ChartTheme,
  hidden: ReadonlySet<number>,
  period: [number, number] | null,
): ChartOption {
  const times = data.commits.time;
  const isTime = axis === 'time';
  const x = (i: number) => (isTime ? (times[i] ?? 0) * 1000 : i);
  let zoom: { startValue?: number; endValue?: number } = {};
  if (period) {
    if (isTime) zoom = { startValue: period[0], endValue: period[1] };
    else {
      const range = commitRange(data, period[0], period[1]);
      if (range) zoom = { startValue: range[0], endValue: range[1] };
      else {
        // No commit in the period: the gap between the commits around it.
        let before = 0;
        times.forEach((t, i) => {
          if (t * 1000 < period[0]) before = i;
        });
        zoom = { startValue: before, endValue: Math.min(before + 1, times.length - 1) };
      }
    }
  }
  return {
    animation: false,
    useUTC: true,
    color: series.map((s) => s.color),
    grid: { left: 8, right: 16, top: 16, bottom: 56, containLabel: true },
    // The legend is HTML (keyboard-operable) above the chart; this one only hides series.
    legend: {
      show: false,
      selected: Object.fromEntries(series.map((s) => [s.id, !hidden.has(s.key)])),
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: theme.muted, type: 'dashed' } },
      ...tooltipStyle(theme),
      formatter: (params: unknown) => {
        const list = params as {
          seriesIndex: number;
          color: string;
          value: [number, number, number];
        }[];
        const idx = list[0]?.value[2] ?? 0;
        const head = `<div style="margin-bottom:4px"><b>${escapeHtml(dateFmt.format((times[idx] ?? 0) * 1000))}</b> · <span style="font-family:monospace">${escapeHtml(data.commits.sha[idx] ?? '')}</span>${data.commits.merge[idx] ? ' · merge' : ''}</div>`;
        let total = 0;
        const lines = [...list]
          .reverse()
          .map((p) => {
            const v = p.value[1];
            total += v;
            return `<div style="display:flex;justify-content:space-between;gap:16px"><span>${swatch(p.color)}${escapeHtml(series[p.seriesIndex]?.name ?? '')}</span><span style="font-variant-numeric:tabular-nums">${whole.format(v)}</span></div>`;
          })
          .join('');
        return `${head}${lines}<div style="display:flex;justify-content:space-between;gap:16px;margin-top:4px;border-top:1px solid ${theme.grid};padding-top:4px"><span>Total shown</span><span style="font-variant-numeric:tabular-nums">${whole.format(total)}</span></div>`;
      },
    },
    xAxis: isTime
      ? { type: 'time', ...axisStyle(theme), splitLine: { show: false } }
      : {
          type: 'value',
          min: 0,
          max: Math.max(0, times.length - 1),
          minInterval: 1,
          name: 'First-parent commits',
          nameLocation: 'middle',
          nameGap: 26,
          nameTextStyle: { color: theme.muted },
          ...axisStyle(theme),
          axisLabel: { color: theme.muted, formatter: (v: number) => `#${String(v + 1)}` },
          splitLine: { show: false },
        },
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
        labelFormatter: (v: number) =>
          isTime ? dateFmt.format(v) : `#${String(Math.round(v) + 1)}`,
      },
    ],
    series: series.map((s) => ({
      type: 'line',
      name: s.id,
      stack: 'lines',
      symbol: 'none',
      showSymbol: false,
      // A thin line in the surface colour separates the stacked fills.
      lineStyle: { width: 1.5, color: theme.surface },
      areaStyle: { color: s.color, opacity: 1 },
      itemStyle: { color: s.color },
      // The crosshair tooltip reads the values; no fading of the other series on hover.
      emphasis: { disabled: true },
      // [x, lines, commit index]; on the time axis, commits sharing a timestamp show the last.
      data: s.values
        .map((v, i) => [x(i), v, i])
        .filter(([, , i]) => !isTime || times[i ?? 0] !== times[(i ?? 0) + 1]),
    })),
  };
}

function churnChart(
  bars: { time: number; added: number; removed: number }[],
  bucket: Bucket,
  start: number,
  end: number,
  theme: ChartTheme,
): ChartOption {
  // The axis starts at the first bucket, even when the period starts inside it: bars stay evenly
  // spaced (ECharts sizes them from the smallest gap).
  const min = Math.min(start, bars[0]?.time ?? start);
  return {
    animation: false,
    useUTC: true,
    grid: { left: 8, right: 16, top: 32, bottom: 8, containLabel: true },
    legend: {
      top: 0,
      left: 0,
      icon: 'roundRect',
      itemWidth: 12,
      itemHeight: 8,
      textStyle: { color: theme.text },
      inactiveColor: theme.grid,
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: theme.zoomFill } },
      ...tooltipStyle(theme),
      formatter: (params: unknown) => {
        const list = params as { dataIndex: number }[];
        const bar = bars[list[0]?.dataIndex ?? 0];
        if (!bar) return '';
        return `<div style="margin-bottom:4px"><b>${escapeHtml(bucketLabel(bar.time, bucket))}</b></div>
<div style="display:flex;justify-content:space-between;gap:16px"><span>${swatch(theme.added)}Added</span><span>+${whole.format(bar.added)}</span></div>
<div style="display:flex;justify-content:space-between;gap:16px"><span>${swatch(theme.removed)}Removed</span><span>−${whole.format(bar.removed)}</span></div>
<div style="display:flex;justify-content:space-between;gap:16px;margin-top:4px;border-top:1px solid ${theme.grid};padding-top:4px"><span>Net</span><span>${bar.added - bar.removed >= 0 ? '+' : '−'}${whole.format(Math.abs(bar.added - bar.removed))}</span></div>`;
      },
    },
    xAxis: {
      type: 'time',
      min,
      max: end,
      ...axisStyle(theme),
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      ...axisStyle(theme),
      axisLabel: { color: theme.muted, formatter: (v: number) => compact.format(Math.abs(v)) },
    },
    series: [
      {
        type: 'bar',
        name: 'Lines added',
        stack: 'churn',
        barMaxWidth: 14,
        itemStyle: { color: theme.added, borderRadius: [3, 3, 0, 0] },
        data: bars.map((b) => [b.time, b.added]),
      },
      {
        type: 'bar',
        name: 'Lines removed',
        stack: 'churn',
        barMaxWidth: 14,
        itemStyle: { color: theme.removed, borderRadius: [0, 0, 3, 3] },
        data: bars.map((b) => [b.time, -b.removed]),
      },
    ],
  };
}
