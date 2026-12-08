import { describe, expect, it, vi } from 'vitest';
import { listGroupChildren, listGroups, listMemberProjects } from '../lib/gitlab/api';
import { GitLabClient } from '../lib/gitlab/client';

function requestUrl(input: RequestInfo | URL): URL {
  return new URL(input instanceof Request ? input.url : input);
}

function setup(count: number, fail?: { page: number; status: number }) {
  const fetch = vi.fn<typeof globalThis.fetch>((input) => {
    const url = requestUrl(input);
    const page = Number(url.searchParams.get('page'));
    const perPage = Number(url.searchParams.get('per_page'));
    if (fail?.page === page) return Promise.resolve(new Response(null, { status: fail.status }));
    const first = (page - 1) * perPage;
    const items = Array.from({ length: Math.min(perPage, Math.max(0, count - first)) }, (_, i) => ({
      id: first + i + 1,
      name: `Item ${String(first + i + 1)}`,
    }));
    return Promise.resolve(
      Response.json(items, {
        headers: { 'X-Next-Page': first + perPage < count ? String(page + 1) : '' },
      }),
    );
  });
  const requests = () => fetch.mock.calls.map(([url]) => requestUrl(url));
  return {
    client: new GitLabClient({ baseUrl: 'https://gitlab.example', token: 'test', fetch }),
    requests,
  };
}

describe('picker pagination', () => {
  it('aggregates pages of 100, stops at 500 and resumes without overlaps', async () => {
    const { client, requests } = setup(512);
    const result = await listMemberProjects(client, {});
    expect(result.items.map((row) => row.id)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    expect(result.nextPage).toBe(6);
    expect(
      requests().map((url) => [url.searchParams.get('page'), url.searchParams.get('per_page')]),
    ).toEqual(['1', '2', '3', '4', '5'].map((page) => [page, '100']));
    const rest = await listMemberProjects(client, { page: result.nextPage ?? 1, search: 'item' });
    expect(rest.items.map((row) => row.id)).toEqual(Array.from({ length: 12 }, (_, i) => i + 501));
    expect(rest.nextPage).toBeNull();
    expect(requests().at(-1)?.searchParams.get('search')).toBe('item');
    expect(requests().at(-1)?.searchParams.get('search_namespaces')).toBe('true');
  });

  it.each([23, 100, 191, 500])(
    'exhausts %i visible groups without marking overflow',
    async (count) => {
      const { client, requests } = setup(count);
      const result = await listGroups(client, { all: true });
      expect(result.items).toHaveLength(count);
      expect(result.nextPage).toBeNull();
      expect(requests()).toHaveLength(Math.ceil(count / 100));
    },
  );

  it('has a cursor per expanded-group list and can skip an exhausted list', async () => {
    const { client, requests } = setup(505);
    const children = await listGroupChildren(client, 1, { groupPage: 1, projectPage: 1 });
    expect(children.groups.items).toHaveLength(500);
    expect(children.projects.items).toHaveLength(500);
    expect(children.groups.nextPage).toBe(6);
    expect(children.projects.nextPage).toBe(6);
    expect(requests()).toHaveLength(10);

    const rest = await listGroupChildren(client, 1, {
      groupPage: null,
      projectPage: children.projects.nextPage,
      search: 'item',
    });
    expect(rest.groups.items).toEqual([]);
    expect(rest.projects.items).toHaveLength(5);
    expect(requests()).toHaveLength(11);
    expect(requests().at(-1)?.pathname).toBe('/api/v4/groups/1/projects');
    expect(requests().at(-1)?.searchParams.get('search')).toBe('item');
  });

  it.each([
    [429, 'rate_limited'],
    [500, 'server_error'],
  ])('propagates HTTP %i from a later page and does not request the rest', async (status, code) => {
    const { client, requests } = setup(600, { page: 2, status });
    await expect(listMemberProjects(client, {})).rejects.toMatchObject({ code, status });
    expect(requests()).toHaveLength(2);
  });
});
