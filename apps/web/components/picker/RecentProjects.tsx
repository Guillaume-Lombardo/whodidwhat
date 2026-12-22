'use client';

import Link from 'next/link';
import { useState } from 'react';
import { type FuzzyResult, fuzzyResults } from '@/lib/fuzzy';
import { fitsInUrl, selectionSearch } from '@/lib/selection';
import type { RecentAnalysis } from '@/lib/types';
import { Badge, Card, Checkbox } from '../ui';
import { ForceRefresh } from '../analysis/ForceRefresh';
import { Highlighted } from './Highlighted';

type AnalysisMatch = FuzzyResult<RecentAnalysis>;
const fields = (item: RecentAnalysis) => [item.name, item.path] as const;
const namespace = ({ path }: RecentAnalysis) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const linkClass = 'font-medium text-indigo-700 hover:underline dark:text-indigo-300';
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

/** A shareable dashboard has one branch per project. Keep the first occurrence of each project. */
function onePerProject(items: RecentAnalysis[]): RecentAnalysis[] {
  const seen = new Set<number>();
  return items.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function dashboardHref(items: RecentAnalysis[], instance: string): string {
  return `/dashboard${selectionSearch('', items, instance)}`;
}

function dashboardLimit(items: RecentAnalysis[], instance: string, maxSelection: number) {
  if (items.length > maxSelection)
    return `A dashboard can include up to ${String(maxSelection)} projects.`;
  if (!fitsInUrl(items, instance)) return 'These branches make the dashboard link too long.';
  return null;
}

interface AnalysisGroup {
  path: string;
  rows: AnalysisMatch[];
  children: Map<string, AnalysisGroup>;
}

function groupResults(results: AnalysisMatch[]): AnalysisGroup[] {
  const root: AnalysisGroup = { path: '', rows: [], children: new Map() };
  for (const result of results) {
    const segments = namespace(result.item).split('/');
    let group = root;
    let path = '';
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment;
      let child = group.children.get(segment);
      if (!child) {
        child = { path, rows: [], children: new Map() };
        group.children.set(segment, child);
      }
      group = child;
    }
    group.rows.push(result);
  }
  return [...root.children.values()];
}

export function RecentProjects({
  analyses,
  instance,
  maxSelection,
}: {
  analyses: RecentAnalysis[];
  instance: string;
  maxSelection: number;
}) {
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Map<number, string>>(new Map());
  const results = fuzzyResults(analyses, query, fields);
  const groups = groupResults(results);
  const inFilter = onePerProject(results.map(({ item }) => item));
  const selected = analyses.filter(({ id, branch }) => selection.get(id) === branch);
  const matchingSelected = new Set(
    results.filter(({ item }) => selection.get(item.id) === item.branch).map(({ item }) => item.id),
  );
  const checked = inFilter.length > 0 && matchingSelected.size === inFilter.length;
  const problem = dashboardLimit(selected, instance, maxSelection);
  const isSelected = ({ id, branch }: RecentAnalysis) => selection.get(id) === branch;

  function selectVisible(select: boolean) {
    setSelection((prev) => {
      const next = new Map(prev);
      for (const { id, branch } of inFilter) {
        if (select && !matchingSelected.has(id)) next.set(id, branch);
        else if (!select) next.delete(id);
      }
      return next;
    });
  }

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-zinc-200 p-3 dark:border-zinc-800">
        <input
          type="search"
          maxLength={100}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Search analysed projects"
          placeholder="Search analysed projects"
          className="w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm sm:w-64 dark:border-zinc-700 dark:bg-zinc-950"
        />
        <div className="flex items-center gap-2">
          <Checkbox
            label="Select all matching projects"
            checked={checked || (matchingSelected.size > 0 && 'indeterminate')}
            disabled={inFilter.length === 0}
            onChange={selectVisible}
          />
          <span className="text-sm">Select all matching projects</span>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-sm" aria-live="polite">
          {selected.length > 0 && (
            <span className="text-zinc-600 dark:text-zinc-400">{selected.length} selected</span>
          )}
          {selected.length > 1 && problem === null ? (
            <Link
              href={dashboardHref(selected, instance)}
              className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500"
            >
              Open combined dashboard
            </Link>
          ) : (
            <button
              type="button"
              disabled
              className="rounded-md bg-zinc-100 px-3 py-1.5 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
            >
              Open combined dashboard
            </button>
          )}
          {problem && (
            <p className="text-amber-900 dark:text-amber-300">{problem} Select fewer projects.</p>
          )}
        </div>
      </div>
      {groups.length === 0 ? (
        <p className="px-4 py-8 text-center text-sm text-zinc-500">
          No analysed project matches “{query}”.
        </p>
      ) : (
        <div className="max-h-[34rem] divide-y divide-zinc-200 overflow-y-auto dark:divide-zinc-800">
          {groups.map((group) => (
            <GroupRows
              key={group.path}
              group={group}
              analyses={analyses}
              instance={instance}
              maxSelection={maxSelection}
              isSelected={isSelected}
              onToggle={(item, select) =>
                setSelection((prev) => {
                  const next = new Map(prev);
                  if (select) next.set(item.id, item.branch);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
          ))}
        </div>
      )}
    </Card>
  );
}

function GroupRows({
  group,
  analyses,
  instance,
  maxSelection,
  isSelected,
  onToggle,
}: {
  group: AnalysisGroup;
  analyses: RecentAnalysis[];
  instance: string;
  maxSelection: number;
  isSelected: (item: RecentAnalysis) => boolean;
  onToggle: (item: RecentAnalysis, select: boolean) => void;
}) {
  const path = group.path;
  const members = onePerProject(
    analyses.filter(
      (item) => namespace(item) === path || (path !== '' && item.path.startsWith(`${path}/`)),
    ),
  );
  const problem = dashboardLimit(members, instance, maxSelection);
  return (
    <section aria-label={path || 'Projects without a namespace'}>
      <div className="flex flex-wrap items-center justify-between gap-2 bg-zinc-50 px-4 py-2 text-sm dark:bg-zinc-800/80">
        <h3 className="font-semibold">{path || 'Projects without a namespace'}</h3>
        {path &&
          (problem ? (
            <p className="text-xs text-amber-900 dark:text-amber-300">
              {problem} Select projects to open a dashboard.
            </p>
          ) : (
            <Link
              href={dashboardHref(members, instance)}
              aria-label={`Open group dashboard for ${path}`}
              className={linkClass}
            >
              Open group dashboard
            </Link>
          ))}
      </div>
      <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
        {group.rows.map(({ item, nameMatch, pathMatch }) => (
          <li
            key={`${String(item.id)}:${item.branch}`}
            className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm sm:flex-nowrap"
          >
            <Checkbox
              label={`Select ${item.path} (${item.branch})`}
              checked={isSelected(item)}
              onChange={(select) => onToggle(item, select)}
            />
            <div className="min-w-[7rem] flex-1">
              <div className="truncate font-medium">
                <Highlighted text={item.name} match={nameMatch} />
              </div>
              <div className="truncate text-xs text-zinc-500 dark:text-zinc-400" title={item.path}>
                <Highlighted text={item.path} match={pathMatch} />
              </div>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-600 dark:text-zinc-400">
              <Badge>{item.branch}</Badge>
              <time dateTime={new Date(item.analysedAt).toISOString()}>
                {dateFormat.format(item.analysedAt)}
              </time>
              <code>{item.shortSha}</code>
              {!item.current && <Badge tone="warning">Update available</Badge>}
            </div>
            <Link
              href={dashboardHref([item], instance)}
              aria-label={`Open dashboard for ${item.path} (${item.branch})`}
              className={linkClass}
            >
              Open dashboard
            </Link>
            <ForceRefresh
              instance={instance}
              projectId={item.id}
              name={item.path}
              branch={item.branch}
            />
          </li>
        ))}
      </ul>
      {group.children.size > 0 && (
        <div className="ml-4 border-l border-zinc-200 dark:border-zinc-800">
          {[...group.children.values()].map((child) => (
            <GroupRows
              key={child.path}
              group={child}
              analyses={analyses}
              instance={instance}
              maxSelection={maxSelection}
              isSelected={isSelected}
              onToggle={onToggle}
            />
          ))}
        </div>
      )}
    </section>
  );
}
