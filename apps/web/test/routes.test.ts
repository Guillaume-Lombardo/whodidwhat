import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../lib/config';
import { GLOBAL_LIMIT, PER_CLIENT_LIMIT, resetRateLimits } from '../lib/rate-limit';
import { type FakeGitLab, startFakeGitLab } from './support/fake-gitlab';

const APP = 'http://app.test:3000';
const ORIGIN = { host: 'app.test:3000', origin: APP };
const GOOD = 'glpat-good-token-0001';

let fake: FakeGitLab;
type Routes = {
  session: typeof import('../app/api/session/route');
  groups: typeof import('../app/api/gitlab/groups/route');
  children: typeof import('../app/api/gitlab/groups/[id]/children/route');
  groupProjects: typeof import('../app/api/gitlab/groups/[id]/projects/route');
  projects: typeof import('../app/api/gitlab/projects/route');
  lookup: typeof import('../app/api/gitlab/projects/lookup/route');
  branches: typeof import('../app/api/gitlab/projects/[id]/branches/route');
};
let r: Routes;

beforeAll(async () => {
  fake = await startFakeGitLab();
  r = {
    session: await import('../app/api/session/route'),
    groups: await import('../app/api/gitlab/groups/route'),
    children: await import('../app/api/gitlab/groups/[id]/children/route'),
    groupProjects: await import('../app/api/gitlab/groups/[id]/projects/route'),
    projects: await import('../app/api/gitlab/projects/route'),
    lookup: await import('../app/api/gitlab/projects/lookup/route'),
    branches: await import('../app/api/gitlab/projects/[id]/branches/route'),
  };
});
afterAll(() => fake.close());

function setEnv(extra: Record<string, string> = {}) {
  vi.stubEnv('SESSION_SECRET', 's'.repeat(48));
  vi.stubEnv('GITLAB_DEFAULT_URL', fake.url);
  vi.stubEnv('GITLAB_ALLOWED_HOSTS', `${fake.url} ${fake.movedUrl}`);
  vi.stubEnv('WDW_ALLOW_HTTP_GITLAB', 'true');
  vi.stubEnv('WDW_INSECURE_COOKIE', 'true');
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
  resetConfig();
}
beforeEach(() => {
  vi.unstubAllEnvs();
  setEnv();
  resetRateLimits();
});

function login(body: unknown, headers: Record<string, string> = ORIGIN): Promise<Response> {
  return r.session.POST(
    new Request(`${APP}/whodidwhat/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    {},
  );
}

async function errorOf(res: Response): Promise<{ code: string; message: string }> {
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}

async function sessionCookie(token = GOOD): Promise<string> {
  const res = await login({ instance: fake.url, token });
  expect(res.status).toBe(200);
  const set = res.headers.get('set-cookie') ?? '';
  return set.slice(0, set.indexOf(';'));
}

const get = (path: string, cookie?: string) =>
  new Request(`${APP}/whodidwhat${path}`, { headers: cookie ? { cookie } : {} });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe('POST /api/session (sign in)', () => {
  it('signs in and sets the session cookie under the base path', async () => {
    const res = await login({ instance: fake.url, token: GOOD });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(GOOD);
    expect(JSON.parse(body)).toMatchObject({ instance: fake.url, user: { username: 'alice' } });
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^wdw_session=[\w-]+\.\.[\w-]+\.[\w-]+\.[\w-]+;/);
    expect(cookie).not.toContain(GOOD);
    expect(cookie).toContain('; Path=/whodidwhat;');
    expect(cookie).toContain('; HttpOnly');
    expect(cookie).toContain('; SameSite=Lax');
    expect(cookie).toContain(`; Max-Age=${String(8 * 3600)}`);
    // This suite sets WDW_INSECURE_COOKIE (local development over http).
    expect(cookie).not.toContain('Secure');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps Secure when only http:// GitLab instances are allowed', async () => {
    setEnv({ WDW_INSECURE_COOKIE: 'false' });
    const res = await login({ instance: fake.url, token: GOOD });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('; Secure');
  });

  it('refuses a mutation without a valid Origin', async () => {
    expect(
      (await login({ instance: fake.url, token: GOOD }, { host: 'app.test:3000' })).status,
    ).toBe(403);
    const cross = await login(
      { instance: fake.url, token: GOOD },
      { host: 'app.test:3000', origin: 'https://evil.example' },
    );
    expect(cross.status).toBe(403);
    expect(cross.headers.get('set-cookie')).toBeNull();
  });

  it('refuses an oversized body, even without Content-Length', async () => {
    const big = await login({ instance: fake.url, token: GOOD, pad: 'x'.repeat(5000) });
    expect(big.status).toBe(413);
    const chunk = new TextEncoder().encode('x'.repeat(1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 64) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const res = await r.session.POST(
      new Request(`${APP}/whodidwhat/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...ORIGIN },
        body: stream,
        duplex: 'half',
      } as RequestInit),
      {},
    );
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(10); // reading stopped at the cap
  });

  it('limits sign-in attempts per client, then globally (429)', async () => {
    setEnv({ WDW_TRUSTED_PROXY_HOPS: '1' });
    const xff = (ip: string) => ({ ...ORIGIN, 'x-forwarded-for': `198.51.100.9, ${ip}` });
    const attempt = (ip: string) =>
      login({ instance: fake.url, token: 'glpat-not-a-real-token' }, xff(ip));
    // Malformed requests never reach GitLab and are not counted.
    for (let i = 0; i < GLOBAL_LIMIT + 5; i++) {
      expect((await login({ instance: fake.url, token: 'x' }, xff('203.0.113.1'))).status).toBe(
        400,
      );
    }
    for (let i = 0; i < PER_CLIENT_LIMIT; i++)
      expect((await attempt('203.0.113.1')).status).toBe(401);
    const limited = await attempt('203.0.113.1');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect((await errorOf(limited)).message).toMatch(
      /^Too many sign-in attempts\. Try again in \d+ s\.$/,
    );
    // Another client still may, until the global budget is spent.
    for (let n = PER_CLIENT_LIMIT; n < GLOBAL_LIMIT; n++) {
      expect((await attempt(`203.0.113.${String(100 + n)}`)).status).toBe(401);
    }
    expect((await attempt('203.0.113.250')).status).toBe(429);
  });

  it('does not trust X-Forwarded-For without a trusted proxy', async () => {
    const attempt = (ip: string) =>
      login(
        { instance: fake.url, token: 'glpat-not-a-real-token' },
        { ...ORIGIN, 'x-forwarded-for': ip },
      );
    for (let i = 0; i < PER_CLIENT_LIMIT; i++) {
      expect((await attempt(`203.0.113.${String(i)}`)).status).toBe(401);
    }
    // Forged addresses do not buy new attempts.
    expect((await attempt('203.0.113.99')).status).toBe(429);
  });

  it('refuses an instance outside the allowlist', async () => {
    const res = await login({ instance: 'https://gitlab.evil.example', token: GOOD });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('instance_not_allowed');
  });

  it('refuses http:// without the development flag', async () => {
    setEnv({
      WDW_ALLOW_HTTP_GITLAB: 'false',
      GITLAB_DEFAULT_URL: 'https://gitlab.example.com',
      GITLAB_ALLOWED_HOSTS: '',
    });
    const res = await login({ instance: 'http://gitlab.example.com', token: GOOD });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ code: 'insecure_instance' });
  });

  it('refuses an instance that redirects', async () => {
    const res = await login({ instance: fake.movedUrl, token: GOOD });
    expect(res.status).toBe(502);
    const err = await errorOf(res);
    expect(err.code).toBe('gitlab_redirect');
    expect(err.message).toMatch(/Redirects are not followed/);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a token without read_repository with an explicit message', async () => {
    const errors = vi.spyOn(console, 'error');
    const res = await login({ instance: fake.url, token: 'glpat-no-repo-token-1' });
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain('glpat-no-repo-token-1');
    const { error } = JSON.parse(body) as { error: { code: string; message: string } };
    expect(error.code).toBe('missing_scope');
    expect(error.message).toBe(
      'This token is missing the read_repository (to download the code) scope. Create a token with read_api and read_repository.',
    );
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  it('refuses an invalid token and malformed bodies', async () => {
    expect((await login({ instance: fake.url, token: 'glpat-nope-nope' })).status).toBe(401);
    expect((await login({ instance: fake.url, token: 'has space inside' })).status).toBe(400);
    expect((await login('nope')).status).toBe(400);
  });
});

describe('session and GitLab routes', () => {
  it('needs a session', async () => {
    const res = await r.groups.GET(get('/api/gitlab/groups'));
    expect(res.status).toBe(401);
    expect((await r.session.GET(get('/api/session'))).status).toBe(401);
    const forged = await r.groups.GET(get('/api/gitlab/groups', 'wdw_session=forged'));
    expect(forged.status).toBe(401);
  });

  it('returns the public session without the token', async () => {
    const cookie = await sessionCookie();
    const res = await r.session.GET(get('/api/session', cookie));
    const text = await res.text();
    expect(text).not.toContain(GOOD);
    expect(JSON.parse(text)).toMatchObject({ user: { username: 'alice' } });
  });

  it('ignores a session for an instance removed from the allowlist', async () => {
    const cookie = await sessionCookie();
    setEnv({ GITLAB_ALLOWED_HOSTS: fake.movedUrl, GITLAB_DEFAULT_URL: fake.movedUrl });
    expect((await r.groups.GET(get('/api/gitlab/groups', cookie))).status).toBe(401);
  });

  it('lists groups, searches, pages and walks the tree', async () => {
    const cookie = await sessionCookie();
    const top = (await (await r.groups.GET(get('/api/gitlab/groups', cookie))).json()) as {
      items: { fullPath: string }[];
    };
    // A subgroup shared without its parent is a root too.
    expect(top.items.map((g) => g.fullPath)).toEqual([
      'data',
      'mobile',
      'partners/shared',
      'platform',
    ]);
    const found = (await (
      await r.groups.GET(get('/api/gitlab/groups?search=too', cookie))
    ).json()) as { items: { fullPath: string }[] };
    expect(found.items.map((g) => g.fullPath)).toEqual(['platform/tools']);

    const children = (await (
      await r.children.GET(get('/api/gitlab/groups/10/children', cookie), params('10'))
    ).json()) as { groups: { items: { name: string }[] }; projects: { items: { name: string }[] } };
    expect(children.groups.items.map((g) => g.name)).toEqual(['Infra', 'Tools']);
    expect(children.projects.items.map((p) => p.name)).toEqual(['api', 'web']);

    const all = (await (
      await r.groupProjects.GET(get('/api/gitlab/groups/10/projects', cookie), params('10'))
    ).json()) as { projects: { id: number }[]; truncated: boolean };
    expect(all.projects.map((p) => p.id).sort()).toEqual([101, 102, 111, 112, 121]);
    expect(all.truncated).toBe(false);
  });

  it('lists member projects with search', async () => {
    const cookie = await sessionCookie();
    const res = await r.projects.GET(get('/api/gitlab/projects?search=tools', cookie));
    const body = (await res.json()) as { items: { pathWithNamespace: string }[] };
    expect(body.items.map((p) => p.pathWithNamespace)).toEqual([
      'platform/tools/cli',
      'platform/tools/linters',
    ]);
  });

  it('lists and searches branches', async () => {
    const cookie = await sessionCookie();
    const res = await r.branches.GET(
      get('/api/gitlab/projects/101/branches?search=release', cookie),
      params('101'),
    );
    const body = (await res.json()) as { items: { name: string; default: boolean }[] };
    expect(body.items).toEqual([
      { name: 'release/1.0', default: false },
      { name: 'release/2.0', default: false },
    ]);
    const bad = await r.branches.GET(get('/api/gitlab/projects/x/branches', cookie), params('x'));
    expect(bad.status).toBe(400);
  });

  it('re-reads a shared selection with the viewer token', async () => {
    const cookie = await sessionCookie();
    const res = await r.lookup.GET(
      get(
        '/api/gitlab/projects/lookup?p=101:develop&p=102:nope&p=301:main&p=111&p=511&p=202',
        cookie,
      ),
    );
    const body = (await res.json()) as {
      id: number;
      project: { defaultBranch: string } | null;
      branchExists: boolean | null;
    }[];
    expect(body.map((b) => [b.id, b.project?.defaultBranch ?? null, b.branchExists])).toEqual([
      [101, 'main', true],
      [102, 'main', false],
      [301, null, null],
      [111, 'develop', true],
      [511, null, null], // project visible, repository refused: not accessible
      [202, null, false], // empty repository: no branch
    ]);
  });

  it('refuses to re-read a selection made on another instance', async () => {
    const cookie = await sessionCookie();
    const other = await r.lookup.GET(
      get(
        `/api/gitlab/projects/lookup?i=${encodeURIComponent('https://other.example')}&p=101`,
        cookie,
      ),
    );
    expect(other.status).toBe(409);
    expect(((await other.json()) as { error: { code: string } }).error.code).toBe(
      'instance_mismatch',
    );
    const same = await r.lookup.GET(
      get(`/api/gitlab/projects/lookup?i=${encodeURIComponent(fake.url)}&p=101`, cookie),
    );
    expect(same.status).toBe(200);
  });

  it('signs out (Origin checked) and clears the cookie', async () => {
    const refused = await r.session.DELETE(
      new Request(`${APP}/whodidwhat/api/session`, { method: 'DELETE' }),
      {},
    );
    expect(refused.status).toBe(403);
    const res = await r.session.DELETE(
      new Request(`${APP}/whodidwhat/api/session`, { method: 'DELETE', headers: ORIGIN }),
      {},
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/^wdw_session=; Path=\/whodidwhat; Max-Age=0;/);
  });
});

describe('every mutating route is Origin-checked', () => {
  it('wraps POST/PUT/PATCH/DELETE exports with withOriginCheck', async () => {
    const root = join(import.meta.dirname, '..', 'app');
    const files: string[] = [];
    async function walk(dir: string) {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.isDirectory()) await walk(join(dir, e.name));
        else if (e.name === 'route.ts') files.push(join(dir, e.name));
      }
    }
    await walk(root);
    expect(files.length).toBeGreaterThan(5);
    const offenders: string[] = [];
    for (const file of files) {
      const src = await readFile(file, 'utf8');
      for (const m of src.matchAll(
        /export\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH|DELETE)\b(.*)/g,
      )) {
        if (!/^\s*=\s*withOriginCheck\(/.test(m[2] ?? ''))
          offenders.push(`${relative(root, file)} ${m[1] ?? ''}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
