'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { type SelectionEntry, selectionSearch } from '@/lib/selection';
import type { AnalysisStatus, ProjectAnalysisStatus } from '@/lib/types';
import { ApiError, apiFetch, isSessionEnded } from '../fetch-json';
import { Badge, cx } from '../ui';

/** Analysis status shared by the picker and the dashboard: polling, launch, display. */

export type BranchStatus = ProjectAnalysisStatus['status'];

export const POLL_ACTIVE_MS = 2000;
const POLL_IDLE_MS = 30_000;
export const POLL_RETRY_MS = 10_000;

export type ActiveStatus = Extract<BranchStatus, { state: 'queued' | 'running' }>;

export const isActive = (s: BranchStatus | undefined): s is ActiveStatus =>
  s?.state === 'queued' || s?.state === 'running';

export const isComputing = (s: BranchStatus | undefined) =>
  isActive(s) || (s?.state === 'ready' && isActive(s.refresh));

const entryKey = (id: number, branch: string) => `${String(id)}:${branch}`;

/** Starts (or joins) the analysis of a branch's current head. */
export function launchAnalysis(projectId: number, branch: string): Promise<AnalysisStatus> {
  return apiFetch<AnalysisStatus>('/api/analyses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId, branch }),
  });
}

/**
 * `busy`: the worker refused for now (too many analyses waiting or running); with
 * `retryWhenBusy` the status is left as it was so the caller can try again later.
 */
export type LaunchOutcome = 'started' | 'busy' | 'failed' | 'session_ended';

export interface StatusesState {
  get: (id: number, branch: string) => BranchStatus | undefined;
  /** Error of the last status read (the statuses shown are then the previous ones). */
  error: string | null;
  launch: (
    id: number,
    branch: string,
    opts?: { retryWhenBusy?: boolean },
  ) => Promise<LaunchOutcome>;
  launching: (id: number, branch: string) => boolean;
}

/**
 * Statuses of the given branches, re-read every 2 s while one is computing (30 s otherwise).
 * Each read goes through the access check of every branch on the server.
 */
const supersedes = (s: BranchStatus | undefined) =>
  isActive(s) || s?.state === 'ready' || s?.state === 'denied';

export function useAnalysisStatuses(
  instance: string,
  entries: { id: number; branch: string }[],
  onSessionEnded: () => void,
): StatusesState {
  const [statuses, setStatuses] = useState<Map<string, BranchStatus>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [launchErrors, setLaunchErrors] = useState<Map<string, BranchStatus>>(new Map());
  const [round, setRound] = useState(0);
  const key = JSON.stringify(entries.map((e) => [e.id, e.branch]));

  useEffect(() => {
    const list: SelectionEntry[] = (JSON.parse(key) as [number, string][]).map(([id, branch]) => ({
      id,
      branch,
    }));
    if (list.length === 0) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const result = await apiFetch<ProjectAnalysisStatus[]>(
          `/api/analyses${selectionSearch('', list, instance)}`,
        );
        if (cancelled) return;
        const read = new Map(result.map((s) => [entryKey(s.id, s.branch), s.status]));
        setStatuses(read);
        // A branch seen queued, ready or refused since its failed launch drops that failure.
        setLaunchErrors((prev) => {
          const done = [...prev.keys()].filter((k) => supersedes(read.get(k)));
          if (done.length === 0) return prev;
          const next = new Map(prev);
          for (const k of done) next.delete(k);
          return next;
        });
        setError(null);
        const active = result.some((s) => isComputing(s.status));
        timer = setTimeout(() => void load(), active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
      } catch (err) {
        if (cancelled) return;
        if (isSessionEnded(err)) {
          onSessionEnded();
          return;
        }
        setError(err instanceof ApiError ? err.message : 'Statuses could not be read.');
        timer = setTimeout(() => void load(), POLL_RETRY_MS);
      }
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, instance, round, onSessionEnded]);

  const launch = useCallback(
    async (
      id: number,
      branch: string,
      opts: { retryWhenBusy?: boolean } = {},
    ): Promise<LaunchOutcome> => {
      const k = entryKey(id, branch);
      setPending((prev) => new Set(prev).add(k));
      setLaunchErrors((prev) => {
        if (!prev.has(k)) return prev;
        const next = new Map(prev);
        next.delete(k);
        return next;
      });
      try {
        const status = await launchAnalysis(id, branch);
        setStatuses((prev) => new Map(prev).set(k, status));
        setRound((r) => r + 1); // poll again from now
        return 'started';
      } catch (err) {
        if (isSessionEnded(err)) {
          onSessionEnded();
          return 'session_ended';
        }
        if (opts.retryWhenBusy && err instanceof ApiError && err.code === 'worker_busy')
          return 'busy';
        // Kept over the next status reads: a refused launch (retry limit) leaves no job behind.
        setLaunchErrors((prev) =>
          new Map(prev).set(k, {
            state: 'failed',
            sha: '',
            code: err instanceof ApiError ? err.code : 'error',
            message: err instanceof ApiError ? err.message : 'The analysis could not be started.',
          }),
        );
        return 'failed';
      } finally {
        setPending((prev) => {
          const next = new Set(prev);
          next.delete(k);
          return next;
        });
      }
    },
    [onSessionEnded],
  );

  return useMemo(
    () => ({
      get: (id, branch) => {
        const k = entryKey(id, branch);
        const status = statuses.get(k);
        // A failed launch stays shown until the branch is queued, ready or refused.
        const failed = launchErrors.get(k);
        return failed && !supersedes(status) ? failed : status;
      },
      error,
      launch,
      launching: (id, branch) => pending.has(entryKey(id, branch)),
    }),
    [statuses, launchErrors, error, launch, pending],
  );
}

const PHASES: Record<string, string> = {
  queued: 'Waiting',
  cloning: 'Downloading the code',
  replaying: 'Replaying history',
  churn: 'Counting changes',
  publishing: 'Saving',
  done: 'Saving',
};

/** Short label of a status, for a badge. */
export function StatusBadge({ status }: { status: BranchStatus | undefined }) {
  if (!status) return <Badge>Checking…</Badge>;
  switch (status.state) {
    case 'ready':
      return (
        <Badge tone="success" title={`Analysed at ${status.sha.slice(0, 12)}`}>
          Ready
        </Badge>
      );
    case 'queued':
      return <Badge tone="accent">Queued</Badge>;
    case 'running':
      return <Badge tone="accent">Computing</Badge>;
    case 'missing':
      return <Badge title="No analysis of the branch's current head yet">To compute</Badge>;
    case 'interrupted':
      return <Badge tone="warning">Interrupted</Badge>;
    case 'failed':
      return <Badge tone="danger">Failed</Badge>;
    case 'denied':
      return <Badge tone="danger">No access</Badge>;
  }
}

/** Progress of a queued or running analysis: phase, commits replayed, bar. */
export function Progress({ status, className }: { status: ActiveStatus; className?: string }) {
  const ratio = status.total > 0 ? Math.min(1, status.done / status.total) : null;
  const phase = status.state === 'queued' ? 'Waiting for a free slot' : PHASES[status.phase];
  const detail =
    status.state === 'running' && status.phase === 'replaying' && status.total > 0
      ? ` · ${status.done.toLocaleString('en')} / ${status.total.toLocaleString('en')} commits`
      : '';
  return (
    <div className={cx('w-full space-y-1', className)}>
      <div className="text-xs text-zinc-600 dark:text-zinc-400" aria-live="polite">
        {phase ?? 'Computing'}
        {detail}
      </div>
      <div
        role="progressbar"
        aria-label="Analysis progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={ratio === null ? undefined : Math.round(ratio * 100)}
        className="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
      >
        <div
          className={cx(
            'h-full rounded-full bg-indigo-500 transition-[width] duration-500',
            ratio === null && 'w-1/3 animate-pulse',
          )}
          style={ratio === null ? undefined : { width: `${String(Math.max(2, ratio * 100))}%` }}
        />
      </div>
    </div>
  );
}

/** Text explaining a status that needs the viewer's attention, else null. */
export function statusMessage(status: BranchStatus | undefined): string | null {
  if (!status) return null;
  if (status.state === 'failed' || status.state === 'denied') return status.message;
  if (status.state === 'interrupted')
    return 'The analysis stopped when the worker restarted. Start it again.';
  return null;
}
