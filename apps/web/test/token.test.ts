import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitLabClient } from '../lib/gitlab/client';
import { inspectToken, MAX_CODE_PROBES, TokenRejected } from '../lib/gitlab/token';
import { type FakeGitLab, startFakeGitLab } from './support/fake-gitlab';

let fake: FakeGitLab;
beforeAll(async () => {
  fake = await startFakeGitLab();
});
afterAll(() => fake.close());

const inspect = (token: string) => inspectToken(new GitLabClient({ baseUrl: fake.url, token }));

async function rejection(token: string): Promise<TokenRejected> {
  try {
    await inspect(token);
  } catch (err) {
    if (err instanceof TokenRejected) return err;
    throw err;
  }
  throw new Error('expected a rejection');
}

describe('inspectToken', () => {
  it('accepts read_api + read_repository from the self endpoint', async () => {
    const info = await inspect('glpat-good-token-0001');
    expect(info.user).toMatchObject({ id: 1, username: 'alice', bot: false });
    expect(info.rights).toEqual({
      source: 'token_self',
      scopes: ['read_api', 'read_repository'],
      readApi: true,
      readRepository: true,
      expiresAt: '2027-01-31',
    });
  });

  it('accepts the api scope', async () => {
    expect((await inspect('glpat-api-token-00001')).rights).toMatchObject({
      readApi: true,
      readRepository: true,
    });
  });

  it('accepts a group/project access token (bot user)', async () => {
    expect((await inspect('glpat-project-bot-tok')).user.bot).toBe(true);
  });

  it('proves code download for a group/project token with the api scope only', async () => {
    const info = await inspect('glpat-bot-api-scope-1');
    expect(info.user.bot).toBe(true);
    expect(info.rights).toMatchObject({ source: 'token_self', readRepository: true });
  });

  it('does not take a public repository as proof of code download', async () => {
    // The probe skips platform/api (public, which answers) and tests a private project.
    const err = await rejection('glpat-fine-public-yes');
    expect(err.missing).toEqual(['read_repository']);
  });

  it('refuses a token without read_repository and says so', async () => {
    const err = await rejection('glpat-no-repo-token-1');
    expect(err.code).toBe('missing_scope');
    expect(err.missing).toEqual(['read_repository']);
    expect(err.message).toMatch(/missing the read_repository \(to download the code\) scope/);
  });

  it('refuses a read_user token: no API read, no code download', async () => {
    const err = await rejection('glpat-read-user-only1');
    expect(err.missing).toEqual(['read_api', 'read_repository']);
    expect(err.message).toMatch(/read_api .* and read_repository .* scopes/);
  });

  it('refuses a token without API access', async () => {
    const err = await rejection('glpat-repo-only-token');
    expect(err.missing).toEqual(['read_api']);
  });

  it('refuses invalid and inactive tokens', async () => {
    expect((await rejection('glpat-does-not-exist')).code).toBe('invalid_token');
    expect((await rejection('glpat-revoked-token-1')).code).toBe('invalid_token');
  });

  it('probes at most a few repositories, then reports the right as not verified', async () => {
    const before = fake.requests.length;
    const info = await inspect('glpat-fine-guest-only');
    expect(info.rights).toMatchObject({ source: 'probe', readApi: true, readRepository: null });
    const probes = fake.requests.slice(before).filter((r) => r.path.endsWith('/info/refs'));
    expect(probes).toHaveLength(MAX_CODE_PROBES);
  });

  it('falls back to probing when the self endpoint is unavailable (fine-grained tokens)', async () => {
    // platform/web refuses this user (Guest role, 403): inconclusive, the probe goes on to the
    // next private project. Only a refusal of the token itself (401) means a missing scope.
    const info = await inspect('glpat-fine-grained-ok');
    expect(info.rights).toEqual({
      source: 'probe',
      scopes: [],
      readApi: true,
      readRepository: true,
      expiresAt: null,
    });
    const err = await rejection('glpat-fine-grained-no');
    expect(err.missing).toEqual(['read_repository']);
  });
});
