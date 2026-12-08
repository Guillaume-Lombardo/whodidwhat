'use client';

import { fuzzyResults } from '@/lib/fuzzy';
import type { Page } from '@/lib/gitlab/client';
import type { ProjectDto } from '@/lib/types';
import { apiFetch } from '../fetch-json';
import { Spinner } from '../ui';
import { EmptyState, ListOverflow, type PickerApi } from './Picker';
import { ProjectRow } from './ProjectRow';
import { usePickerList } from './usePaged';

const keyOf = (p: ProjectDto) => p.id;
const projectFields = (p: ProjectDto) => [p.name, p.pathWithNamespace] as const;

export function ProjectList({
  query,
  search,
  api,
}: {
  query: string;
  search: string;
  api: PickerApi;
}) {
  const list = usePickerList<ProjectDto, number>(
    (term, page, signal) =>
      apiFetch<Page<ProjectDto>>(
        `/api/gitlab/projects?${new URLSearchParams({ search: term, page: String(page) })}`,
        { signal },
      ),
    1,
    query,
    search,
    keyOf,
    api.onError,
  );
  const results = fuzzyResults(list.items, query, projectFields, (p) =>
    list.serverMatches.has(p.id),
  );

  return (
    <div>
      {results.map(({ item, nameMatch, pathMatch }) => (
        <ProjectRow
          key={item.id}
          project={item}
          api={api}
          showNamespace
          nameMatch={nameMatch}
          pathMatch={pathMatch}
        />
      ))}
      {list.loading && (
        <div className="p-3">
          <Spinner label="Loading projects" />
        </div>
      )}
      {!list.loading && !list.error && results.length === 0 && (
        <EmptyState>
          {query ? `No project matches “${query}”.` : 'You are not a member of any project.'}
        </EmptyState>
      )}
      <ListOverflow list={list} label="projects" />
    </div>
  );
}
