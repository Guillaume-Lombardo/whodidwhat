'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { type SelectionEntry, selectionSearch } from '@/lib/selection';
import type { ProjectDto } from '@/lib/types';
import {
  isActive,
  Progress,
  type StatusesState,
  StatusBadge,
  statusMessage,
  useAnalysisStatuses,
} from '../analysis/status';
import { Alert, Button, Card } from '../ui';
import { BranchPicker } from './BranchPicker';
import type { LookupState, PickerApi } from './Picker';

export function SelectionPanel({
  instance,
  selection,
  projects,
  lookup,
  notice,
  maxSelection,
  api,
  onClear,
  onSessionEnded,
}: {
  instance: string;
  selection: SelectionEntry[];
  projects: Map<number, ProjectDto>;
  lookup: Map<number, LookupState>;
  notice: string | null;
  maxSelection: number;
  api: PickerApi;
  onClear: () => void;
  onSessionEnded: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const count = selection.length;
  // Branches whose access was confirmed: their analysis status is read (each read re-checks).
  const tracked = useMemo(
    () =>
      selection.flatMap((e) => {
        const branch = e.branch ?? projects.get(e.id)?.defaultBranch ?? null;
        return branch !== null && lookup.get(e.id) !== 'loading' && projects.has(e.id)
          ? [{ id: e.id, branch }]
          : [];
      }),
    [selection, projects, lookup],
  );
  const statuses = useAnalysisStatuses(instance, tracked, onSessionEnded);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard unavailable: the URL bar holds the same link
    }
  }

  return (
    <Card className="self-start lg:sticky lg:top-6">
      <div className="flex items-center gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <h2 className="text-sm font-semibold">Selection</h2>
        <span
          aria-live="polite"
          className="rounded-full bg-zinc-900 px-2 py-0.5 text-xs font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
        >
          {count} {count === 1 ? 'project' : 'projects'}
        </span>
        <div className="ml-auto flex gap-1">
          <Button variant="ghost" onClick={() => void copyLink()} disabled={count === 0}>
            {copied ? 'Link copied' : 'Copy link'}
          </Button>
          <Button variant="ghost" onClick={onClear} disabled={count === 0}>
            Clear
          </Button>
        </div>
      </div>
      {statuses.error && count > 0 && (
        <div className="px-4 pt-3">
          <Alert tone="warning">Analysis statuses are not up to date: {statuses.error}</Alert>
        </div>
      )}
      {notice && (
        <div className="px-4 pt-3">
          <Alert tone="warning">{notice}</Alert>
        </div>
      )}
      {count === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-zinc-500">
          No project selected yet.
          <br />
          Up to {maxSelection} projects; the link to this page shares the selection.
        </p>
      ) : (
        <ul className="max-h-[32rem] divide-y divide-zinc-100 overflow-y-auto dark:divide-zinc-800">
          {selection.map((entry) => (
            <SelectionItem
              key={entry.id}
              entry={entry}
              project={projects.get(entry.id)}
              state={lookup.get(entry.id) ?? 'ok'}
              api={api}
              instance={instance}
              statuses={statuses}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}

function SelectionItem({
  entry,
  project,
  state,
  api,
  instance,
  statuses,
}: {
  entry: SelectionEntry;
  project: ProjectDto | undefined;
  state: LookupState;
  api: PickerApi;
  instance: string;
  statuses: StatusesState;
}) {
  const name = project?.nameWithNamespace ?? `Project #${String(entry.id)}`;
  const branch = entry.branch ?? project?.defaultBranch ?? null;
  const status =
    project && branch !== null && state !== 'loading' ? statuses.get(entry.id, branch) : undefined;
  const message = statusMessage(status);
  const launching = branch !== null && statuses.launching(entry.id, branch);
  const canLaunch =
    status?.state === 'missing' || status?.state === 'failed' || status?.state === 'interrupted';
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="truncate text-sm font-medium" title={project?.pathWithNamespace}>
          {name}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {state === 'loading' && <span className="text-xs text-zinc-500">Checking access…</span>}
          {state === 'not_accessible' && (
            <span className="text-xs text-red-600 dark:text-red-400">
              Not accessible with your token
            </span>
          )}
          {state === 'error' && (
            <span className="text-xs text-red-600 dark:text-red-400">Could not be checked</span>
          )}
          {project && branch !== null && (
            <BranchPicker
              projectId={entry.id}
              projectName={project.nameWithNamespace}
              branch={branch}
              invalid={state === 'branch_missing'}
              onSelect={(b) => api.setBranch(entry.id, b)}
              onError={api.onError}
            />
          )}
          {state === 'branch_missing' && (
            <span className="text-xs text-red-600 dark:text-red-400">Branch not found</span>
          )}
          {project && branch !== null && state !== 'loading' && <StatusBadge status={status} />}
        </div>
        {status && isActive(status) && <Progress status={status} />}
        {message && <p className="text-xs text-red-600 dark:text-red-400">{message}</p>}
        {project && branch !== null && (status?.state === 'ready' || canLaunch) && (
          <div className="flex flex-wrap gap-2 pt-0.5">
            {status?.state === 'ready' && (
              <Link
                href={`/dashboard${selectionSearch('', [{ id: entry.id, branch }], instance)}`}
                className="inline-flex items-center rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 dark:bg-indigo-500 dark:hover:bg-indigo-400"
              >
                Open dashboard
              </Link>
            )}
            {canLaunch && (
              <Button
                variant={status.state === 'missing' ? 'primary' : 'secondary'}
                className="px-2.5 py-1 text-xs"
                disabled={launching}
                onClick={() => void statuses.launch(entry.id, branch)}
              >
                {launching ? 'Starting…' : status.state === 'missing' ? 'Analyze' : 'Retry'}
              </Button>
            )}
          </div>
        )}
      </div>
      <Button
        variant="ghost"
        className="px-1.5"
        aria-label={`Remove ${name}`}
        onClick={() => api.remove([entry.id])}
      >
        <svg viewBox="0 0 16 16" className="size-4" aria-hidden="true">
          <path
            d="m4 4 8 8M12 4l-8 8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      </Button>
    </li>
  );
}
