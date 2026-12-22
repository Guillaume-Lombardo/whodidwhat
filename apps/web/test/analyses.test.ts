import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALGO_VERSION,
  analyses,
  analysisRules,
  DEFAULT_RULES,
  commits,
  DB_FILE,
  identities,
  jobs,
  openDatabase,
  ownershipDelta,
  rulesHash,
  schedules,
  type Db,
} from '@whodidwhat/core/db';
import { eq } from 'drizzle-orm';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAccessCache } from '../lib/access';
import * as analysisReads from '../lib/analyses';
import { resetConfig } from '../lib/config';
import { closeDb } from '../lib/db';
import { resetRateLimits } from '../lib/rate-limit';
import type {
  AggregateView,
  AnalysisStatus,
  DashboardData,
  ProjectAnalysisStatus,
  RecentAnalysis,
} from '../lib/types';
import {
  FAILING_PROJECT,
  type FakeGitLab,
  setBranchHead,
  setProjectAccess,
  startFakeGitLab,
  TOKENS,
} from './support/fake-gitlab';

/**
 * Access control of every analysis read (PLAN §3) and selection of the current analysis by the
 * head sha GitLab returns to the viewer (PLAN §2).
 */
const APP = 'http://app.test:3000';
const ORIGIN = { host: 'app.test:3000', origin: APP };
const GOOD = 'glpat-good-token-0001';
const OTHER = 'glpat-api-token-00001'; // same user, another token
const WORKER_SECRET = 'w'.repeat(40);
const S1 = '1'.repeat(40);
const S2 = '2'.repeat(40);
const S3 = '3'.repeat(40);

let fake: FakeGitLab;
let worker: Server;
const workerCalls: { path: string; body: Record<string, unknown>; auth: string | undefined }[] = [];
/** Answer of the fake worker to `POST /jobs`. */
let jobsReply = { status: 202, body: '{}' };
let dir: string;
let db: Db;
let r: {
  session: typeof import('../app/api/session/route');
  analyses: typeof import('../app/api/analyses/route');
  data: typeof import('../app/api/analyses/data/route');
  aggregate: typeof import('../app/api/analyses/aggregate/route');
  recent: typeof import('../app/api/analyses/recent/route');
};

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

beforeAll(async () => {
  fake = await startFakeGitLab();
  worker = createServer((req, res) => {
    void readBody(req).then((body) => {
      workerCalls.push({ path: req.url ?? '', body, auth: req.headers.authorization });
      const reply = req.url === '/jobs' ? jobsReply : { status: 200, body: '{}' };
      res.writeHead(reply.status, {
        'content-type': 'application/json',
        ...(reply.status === 429 && { 'Retry-After': '120' }),
      });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => worker.listen(0, '127.0.0.1', resolve));
  dir = await mkdtemp(join(tmpdir(), 'wdw-web-analyses-'));
  db = openDatabase(join(dir, DB_FILE));
  migrateDatabase(db);
  r = {
    session: await import('../app/api/session/route'),
    analyses: await import('../app/api/analyses/route'),
    data: await import('../app/api/analyses/data/route'),
    aggregate: await import('../app/api/analyses/aggregate/route'),
    recent: await import('../app/api/analyses/recent/route'),
  };
});
afterAll(async () => {
  closeDb();
  db.$client.close();
  await fake.close();
  await new Promise((resolve) => worker.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('SESSION_SECRET', 's'.repeat(48));
  vi.stubEnv('GITLAB_DEFAULT_URL', fake.url);
  vi.stubEnv('WDW_ALLOW_HTTP_GITLAB', 'true');
  vi.stubEnv('WDW_INSECURE_COOKIE', 'true');
  vi.stubEnv('WDW_DATA_DIR', dir);
  vi.stubEnv('WORKER_URL', `http://127.0.0.1:${String((worker.address() as AddressInfo).port)}`);
  vi.stubEnv('WORKER_INTERNAL_SECRET', WORKER_SECRET);
  resetConfig();
  resetRateLimits();
  resetAccessCache();
  workerCalls.length = 0;
  jobsReply = { status: 202, body: '{}' };
  db.$client.exec(
    'delete from schedules; delete from jobs; delete from analyses; delete from analysis_rules;',
  );
  for (const id of [101, 111]) {
    setProjectAccess(GOOD, id, true);
    setProjectAccess(OTHER, id, true);
    for (const b of ['main', 'develop']) setBranchHead(id, b, null);
  }
});

async function cookieFor(token: string): Promise<string> {
  const res = await r.session.POST(
    new Request(`${APP}/whodidwhat/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ORIGIN },
      body: JSON.stringify({ instance: fake.url, token }),
    }),
    {},
  );
  expect(res.status).toBe(200);
  const set = res.headers.get('set-cookie') ?? '';
  return set.slice(0, set.indexOf(';'));
}

const statusUrl = (...p: string[]) =>
  `${APP}/whodidwhat/api/analyses?${p.map((x) => `p=${encodeURIComponent(x)}`).join('&')}`;

async function statuses(cookie: string, ...p: string[]): Promise<ProjectAnalysisStatus[]> {
  const res = await r.analyses.GET(new Request(statusUrl(...p), { headers: { cookie } }));
  expect(res.status).toBe(200);
  return (await res.json()) as ProjectAnalysisStatus[];
}

async function data(cookie: string, p: string): Promise<{ status: number; body: unknown }> {
  const res = await r.data.GET(
    new Request(`${APP}/whodidwhat/api/analyses/data?p=${encodeURIComponent(p)}`, {
      headers: { cookie },
    }),
  );
  return { status: res.status, body: await res.json() };
}

/** A published analysis of `sha` with one line per commit, published at `publishedAt`. */
function publish(
  projectId: number,
  branch: string,
  sha: string,
  publishedAt: number,
  lines: number,
  projectPath: string | null = null,
  hash = rulesHash(),
  instance = fake.url,
): number {
  const id = db
    .insert(analyses)
    .values({
      instance,
      projectId,
      branch,
      sha,
      algoVersion: ALGO_VERSION,
      rulesHash: hash,
      state: 'ready',
      gitVersion: 'test',
      firstParentCommits: 1,
      createdAt: publishedAt - 1000,
      publishedAt,
      projectPath,
    })
    .returning({ id: analyses.id })
    .get().id;
  db.insert(identities)
    .values({ analysisId: id, id: 0, name: `Author of ${sha.slice(0, 1)}`, email: 'a@example.com' })
    .run();
  db.insert(commits)
    .values({
      analysisId: id,
      idx: 0,
      sha,
      authorDate: '2024-01-01T00:00:00Z',
      committerDate: '2024-01-01T00:00:00Z',
      axisDate: '2024-01-01T00:00:00Z',
      identityId: 0,
      isMerge: false,
    })
    .run();
  db.insert(ownershipDelta)
    .values({
      analysisId: id,
      commitIdx: 0,
      identityId: 0,
      language: 'TypeScript',
      excluded: false,
      delta: lines,
    })
    .run();
  return id;
}

function job(
  projectId: number,
  branch: string,
  expectedSha: string,
  state: 'queued' | 'running' | 'failed' | 'interrupted' | 'done',
  createdAt = Date.now(),
) {
  db.insert(jobs)
    .values({
      id: `${expectedSha.slice(0, 4)}-${state}-${String(createdAt)}`,
      instance: fake.url,
      projectId,
      branch,
      expectedSha,
      algoVersion: ALGO_VERSION,
      rulesHash: rulesHash(),
      state,
      phase: state === 'running' ? 'replaying' : 'queued',
      progressDone: 5,
      progressTotal: 10,
      errorCode: state === 'failed' ? 'clone_denied' : null,
      errorMessage:
        state === 'failed' ? 'GitLab refused to let the token download the code.' : null,
      createdAt,
      updatedAt: createdAt,
    })
    .run();
}

describe('access check on every read', () => {
  it('shows only this instance and branch schedule after viewer access succeeds', async () => {
    const cookie = await cookieFor(GOOD);
    const denied = await cookieFor(OTHER);
    setBranchHead(111, 'main', S1);
    publish(111, 'main', S1, 1000, 10);
    const row = {
      instance: fake.url,
      projectId: 111,
      selector: 'main',
      branch: 'main',
      intervalMs: 900000,
      state: 'failed' as const,
      lastAt: 1,
      nextAt: 2,
      error: 'token_rejected',
    };
    db.insert(schedules)
      .values([{ ...row, instance: 'https://other.invalid', error: 'other' }, row])
      .run();
    expect((await data(cookie, '111:main')).body).toMatchObject({
      schedule: { lastAt: 1, nextAt: 2, error: 'token_rejected' },
    });
    expect((await data(cookie, '111:develop')).body).not.toHaveProperty('schedule');
    setProjectAccess(OTHER, 111, false);
    const result = await data(denied, '111:main');
    expect(result.status).toBe(403);
    expect(JSON.stringify(result.body)).not.toMatch(/schedule|token_rejected|Author of/);
    db.delete(schedules).run();
    expect(await data(denied, '111:main')).toEqual(result);
  });

  it('a cached grant on one project never allows reading another project or branch', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    setBranchHead(111, 'main', S2);
    publish(101, 'main', S1, 1000, 10);
    publish(111, 'main', S2, 1000, 20);
    expect((await data(cookie, '101:main')).status).toBe(200); // grant on 101:main now cached
    // GitLab no longer lets this token see 111: its data is refused despite the cached 101 grant.
    setProjectAccess(GOOD, 111, false);
    const other = await data(cookie, '111:main');
    expect(other.status).toBe(403);
    expect(JSON.stringify(other.body)).not.toContain('Author of');
    // Another branch of the granted project is checked on its own.
    expect((await data(cookie, '101:no-such-branch')).status).toBe(403);
    // The status route reports the refusal and nothing else.
    const list = await statuses(cookie, '101:main', '111:main');
    expect(list[0]?.status.state).toBe('ready');
    expect(list[1]?.status).toEqual({
      state: 'denied',
      reason: 'not_found',
      message: expect.any(String) as string,
    });
  });

  it('never shares a grant between tokens, even of the same user', async () => {
    const a = await cookieFor(GOOD);
    const b = await cookieFor(OTHER);
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 1000, 10);
    expect((await data(a, '101:main')).status).toBe(200);
    setProjectAccess(OTHER, 101, false);
    expect((await data(b, '101:main')).status).toBe(403);
    // The first token's grant is cached (5 minutes): GitLab is not asked again.
    const before = fake.requests.length;
    expect((await data(a, '101:main')).status).toBe(200);
    expect(fake.requests.length).toBe(before);
  });

  it('denies when the check fails (GitLab error, unknown project), with no data', async () => {
    const cookie = await cookieFor(GOOD);
    const failing = await data(cookie, `${String(FAILING_PROJECT)}:main`);
    expect(failing.status).toBe(502);
    expect(failing.body).toMatchObject({ error: { code: 'access_unavailable' } });
    expect((await data(cookie, '999999:main')).status).toBe(403);
    const list = await statuses(cookie, `${String(FAILING_PROJECT)}:main`);
    expect(list[0]?.status.state).toBe('denied');
  });

  it('signing out drops the cached grants of the token', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 1000, 10);
    expect((await data(cookie, '101:main')).status).toBe(200);
    setProjectAccess(GOOD, 101, false);
    expect((await data(cookie, '101:main')).status).toBe(200); // still cached
    const out = await r.session.DELETE(
      new Request(`${APP}/whodidwhat/api/session`, {
        method: 'DELETE',
        headers: { ...ORIGIN, cookie },
      }),
      {},
    );
    expect(out.status).toBe(204);
    // A copy of the cookie stays valid until it expires, but its grants are gone.
    expect((await data(cookie, '101:main')).status).toBe(403);
  });

  it('without a session nothing is read', async () => {
    const res = await r.data.GET(new Request(`${APP}/whodidwhat/api/analyses/data?p=101:main`));
    expect(res.status).toBe(401);
  });
});

describe('current analysis = the analysis of the head sha', () => {
  it('follows the head through rebases and jobs finishing out of order', async () => {
    const cookie = await cookieFor(GOOD);
    const current = async () => {
      resetAccessCache(); // each read below sees the branch as GitLab returns it now
      const res = await data(cookie, '101:main');
      expect(res.status).toBe(200);
      return res.body as { status: AnalysisStatus; data: DashboardData | null };
    };
    // S1 is the head; S2 (a later, force-pushed head) finished first, S1 finished last.
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 5000, 10);
    publish(101, 'main', S2, 2000, 20);
    let view = await current();
    expect(view.data?.analysis.sha).toBe(S1);
    expect(view.data?.deltas).toEqual([[0, 0, 0, 10]]);

    // Rebase: the head moves to S3, never analysed. The newest analysis (S1) is not shown.
    setBranchHead(101, 'main', S3);
    view = await current();
    expect(view).toEqual({ status: { state: 'missing', sha: S3 }, data: null });
    // Its job: progress is shown for that head only; an older job for S1 does not count.
    job(101, 'main', S1, 'failed', 1);
    job(101, 'main', S3, 'running', 2);
    view = await current();
    expect(view.status).toMatchObject({ state: 'running', sha: S3, done: 5, total: 10 });

    // Force-push back to S2: its analysis (published before S1's) is the current one.
    setBranchHead(101, 'main', S2);
    view = await current();
    expect(view.data?.analysis.sha).toBe(S2);
    expect(view.data?.deltas).toEqual([[0, 0, 0, 20]]);
  });

  it('uses the worker’s current rules for an unchanged branch head', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 1000, 10);
    expect((await statuses(cookie, '101:main'))[0]?.status.state).toBe('ready');

    const excludePaths = ['*.csv'];
    const hash = rulesHash({ ...DEFAULT_RULES, excludePaths });
    db.insert(analysisRules).values({ id: 1, rulesHash: hash, excludePaths }).run();
    job(101, 'main', S1, 'running'); // Old rules: the previous job is also stale.
    expect((await statuses(cookie, '101:main'))[0]?.status).toEqual({ state: 'missing', sha: S1 });
    expect((await data(cookie, '101:main')).body).toMatchObject({ data: null });

    publish(101, 'main', S1, 2000, 7, null, hash);
    expect((await statuses(cookie, '101:main'))[0]?.status).toMatchObject({
      state: 'ready',
      sha: S1,
      publishedAt: 2000,
    });
    expect((await data(cookie, '101:main')).body).toMatchObject({
      status: { state: 'ready', sha: S1, publishedAt: 2000 },
      data: { analysis: { sha: S1, publishedAt: 2000 } },
    });
  });

  it.each(['single', 'combined'])(
    'reports the rules actually used for the %s dashboard when rules change during a read',
    async (kind) => {
      const cookie = await cookieFor(GOOD);
      setBranchHead(101, 'main', S1);
      const excludePaths = ['*.csv'];
      const hash = rulesHash({ ...DEFAULT_RULES, excludePaths });
      publish(101, 'main', S1, 1000, 10);
      publish(101, 'main', S1, 2000, 7, null, hash);

      // Change the rules after preflight, before the dashboard transaction's first read.
      const currentAnalysis = analysisReads.currentAnalysis;
      const changeRules = vi
        .spyOn(analysisReads, 'currentAnalysis')
        .mockImplementationOnce((...args) => {
          db.insert(analysisRules).values({ id: 1, rulesHash: hash, excludePaths }).run();
          return currentAnalysis(...args);
        });
      try {
        const ready = { state: 'ready', sha: S1, rulesHash: hash, publishedAt: 2000 };
        if (kind === 'single') {
          const result = await data(cookie, '101:main');
          expect(result.status).toBe(200);
          expect(result.body).toMatchObject({
            status: ready,
            data: { analysis: { sha: S1, publishedAt: 2000 }, deltas: [[0, 0, 0, 7]] },
          });
        } else {
          const result = await r.aggregate.GET(
            new Request(`${APP}/whodidwhat/api/analyses/aggregate?p=101:main`, {
              headers: { cookie },
            }),
          );
          expect(result.status).toBe(200);
          expect(await result.json()).toMatchObject({
            projects: [{ included: true, status: ready }],
            data: { totalLines: 7 },
          });
        }
        expect(changeRules).toHaveBeenCalledOnce();
      } finally {
        changeRules.mockRestore();
      }
    },
  );

  it('reports the head of the latest job: failed with its message, interrupted', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    job(101, 'main', S1, 'failed', 1);
    let [s] = await statuses(cookie, '101:main');
    expect(s?.status).toMatchObject({ state: 'failed', code: 'clone_denied' });
    job(101, 'main', S1, 'interrupted', 2);
    resetAccessCache();
    [s] = await statuses(cookie, '101:main');
    expect(s?.status).toEqual({ state: 'interrupted', sha: S1 });
    // Jobs are per requester: one still running wins over a newer failure of another one.
    job(101, 'main', S1, 'running', 3);
    job(101, 'main', S1, 'failed', 4);
    resetAccessCache();
    [s] = await statuses(cookie, '101:main');
    expect(s?.status).toMatchObject({ state: 'running', sha: S1 });
  });

  it('re-checks a cached head at once when its job ended on another sha', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    job(101, 'main', S1, 'queued', 1);
    let [s] = await statuses(cookie, '101:main'); // head S1 now cached
    expect(s?.status.state).toBe('queued');
    // The branch moved before the clone: the job cloned and published S2.
    db.$client.exec("update jobs set state = 'done'");
    setBranchHead(101, 'main', S2);
    publish(101, 'main', S2, 3000, 20);
    [s] = await statuses(cookie, '101:main');
    expect(s?.status).toMatchObject({ state: 'ready', sha: S2 });
    // The new head is reported to the worker (fire and forget): let it land in this test.
    await vi.waitFor(() => expect(workerCalls.some((c) => c.body.sha === S2)).toBe(true));
  });

  it('tells the worker which head it saw, so older analyses expire', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    await statuses(cookie, '101:main');
    await vi.waitFor(() => expect(workerCalls.some((c) => c.path === '/heads')).toBe(true));
    expect(workerCalls.find((c) => c.path === '/heads')).toMatchObject({
      auth: `Bearer ${WORKER_SECRET}`,
      body: { instance: fake.url, projectId: 101, branch: 'main', sha: S1 },
    });
  });
});

describe('POST /api/analyses', () => {
  const launch = (cookie: string, body: unknown, headers: Record<string, string> = ORIGIN) =>
    r.analyses.POST(
      new Request(`${APP}/whodidwhat/api/analyses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, ...headers },
        body: JSON.stringify(body),
      }),
      {},
    );

  const force = { projectId: 101, branch: 'main', force: true };
  it('forces a fresh check for ready heads and follows the branch when it moves', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 1000, 10);
    await statuses(cookie, '101:main');
    expect((await launch(cookie, force)).status).toBe(200);
    setBranchHead(101, 'main', S2);
    expect((await launch(cookie, force)).status).toBe(200);
    expect(
      workerCalls.filter((c) => c.path === '/jobs').map((c) => [c.body.force, c.body.expectedSha]),
    ).toEqual([
      [true, S1],
      [true, S2],
    ]);
  });

  it('never sends a job on a refused, expired, malformed or cross-instance refresh', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 1000, 10);
    await statuses(cookie, '101:main');
    expect((await launch(cookie, { ...force, force: 'yes' })).status).toBe(400);
    expect((await launch(cookie, { ...force, instance: 'https://other.invalid' })).status).toBe(
      409,
    );
    expect(
      (await launch(cookie, force, { ...ORIGIN, origin: 'https://other.invalid' })).status,
    ).toBe(403);
    setProjectAccess(GOOD, 101, false);
    const denied = await launch(cookie, force);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(S1);
    expect((await statuses(cookie, '101:main'))[0]?.status.state).toBe('denied');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 9 * 3600_000);
      expect((await launch(cookie, force)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
    vi.stubEnv('GITLAB_DEFAULT_URL', 'https://other.invalid');
    resetConfig();
    expect((await launch(cookie, force)).status).toBe(401);
    expect(workerCalls.filter((c) => c.path === '/jobs')).toEqual([]);
  });

  it('returns the refresh cap with a retry delay', async () => {
    const cookie = await cookieFor(GOOD);
    jobsReply = { status: 429, body: '{"error":"busy_branch"}' };
    const res = await launch(cookie, force);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('120');
    expect(await res.json()).toMatchObject({
      error: { code: 'refresh_limit', message: expect.stringContaining('2 min') as string },
    });
  });

  it('checks access, then hands the job to the worker with the clone path from the API', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    const res = await launch(cookie, { projectId: 101, branch: 'main' });
    expect(res.status).toBe(200);
    const jobCall = workerCalls.find((c) => c.path === '/jobs');
    expect(jobCall).toEqual({
      path: '/jobs',
      auth: `Bearer ${WORKER_SECRET}`,
      body: {
        instance: fake.url,
        projectId: 101,
        projectPath: 'platform/api', // path_with_namespace, never http_url_to_repo
        branch: 'main',
        expectedSha: S1,
        userId: 1,
        username: 'alice',
        token: GOOD,
      },
    });
    expect(JSON.stringify(await res.json())).not.toContain(GOOD);
  });

  it('refuses without Origin, without access, and does not re-queue a ready analysis', async () => {
    const cookie = await cookieFor(GOOD);
    expect(
      (await launch(cookie, { projectId: 101, branch: 'main' }, { host: 'app.test:3000' })).status,
    ).toBe(403);
    setProjectAccess(GOOD, 111, false);
    expect((await launch(cookie, { projectId: 111, branch: 'main' })).status).toBe(403);
    expect((await launch(cookie, { projectId: 101, branch: '--upload-pack=x' })).status).toBe(400);
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 1000, 10);
    const res = await launch(cookie, { projectId: 101, branch: 'main' });
    expect(await res.json()).toMatchObject({ state: 'ready', sha: S1 });
    expect(workerCalls.filter((c) => c.path === '/jobs')).toEqual([]);
  });

  it('sends a queued head to the worker again (it joins per requester) and reports retry caps', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    job(101, 'main', S1, 'queued', 1); // maybe another user's job, with a token that may fail
    expect((await launch(cookie, { projectId: 101, branch: 'main' })).status).toBe(200);
    expect(workerCalls.find((c) => c.path === '/jobs')?.body).toMatchObject({ token: GOOD });
    // The worker refused to retry a head that failed for good: that failure is shown, not the
    // newer status of another job.
    job(101, 'main', S1, 'failed', 2);
    jobsReply = { status: 202, body: `{"jobId":"${S1.slice(0, 4)}-failed-2","state":"failed"}` };
    expect(await (await launch(cookie, { projectId: 101, branch: 'main' })).json()).toMatchObject({
      state: 'failed',
      code: 'clone_denied',
    });
    jobsReply = { status: 429, body: '{"error":"busy_retries"}' };
    const res = await launch(cookie, { projectId: 101, branch: 'main' });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      error: { code: 'retry_limit', message: expect.stringContaining('retried') as string },
    });
    // A full per-user queue is temporary: "Analyze selection" waits and tries again.
    for (const busy of ['busy_user', 'busy_queue']) {
      jobsReply = { status: 429, body: `{"error":"${busy}"}` };
      const full = await launch(cookie, { projectId: 101, branch: 'main' });
      expect(full.status).toBe(429);
      expect(await full.json()).toMatchObject({ error: { code: 'worker_busy' } });
    }
  });
});

describe('aggregated dashboard', () => {
  async function aggregated(
    cookie: string,
    query: string,
  ): Promise<{ status: number; body: AggregateView & { error?: { code: string } } }> {
    const res = await r.aggregate.GET(
      new Request(`${APP}/whodidwhat/api/analyses/aggregate?${query}`, { headers: { cookie } }),
    );
    return { status: res.status, body: (await res.json()) as AggregateView };
  }
  const sel = (...p: string[]) => p.map((x) => `p=${encodeURIComponent(x)}`).join('&');

  it('keeps ready data and progress or failure together and replaces cached cubes for the same sha', async () => {
    const cookie = await cookieFor(GOOD);
    const other = await cookieFor(OTHER);
    setBranchHead(101, 'main', S1);
    setBranchHead(111, 'main', S2);
    const old = publish(101, 'main', S1, 1000, 5);
    publish(111, 'main', S2, 2000, 7);
    const query = sel('101:main', '111:main');
    expect((await aggregated(other, query)).body.data?.totalLines).toBe(12);
    for (const state of ['running', 'failed', 'interrupted'] as const) {
      db.delete(jobs).run();
      job(101, 'main', S1, state);
      db.update(jobs).set({ force: true }).run();
      const status = { state: 'ready', publishedAt: 1000, refresh: { state } };
      expect((await statuses(cookie, '101:main', '111:main'))[0]?.status).toMatchObject(status);
      expect((await data(cookie, '101:main')).body).toMatchObject({
        status,
        data: { deltas: [[0, 0, 0, 5]] },
      });
      const view = (await aggregated(other, query)).body;
      expect(view.projects[0]?.status).toMatchObject(status);
      expect(view.data?.totalLines).toBe(12);
    }
    db.transaction(() => {
      db.delete(analyses).where(eq(analyses.id, old)).run();
      publish(101, 'main', S1, 3000, 10);
      db.update(jobs).set({ state: 'done', sha: S1 }).run();
    });
    const updated = (await aggregated(other, query)).body;
    expect(updated.data?.totalLines).toBe(17);
    expect(updated.projects[0]?.status).toMatchObject({ state: 'ready', publishedAt: 3000 });
    expect(updated.projects[0]?.status).not.toHaveProperty('refresh');
    setBranchHead(101, 'main', S3);
    publish(101, 'main', S3, 4000, 20);
    db.update(jobs)
      .set({ sha: S3, finishedAt: Date.now() + 1 })
      .run();
    expect((await aggregated(other, query)).body.data?.totalLines).toBe(27);
  });

  it('keeps labels and concentrations behind each branch grant, even with warm cubes', async () => {
    setBranchHead(101, 'main', S1);
    setBranchHead(111, 'main', S2);
    const now = Date.now();
    const a = publish(101, 'main', S1, now, 5);
    const b = publish(111, 'main', S2, now, 7);
    db.update(ownershipDelta)
      .set({ component: 'Allowed' })
      .where(eq(ownershipDelta.analysisId, a))
      .run();
    db.update(ownershipDelta)
      .set({ component: 'Private' })
      .where(eq(ownershipDelta.analysisId, b))
      .run();
    const query = sel('101:main', '111:main') + '&by=component';
    const warm = await aggregated(await cookieFor(OTHER), query);
    expect(warm.body.data?.concentration).toHaveLength(2);
    setProjectAccess(GOOD, 111, false);
    const result = await aggregated(await cookieFor(GOOD), query);
    expect(result.body.data?.facets.components).toEqual([
      { name: 'Allowed', value: 'Allowed', lines: 5 },
    ]);
    expect(JSON.stringify(result.body)).not.toContain('Private');
  });

  it('aggregates the granted projects, leaves out and reports the refused and pending ones', async () => {
    const now = Date.now();
    setBranchHead(101, 'main', S1);
    setBranchHead(111, 'main', S2);
    setBranchHead(121, 'main', S3);
    publish(101, 'main', S1, now, 5, 'platform/api');
    publish(111, 'main', S2, now, 7, 'platform/tools/cli');
    const other = await cookieFor(OTHER);
    const both = await aggregated(other, `${sel('101:main', '111:main')}&by=group`);
    expect(both.status).toBe(200);
    expect(both.body.data?.rows.map((row) => [row.name, row.lines])).toEqual([
      ['platform/tools', 7],
      ['platform', 5],
    ]);

    setProjectAccess(GOOD, 111, false);
    const cookie = await cookieFor(GOOD);
    // 102 names no branch: not part of the aggregate.
    const res = await aggregated(cookie, sel('101:main', '111:main', '121:main', '102'));
    expect(res.status).toBe(200);
    expect(res.body.projects).toEqual([
      expect.objectContaining({ id: 101, included: true, path: 'platform/api' }),
      {
        id: 111,
        branch: 'main',
        path: null,
        included: false,
        status: { state: 'denied', reason: 'not_found', message: expect.any(String) as string },
      },
      expect.objectContaining({ id: 121, included: false, status: { state: 'missing', sha: S3 } }),
    ]);
    // Only the granted project's lines: the refused one is never counted.
    expect(res.body.data?.totalLines).toBe(5);
    expect(res.body.data?.rows.map((row) => [row.name, row.lines])).toEqual([['Author of 1', 5]]);
    expect(JSON.stringify(res.body)).not.toContain('Author of 2');
    expect(res.body.data?.facets.projects.map((f) => f.value)).toEqual([101]);
    setBranchHead(121, 'main', null);
  });

  it('answers without data when nothing is ready, and refuses bad parameters', async () => {
    const cookie = await cookieFor(GOOD);
    setBranchHead(101, 'main', S1);
    const none = await aggregated(cookie, sel('101:main'));
    expect(none.body).toEqual({
      projects: [expect.objectContaining({ id: 101, included: false })],
      data: null,
    });
    for (const bad of ['by=teams', 'bucket=year', 'from=2024-13-01', 'top=0', 'project=abc']) {
      expect((await aggregated(cookie, `${sel('101:main')}&${bad}`)).status).toBe(400);
    }
    expect((await aggregated(cookie, sel('102'))).status).toBe(400);
    const elsewhere = await aggregated(
      cookie,
      `${sel('101:main')}&i=${encodeURIComponent('https://gitlab.other.example')}`,
    );
    expect(elsewhere.status).toBe(409);
    // A revoked token ends the session, whatever the selection.
    expect((await aggregated('wdw_session=garbage', sel('101:main'))).status).toBe(401);
  });

  it('ends the session when GitLab refuses the token, and reports a failed check per project', async () => {
    const now = Date.now();
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, now, 5, 'platform/api');
    const cookie = await cookieFor(GOOD);
    // GitLab fails on one project: that project is reported, the others still count.
    const partial = await aggregated(cookie, sel('101:main', `${String(FAILING_PROJECT)}:main`));
    expect(partial.status).toBe(200);
    expect(partial.body.projects[1]).toMatchObject({
      included: false,
      status: { state: 'denied', reason: 'unavailable' },
    });
    expect(partial.body.data?.totalLines).toBe(5);
    // The token is revoked during the session: nothing is returned at all.
    resetAccessCache();
    const token = TOKENS[GOOD];
    if (!token) throw new Error('missing fake token');
    token.active = false;
    try {
      const res = await aggregated(cookie, sel('101:main'));
      expect(res.status).toBe(401);
      expect(res.body.data).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('Author of 1');
    } finally {
      token.active = true;
    }
  });
});

describe('recent analyses', () => {
  const BOT = 'glpat-project-bot-tok'; // a second GitLab user
  const get = (cookie?: string, query = '') =>
    r.recent.GET(
      new Request(`${APP}/whodidwhat/api/analyses/recent${query}`, {
        headers: cookie ? { cookie } : {},
      }),
    );

  it('requires a valid session and returns private, uncached results', async () => {
    const response = await get();
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('checks each viewer before disclosing names, paths, or even the number of analyses', async () => {
    setBranchHead(101, 'main', S1);
    setBranchHead(111, 'develop', S2);
    publish(101, 'main', S1, 2000, 1);
    publish(111, 'develop', S2, 3000, 1);
    const owner = await cookieFor(GOOD);
    const reader = await cookieFor(BOT);
    const full = await get(owner);
    expect(full.status).toBe(200);
    expect(full.headers.get('cache-control')).toBe('no-store');
    expect((await full.json()) as RecentAnalysis[]).toEqual([
      {
        id: 111,
        name: 'cli',
        path: 'platform/tools/cli',
        branch: 'develop',
        analysedAt: 3000,
        shortSha: S2.slice(0, 8),
        current: true,
      },
      {
        id: 101,
        name: 'api',
        path: 'platform/api',
        branch: 'main',
        analysedAt: 2000,
        shortSha: S1.slice(0, 8),
        current: true,
      },
    ]);
    setProjectAccess(BOT, 111, false);
    try {
      const start = fake.requests.length;
      const response = await get(reader);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain('platform/tools/cli');
      expect(JSON.parse(body)).toEqual([
        {
          id: 101,
          name: 'api',
          path: 'platform/api',
          branch: 'main',
          analysedAt: 2000,
          shortSha: S1.slice(0, 8),
          current: true,
        },
      ]);
      expect(fake.requests.slice(start).map((request) => request.path)).not.toContain(
        '/gitlab/api/v4/projects/111',
      );
    } finally {
      setProjectAccess(BOT, 111, true);
    }
  });

  it('reuses a project name read with the same token for 5 minutes, never across viewers', async () => {
    setBranchHead(101, 'main', S1);
    publish(101, 'main', S1, 2000, 1);
    const owner = await cookieFor(GOOD);
    const lookups = (from: number) =>
      fake.requests.slice(from).filter((request) => request.path === '/gitlab/api/v4/projects/101');
    const first = fake.requests.length;
    expect((await get(owner)).status).toBe(200);
    expect(lookups(first)).toHaveLength(1);
    const second = fake.requests.length;
    expect(await (await get(owner)).json()).toMatchObject([{ id: 101, path: 'platform/api' }]);
    expect(lookups(second)).toHaveLength(0);
    const third = fake.requests.length;
    expect((await get(await cookieFor(BOT))).status).toBe(200);
    expect(lookups(third)).toHaveLength(1);
  });

  it('ignores a foreign instance parameter and omits purged and unpublished analyses', async () => {
    const cookie = await cookieFor(GOOD);
    const purged = publish(101, 'main', S1, 2000, 1);
    db.delete(analyses).where(eq(analyses.id, purged)).run();
    const unfinished = publish(101, 'develop', S1, 3000, 1);
    db.update(analyses).set({ state: 'building' }).where(eq(analyses.id, unfinished)).run();
    publish(111, 'develop', S2, 3000, 1, null, rulesHash(), fake.movedUrl);
    const start = fake.requests.length;
    const response = await get(cookie, `?i=${encodeURIComponent(fake.movedUrl)}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    expect(fake.requests).toHaveLength(start);
  });

  it('uses the analysed head when retained and otherwise marks a retained analysis for update', async () => {
    setBranchHead(101, 'main', S1);
    setBranchHead(101, 'develop', S3);
    publish(101, 'main', S1, 2000, 1);
    publish(101, 'main', S2, 4000, 1);
    publish(101, 'develop', S2, 3000, 1);
    const response = await get(await cookieFor(GOOD));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([
      { id: 101, branch: 'develop', shortSha: S2.slice(0, 8), current: false },
      { id: 101, branch: 'main', shortSha: S1.slice(0, 8), current: true },
    ]);
  });

  it('signals a freshly observed head so the worker can retire the older analysis', async () => {
    setBranchHead(101, 'main', S2);
    publish(101, 'main', S1, 2000, 1);
    const response = await get(await cookieFor(GOOD));
    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(workerCalls).toContainEqual(
        expect.objectContaining({
          path: '/heads',
          body: { instance: fake.url, projectId: 101, branch: 'main', sha: S2 },
        }),
      ),
    );
  });

  it('cancels the other checks and returns no details when GitLab access checks fail', async () => {
    publish(101, 'main', S1, 2000, 1);
    publish(FAILING_PROJECT, 'main', S1, 3000, 1);
    const cookie = await cookieFor(GOOD);
    const originalFetch = globalThis.fetch;
    const slowCheckCanceled = vi.fn();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (
        input instanceof URL &&
        input.pathname.endsWith('/projects/101/repository/branches/main')
      ) {
        return new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener(
            'abort',
            () => {
              slowCheckCanceled();
              reject(signal.reason as Error);
            },
            { once: true },
          );
        });
      }
      return originalFetch(input, init);
    });
    try {
      const response = await get(cookie);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { code: 'access_unavailable' } });
      expect(slowCheckCanceled).toHaveBeenCalledOnce();
    } finally {
      fetch.mockRestore();
    }
  });

  it('checks at most 200 distinct branches and reveals no hidden truncation count', async () => {
    publish(101, 'main', S1, 1000, 1);
    const values = Array.from({ length: 201 }, (_, i) => ({
      instance: fake.url,
      projectId: 20_000 + i,
      branch: 'main',
      sha: S1,
      algoVersion: ALGO_VERSION,
      rulesHash: rulesHash(),
      state: 'ready' as const,
      gitVersion: 'test',
      firstParentCommits: 1,
      createdAt: 2000 + i,
      publishedAt: 2000 + i,
    }));
    db.insert(analyses).values(values).run();
    const cookie = await cookieFor(GOOD);
    const start = fake.requests.length;
    const response = await get(cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    const requests = fake.requests.slice(start).map((request) => request.path);
    expect(requests).toHaveLength(200);
    expect(requests.some((path) => path.includes('/projects/101/'))).toBe(false);
    expect(requests.some((path) => path.includes('/projects/20000/'))).toBe(false);
    expect(requests.some((path) => path.includes('/projects/20200/'))).toBe(true);
    // Denials are cached per viewer: another home load does not hit GitLab again.
    expect(await (await get(cookie)).json()).toEqual([]);
    expect(fake.requests).toHaveLength(start + 200);
  }, 15_000);
});
