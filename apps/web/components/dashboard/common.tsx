'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import {
  DAY_MS,
  wholeDays,
  type Bucket,
  type AggregateData,
  type AggregateSeries,
  type Facet,
} from '@/lib/aggregate';
import type { DashboardData, BranchAccessStatus } from '@/lib/types';
import { Button, Checkbox, cx } from '../ui';
import type { ChartOption } from './EChart';
import type { ChartTheme } from './theme';

/** Pieces shared by the single-project and the aggregated dashboards. */

/** Refresh the shared layout when the dashboard starts showing an analysis with new rules. */
export function useRefreshRulesFooter(status: BranchAccessStatus | undefined): void {
  const router = useRouter();
  const rulesHash = status?.state === 'ready' ? status.rulesHash : undefined;
  useEffect(() => {
    const footerHash =
      document.querySelector<HTMLElement>('footer[data-rules-hash]')?.dataset.rulesHash;
    if (rulesHash !== undefined && footerHash !== rulesHash) router.refresh();
  }, [router, rulesHash]);
}

export const compact = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 1,
});
export const whole = new Intl.NumberFormat('en');
export { DAY_MS };

export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

// Days are UTC days everywhere (period fields, labels, axes), like the churn buckets.
export const dateFmt = new Intl.DateTimeFormat('en', {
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

export function bucketLabel(time: number, bucket: Bucket): string {
  if (bucket === 'month') return monthFmt.format(time);
  if (bucket === 'week') return `Week of ${dayFmtUtc.format(time)}`;
  return dayFmtUtc.format(time);
}

export function Segmented<T extends string>({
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
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-medium text-zinc-500">{label}</span>
      <div
        role="radiogroup"
        aria-label={label}
        className="flex flex-wrap rounded-md border border-zinc-200 bg-white p-0.5 dark:border-zinc-800 dark:bg-zinc-900"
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

export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A day picker for one end of the period (UTC days, like the charts' buckets). */
export function DateField({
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

export function axisStyle(theme: ChartTheme) {
  return {
    axisLine: { lineStyle: { color: theme.grid } },
    axisTick: { lineStyle: { color: theme.grid } },
    axisLabel: { color: theme.muted },
    splitLine: { lineStyle: { color: theme.grid } },
  };
}

export function tooltipStyle(theme: ChartTheme) {
  return {
    confine: true,
    backgroundColor: theme.surface,
    borderColor: theme.grid,
    textStyle: { color: theme.text, fontSize: 12 },
    extraCssText: 'box-shadow: 0 4px 16px rgba(0,0,0,0.12); border-radius: 8px;',
  };
}

export function swatch(color: string): string {
  return `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:${color}"></span>`;
}

export function churnChart(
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

export interface ShownSeries extends AggregateSeries {
  /** Internal ECharts series name (keys are untrusted text). */
  id: string;
  color: string;
}

/** A filter on one facet: values with their lines (the other filters applied). */
export function FilterMenu({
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

/** Place ownership at the last millisecond of each bucket inside the timeline. */
export function pointTimes(data: AggregateData): number[] {
  if (!data.timeline) return [];
  const limit = data.timeline[1] + DAY_MS;
  return data.buckets.map((_, i) => (data.buckets[i + 1] ?? limit) - 1);
}

export function areaChart(
  data: AggregateData,
  series: ShownSeries[],
  xs: number[],
  theme: ChartTheme,
  hidden: ReadonlySet<string>,
  period: [number, number] | null = data.period,
  commits?: DashboardData['commits'],
): ChartOption {
  const timePeriod = !commits && data.period ? wholeDays(...data.period) : null;
  // A combined response can arrive during a newer drag. Keep the latest zoom,
  // but use the response's own dates for its summary points and labels.
  const range = !commits && period ? wholeDays(...period) : null;
  let zoom = range ? { startValue: range[0], endValue: range[1] } : {};
  if (period && commits) {
    const first = commits.time.findIndex((t) => t * 1000 >= period[0]);
    const last = commits.time.findLastIndex((t) => t * 1000 <= period[1]);
    // A gap without commits is bounded by the surrounding points.
    if (first >= 0 && last >= 0)
      zoom = { startValue: Math.min(first, last), endValue: Math.max(first, last) };
    else zoom = {};
  }
  // The final week or month can extend beyond the selected day. Insert the exact
  // summary there, keeping later bucket ends available when the user zooms out.
  const first = timePeriod ? xs.findIndex((x) => x >= timePeriod[0]) : -1;
  const last = timePeriod ? xs.findIndex((x) => x >= timePeriod[1]) : -1;
  const partial = timePeriod && xs[last] !== timePeriod[1];
  const lines = new Map(Object.entries(data.moreRowLines));
  if (partial) {
    for (const row of data.rows) lines.set(row.series, (lines.get(row.series) ?? 0) + row.lines);
  }
  const points = (s: ShownSeries) => {
    const values = s.values.map((v, i) => [commits ? i : (xs[i] ?? 0), v, i]);
    if (timePeriod) {
      if (partial) values.splice(last, 0, [timePeriod[1], lines.get(s.key) ?? 0, -1]);
      // Extend the first visible value to the left edge, even for a single day.
      const point = values[first];
      if (point) values.splice(first, 0, [timePeriod[0], point[1] ?? 0, point[2] ?? 0]);
    }
    return values;
  };
  const timeLabel = (index: number) =>
    timePeriod && (index === -1 || xs[index] === timePeriod[1])
      ? dateFmt.format(timePeriod[1])
      : bucketLabel(data.buckets[index] ?? 0, data.bucket);
  const filterMode = commits ? 'none' : 'filter';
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
        const head = commits
          ? `<div style="margin-bottom:4px"><b>${escapeHtml(dateFmt.format((commits.time[idx] ?? 0) * 1000))}</b> · <span style="font-family:monospace">${escapeHtml(commits.sha[idx] ?? '')}</span>${commits.merge[idx] ? ' · merge' : ''}</div>`
          : `<div style="margin-bottom:4px"><b>End of ${escapeHtml(timeLabel(idx))}</b></div>`;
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
    xAxis: commits
      ? {
          type: 'value',
          min: 0,
          max: Math.max(0, commits.time.length - 1),
          minInterval: 1,
          name: 'First-parent commits',
          nameLocation: 'middle',
          nameGap: 26,
          nameTextStyle: { color: theme.muted },
          ...axisStyle(theme),
          axisLabel: { color: theme.muted, formatter: (v: number) => `#${String(v + 1)}` },
          splitLine: { show: false },
        }
      : {
          type: 'time',
          min: data.timeline?.[0],
          max: xs.at(-1),
          ...axisStyle(theme),
          splitLine: { show: false },
        },
    yAxis: {
      type: 'value',
      ...axisStyle(theme),
      axisLabel: { color: theme.muted, formatter: (v: number) => compact.format(v) },
    },
    dataZoom: [
      { type: 'inside', filterMode, ...zoom },
      {
        type: 'slider',
        filterMode,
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
          commits ? `#${String(Math.round(v) + 1)}` : dateFmt.format(v),
      },
    ],
    series: series.map((s) => ({
      type: 'line',
      name: s.id,
      stack: 'lines',
      // A zero-height layer would cover the previous owner's marker.
      symbol: s.values.length === 1 && s.values[0] !== 0 ? 'circle' : 'none',
      showSymbol: s.values.length === 1 && s.values[0] !== 0,
      lineStyle: { width: 1.5, color: theme.surface },
      areaStyle: { color: s.color, opacity: 1 },
      itemStyle: { color: s.color },
      emphasis: { disabled: true },
      // [x, surviving lines, point index or -1 for a partial bucket]
      data: points(s),
    })),
  };
}
