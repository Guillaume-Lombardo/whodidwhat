'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Page } from '@/lib/gitlab/client';
import type { GroupDto, ProjectDto } from '@/lib/types';
import { apiFetch } from '../fetch-json';
import { Alert, Checkbox, Chevron, Spinner } from '../ui';
import { EmptyState, LoadMore, type PickerApi } from './Picker';
import { ProjectRow } from './ProjectRow';
import { usePaged } from './usePaged';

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
  get: (groupId: number) => GroupProjects | undefined;
  load: (groupId: number) => Promise<GroupProjectsResult>;
} | null>(null);

function useGroupProjects() {
  const ctx = useContext(GroupProjectsContext);
  if (!ctx) throw new Error('GroupProjectsContext missing');
  return ctx;
}

export function GroupTree({ search, api }: { search: string; api: PickerApi }) {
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

  const roots = usePaged((page) =>
    apiFetch<Page<GroupDto>>(
      `/api/gitlab/groups?${new URLSearchParams({ search, page: String(page) }).toString()}`,
    ),
  );
  const { onError } = api;
  useEffect(() => {
    if (roots.error) onError(roots.error);
  }, [roots.error, onError]);

  let body;
  if (roots.items.length === 0) {
    if (roots.loading)
      body = (
        <div className="p-3">
          <Spinner label="Loading groups" />
        </div>
      );
    else if (roots.error)
      body = (
        <div className="p-2">
          <Alert>Groups could not be loaded.</Alert>
        </div>
      );
    else {
      body = (
        <EmptyState>
          {search ? `No group matches “${search}”.` : 'No group is visible with your token.'}
        </EmptyState>
      );
    }
  } else {
    body = (
      <ul role="tree" aria-label="Groups">
        {roots.items.map((g) => (
          <GroupNode
            key={g.id}
            group={g}
            api={api}
            depth={0}
            showPath={search !== '' || g.fullPath.includes('/')}
          />
        ))}
        {roots.nextPage !== null && (
          <li role="none">
            <LoadMore onClick={roots.loadMore} loading={roots.loading} />
          </li>
        )}
      </ul>
    );
  }
  return (
    <GroupProjectsContext.Provider value={{ get, load }}>{body}</GroupProjectsContext.Provider>
  );
}

function GroupNode({
  group,
  api,
  depth,
  showPath,
}: {
  group: GroupDto;
  api: PickerApi;
  depth: number;
  showPath: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const store = useGroupProjects();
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
          onClick={() => setOpen((o) => !o)}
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
          onClick={() => setOpen((o) => !o)}
          className="min-w-0 flex-1 text-left"
        >
          <span className="block truncate text-sm font-medium">{group.name}</span>
          {showPath && (
            <span className="block truncate text-xs text-zinc-500">{group.fullPath}</span>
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

function GroupChildren({ group, api, depth }: { group: GroupDto; api: PickerApi; depth: number }) {
  const children = usePaged<
    { type: 'group'; item: GroupDto } | { type: 'project'; item: ProjectDto }
  >(async (page) => {
    const r = await apiFetch<{
      groups: GroupDto[];
      projects: ProjectDto[];
      nextPage: number | null;
    }>(`/api/gitlab/groups/${String(group.id)}/children?page=${String(page)}`);
    return {
      items: [
        ...r.groups.map((item) => ({ type: 'group' as const, item })),
        ...r.projects.map((item) => ({ type: 'project' as const, item })),
      ],
      nextPage: r.nextPage,
    };
  });
  const { onError } = api;
  useEffect(() => {
    if (children.error) onError(children.error);
  }, [children.error, onError]);

  const indent = { paddingLeft: `${String(depth * 1.25 + 1.75)}rem` };
  return (
    <ul role="group">
      {children.items.map((c) =>
        c.type === 'group' ? (
          <GroupNode
            key={`g${String(c.item.id)}`}
            group={c.item}
            api={api}
            depth={depth}
            showPath={false}
          />
        ) : (
          <li
            key={`p${String(c.item.id)}`}
            role="treeitem"
            aria-selected={api.isSelected(c.item.id)}
            style={indent}
          >
            <ProjectRow project={c.item} api={api} showNamespace={false} />
          </li>
        ),
      )}
      {children.loading && (
        <li role="none" className="py-1.5" style={indent}>
          <Spinner />
        </li>
      )}
      {!children.loading && children.items.length === 0 && !children.error && (
        <li role="none" className="py-1.5 text-xs text-zinc-500" style={indent}>
          No subgroup or project.
        </li>
      )}
      {children.nextPage !== null && !children.loading && children.items.length > 0 && (
        <li role="none" style={indent}>
          <LoadMore onClick={children.loadMore} loading={children.loading} />
        </li>
      )}
    </ul>
  );
}
