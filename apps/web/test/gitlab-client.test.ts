import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitLabClient, GitLabError } from '../lib/gitlab/client';
import { type FakeGitLab, startFakeGitLab } from './support/fake-gitlab';

const TOKEN = 'glpat-good-token-0001';
let fake: FakeGitLab;
let hang: Server;
let hangUrl: string;
let slowBody: Server;
let slowBodyUrl: string;

beforeAll(async () => {
  fake = await startFakeGitLab();
  hang = createServer(() => {
    // never answers
  });
  await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
  hangUrl = `http://127.0.0.1:${String((hang.address() as AddressInfo).port)}`;
  slowBody = createServer((_req, res) => {
    // Headers at once, then a body that never ends.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"id":');
  });
  await new Promise<void>((r) => slowBody.listen(0, '127.0.0.1', r));
  slowBodyUrl = `http://127.0.0.1:${String((slowBody.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  await fake.close();
  hang.closeAllConnections();
  await new Promise((r) => hang.close(r));
  slowBody.closeAllConnections();
  await new Promise((r) => slowBody.close(r));
});

async function failure(promise: Promise<unknown>): Promise<GitLabError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof GitLabError) return err;
    throw err;
  }
  throw new Error('expected a GitLabError');
}

describe('GitLabClient', () => {
  it('calls the API under the instance base path with the token header', async () => {
    const client = new GitLabClient({ baseUrl: fake.url, token: TOKEN });
    expect(await client.get('/user')).toMatchObject({ username: 'alice' });
    expect(fake.requests.at(-1)?.path).toBe('/gitlab/api/v4/user');
  });

  it('never follows redirects', async () => {
    const before = fake.requests.length;
    const client = new GitLabClient({ baseUrl: fake.movedUrl, token: TOKEN });
    const err = await failure(client.get('/user'));
    expect(err.code).toBe('redirect');
    expect(err.status).toBe(301);
    expect(err.message).toMatch(/redirect.*not followed/);
    expect(err.message).not.toContain('/gitlab'); // the Location target is not echoed
    // Only the redirecting request was made; the Location target was never requested.
    expect(fake.requests.slice(before).map((r) => r.path)).toEqual(['/moved/api/v4/user']);
    expect(await client.canDownloadCode('platform/api', 'alice')).toBeNull();
  });

  it('normalizes errors without leaking the token', async () => {
    const bad = new GitLabClient({ baseUrl: fake.url, token: 'glpat-unknown-xyz' });
    const err = await failure(bad.get('/user'));
    expect(err.code).toBe('unauthorized');
    expect(err.message).not.toContain('glpat-unknown-xyz');
    expect(JSON.stringify(bad)).not.toContain('glpat');
    expect(String(Object.values(bad))).not.toContain('glpat');

    const notFound = await failure(
      new GitLabClient({ baseUrl: fake.url, token: TOKEN }).get('/projects/999'),
    );
    expect(notFound.code).toBe('not_found');
  });

  it('times out', async () => {
    const client = new GitLabClient({ baseUrl: hangUrl, token: TOKEN, timeoutMs: 200 });
    const err = await failure(client.get('/user'));
    expect(err.code).toBe('timeout');
  });

  it('reports an unreachable instance', async () => {
    const client = new GitLabClient({ baseUrl: 'http://127.0.0.1:1', token: TOKEN });
    const err = await failure(client.get('/user'));
    expect(err.code).toBe('unreachable');
    expect(err.message).not.toContain(TOKEN);
  });

  it('paginates', async () => {
    const client = new GitLabClient({ baseUrl: fake.url, token: TOKEN });
    const first = await client.getPage('/groups', {}, 1, 2);
    expect(first.items).toHaveLength(2);
    expect(first.nextPage).toBe(2);
    const all = await client.getAll('/groups', {}, 100);
    expect(all.items).toHaveLength(6);
    expect(all.truncated).toBe(false);
    const capped = await client.getAll('/groups', {}, 3);
    expect(capped).toMatchObject({ truncated: true });
    expect(capped.items).toHaveLength(3);
  });

  it('refuses unsafe API paths', () => {
    const client = new GitLabClient({ baseUrl: fake.url, token: TOKEN });
    expect(() => client.apiUrl('/../x')).toThrow();
    expect(() => client.apiUrl('user')).toThrow();
    expect(() => client.apiUrl('/user?x=1')).toThrow();
  });

  it('probes code download with the token, as the token user', async () => {
    const ok = new GitLabClient({ baseUrl: fake.url, token: TOKEN });
    expect(await ok.canDownloadCode('platform/api', 'alice')).toBe(true);
    const auth = fake.requests.at(-1)?.authorization ?? '';
    expect(Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString()).toBe(`alice:${TOKEN}`);
    const no = new GitLabClient({ baseUrl: fake.url, token: 'glpat-no-repo-token-1' });
    expect(await no.canDownloadCode('platform/api', 'alice')).toBe(false);
    expect(await ok.canDownloadCode('../etc/passwd', 'alice')).toBeNull();
    expect(await ok.canDownloadCode('platform/api', 'a:b')).toBeNull();
    // A refusal for one project (role, SSH only...) says nothing about the token's scopes.
    expect(await ok.canDownloadCode('platform/web', 'alice')).toBeNull();
  });

  it('reuses a code download answer instead of asking git again', async () => {
    const client = new GitLabClient({ baseUrl: fake.url, token: 'glpat-fine-grained-no' });
    const before = fake.requests.length;
    expect(await client.canDownloadCode('platform/tools/cli', 'alice')).toBe(false);
    expect(await client.canDownloadCode('platform/tools/cli', 'alice')).toBe(false);
    expect(fake.requests.length - before).toBe(1);
  });

  it('stops every request at the overall deadline', async () => {
    const client = new GitLabClient({
      baseUrl: hangUrl,
      token: TOKEN,
      timeoutMs: 10_000,
      signal: AbortSignal.timeout(200),
    });
    const started = Date.now();
    const err = await failure(Promise.all([client.get('/user'), client.get('/projects')]));
    expect(err.code).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
    // Later calls fail at once.
    expect((await failure(client.get('/groups'))).code).toBe('timeout');
  });

  it('reports a body cut by the deadline or the request timeout as a timeout', async () => {
    const deadline = new GitLabClient({
      baseUrl: slowBodyUrl,
      token: TOKEN,
      timeoutMs: 10_000,
      signal: AbortSignal.timeout(200),
    });
    expect((await failure(deadline.get('/user'))).code).toBe('timeout');
    const slow = new GitLabClient({ baseUrl: slowBodyUrl, token: TOKEN, timeoutMs: 200 });
    expect((await failure(slow.get('/user'))).code).toBe('timeout');
  });

  it('shares a code download probe between concurrent callers', async () => {
    const client = new GitLabClient({ baseUrl: fake.url, token: 'glpat-fine-grained-ok' });
    const before = fake.requests.length;
    const answers = await Promise.all([
      client.canDownloadCode('data/pipeline', 'alice'),
      client.canDownloadCode('data/pipeline', 'alice'),
    ]);
    expect(answers).toEqual([true, true]);
    expect(fake.requests.length - before).toBe(1);
  });

  // A git endpoint that answers 401 after 300 ms and honours aborts.
  function slowGit(seen: AbortSignal[]): typeof fetch {
    return (_input, init) => {
      const signal = init?.signal ?? undefined;
      if (signal) seen.push(signal);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(null, { status: 401 })), 300);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    };
  }

  it('keeps a shared probe alive past one caller deadline', async () => {
    const seen: AbortSignal[] = [];
    const fetchSlow = slowGit(seen);
    const options = {
      baseUrl: 'http://git.test',
      token: 'glpat-shared-deadline-01',
      fetch: fetchSlow,
    };
    const short = new GitLabClient({ ...options, signal: AbortSignal.timeout(100) });
    const long = new GitLabClient({ ...options, signal: AbortSignal.timeout(5000) });
    const answers = await Promise.all([
      short.canDownloadCode('data/pipeline', 'alice'),
      long.canDownloadCode('data/pipeline', 'alice'),
    ]);
    expect(answers).toEqual([null, false]);
    expect(seen).toHaveLength(1);
  });

  it('cancels a probe nobody waits for any more', async () => {
    const seen: AbortSignal[] = [];
    const client = new GitLabClient({
      baseUrl: 'http://git.test',
      token: 'glpat-shared-deadline-02',
      fetch: slowGit(seen),
      signal: AbortSignal.timeout(100),
    });
    expect(await client.canDownloadCode('data/pipeline', 'alice')).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.aborted).toBe(true);
  });

  it('sends no probe once the deadline has passed', async () => {
    const seen: AbortSignal[] = [];
    const client = new GitLabClient({
      baseUrl: 'http://git.test',
      token: 'glpat-shared-deadline-03',
      fetch: slowGit(seen),
      signal: AbortSignal.abort(),
    });
    expect(await client.canDownloadCode('data/pipeline', 'alice')).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('answers even when discarding the probe body fails', async () => {
    const client = new GitLabClient({
      baseUrl: 'http://git.test',
      token: 'glpat-shared-deadline-04',
      fetch: () => {
        const body = new ReadableStream({
          cancel() {
            throw new Error('cancel failed');
          },
        });
        return Promise.resolve(new Response(body, { status: 401 }));
      },
      signal: AbortSignal.timeout(5000),
    });
    expect(await client.canDownloadCode('data/pipeline', 'alice')).toBe(false);
  });
});
