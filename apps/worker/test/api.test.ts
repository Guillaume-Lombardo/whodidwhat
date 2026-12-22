import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyses, DB_FILE, jobs, openDatabase, type Db } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { installAskpass } from '../src/clone.js';
import { JobQueue } from '../src/queue.js';
import { Store } from '../src/store.js';
import { createBareRepo, createTestCert, handleGit, headSha } from './support/git-http.ts';

/**
 * Internal API end to end: POST /jobs → hardened clone over HTTPS → replay engine (child
 * process, packages/core dist) → atomic publication in SQLite.
 */
const SECRET = 'worker-internal-secret-for-tests-0123456789';
const TOKEN = 'glpat-secret-token-value-0001';

describe.each([false, true])('worker internal API (components: %s)', (enabled) => {
  const logs: string[] = [];
  let dir: string;
  let db: Db;
  let gitServer: HttpsServer;
  let instance: string;
  let source: string;
  let base: string;
  let app: ReturnType<typeof createApp>;
  let queue: JobQueue;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wdw-api-'));
    const cert = createTestCert(join(dir, 'tls'));
    const repos = join(dir, 'repos');
    source = createBareRepo(repos, 'team/app.git', 'main', [
      {
        author: 'Alice',
        email: 'alice@example.com',
        date: '2024-01-01T10:00:00Z',
        files: { 'private-marker/a.ts': 'a\nb\nc\n' },
      },
      {
        author: 'Bob',
        email: 'bob@example.com',
        date: '2024-02-01T10:00:00Z',
        files: { 'src/b.py': 'x\ny\n', 'private-marker/a.ts': 'a\nB\nc\n' },
      },
      {
        author: 'Alice',
        email: 'alice@example.com',
        date: '2024-03-01T10:00:00Z',
        files: { 'README.md': '# app\n' },
      },
    ]);
    gitServer = createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
      handleGit(
        req,
        res,
        (req.url ?? '').split('?')[0] ?? '',
        repos,
        (i) => i.username === 'alice' && i.password === TOKEN,
      );
    });
    await new Promise<void>((r) => gitServer.listen(0, '127.0.0.1', r));
    instance = `https://127.0.0.1:${String((gitServer.address() as AddressInfo).port)}`;

    db = openDatabase(join(dir, DB_FILE));
    migrateDatabase(db);
    const store = new Store(db);
    queue = new JobQueue({
      store,
      workDir: join(dir, 'clones'),
      volumeDir: dir,
      askpassPath: await installAskpass(join(dir, 'bin')),
      concurrency: 1,
      jobTimeoutMs: 60_000,
      maxRepoBytes: 1 << 30,
      minFreeBytes: 0,
      blameJobs: 2,
      caFile: cert.caFile,
      components: enabled ? [{ name: 'Backend', pattern: 'private-marker/**' }] : undefined,
      log: (line) => logs.push(line),
    });
    await queue.start();
    app = createApp({
      health: { dataDir: dir, allowUnpinnedGit: true },
      secret: SECRET,
      allowedInstances: [instance, 'http://gitlab.example.com'],
      queue,
      store,
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${String((app.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await queue.whenIdle();
    await new Promise((r) => app.close(r));
    gitServer.closeAllConnections();
    await new Promise((r) => gitServer.close(r));
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown, secret: string | null = SECRET) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(secret === null ? {} : { authorization: `Bearer ${secret}` }),
      },
      body: JSON.stringify(body),
    });

  const job = () => ({
    instance,
    projectId: 42,
    projectPath: 'team/app',
    branch: 'main',
    expectedSha: headSha(source, 'main'),
    userId: 1,
    username: 'alice',
    token: TOKEN,
  });

  it('requires the internal secret', async () => {
    expect((await post('/jobs', job(), null)).status).toBe(401);
    expect((await post('/jobs', job(), 'wrong-secret')).status).toBe(401);
    expect((await post('/heads', {}, `${SECRET}x`)).status).toBe(401);
    expect(store().count('jobs')).toBe(0);
  });

  it('refuses instances outside its allowlist, non-HTTPS instances and malformed requests', async () => {
    expect((await post('/jobs', { ...job(), instance: 'https://evil.example.com' })).status).toBe(
      403,
    );
    const http = await post('/jobs', { ...job(), instance: 'http://gitlab.example.com' });
    expect(await http.json()).toEqual({ error: 'protocol_refused' });
    for (const bad of [
      { projectPath: '../x' },
      { branch: '--upload-pack=x' },
      { expectedSha: 'HEAD' },
      { username: 'a b' },
      { userId: -1 },
      { projectId: -1 },
      { token: 'short' },
      { force: 'true' },
    ]) {
      expect((await post('/jobs', { ...job(), ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect(store().count('jobs')).toBe(0);
  });

  it('clones, analyses and publishes the cloned sha', async () => {
    const res = await post('/jobs', job());
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: string };
    await queue.whenIdle();
    const row = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
    expect(row).toMatchObject({
      state: 'done',
      sha: headSha(source, 'main'),
      progressDone: 3,
      progressTotal: 3,
    });
    const analysis = db
      .select()
      .from(analyses)
      .where(eq(analyses.id, row?.analysisId ?? -1))
      .get();
    expect(analysis).toMatchObject({
      state: 'ready',
      sha: headSha(source, 'main'),
      firstParentCommits: 3,
      instance,
      projectId: 42,
    });
    const total = db.$client
      .prepare('select sum(delta) n from ownership_delta where analysis_id = ?')
      .get(analysis?.id) as { n: number };
    expect(db.$client.serialize().includes('private-marker')).toBe(false);
    expect(JSON.stringify({ logs, row, analysis })).not.toContain('private-marker');
    for (const table of ['ownership_delta', 'churn_day']) {
      const labels = db.$client
        .prepare('select distinct component from ' + table + ' order by component')
        .pluck()
        .all();
      expect(labels).toEqual(enabled ? ['Backend', 'Other'] : [null]);
    }
    expect(total.n).toBe(6); // a.ts (3) + b.py (2) + README.md (1)
    const people = db.$client
      .prepare('select name from identities where analysis_id = ? order by id')
      .all(analysis?.id);
    expect(people).toEqual([{ name: 'Alice' }, { name: 'Bob' }]);
    expect(
      db
        .select({ n: sql<number>`count(*)` })
        .from(analyses)
        .get()?.n,
    ).toBe(1);
    expect(await readdir(join(dir, 'clones'))).toEqual([]);
    // The token never reaches the database.
    expect(JSON.stringify(db.$client.prepare('select * from jobs').all())).not.toContain(TOKEN);
    const snapshot = JSON.stringify(db.$client.prepare('select * from checkpoints').get());
    expect(snapshot).toBeTruthy();
    for (const value of [
      TOKEN,
      SECRET,
      'private-marker/a.ts',
      'README.md',
      '# app',
      'alice@example.com',
      instance,
    ]) {
      expect(snapshot).not.toContain(value);
    }
  });

  it('limits even failed refreshes of one branch and returns the rolling retry delay', async () => {
    const body = { ...job(), projectId: 43, force: true, token: 'incorrect-test-value' };
    for (let i = 0; i < 3; i++) {
      expect((await post('/jobs', body)).status).toBe(202);
      await queue.whenIdle();
    }
    const limited = await post('/jobs', body);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ error: 'busy_branch' });
  });

  it('records the head seen by the web app', async () => {
    const res = await post('/heads', {
      instance,
      projectId: 42,
      branch: 'main',
      sha: 'f'.repeat(40),
    });
    expect(res.status).toBe(200);
    expect(db.select().from(analyses).get()?.supersededAt).not.toBeNull();
  });

  function store(): Store {
    return new Store(db);
  }
});
