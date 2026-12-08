import { GitLabError, type GitLabClient, type Page } from './client';
import type { BranchDto, GroupDto, ProjectDto, ProjectLookup } from '../types';

/** GitLab listings used by the picker, mapped to the small DTOs the browser receives. */

export const PAGE_SIZE = 20;
/** Most projects one selection (and one URL) may hold. */
export const MAX_SELECTION = 200;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function badFormat(): GitLabError {
  return new GitLabError('bad_response', 'GitLab returned an unexpected format.');
}

export function toGroup(v: unknown): GroupDto {
  if (!isObject(v) || typeof v.id !== 'number' || typeof v.name !== 'string') throw badFormat();
  return {
    id: v.id,
    name: v.name,
    fullPath: str(v.full_path) ?? v.name,
    fullName: str(v.full_name) ?? v.name,
  };
}

export function toProject(v: unknown): ProjectDto {
  if (!isObject(v) || typeof v.id !== 'number' || typeof v.name !== 'string') throw badFormat();
  const path = str(v.path_with_namespace) ?? v.name;
  return {
    id: v.id,
    name: v.name,
    pathWithNamespace: path,
    nameWithNamespace: str(v.name_with_namespace) ?? path,
    defaultBranch: str(v.default_branch),
    webUrl: str(v.web_url),
    archived: v.archived === true,
  };
}

function toBranch(v: unknown): BranchDto {
  if (!isObject(v) || typeof v.name !== 'string') throw badFormat();
  return { name: v.name, default: v.default === true };
}

function mapPage<T>(page: Page<unknown>, map: (v: unknown) => T): Page<T> {
  return { items: page.items.map(map), nextPage: page.nextPage };
}

/** Most groups read to build the tree roots (beyond, the search finds the others). */
export const MAX_GROUPS = 1000;

/**
 * Tree roots: every visible group whose parent is not visible (a top-level group, or a subgroup
 * shared without its parent), paginated here. With `search`, every matching group (any depth).
 */
export async function listGroups(
  client: GitLabClient,
  opts: { search?: string; page?: number },
): Promise<Page<GroupDto>> {
  const search = opts.search?.trim() ?? '';
  const page = opts.page ?? 1;
  if (search) {
    const found = await client.getPage(
      '/groups',
      { search, order_by: 'path', sort: 'asc' },
      page,
      PAGE_SIZE,
    );
    return mapPage(found, toGroup);
  }
  const { items } = await client.getAll('/groups', { order_by: 'path', sort: 'asc' }, MAX_GROUPS);
  const visible = items.map((v) => ({ group: toGroup(v), parent: parentId(v) }));
  const ids = new Set(visible.map((g) => g.group.id));
  const roots = visible
    .filter((g) => g.parent === null || !ids.has(g.parent))
    .map((g) => g.group)
    .sort((a, b) => a.fullPath.localeCompare(b.fullPath));
  const start = (page - 1) * PAGE_SIZE;
  return {
    items: roots.slice(start, start + PAGE_SIZE),
    nextPage: start + PAGE_SIZE < roots.length ? page + 1 : null,
  };
}

const parentId = (v: unknown): number | null =>
  isObject(v) && typeof v.parent_id === 'number' ? v.parent_id : null;

/** Direct subgroups and direct projects of a group (one tree level). */
export async function listGroupChildren(
  client: GitLabClient,
  groupId: number,
  page: number,
): Promise<{ groups: GroupDto[]; projects: ProjectDto[]; nextPage: number | null }> {
  const [groups, projects] = await Promise.all([
    client.getPage(
      `/groups/${String(groupId)}/subgroups`,
      { order_by: 'name', sort: 'asc' },
      page,
      PAGE_SIZE,
    ),
    client.getPage(
      `/groups/${String(groupId)}/projects`,
      { include_subgroups: false, simple: true, order_by: 'name', sort: 'asc' },
      page,
      PAGE_SIZE,
    ),
  ]);
  const next = groups.nextPage ?? projects.nextPage;
  return {
    groups: groups.items.map(toGroup),
    projects: projects.items.map(toProject),
    nextPage: next === null ? null : page + 1,
  };
}

/** Every project of a group and its subgroups (checking a group selects them all). */
export async function listAllGroupProjects(
  client: GitLabClient,
  groupId: number,
): Promise<{ projects: ProjectDto[]; truncated: boolean }> {
  const { items, truncated } = await client.getAll(
    `/groups/${String(groupId)}/projects`,
    { include_subgroups: true, simple: true, order_by: 'path', sort: 'asc' },
    MAX_SELECTION,
  );
  return { projects: items.map(toProject), truncated };
}

/** Projects the token's user is a member of (personal projects included). */
export async function listMemberProjects(
  client: GitLabClient,
  opts: { search?: string; page?: number },
): Promise<Page<ProjectDto>> {
  const search = opts.search?.trim() ?? '';
  const page = await client.getPage(
    '/projects',
    {
      membership: true,
      simple: true,
      order_by: search ? 'path' : 'last_activity_at',
      sort: search ? 'asc' : 'desc',
      search: search || undefined,
      search_namespaces: search ? true : undefined,
    },
    opts.page ?? 1,
    PAGE_SIZE,
  );
  return mapPage(page, toProject);
}

/** Branches of a project, optionally filtered by GitLab's server-side search. */
export async function listBranches(
  client: GitLabClient,
  projectId: number,
  search: string,
): Promise<Page<BranchDto>> {
  const page = await client.getPage(
    `/projects/${String(projectId)}/repository/branches`,
    { search: search.trim() || undefined },
    1,
    PAGE_SIZE,
  );
  return mapPage(page, toBranch);
}

export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Re-reads a shared selection with the viewer's own token: each project, and the requested
 * branch when one is given. Inaccessible projects and missing branches are reported, not thrown.
 */
export async function lookupSelection(
  client: GitLabClient,
  entries: { id: number; branch: string | null }[],
): Promise<ProjectLookup[]> {
  return mapLimit(entries, 6, async ({ id, branch }): Promise<ProjectLookup> => {
    let project: ProjectDto;
    try {
      project = toProject(await client.get(`/projects/${String(id)}`));
    } catch (err) {
      if (err instanceof GitLabError && (err.code === 'not_found' || err.code === 'forbidden')) {
        return { id, project: null, branchExists: null };
      }
      throw err;
    }
    const name = branch ?? project.defaultBranch;
    if (name === null) return { id, project, branchExists: false };
    try {
      await client.get(`/projects/${String(id)}/repository/branches/${encodeURIComponent(name)}`);
      return { id, project, branchExists: true };
    } catch (err) {
      if (err instanceof GitLabError && err.code === 'not_found') {
        return { id, project, branchExists: false };
      }
      // The project is visible but its code is not (e.g. repository access restricted).
      if (err instanceof GitLabError && err.code === 'forbidden') {
        return { id, project: null, branchExists: null };
      }
      throw err;
    }
  });
}
