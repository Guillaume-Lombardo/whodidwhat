'use client';

import type { Page } from '@/lib/gitlab/client';
import type { ProjectDto } from '@/lib/types';
import { apiFetch } from '../fetch-json';
import { Alert, Spinner } from '../ui';
import { EmptyState, LoadMore, type PickerApi } from './Picker';
import { ProjectRow } from './ProjectRow';
import { usePaged } from './usePaged';
import { useEffect } from 'react';

/** Projects the user is a member of (server-side search). */
export function ProjectList({ search, api }: { search: string; api: PickerApi }) {
  const list = usePaged((page) =>
    apiFetch<Page<ProjectDto>>(
      `/api/gitlab/projects?${new URLSearchParams({ search, page: String(page) }).toString()}`,
    ),
  );
  const { onError } = api;
  useEffect(() => {
    if (list.error) onError(list.error);
  }, [list.error, onError]);

  if (list.items.length === 0) {
    if (list.loading)
      return (
        <div className="p-3">
          <Spinner label="Loading projects" />
        </div>
      );
    if (list.error)
      return (
        <div className="p-2">
          <Alert>Projects could not be loaded.</Alert>
        </div>
      );
    return (
      <EmptyState>
        {search ? `No project matches “${search}”.` : 'You are not a member of any project.'}
      </EmptyState>
    );
  }
  return (
    <div>
      {list.items.map((p) => (
        <ProjectRow key={p.id} project={p} api={api} showNamespace />
      ))}
      {list.nextPage !== null && <LoadMore onClick={list.loadMore} loading={list.loading} />}
    </div>
  );
}
