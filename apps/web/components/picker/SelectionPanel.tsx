'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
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
import { needsLaunch, useBulkLaunch } from '../analysis/bulk';
import { Alert, Button, Card, cx } from '../ui';
import { SaveView } from '../PersonalSpace';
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
  onPublished,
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
  onPublished: () => void;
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
  const previous = useRef(new Map<string, string>());
  useEffect(() => {
    const observed = new Map<string, string>();
    let published = false;
    for (const { id, branch } of tracked) {
      const status = statuses.get(id, branch);
      if (!status) continue;
      const key = `${String(id)}:${branch}`;
      const state = previous.current.get(key);
      if (state && state !== 'ready' && status.state === 'ready') published = true;
      observed.set(key, status.state);
    }
    previous.current = observed;
    if (published) onPublished();
  }, [tracked, statuses, onPublished]);
  const bulk = useBulkLaunch(statuses, tracked);
  const { running, stop } = bulk;
  useEffect(() => {
    if (count === 0 && running) stop();
  }, [count, running, stop]);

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
      {count > 0 && tracked.length === count && (
        <div className="px-4 pt-3">
          <SaveView
            entries={tracked}
            settings={{
              by: 'person',
              top: 8,
              teamLevel: '',
              teamFilter: '',
              axis: 'time',
              bucket: 'auto',
              filters: { lang: [], project: [], group: [] },
            }}
          />
        </div>
      )}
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
      {count > 0 && (
        <SelectionProgress
          instance={instance}
          selection={selection}
          projects={projects}
          lookup={lookup}
          tracked={tracked}
          statuses={statuses}
          bulk={bulk}
        />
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

/** Where the selection stands: n/N ready, what is left, problems per project, bulk actions. */
function SelectionProgress({
  instance,
  selection,
  projects,
  lookup,
  tracked,
  statuses,
  bulk,
}: {
  instance: string;
  selection: SelectionEntry[];
  projects: Map<number, ProjectDto>;
  lookup: Map<number, LookupState>;
  tracked: { id: number; branch: string }[];
  statuses: StatusesState;
  bulk: ReturnType<typeof useBulkLaunch>;
}) {
  const total = selection.length;
  const counts = { ready: 0, active: 0, toCompute: 0, failed: 0, noAccess: 0 };
  const problems: { id: number; name: string; message: string }[] = [];
  const toLaunch: { id: number; branch: string }[] = [];
  const trackedBranch = new Map(tracked.map((t) => [t.id, t.branch]));
  for (const entry of selection) {
    const name = projects.get(entry.id)?.nameWithNamespace ?? `Project #${String(entry.id)}`;
    const state = lookup.get(entry.id) ?? 'ok';
    const branch = trackedBranch.get(entry.id);
    if (state === 'not_accessible' || state === 'branch_missing' || state === 'error') {
      counts.noAccess++;
      problems.push({
        id: entry.id,
        name,
        message:
          state === 'not_accessible'
            ? 'Not accessible with your token.'
            : state === 'branch_missing'
              ? 'Branch not found.'
              : 'Could not be checked.',
      });
      continue;
    }
    const status = branch === undefined ? undefined : statuses.get(entry.id, branch);
    if (status?.state === 'ready') counts.ready++;
    else if (isActive(status)) counts.active++;
    else if (status?.state === 'denied') counts.noAccess++;
    else if (status?.state === 'failed') counts.failed++;
    else if (status && needsLaunch(status.state)) counts.toCompute++;
    if (branch !== undefined && needsLaunch(status?.state)) toLaunch.push({ id: entry.id, branch });
    const message = statusMessage(status);
    if (message && status?.state !== 'interrupted') problems.push({ id: entry.id, name, message });
  }
  const parts = [
    counts.active > 0 && `${String(counts.active)} computing`,
    counts.toCompute > 0 && `${String(counts.toCompute)} to compute`,
    counts.failed > 0 && `${String(counts.failed)} failed`,
    counts.noAccess > 0 && `${String(counts.noAccess)} without access`,
  ].filter(Boolean);
  // The whole selection: the combined dashboard reports the projects it cannot read.
  const linked = selection.flatMap((e) => {
    const branch = e.branch ?? projects.get(e.id)?.defaultBranch ?? null;
    return branch === null ? [] : [{ id: e.id, branch }];
  });
  const dashboard = `/dashboard${selectionSearch('', linked, instance)}`;
  return (
    <div className="space-y-2.5 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="text-sm" data-testid="selection-ready" aria-live="polite">
          <span className="font-semibold tabular-nums">
            {counts.ready}/{total}
          </span>{' '}
          ready
        </span>
        {parts.length > 0 && (
          <span className="text-xs text-zinc-600 dark:text-zinc-400">{parts.join(' · ')}</span>
        )}
      </div>
      <div
        role="progressbar"
        aria-label="Projects ready"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={counts.ready}
        className="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
      >
        <div
          className="h-full rounded-full bg-emerald-500 transition-[width] duration-500"
          style={{ width: `${String((counts.ready / total) * 100)}%` }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {bulk.running ? (
          <>
            <span className="text-xs text-zinc-600 dark:text-zinc-400" aria-live="polite">
              {bulk.waiting ? 'Waiting for a free slot' : 'Starting'} · {bulk.left} left to start
            </span>
            <Button variant="ghost" className="px-2.5 py-1 text-xs" onClick={bulk.stop}>
              Stop
            </Button>
          </>
        ) : (
          <Button
            variant="primary"
            className="px-2.5 py-1 text-xs"
            disabled={toLaunch.length === 0}
            onClick={() => bulk.start(toLaunch)}
          >
            Analyze selection{toLaunch.length > 0 && ` (${String(toLaunch.length)})`}
          </Button>
        )}
        {linked.length > 1 &&
          (counts.ready > 0 ? (
            <Link
              href={dashboard}
              className="inline-flex items-center rounded-md border border-zinc-300 px-2.5 py-1 text-xs font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              Open combined dashboard
            </Link>
          ) : (
            <span className="text-xs text-zinc-500">
              The combined dashboard opens once a project is ready.
            </span>
          ))}
      </div>
      {problems.length > 0 && (
        <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900/60 dark:bg-red-950/30">
          <p className="text-xs font-medium text-red-700 dark:text-red-300">
            {problems.length === 1
              ? '1 project has a problem'
              : `${String(problems.length)} projects have a problem`}
          </p>
          <ul
            aria-label="Problems"
            className={cx(
              'mt-1 space-y-0.5 text-xs text-red-700 dark:text-red-300',
              problems.length > 6 && 'max-h-32 overflow-y-auto',
            )}
          >
            {problems.map((p) => (
              <li key={p.id}>
                <span className="font-medium">{p.name}</span>: {p.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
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
