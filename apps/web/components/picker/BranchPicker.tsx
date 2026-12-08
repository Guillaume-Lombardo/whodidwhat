'use client';

import * as Popover from '@radix-ui/react-popover';
import { useEffect, useState } from 'react';
import type { Page } from '@/lib/gitlab/client';
import type { BranchDto } from '@/lib/types';
import { ApiError, apiFetch } from '../fetch-json';
import { Badge, cx, Spinner } from '../ui';

/** Branch of one selected project: GitLab server-side search, default branch marked. */
export function BranchPicker({
  projectId,
  projectName,
  branch,
  invalid,
  onSelect,
  onError,
}: {
  projectId: number;
  projectName: string;
  branch: string;
  invalid: boolean;
  onSelect: (branch: string) => void;
  onError: (err: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [branches, setBranches] = useState<BranchDto[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const t = setTimeout(() => {
      setBranches(null);
      setError(null);
      const qs = new URLSearchParams({ search: query.trim() }).toString();
      apiFetch<Page<BranchDto>>(`/api/gitlab/projects/${String(projectId)}/branches?${qs}`)
        .then((page) => {
          if (cancelled) return;
          setBranches(page.items);
          setMore(page.nextPage !== null);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setError(err instanceof ApiError ? err.message : 'Branches could not be loaded.');
          if (err instanceof ApiError && err.status === 401) onError(err);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [open, query, projectId, onError]);

  return (
    <Popover.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) setQuery('');
      }}
    >
      <Popover.Trigger
        aria-label={`Branch of ${projectName}: ${branch}`}
        className={cx(
          'inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs',
          invalid
            ? 'border-red-300 text-red-700 dark:border-red-800 dark:text-red-300'
            : 'border-zinc-300 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800',
        )}
      >
        <svg viewBox="0 0 16 16" className="size-3.5 shrink-0" aria-hidden="true">
          <path
            d="M5 3v10M5 9c0-2 6-1 6-4M11 5a1.5 1.5 0 1 0 0-.01M5 3a1.5 1.5 0 1 0 0-.01M5 13a1.5 1.5 0 1 0 0-.01"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
        <span className="truncate">{branch}</span>
        <svg viewBox="0 0 16 16" className="size-3 shrink-0" aria-hidden="true">
          <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          className="z-50 w-72 rounded-lg border border-zinc-200 bg-white p-2 shadow-lg dark:border-zinc-700 dark:bg-zinc-900"
        >
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search branches"
            aria-label="Search branches"
            className="mb-2 w-full rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
          />
          <div className="max-h-64 overflow-y-auto">
            {error && <p className="px-2 py-1 text-sm text-red-600 dark:text-red-400">{error}</p>}
            {!error && branches === null && (
              <div className="px-2 py-1">
                <Spinner label="Loading branches" />
              </div>
            )}
            {branches?.length === 0 && (
              <p className="px-2 py-1 text-sm text-zinc-500">No branch matches.</p>
            )}
            <ul role="listbox" aria-label="Branches">
              {branches?.map((b) => (
                <li key={b.name} role="option" aria-selected={b.name === branch}>
                  <button
                    type="button"
                    onClick={() => {
                      onSelect(b.name);
                      setOpen(false);
                      setQuery('');
                    }}
                    className={cx(
                      'flex w-full items-center gap-2 rounded px-2 py-1 text-left font-mono text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800',
                      b.name === branch && 'bg-indigo-50 dark:bg-indigo-950',
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{b.name}</span>
                    {b.default && <Badge tone="accent">default</Badge>}
                  </button>
                </li>
              ))}
            </ul>
            {branches && more && (
              <p className="px-2 py-1 text-xs text-zinc-500">
                Showing the first {branches.length} branches: refine the search.
              </p>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
