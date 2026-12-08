import { groupRoots, PICKER_BATCH_SIZE } from '../picker';
import { MAX_SELECTION } from '../selection';
import { GitLabError, type GitLabClient, type Page, type Query } from './client';
import type { BranchDto, GroupDto, ProjectDto, ProjectLookup, TreeGroupDto } from '../types';

/** GitLab listings used by the picker, mapped to the small DTOs the browser receives. */

export const PAGE_SIZE = 20;
export { MAX_SELECTION };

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

/** GitLab returns at most 100 results per request. Fetch five pages per list request. */
const PICKER_PAGE_SIZE = 100;

async function pickerBatch<T>(
  client: GitLabClient,
  path: string,
  query: Query,
  map: (v: unknown) => T,
  start: number | null,
): Promise<Page<T>> {
  const items: T[] = [];
  let page = start;
  for (let i = 0; i < PICKER_BATCH_SIZE / PICKER_PAGE_SIZE && page !== null; i++) {
    const result = await client.getPage(path, query, page, PICKER_PAGE_SIZE);
    items.push(...result.items.map(map));
    page = result.nextPage !== null && result.nextPage > page ? result.nextPage : null;
  }
  return { items, nextPage: page };
}

function toTreeGroup(v: unknown): TreeGroupDto {
  return {
    ...toGroup(v),
    parentId: isObject(v) && typeof v.parent_id === 'number' ? v.parent_id : null,
  };
}

/** The picker needs visible subgroups for local search as well as roots for browsing. */
export async function listGroups(
  client: GitLabClient,
  opts: { search?: string; page?: number; all?: boolean },
): Promise<Page<TreeGroupDto>> {
  const search = opts.search?.trim() || undefined;
  const query = { search, order_by: 'path', sort: 'asc' };
  const page = opts.page ?? 1;
  if (search || opts.all) return pickerBatch(client, '/groups', query, toTreeGroup, page);

  // The root-only view identifies parents across the whole visible inventory before paginating.
  const { items } = await client.getAll('/groups', query, 1000);
  const roots = groupRoots(items.map(toTreeGroup));
  const start = (page - 1) * PAGE_SIZE;
  return {
    items: roots.slice(start, start + PAGE_SIZE),
    nextPage: start + PAGE_SIZE < roots.length ? page + 1 : null,
  };
}

export interface ChildPages {
  groups: Page<GroupDto>;
  projects: Page<ProjectDto>;
}

/** Direct subgroups and direct projects, with independent cursors for the two lists. */
export async function listGroupChildren(
  client: GitLabClient,
  groupId: number,
  opts: { groupPage: number | null; projectPage: number | null; search?: string },
): Promise<ChildPages> {
  const search = opts.search?.trim() || undefined;
  const order = { search, order_by: 'name', sort: 'asc' };
  const path = `/groups/${String(groupId)}`;
  const [groups, projects] = await Promise.all([
    pickerBatch(client, `${path}/subgroups`, order, toGroup, opts.groupPage),
    pickerBatch(
      client,
      `${path}/projects`,
      { ...order, include_subgroups: false, simple: true },
      toProject,
      opts.projectPage,
    ),
  ]);
  return { groups, projects };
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
  return pickerBatch(
    client,
    '/projects',
    {
      membership: true,
      simple: true,
      order_by: search ? 'path' : 'last_activity_at',
      sort: search ? 'asc' : 'desc',
      search: search || undefined,
      search_namespaces: search ? true : undefined,
    },
    toProject,
    opts.page ?? 1,
  );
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
  let failed = false;
  async function worker(): Promise<void> {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i] as T);
      } catch (err) {
        failed = true;
        throw err;
      }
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
