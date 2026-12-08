'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import type { Bucket } from '@/lib/dashboard-model';
import type { BranchAccessStatus } from '@/lib/types';
import { cx } from '../ui';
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
export const DAY_MS = 86_400_000;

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
