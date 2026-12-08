'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { fuzzyResults, type FuzzyMatch } from '@/lib/fuzzy';
import type { ChildPages } from '@/lib/gitlab/api';
import type { Page } from '@/lib/gitlab/client';
import { groupRoots } from '@/lib/picker';
import type { GroupDto, ProjectDto, TreeGroupDto } from '@/lib/types';
import { apiFetch } from '../fetch-json';
import { Checkbox, Chevron, Spinner } from '../ui';
import { Highlighted } from './Highlighted';
import { EmptyState, ListOverflow, type PickerApi } from './Picker';
import { ProjectRow } from './ProjectRow';
import { usePickerList } from './usePaged';

interface GroupProjectsResult {
  projects: ProjectDto[];
  truncated: boolean;
}

interface GroupProjects {
  ids: number[];
  truncated: boolean;
}

/** All project ids of each group (and subgroups), fetched when a group is checked. */
const GroupProjectsContext = createContext<{
  query: string;
  search: string;
  expanded: ReadonlySet<number>;
  flatMatches: ReadonlySet<number>;
  toggleExpanded: (id: number) => void;
  get: (groupId: number) => GroupProjects | undefined;
  load: (groupId: number) => Promise<GroupProjectsResult>;
} | null>(null);

function useGroupProjects() {
  const ctx = useContext(GroupProjectsContext);
  if (!ctx) throw new Error('GroupProjectsContext missing');
  return ctx;
}

export function GroupTree({
  query,
  search,
  api,
}: {
  query: string;
  search: string;
  api: PickerApi;
}) {
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const toggleExpanded = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const [known, setKnown] = useState<Map<number, GroupProjects>>(new Map());
  // One request per group, shared by concurrent callers (expand + check).
  const pending = useRef(new Map<number, Promise<GroupProjectsResult>>());
  const load = useCallback((groupId: number) => {
    const cached = pending.current.get(groupId);
    if (cached) return cached;
    const promise = apiFetch<GroupProjectsResult>(
      `/api/gitlab/groups/${String(groupId)}/projects`,
    ).then(
      (result) => {
        setKnown((prev) =>
          new Map(prev).set(groupId, {
            ids: result.projects.filter((p) => p.defaultBranch !== null).map((p) => p.id),
            truncated: result.truncated,
          }),
        );
        return result;
      },
      (err: unknown) => {
        pending.current.delete(groupId);
        throw err;
      },
    );
    pending.current.set(groupId, promise);
    return promise;
  }, []);
  const get = useCallback((groupId: number) => known.get(groupId), [known]);

  const list = usePickerList<TreeGroupDto, number>(
    (term, page, signal) =>
      apiFetch<Page<TreeGroupDto>>(
        `/api/gitlab/groups?${new URLSearchParams({ all: '1', search: term, page: String(page) })}`,
        { signal },
      ),
    1,
    query,
    search,
    (g) => g.id,
    api.onError,
  );

  const results = fuzzyResults(
    query ? list.items : groupRoots(list.items),
    query,
    groupFields,
    (g) => expanded.has(g.id) || list.serverMatches.has(g.id),
  );
  const flatMatches = new Set(query ? results.map(({ item }) => item.id) : []);

  return (
    <GroupProjectsContext.Provider
      value={{ get, load, query, search, expanded, flatMatches, toggleExpanded }}
    >
      {results.length > 0 && (
        <ul role="tree" aria-label="Groups">
          {results.map(({ item, nameMatch, pathMatch }) => (
            <GroupNode
              key={item.id}
              group={item}
              api={api}
              depth={0}
              showPath={query !== '' || item.fullPath.includes('/')}
              nameMatch={nameMatch}
              pathMatch={pathMatch}
            />
          ))}
        </ul>
      )}
      {list.loading && (
        <div className="p-3">
          <Spinner label="Loading groups" />
        </div>
      )}
      {!list.loading && !list.error && results.length === 0 && (
        <EmptyState>
          {query ? `No group matches “${query}”.` : 'No group is visible with your token.'}
        </EmptyState>
      )}
      <ListOverflow list={list} label="groups" />
    </GroupProjectsContext.Provider>
  );
}

const groupFields = (group: GroupDto) => [group.name, group.fullPath] as const;

function GroupNode({
  group,
  api,
  depth,
  showPath,
  nameMatch,
  pathMatch,
}: {
  group: GroupDto;
  api: PickerApi;
  depth: number;
  showPath: boolean;
  nameMatch?: FuzzyMatch | null;
  pathMatch?: FuzzyMatch | null;
}) {
  const [busy, setBusy] = useState(false);
  const store = useGroupProjects();
  const open = store.expanded.has(group.id);
  const known = store.get(group.id);
  const { load } = store;

  // Once expanded, the group's projects are known, so its box shows a partial selection.
  useEffect(() => {
    if (open) load(group.id).catch(() => undefined);
  }, [open, group.id, load]);

  let checked: boolean | 'indeterminate' = false;
  if (known && known.ids.length > 0) {
    const n = known.ids.filter((id) => api.isSelected(id)).length;
    checked = n === 0 ? false : n === known.ids.length ? true : 'indeterminate';
  }

  async function toggle(select: boolean) {
    setBusy(true);
    try {
      const { projects } = await store.load(group.id);
      if (select) api.add(projects);
      else api.remove(projects.map((p) => p.id));
    } catch (err) {
      api.onError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li role="treeitem" aria-expanded={open} aria-selected={checked === true}>
      <div
        className="flex items-center gap-1.5 rounded-md py-1.5 pr-2 hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
        style={{ paddingLeft: `${String(depth * 1.25 + 0.25)}rem` }}
      >
        <button
          type="button"
          onClick={() => store.toggleExpanded(group.id)}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${group.fullName}`}
          className="rounded p-0.5 text-zinc-500 hover:bg-zinc-200 dark:hover:bg-zinc-700"
        >
          <Chevron open={open} />
        </button>
        <Checkbox
          checked={checked}
          disabled={busy}
          label={`Select all projects of ${group.fullName}`}
          onChange={(value) => void toggle(value)}
        />
        <span
          aria-hidden="true"
          className="ml-1 flex size-5 shrink-0 items-center justify-center rounded bg-zinc-200 text-[0.65rem] font-semibold text-zinc-600 uppercase dark:bg-zinc-700 dark:text-zinc-300"
        >
          {group.name.slice(0, 1)}
        </span>
        <button
          type="button"
          onClick={() => store.toggleExpanded(group.id)}
          className="min-w-0 flex-1 text-left"
        >
          <span className="block truncate text-sm font-medium">
            <Highlighted text={group.name} match={nameMatch} />
          </span>
          {showPath && (
            <span className="block truncate text-xs text-zinc-500">
              <Highlighted text={group.fullPath} match={pathMatch} />
            </span>
          )}
        </button>
        {busy && <Spinner label="Selecting" />}
        {known && checked !== false && (
          <span className="text-xs text-zinc-500">
            {known.ids.filter((id) => api.isSelected(id)).length}/{known.ids.length}
            {known.truncated ? '+' : ''}
          </span>
        )}
      </div>
      {open && <GroupChildren group={group} api={api} depth={depth + 1} />}
    </li>
  );
}

type GroupChild = { type: 'group'; item: GroupDto } | { type: 'project'; item: ProjectDto };
const childKey = ({ type, item }: GroupChild) => `${type}:${String(item.id)}`;
const restartChildSearch = (cursor: string) =>
  cursor
    .split(',')
    .map((page) => (page === '0' ? '0' : '1'))
    .join(',');

function GroupChildren({ group, api, depth }: { group: GroupDto; api: PickerApi; depth: number }) {
  const { query, search, expanded, flatMatches } = useGroupProjects();
  const children = usePickerList<GroupChild, string>(
    async (term, cursor, signal) => {
      const [groups = '1', projects = '1'] = cursor.split(',');
      const params = new URLSearchParams({ groups, projects, search: term });
      const result = await apiFetch<ChildPages>(
        `/api/gitlab/groups/${String(group.id)}/children?${params}`,
        { signal },
      );
      const groupPage = result.groups.nextPage;
      const projectPage = result.projects.nextPage;
      return {
        items: [
          ...result.groups.items.map((item) => ({ type: 'group' as const, item })),
          ...result.projects.items.map((item) => ({ type: 'project' as const, item })),
        ],
        nextPage: groupPage || projectPage ? `${groupPage ?? 0},${projectPage ?? 0}` : null,
      };
    },
    '1,1',
    query,
    search,
    childKey,
    api.onError,
    restartChildSearch,
  );
  const results = fuzzyResults(
    children.items.filter((child) => child.type === 'project' || !flatMatches.has(child.item.id)),
    query,
    (child) =>
      child.type === 'group'
        ? groupFields(child.item)
        : [child.item.name, child.item.pathWithNamespace],
    (child) =>
      children.serverMatches.has(childKey(child)) ||
      (child.type === 'group' && expanded.has(child.item.id)),
  );

  const indent = { paddingLeft: `${String(depth * 1.25 + 1.75)}rem` };
  return (
    <ul role="group">
      {results.map(({ item: child, nameMatch, pathMatch }) =>
        child.type === 'group' ? (
          <GroupNode
            key={childKey(child)}
            group={child.item}
            api={api}
            depth={depth}
            showPath={query !== ''}
            nameMatch={nameMatch}
            pathMatch={pathMatch}
          />
        ) : (
          <li
            key={childKey(child)}
            role="treeitem"
            aria-selected={api.isSelected(child.item.id)}
            style={indent}
          >
            <ProjectRow
              project={child.item}
              api={api}
              showNamespace={query !== ''}
              nameMatch={nameMatch}
              pathMatch={pathMatch}
            />
          </li>
        ),
      )}
      {children.loading && (
        <li role="none" className="py-1.5" style={indent}>
          <Spinner />
        </li>
      )}
      {!children.loading && results.length === 0 && !children.error && (
        <li role="none" className="py-1.5 text-xs text-zinc-500" style={indent}>
          {query ? 'No matching subgroup or project.' : 'No subgroup or project.'}
        </li>
      )}
      {children.overflow && (
        <li role="none" style={indent}>
          <ListOverflow list={children} label="subgroups or projects" />
        </li>
      )}
    </ul>
  );
}
