'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type SelectionEntry, selectionSearch } from '@/lib/selection';
import type { ProjectDto, ProjectLookup } from '@/lib/types';
import { ApiError, apiFetch, isSessionEnded } from '../fetch-json';
import { Alert, Button, Card, cx } from '../ui';
import { GroupTree } from './GroupTree';
import { ProjectList } from './ProjectList';
import { SelectionPanel } from './SelectionPanel';

export type LookupState = 'loading' | 'ok' | 'not_accessible' | 'branch_missing' | 'error';

export interface PickerApi {
  isSelected: (id: number) => boolean;
  /** Adds projects (default branch); returns how many could not be added (limit reached). */
  add: (projects: ProjectDto[]) => number;
  remove: (ids: number[]) => void;
  setBranch: (id: number, branch: string) => void;
  onError: (err: unknown) => void;
}

type Tab = 'groups' | 'projects';

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

export function Picker({
  initialSelection,
  maxSelection,
}: {
  initialSelection: SelectionEntry[];
  maxSelection: number;
}) {
  const [selection, setSelection] = useState<SelectionEntry[]>(initialSelection);
  const [projects, setProjects] = useState<Map<number, ProjectDto>>(new Map());
  const [lookup, setLookup] = useState<Map<number, LookupState>>(new Map());
  const [tab, setTab] = useState<Tab>('groups');
  const [query, setQuery] = useState('');
  const search = useDebounced(query.trim(), 300);
  const [error, setError] = useState<string | null>(null);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const onError = useCallback((err: unknown) => {
    if (isSessionEnded(err)) setSessionEnded(true);
    else setError(err instanceof ApiError ? err.message : 'Something went wrong.');
  }, []);

  // The URL is the source of truth for sharing: mirror the selection into it.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const url = `${window.location.pathname}${selectionSearch(window.location.search, selection)}`;
    window.history.replaceState(window.history.state, '', url);
  }, [selection]);

  // A shared selection is re-read with the viewer's own token.
  useEffect(() => {
    if (initialSelection.length === 0) return;
    setLookup(new Map<number, LookupState>(initialSelection.map((e) => [e.id, 'loading'])));
    const qs = selectionSearch('', initialSelection);
    apiFetch<ProjectLookup[]>(`/api/gitlab/projects/lookup${qs}`)
      .then((results) => {
        const found = new Map<number, ProjectDto>();
        const states = new Map<number, LookupState>();
        for (const r of results) {
          if (r.project) found.set(r.id, r.project);
          states.set(
            r.id,
            r.project === null ? 'not_accessible' : r.branchExists ? 'ok' : 'branch_missing',
          );
        }
        setProjects((prev) => new Map([...prev, ...found]));
        setLookup(states);
        // A bare `p=<id>` becomes `<id>:<default branch>` so the link pins the branch.
        setSelection((prev) =>
          prev.map((e) => {
            const branch = found.get(e.id)?.defaultBranch;
            return e.branch === null && branch ? { ...e, branch } : e;
          }),
        );
      })
      .catch((err: unknown) => {
        setLookup(new Map<number, LookupState>(initialSelection.map((e) => [e.id, 'error'])));
        onError(err);
      });
  }, [initialSelection, onError]);

  const selectedIds = useMemo(() => new Set(selection.map((e) => e.id)), [selection]);

  const api: PickerApi = useMemo(
    () => ({
      isSelected: (id) => selectedIds.has(id),
      add: (list) => {
        const addable = list.filter((p) => p.defaultBranch !== null && !selectedIds.has(p.id));
        const room = Math.max(0, maxSelection - selectedIds.size);
        const added = addable.slice(0, room);
        if (added.length > 0) {
          setProjects((prev) => new Map([...prev, ...added.map((p) => [p.id, p] as const)]));
          setLookup((prev) => new Map([...prev, ...added.map((p) => [p.id, 'ok'] as const)]));
          setSelection((prev) => [
            ...prev,
            ...added.map((p) => ({ id: p.id, branch: p.defaultBranch })),
          ]);
        }
        const skipped = addable.length - added.length;
        setNotice(
          skipped > 0
            ? `Selection is limited to ${String(maxSelection)} projects: ${String(skipped)} not added.`
            : null,
        );
        return skipped;
      },
      remove: (ids) => {
        const drop = new Set(ids);
        setSelection((prev) => prev.filter((e) => !drop.has(e.id)));
        setNotice(null);
      },
      setBranch: (id, branch) => {
        setSelection((prev) => prev.map((e) => (e.id === id ? { ...e, branch } : e)));
        setLookup((prev) => new Map(prev).set(id, 'ok'));
      },
      onError,
    }),
    [selectedIds, maxSelection, onError],
  );

  const tabs: { id: Tab; label: string }[] = [
    { id: 'groups', label: 'Groups' },
    { id: 'projects', label: 'Your projects' },
  ];

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_26rem]">
      <div className="space-y-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Choose projects</h1>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            Check a group to select all its projects, or pick projects one by one.
          </p>
        </div>
        {sessionEnded && (
          <Alert>
            Your session has ended.{' '}
            <button className="font-medium underline" onClick={() => window.location.reload()}>
              Sign in again
            </button>
          </Alert>
        )}
        {error && (
          <Alert>
            {error}{' '}
            <button className="font-medium underline" onClick={() => setError(null)}>
              Dismiss
            </button>
          </Alert>
        )}
        <Card>
          <div className="flex flex-col gap-3 border-b border-zinc-200 p-3 sm:flex-row sm:items-center dark:border-zinc-800">
            <div role="tablist" aria-label="Browse" className="flex gap-1">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  role="tab"
                  id={`tab-${t.id}`}
                  aria-selected={tab === t.id}
                  aria-controls={`panel-${t.id}`}
                  onClick={() => setTab(t.id)}
                  className={cx(
                    'rounded-md px-3 py-1.5 text-sm font-medium',
                    tab === t.id
                      ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                      : 'text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800',
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tab === 'groups' ? 'Search groups' : 'Search projects'}
              aria-label={tab === 'groups' ? 'Search groups' : 'Search projects'}
              className="w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm placeholder:text-zinc-400 sm:ml-auto sm:max-w-xs dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div
            role="tabpanel"
            id={`panel-${tab}`}
            aria-labelledby={`tab-${tab}`}
            className="max-h-[36rem] overflow-y-auto p-2"
          >
            {tab === 'groups' ? (
              <GroupTree key={`g:${search}`} search={search} api={api} />
            ) : (
              <ProjectList key={`p:${search}`} search={search} api={api} />
            )}
          </div>
        </Card>
      </div>
      <SelectionPanel
        selection={selection}
        projects={projects}
        lookup={lookup}
        notice={notice}
        maxSelection={maxSelection}
        api={api}
        onClear={() => {
          setSelection([]);
          setNotice(null);
        }}
      />
    </div>
  );
}

export function EmptyState({ children }: { children: React.ReactNode }) {
  return <p className="px-3 py-8 text-center text-sm text-zinc-500">{children}</p>;
}

export function LoadMore({ onClick, loading }: { onClick: () => void; loading: boolean }) {
  return (
    <div className="px-2 py-2">
      <Button variant="ghost" onClick={onClick} disabled={loading} className="w-full">
        {loading ? 'Loading…' : 'Load more'}
      </Button>
    </div>
  );
}
