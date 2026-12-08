import { beforeEach, describe, expect, it } from 'vitest';
import { checkBranchAccess, forgetViewer, resetAccessCache } from '../lib/access';
import { GitLabError, type GitLabClient } from '../lib/gitlab/client';

const SHA = 'a'.repeat(40);

/** A client whose answers the test releases one by one. */
function deferredClient() {
  const calls: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
  const client = {
    get: () =>
      new Promise((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  } as unknown as GitLabClient;
  return { client, calls };
}

const branch = { name: 'main', commit: { id: SHA } };

describe('access cache and in-flight checks', () => {
  beforeEach(() => resetAccessCache());

  it('a check still in flight at sign-out does not cache a grant', async () => {
    const { client, calls } = deferredClient();
    const pending = checkBranchAccess(client, 'viewer', 1, 'main');
    forgetViewer('viewer');
    calls[0]?.resolve(branch);
    await pending;
    // Not cached: the next read asks GitLab again.
    const next = checkBranchAccess(client, 'viewer', 1, 'main');
    expect(calls).toHaveLength(2);
    calls[1]?.resolve(branch);
    expect((await next).cached).toBe(false);
  });

  it('an older check finishing after a newer denial does not re-grant', async () => {
    const { client, calls } = deferredClient();
    const older = checkBranchAccess(client, 'viewer', 1, 'main', { fresh: true });
    const newer = checkBranchAccess(client, 'viewer', 1, 'main', { fresh: true });
    calls[1]?.reject(new GitLabError('not_found', 'gone', 404));
    await expect(newer).rejects.toThrow(/not visible/);
    calls[0]?.resolve(branch);
    await older;
    const next = checkBranchAccess(client, 'viewer', 1, 'main');
    expect(calls).toHaveLength(3);
    calls[2]?.reject(new GitLabError('not_found', 'gone', 404));
    await expect(next).rejects.toThrow(/not visible/);
  });
});
