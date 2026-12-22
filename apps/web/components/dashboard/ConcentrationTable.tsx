import type { AggregateData, Concentration } from '@/lib/aggregate';
import { Card } from '../ui';
import { whole } from './common';

function Metrics({ value }: { value: Concentration['people'] }) {
  return (
    <>
      <td>{value ? `${(value.top * 100).toFixed(1)}%` : '—'}</td>
      <td>{value?.half ?? '—'}</td>
      <td>{value?.hhi.toFixed(3) ?? '—'}</td>
    </>
  );
}

export function ConcentrationTable({ data }: { data: AggregateData }) {
  if (!data.concentration?.length) return null;
  return (
    <Card className="p-4">
      <h2 className="text-sm font-semibold">Ownership concentration by component</h2>
      <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
        Filtered lines at period end, including hidden series. Matching component names combine
        across projects. Ownership alone cannot measure knowledge, expertise or availability.
      </p>
      <div className="my-3 overflow-x-auto">
        <table
          className="w-full text-right text-sm tabular-nums [&_td]:px-2 [&_th]:px-2 [&_th]:py-1"
          data-testid="concentration"
        >
          <thead className="whitespace-nowrap text-xs text-zinc-600 dark:text-zinc-400">
            <tr>
              <th rowSpan={2} className="text-left">
                Component
              </th>
              <th rowSpan={2}>Lines</th>
              <th
                colSpan={4}
                scope="colgroup"
                className="text-center bg-indigo-50 dark:bg-indigo-950"
              >
                People
              </th>
              <th colSpan={4} scope="colgroup" className="text-center bg-teal-50 dark:bg-teal-950">
                Teams
              </th>
            </tr>
            <tr>
              {['Ungrouped', 'Unassigned'].map((label) => (
                <Headings key={label} label={label} />
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {data.concentration.map((row) => (
              <tr key={row.component}>
                <th className="text-left font-medium break-all">{row.component}</th>
                <td>{whole.format(row.lines)}</td>
                <Metrics value={row.people} />
                <td>{whole.format(row.ungrouped)}</td>
                <Metrics value={row.teams} />
                <td>{whole.format(row.unassigned)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
        <p>
          Top share is the largest share. Half counts the fewest owners covering at least 50%. HHI
          sums squared shares (1 for a single owner). A dash means no eligible lines.
        </p>
        <p>
          Ungrouped lines count under separate Git identities after aliases. Team figures exclude
          Unassigned lines and use {data.teamLevel ? 'the displayed team level' : 'top-level teams'}
          .
        </p>
      </div>
    </Card>
  );
}

function Headings({ label }: { label: string }) {
  return (
    <>
      <th>Top share</th>
      <th>Half</th>
      <th>HHI</th>
      <th>{label}</th>
    </>
  );
}
