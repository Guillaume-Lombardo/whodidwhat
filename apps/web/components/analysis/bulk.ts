'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isActive, POLL_ACTIVE_MS, type StatusesState } from './status';

/**
 * "Analyze selection": starts the branches without a current analysis one at a time, keeping at
 * most MAX_ACTIVE of them queued or running (the worker's per-user limit), and waits when the
 * worker is busy. A launch refused for another reason (retry limit, access) is recorded on the
 * branch's status and not retried.
 */

/** The worker queues at most 3 analyses per user (lot 3). */
export const MAX_ACTIVE = 3;
/** Wait after a "busy" answer before trying again. */
const BUSY_WAIT_MS = 5000;

export interface BulkTarget {
  id: number;
  branch: string;
}

export interface BulkLaunch {
  running: boolean;
  /** Branches left to start. */
  left: number;
  /** Waiting for a free slot. */
  waiting: boolean;
  start: (targets: BulkTarget[]) => void;
  stop: () => void;
}

const key = (t: BulkTarget) => `${String(t.id)}:${t.branch}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether a branch can be started by "Analyze selection" (failed ones are retried one by one). */
export function needsLaunch(state: string | undefined): boolean {
  return state === 'missing' || state === 'interrupted';
}

/** `current`: the branches still selected; the others are not started (and none when empty). */
export function useBulkLaunch(statuses: StatusesState, current: BulkTarget[]): BulkLaunch {
  const latest = useRef(statuses);
  useEffect(() => {
    latest.current = statuses;
  }, [statuses]);
  const selected = useRef(new Set<string>());
  const currentKey = JSON.stringify(current.map(key));
  useEffect(() => {
    selected.current = new Set(JSON.parse(currentKey) as string[]);
  }, [currentKey]);
  const run = useRef(0);
  const [state, setState] = useState({ running: false, left: 0, waiting: false });
  useEffect(
    () => () => {
      run.current++; // unmounted: the loop stops
    },
    [],
  );

  const start = useCallback((targets: BulkTarget[]) => {
    const me = ++run.current;
    const queue = [...targets];
    const started = new Set<string>();
    const live = () => run.current === me;
    setState({ running: true, left: queue.length, waiting: false });
    void (async () => {
      while (queue.length > 0 && live()) {
        const next = queue[0];
        if (!next) break;
        const s = latest.current;
        if (!selected.current.has(key(next)) || !needsLaunch(s.get(next.id, next.branch)?.state)) {
          queue.shift(); // removed from the selection, started elsewhere, or no longer needed
          continue;
        }
        // Started here but not yet seen as queued by the statuses still holds a slot.
        const active = targets.filter((t) => {
          const st = s.get(t.id, t.branch);
          return isActive(st) || (started.has(key(t)) && needsLaunch(st?.state));
        }).length;
        if (active >= MAX_ACTIVE) {
          setState({ running: true, left: queue.length, waiting: true });
          await sleep(POLL_ACTIVE_MS);
          continue;
        }
        setState({ running: true, left: queue.length, waiting: false });
        const outcome = await s.launch(next.id, next.branch, { retryWhenBusy: true });
        if (!live() || outcome === 'session_ended') break;
        if (outcome === 'busy') {
          setState({ running: true, left: queue.length, waiting: true });
          await sleep(BUSY_WAIT_MS);
          continue;
        }
        if (outcome === 'started') started.add(key(next));
        queue.shift();
      }
      if (live()) setState({ running: false, left: 0, waiting: false });
    })();
  }, []);

  const stop = useCallback(() => {
    run.current++;
    setState({ running: false, left: 0, waiting: false });
  }, []);

  return { ...state, start, stop };
}
