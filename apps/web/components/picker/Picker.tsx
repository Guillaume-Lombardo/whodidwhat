'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PICKER_BATCH_SIZE } from '@/lib/picker';
import { fitsInUrl, type SelectionEntry, selectionSearch } from '@/lib/selection';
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
  instance,
  initialSelection,
  foreignInstance,
  maxSelection,
  onPublished,
}: {
  /** The session's instance, written into shared links. */
  instance: string;
  initialSelection: SelectionEntry[];
  /**
   * Set when the opened link was made on another instance (its selection is then ignored): that
   * instance, or '' when it is not an allowed one (never displayed).
   */
  foreignInstance: string | null;
  maxSelection: number;
  onPublished: () => void;
}) {
  const [selection, setSelection] = useState<SelectionEntry[]>(initialSelection);
  // Latest selection, updated synchronously: concurrent group checks build on each other.
  const selectionRef = useRef(initialSelection);
  const [projects, setProjects] = useState<Map<number, ProjectDto>>(new Map());
  const [lookup, setLookup] = useState<Map<number, LookupState>>(new Map());
  const [tab, setTab] = useState<Tab>('groups');
  const [query, setQuery] = useState('');
  const search = useDebounced(query.trim(), 300);
  const [error, setError] = useState<string | null>(null);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const commit = useCallback((next: SelectionEntry[]) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);

  const onSessionEnded = useCallback(() => setSessionEnded(true), []);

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
    const qs = selectionSearch(window.location.search, selection, instance);
    // A null state lets the Next.js router pick the new URL up.
    window.history.replaceState(null, '', `${window.location.pathname}${qs}`);
  }, [selection, instance]);

  // A shared selection is re-read with the viewer's own token.
  useEffect(() => {
    if (initialSelection.length === 0) return;
    setLookup(new Map<number, LookupState>(initialSelection.map((e) => [e.id, 'loading'])));
    const qs = selectionSearch('', initialSelection, instance);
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
        // A bare `p=<id>` becomes `<id>:<default branch>` so the link pins the branch, as long
        // as the link stays shareable.
        const pinned = [...selectionRef.current];
        pinned.forEach((e, index) => {
          const branch = found.get(e.id)?.defaultBranch;
          if (e.branch !== null || !branch) return;
          const next = pinned.slice();
          next[index] = { ...e, branch };
          if (fitsInUrl(next, instance)) pinned[index] = { ...e, branch };
        });
        commit(pinned);
      })
      .catch((err: unknown) => {
        setLookup(new Map<number, LookupState>(initialSelection.map((e) => [e.id, 'error'])));
        onError(err);
      });
  }, [initialSelection, instance, commit, onError]);

  const selectedIds = useMemo(() => new Set(selection.map((e) => e.id)), [selection]);

  const api: PickerApi = useMemo(
    () => ({
      isSelected: (id) => selectedIds.has(id),
      add: (list) => {
        const next = [...selectionRef.current];
        const ids = new Set(next.map((e) => e.id));
        const addable = list.filter((p) => p.defaultBranch !== null && !ids.has(p.id));
        const added: ProjectDto[] = [];
        for (const p of addable) {
          const entry = { id: p.id, branch: p.defaultBranch };
          if (next.length >= maxSelection || !fitsInUrl([...next, entry], instance)) break;
          next.push(entry);
          added.push(p);
        }
        if (added.length > 0) {
          setProjects((prev) => new Map([...prev, ...added.map((p) => [p.id, p] as const)]));
          setLookup((prev) => new Map([...prev, ...added.map((p) => [p.id, 'ok'] as const)]));
          commit(next);
        }
        const skipped = addable.length - added.length;
        setNotice(
          skipped > 0
            ? `A selection holds at most ${String(maxSelection)} projects and must fit in a shareable link: ${String(skipped)} not added.`
            : null,
        );
        return skipped;
      },
      remove: (ids) => {
        const drop = new Set(ids);
        commit(selectionRef.current.filter((e) => !drop.has(e.id)));
        setNotice(null);
      },
      setBranch: (id, branch) => {
        const next = selectionRef.current.map((e) => (e.id === id ? { ...e, branch } : e));
        if (!fitsInUrl(next, instance)) {
          setNotice('This branch name makes the selection too long for a shareable link.');
          return;
        }
        commit(next);
        setLookup((prev) => new Map(prev).set(id, 'ok'));
      },
      onError,
    }),
    [selectedIds, maxSelection, instance, commit, onError],
  );

  const tabs: { id: Tab; label: string }[] = [
    { id: 'groups', label: 'Groups' },
    { id: 'projects', label: 'Your projects' },
  ];

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_26rem]">
      <div className="space-y-4">
        {foreignInstance !== null && (
          <Alert tone="warning">
            {foreignInstance === ''
              ? 'This link selects projects on a GitLab instance this server does not allow.'
              : `This link selects projects on ${foreignInstance}, but you are signed in to ${instance}. Sign out and sign in to ${foreignInstance} to open it.`}
          </Alert>
        )}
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
              maxLength={100}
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
              <GroupTree query={query.trim()} search={search} api={api} />
            ) : (
              <ProjectList query={query.trim()} search={search} api={api} />
            )}
          </div>
        </Card>
      </div>
      <SelectionPanel
        instance={instance}
        selection={selection}
        projects={projects}
        lookup={lookup}
        notice={notice}
        maxSelection={maxSelection}
        api={api}
        onClear={() => {
          commit([]);
          setNotice(null);
        }}
        onSessionEnded={onSessionEnded}
        onPublished={onPublished}
      />
    </div>
  );
}

export function EmptyState({ children }: { children: React.ReactNode }) {
  return <p className="px-3 py-8 text-center text-sm text-zinc-500">{children}</p>;
}

export function ListOverflow({
  list,
  label,
}: {
  list: { overflow: boolean; more: boolean; loadMore: () => void; loading: boolean };
  label: string;
}) {
  if (!list.overflow) return null;
  return (
    <div className="space-y-1 px-2 py-2">
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        More than {PICKER_BATCH_SIZE} {label}. Refine the search to find more on GitLab.
      </p>
      {list.more && (
        <Button variant="ghost" onClick={list.loadMore} disabled={list.loading}>
          Load more
        </Button>
      )}
    </div>
  );
}
