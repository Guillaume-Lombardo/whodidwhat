'use client';

import { useCallback, useEffect, useState } from 'react';
import { type SelectionEntry } from '@/lib/selection';
import type { RecentAnalysis } from '@/lib/types';
import { ApiError, apiFetch, isSessionEnded } from '../fetch-json';
import { Alert, Chevron, Spinner } from '../ui';
import { Picker } from './Picker';
import { RecentProjects } from './RecentProjects';

export function ProjectsHome({
  instance,
  initialSelection,
  foreignInstance,
  maxSelection,
}: {
  instance: string;
  initialSelection: SelectionEntry[];
  foreignInstance: string | null;
  maxSelection: number;
}) {
  const hasSharedLink = initialSelection.length > 0 || foreignInstance !== null;
  const [analyses, setAnalyses] = useState<RecentAnalysis[] | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [open, setOpen] = useState(hasSharedLink);
  const [opened, setOpened] = useState(hasSharedLink);
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<RecentAnalysis[]>('/api/analyses/recent', { signal: controller.signal }).then(
      (items) => {
        if (controller.signal.aborted) return;
        setAnalyses(items);
        setError(null);
        if (items.length === 0) {
          setOpened(true);
          setOpen(true);
        }
      },
      (err: ApiError) => {
        if (controller.signal.aborted) return;
        setAnalyses(null);
        setError(err);
        if (!isSessionEnded(err)) {
          setOpened(true);
          setOpen(true);
        }
      },
    );
    return () => controller.abort();
  }, [reload]);

  const sessionEnded = isSessionEnded(error);
  const hasNoAnalyses = analyses?.length === 0 || (error !== null && !sessionEnded);
  const pickerOpen = open || hasNoAnalyses;
  return (
    <div className="space-y-6">
      <section aria-labelledby="analysed-projects" className="space-y-3">
        <h1 id="analysed-projects" className="text-xl font-semibold tracking-tight">
          Analysed projects
        </h1>
        {error ? (
          <Alert tone={sessionEnded ? 'error' : 'warning'}>
            {sessionEnded ? (
              <>
                Your session has ended.{' '}
                <button className="font-medium underline" onClick={() => window.location.reload()}>
                  Sign in again
                </button>
              </>
            ) : (
              <>
                {error.message}{' '}
                <button className="font-medium underline" onClick={refresh}>
                  Retry
                </button>
              </>
            )}
          </Alert>
        ) : analyses === null ? (
          <Spinner label="Checking analysed projects" />
        ) : analyses.length === 0 ? (
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            No analysed projects to display.
          </p>
        ) : (
          <RecentProjects analyses={analyses} instance={instance} maxSelection={maxSelection} />
        )}
      </section>
      {!sessionEnded && (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">
            {hasNoAnalyses ? (
              'Choose projects to analyse'
            ) : (
              <button
                type="button"
                aria-expanded={pickerOpen}
                aria-controls="analyse-projects"
                className="flex items-center gap-1 rounded text-left hover:text-indigo-600 dark:hover:text-indigo-400"
                onClick={() => {
                  setOpened(true);
                  setOpen(!pickerOpen);
                }}
              >
                <Chevron open={pickerOpen} />
                Choose projects to analyse
              </button>
            )}
          </h2>
          <div id="analyse-projects" hidden={!pickerOpen}>
            {opened && (
              <Picker
                instance={instance}
                initialSelection={initialSelection}
                foreignInstance={foreignInstance}
                maxSelection={maxSelection}
                onPublished={refresh}
              />
            )}
          </div>
        </section>
      )}
    </div>
  );
}
