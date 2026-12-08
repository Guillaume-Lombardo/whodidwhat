/**
 * Integration against a real GitLab instance. Local only: runs when WDW_TEST_GITLAB_TOKEN is set
 * (a read-only PAT with read_api + read_repository), never in CI. Instance: WDW_TEST_GITLAB_URL
 * (default https://gitlab.g1lom.xyz). Prints counts only, never names or the token.
 */
import { describe, expect, it } from 'vitest';
import {
  listAllGroupProjects,
  listBranches,
  listGroupChildren,
  listGroups,
  listMemberProjects,
  lookupSelection,
} from '../lib/gitlab/api';
import { GitLabClient } from '../lib/gitlab/client';
import { inspectToken } from '../lib/gitlab/token';
import { normalizeInstanceUrl } from '../lib/instance';

const token = process.env.WDW_TEST_GITLAB_TOKEN ?? '';
const enabled = token !== '' && !process.env.CI;
const instance = normalizeInstanceUrl(
  process.env.WDW_TEST_GITLAB_URL ?? 'https://gitlab.g1lom.xyz',
  false,
);

const log = (msg: string) => process.stdout.write(`  [live] ${msg}\n`);

describe.skipIf(!enabled)(`live GitLab (${instance})`, () => {
  const client = new GitLabClient({ baseUrl: instance, token });

  it('signs in: user and token rights', async () => {
    const info = await inspectToken(client);
    expect(info.rights.readApi).toBe(true);
    expect(info.rights.readRepository).toBe(true);
    log(`token accepted (source ${info.rights.source}, scopes ${info.rights.scopes.join(',')})`);
  });

  it('refuses a bogus token', async () => {
    const bad = new GitLabClient({ baseUrl: instance, token: 'glpat-whodidwhat-invalid-000' });
    await expect(inspectToken(bad)).rejects.toMatchObject({ code: 'invalid_token' });
    log('bogus token refused (invalid_token)');
  });

  it('lists groups, walks a group, searches', async () => {
    const top = await listGroups(client, {});
    expect(top.items.length).toBeGreaterThan(0);
    log(`top-level groups: ${String(top.items.length)} (next page ${String(top.nextPage)})`);
    const group = top.items[0];
    if (!group) throw new Error('no group');
    const children = await listGroupChildren(client, group.id, { groupPage: 1, projectPage: 1 });
    const all = await listAllGroupProjects(client, group.id);
    if (!all.truncated)
      expect(all.projects.length).toBeGreaterThanOrEqual(children.projects.items.length);
    log(
      `first group: ${String(children.groups.items.length)} subgroups, ${String(children.projects.items.length)} direct projects, ${String(all.projects.length)} projects with subgroups`,
    );
    const needle = group.name.slice(0, 3);
    const found = await listGroups(client, { search: needle });
    expect(found.items.some((g) => g.id === group.id)).toBe(true);
    log(`group search (3-letter prefix): ${String(found.items.length)} result(s), includes it`);
  });

  it('lists member projects, searches, lists and searches branches', async () => {
    const projects = await listMemberProjects(client, {});
    const project = projects.items.find((p) => p.defaultBranch !== null);
    if (!project) throw new Error('no non-empty project');
    log(`member projects (page 1): ${String(projects.items.length)}`);
    const found = await listMemberProjects(client, { search: project.name });
    expect(found.items.some((p) => p.id === project.id)).toBe(true);
    log(`project search by name: ${String(found.items.length)} result(s), includes it`);

    const branches = await listBranches(client, project.id, '');
    expect(branches.items.some((b) => b.default && b.name === project.defaultBranch)).toBe(true);
    const search = await listBranches(client, project.id, project.defaultBranch ?? '');
    expect(search.items.some((b) => b.name === project.defaultBranch)).toBe(true);
    log(
      `branches: ${String(branches.items.length)} (default present), search by default name: ${String(search.items.length)}`,
    );

    const lookup = await lookupSelection(client, [
      { id: project.id, branch: null },
      { id: project.id, branch: 'whodidwhat-no-such-branch' },
    ]);
    expect(lookup.map((l) => l.branchExists)).toEqual([true, false]);
    log('shared-selection lookup: default branch found, missing branch reported');

    const me = (await client.get('/user')) as { username: string };
    expect(await client.canDownloadCode(project.pathWithNamespace, me.username)).toBe(true);
    log('git info/refs probe: code download allowed');
  });
});
