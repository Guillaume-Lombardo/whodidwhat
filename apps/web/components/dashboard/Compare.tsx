'use client';

import { useState } from 'react';
import {
  type AggregateData,
  comparisonDates,
  type ComparisonRow,
  type Dates,
  DAY_MS,
} from '@/lib/aggregate';
import { withBasePath } from '@/lib/base-path';
import { Alert, Button, Card } from '../ui';
import { isoDay, whole } from './common';

const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 });
const signed = new Intl.NumberFormat('en', { signDisplay: 'exceptZero' });
const date = (d: number) => isoDay(d * DAY_MS);

export function Compare({
  data,
  period = data.period,
  dates,
  onChange,
  selection,
}: {
  data: AggregateData;
  period?: AggregateData['period'];
  dates: Dates | null;
  onChange: (dates: Dates | null) => void;
  selection: string;
}) {
  const [open, setOpen] = useState(!!dates);
  const [a, setA] = useState(dates ? date(dates[0]) : '');
  const [b, setB] = useState(dates ? date(dates[1]) : '');
  const [all, setAll] = useState(false);
  const draft = comparisonDates(a, b);
  if (!open)
    return (
      <Button
        disabled={!period}
        onClick={() => {
          if (!period) return;
          setA(isoDay(period[0]));
          setB(isoDay(period[1]));
          setOpen(true);
        }}
      >
        Compare dates
      </Button>
    );
  const timeline = data.timeline;
  const clamped =
    dates && timeline && (dates[0] * DAY_MS < timeline[0] || dates[1] * DAY_MS > timeline[1]);
  const result = data.comparison;
  const collapsed =
    !timeline ||
    timeline[0] === timeline[1] ||
    (dates && (dates[1] * DAY_MS <= timeline[0] || dates[0] * DAY_MS >= timeline[1]));
  const matches =
    result &&
    timeline &&
    dates &&
    result.dates[0] * DAY_MS === Math.max(dates[0] * DAY_MS, timeline[0]) &&
    result.dates[1] * DAY_MS === Math.min(dates[1] * DAY_MS, timeline[1]);
  const commits = result?.total.commits !== undefined;
  const render = (r: ComparisonRow) => (
    <tr key={r.key} className="border-t border-zinc-200 dark:border-zinc-800">
      <th scope="row" className="min-w-32 max-w-60 text-left font-medium wrap-anywhere">
        {r.name}
        {r.detail && <div className="text-xs font-normal text-zinc-500">{r.detail}</div>}
      </th>
      <td>{whole.format(r.a)}</td>
      <td>{percent.format(r.shareA)}</td>
      <td>{whole.format(r.b)}</td>
      <td>{percent.format(r.shareB)}</td>
      <td>{signed.format(r.delta)}</td>
      <td>{r.relative === null ? '—' : percent.format(r.relative)}</td>
      <td>{whole.format(r.added)}</td>
      <td>{whole.format(r.removed)}</td>
      {commits && <td>{whole.format(r.commits ?? 0)}</td>}
    </tr>
  );
  return (
    <Card className="min-w-0 w-full space-y-3 p-4 text-sm">
      <form
        className="flex flex-wrap items-center gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft) onChange(draft);
        }}
      >
        {(['A', 'B'] as const).map((label) => (
          <label key={label} className="flex items-center gap-2">
            Date {label}
            <input
              type="date"
              required
              className="rounded border border-zinc-300 px-2 py-1 dark:border-zinc-700"
              value={label === 'A' ? a : b}
              onChange={(e) => (label === 'A' ? setA : setB)(e.target.value)}
            />
          </label>
        ))}
        <Button type="submit" variant="primary" disabled={!draft}>
          Compare
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            onChange(null);
            setOpen(false);
          }}
        >
          Close comparison
        </Button>
      </form>
      {!draft && <Alert tone="warning">Choose two dates with A before B.</Alert>}
      <p className="text-xs text-zinc-600 dark:text-zinc-400">
        End of each UTC day. Activity excludes A and includes B. All filtered entities count, even
        hidden series. A dash means no starting lines.
      </p>
      {clamped && timeline && (
        <Alert tone="warning">
          Dates limited to the timeline ({isoDay(timeline[0])} to {isoDay(timeline[1])}).
        </Alert>
      )}
      {dates && !matches && (
        <p role="status">
          {collapsed ? 'Two distinct days within the timeline are needed.' : 'Updating comparison…'}
        </p>
      )}
      {dates && result && matches && (
        <>
          <div className="flex flex-wrap justify-between gap-2">
            <h2 className="font-semibold">
              Ownership by {data.groupBy} · {date(result.dates[0])} → {date(result.dates[1])}
            </h2>
            <a
              className="text-indigo-600 underline dark:text-indigo-400"
              href={withBasePath(`/dashboard${selection}&a=${date(dates[0])}&b=${date(dates[1])}`)}
            >
              Share projects and dates
            </a>
          </div>
          <div
            tabIndex={0}
            role="region"
            aria-label="Comparison results"
            className="overflow-x-auto"
          >
            <table
              data-testid="comparison"
              className="w-full text-right tabular-nums [&_td]:px-2 [&_th]:px-2 [&_th]:py-2"
            >
              <thead className="text-xs whitespace-nowrap text-zinc-600 dark:text-zinc-400">
                <tr>
                  <th className="text-left">Entity</th>
                  <th>Lines A</th>
                  <th>Share A</th>
                  <th>Lines B</th>
                  <th>Share B</th>
                  <th>Change</th>
                  <th>Change %</th>
                  <th>Added</th>
                  <th>Removed</th>
                  {commits && <th>Commits</th>}
                </tr>
              </thead>
              <tbody>{(all ? result.rows : result.rows.slice(0, 15)).map(render)}</tbody>
              <tfoot className="font-semibold">
                {render(result.total)}
                {result.others && render(result.others)}
              </tfoot>
            </table>
          </div>
          {!all && result.rows.length > 15 && (
            <Button onClick={() => setAll(true)}>Show all {result.rows.length}</Button>
          )}
          {result.moreRows > 0 && <p>{result.moreRows} more entities included in totals.</p>}
        </>
      )}
    </Card>
  );
}
