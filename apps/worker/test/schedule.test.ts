import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import {
  ALGO_VERSION,
  analyses,
  checkpoints,
  DB_FILE,
  jobs,
  openDatabase,
  schedules,
  type Db,
} from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { startFakeGitLab, type FakeGitLab } from '../../web/test/support/fake-gitlab.ts';
import { installAskpass } from '../src/clone.js';
import { type ScheduleTarget } from '../src/config.js';
import { JobQueue } from '../src/queue.js';
import { startSchedule } from '../src/schedule.js';
import { Store } from '../src/store.js';
import { createBareRepo, createTestCert } from './support/git-http.ts';

const intervalMs = 900000;
const marker = 'glpat-project-bot-tok';
const certs = getCACertificates();
describe('scheduled refresh', () => {
  let dir: string, file: string, db: Db, store: Store, queue: JobQueue;
  let stop: (() => void) | undefined;
  const logs: string[] = [];
  let fake: FakeGitLab | undefined;
  const rows = () => db.select().from(schedules).all();
  const target = (projectId = 101, instance = 'https://gitlab.example.test'): ScheduleTarget => ({
    instance,
    projectId,
    selector: '',
    intervalMs,
    secret: { env: 'WDW_SCHEDULE_TOKEN_TEST' },
  });
  const makeQueue = (caFile?: string, components = false) =>
    new JobQueue({
      store,
      workDir: join(dir, 'clones'),
      volumeDir: dir,
      askpassPath: join(dir, 'git-askpass.sh'),
      concurrency: 1,
      jobTimeoutMs: 30000,
      maxRepoBytes: 1 << 30,
      minFreeBytes: 0,
      blameJobs: 1,
      caFile,
      components: components ? [{ name: 'Backend', pattern: '*.ts' }] : undefined,
      log: (line) => logs.push(line),
    });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wdw-schedule-'));
    file = join(dir, DB_FILE);
    db = openDatabase(file);
    migrateDatabase(db);
    store = new Store(db);
    queue = makeQueue();
    logs.length = 0;
    vi.stubEnv('WDW_SCHEDULE_TOKEN_TEST', marker);
  });
  afterEach(async () => {
    stop?.();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await queue.whenIdle();
    await fake?.close();
    fake = undefined;
    setDefaultCACertificates(certs);
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('creates no timer or traffic while disabled and removes old status', () => {
    vi.useFakeTimers();
    const get = vi.spyOn(globalThis, 'fetch');
    startSchedule([target()], store, queue)?.();
    expect(startSchedule([], store, queue)).toBeUndefined();
    expect(rows()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(get).not.toHaveBeenCalled();
  });

  it('protects the current replacement across queue cleanup and interval changes', async () => {
    vi.useFakeTimers();
    const config = target();
    const sha = 'a'.repeat(40);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ id: 101, path_with_namespace: 'group/app', default_branch: 'main' }),
      )
      .mockResolvedValueOnce(Response.json({ name: 'main', commit: { id: sha } }));
    const key = {
      instance: config.instance,
      projectId: config.projectId,
      branch: 'main',
      sha,
      algoVersion: ALGO_VERSION,
      rulesHash: queue.rulesHash,
    };
    const meta = { gitVersion: 'test', firstParentCommits: 1 };
    vi.spyOn(queue, 'enqueueScheduled').mockImplementation(() => {
      // A force refresh replaces the original after publication but before queue release.
      for (const id of ['scheduled', 'forced']) {
        store.createJob({
          ...key,
          id,
          expectedSha: sha,
          scheduled: id === 'scheduled',
          force: id === 'forced',
        });
        store.publish(id, store.beginAnalysis(key, meta, 1), 10);
      }
      return Promise.resolve('scheduled');
    });
    stop = startSchedule([config], store, queue);
    await vi.advanceTimersByTimeAsync(1);
    const analysisId = store.readyAnalysis(key)?.id;
    expect(analysisId).toBeDefined();
    expect(db.select().from(jobs).get()?.analysisId).toBeNull();
    expect(rows()[0]).toMatchObject({ state: 'updated', analysisId, failures: 0 });
    stop?.();
    stop = startSchedule([{ ...config, intervalMs: intervalMs * 2 }], store, queue);
    expect(store.purgeExpired(3600000).analyses).toBe(0);
    expect(rows()[0]).toMatchObject({ analysisId, nextAt: Date.now(), intervalMs: intervalMs * 2 });
  });

  it('backs off after repeated worker interruptions even across restarts', async () => {
    vi.useFakeTimers();
    const get = vi.spyOn(globalThis, 'fetch');
    startSchedule([target()], store, queue)?.();
    for (let i = 1; i <= 2; i++) {
      db.update(schedules).set({ state: 'running' }).run();
      startSchedule([target()], store, queue)?.();
      expect(rows()[0]).toMatchObject({
        error: 'interrupted',
        failures: i,
        nextAt: Date.now() + (i === 1 ? 0 : 4 * intervalMs),
      });
    }
    stop = startSchedule([target()], store, queue);
    await vi.advanceTimersByTimeAsync(3 * intervalMs);
    expect(get).not.toHaveBeenCalled();
  });

  it('isolates refusals, redirects, outages and slow requests with finite backoff', async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    });
    const get = vi.spyOn(globalThis, 'fetch').mockImplementation((url, opts) => {
      expect(opts?.redirect).toBe('manual');
      const id = Number((typeof url === 'string' ? url : '').split('/').pop());
      if (id === 1)
        return new Promise((_resolve, reject) =>
          opts?.signal?.addEventListener('abort', () => reject(new Error(marker))),
        );
      if (id === 2) return Promise.reject(new Error(marker));
      if (id === 3)
        return Promise.resolve(Response.json({ id, path_with_namespace: 'group/' + marker }));
      return Promise.resolve(
        new Response(marker, {
          status: id,
          headers: { location: 'https://elsewhere.test/' + marker },
        }),
      );
    });
    const targets = [1, 2, 3, 301, 401, 403, 404, 429, 500].map((id) => target(id));
    stop = startSchedule(
      [...targets, { ...target(4), secret: { env: 'WDW_SCHEDULE_TOKEN_MISSING' } }],
      store,
      queue,
    );
    await vi.advanceTimersByTimeAsync(80000);
    expect(rows().map((r) => r.error)).toEqual([
      'api_timeout',
      'unreachable',
      'bad_project',
      'redirect',
      'token_rejected',
      'access_denied',
      'not_found',
      'rate_limited',
      'gitlab_error',
      'token_unavailable',
    ]);
    expect(get).toHaveBeenCalledTimes(9);
    expect(rows().every((r) => r.nextAt - (r.lastAt ?? 0) === intervalMs * 2)).toBe(true);
    expect(db.$client.serialize().includes(marker)).toBe(false);
    expect(JSON.stringify(stderr.mock.calls).includes(marker)).toBe(false);
    stop?.();
    db.update(schedules).set({ failures: 50, nextAt: 0 }).run();
    stop = startSchedule([target(401)], store, queue);
    await vi.advanceTimersByTimeAsync(1);
    const row = rows()[0]!;
    expect(row.nextAt - (row.lastAt ?? 0)).toBe(86400000);
    vi.setSystemTime(Date.now() - 86400000);
    await vi.advanceTimersByTimeAsync(60000);
    expect(rows()[0]!.nextAt - Date.now()).toBeLessThanOrEqual(86400000);
    expect(get).toHaveBeenCalledTimes(10);
  });

  it('checks HTTPS access every time, rotates, resumes incrementally and rechecks changed rules', async () => {
    const tls = createTestCert(dir);
    setDefaultCACertificates([...certs, tls.cert]);
    const bare = createBareRepo(dir, 'platform/api.git', 'main', [
      {
        author: 'A',
        email: 'a@example.org',
        date: '2024-01-01T10:00:00Z',
        files: { 'a.ts': 'one\n' },
      },
      {
        author: 'B',
        email: 'b@example.org',
        date: '2024-01-02T10:00:00Z',
        files: { 'a.ts': 'one\ntwo\n' },
      },
    ]);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: bare, encoding: 'utf8' }).trim();
    const tip = git('rev-parse', 'main');
    git('update-ref', 'refs/heads/main', 'main~');
    await installAskpass(dir);
    fake = await startFakeGitLab(0, '127.0.0.1', { tls, reposDir: dir });
    const path = join(dir, 'secret');
    writeFileSync(path, marker + '\n');
    const config = { ...target(101, fake.url), secret: { file: path } };
    queue = makeQueue(tls.caFile);
    await queue.start();
    const args: string[] = [];
    const observe = (message: unknown) => {
      const { process: child } = message as { process: ChildProcess };
      child.once('spawn', () => args.push(...child.spawnargs));
    };
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const wait = async (state: string) => {
      await vi.waitFor(() => expect(rows()[0]?.state).toBe(state), { timeout: 10000 });
    };
    subscribe('child_process', observe);
    try {
      stop = startSchedule([config], store, queue);
      await wait('updated');
      const first = rows()[0]!;
      expect(first.branch).toBe('main');
      expect(store.purgeExpired(1, first.nextAt - 1).analyses).toBe(0);
      await vi.advanceTimersByTimeAsync(first.nextAt - Date.now() - 1);
      expect(rows()[0]?.lastAt).toBe(first.lastAt);
      await vi.advanceTimersByTimeAsync(1);
      await wait('unchanged');
      expect(store.count('analyses')).toBe(1);
      expect(
        fake.requests.filter((r) => r.path.includes('/repository/branches/main')),
      ).toHaveLength(2);
      writeFileSync(path, 'glpat-revoked-token-1');
      await vi.advanceTimersByTimeAsync(intervalMs);
      await wait('failed');
      expect(rows()[0]?.error).toBe('token_rejected');
      writeFileSync(path, marker);
      git('update-ref', 'refs/heads/main', tip);
      await vi.advanceTimersByTimeAsync(intervalMs * 2);
      await wait('updated');
      expect(logs.some((l) => l.includes('reused 1 commits'))).toBe(true);
      stop?.();
      vi.setSystemTime(Date.now() + 20 * intervalMs);
      queue = makeQueue(tls.caFile, true);
      stop = startSchedule([config], store, queue);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(store.count('analyses')).toBe(3), { timeout: 10000 });
      await wait('updated');
      await vi.advanceTimersByTimeAsync(60000);
      expect(
        db
          .select()
          .from(analyses)
          .all()
          .filter((a) => a.sha === tip),
      ).toHaveLength(2);
      expect(fake.requests.filter((r) => r.path.endsWith('/projects/101'))).toHaveLength(5);
      expect(args).toContain('clone');
      expect(args).toContain('--checkpoint-scope');
      const snapshots = db.select().from(checkpoints).all();
      expect(snapshots).toHaveLength(1);
      expect(db.$client.serialize().includes(marker)).toBe(false);
      expect(JSON.stringify({ args, snapshots, logs }).includes(marker)).toBe(false);
      stop?.();
      startSchedule([], store, queue);
      expect(store.purgeExpired(1, Date.now() + 1).analyses).toBe(3);
    } finally {
      unsubscribe('child_process', observe);
    }
  }, 30000);

  it('recovers once after killing the worker at a durable partial checkpoint', async () => {
    const tls = createTestCert(dir);
    const bare = createBareRepo(dir, 'platform/api.git', 'main', []);
    const input = Array.from(
      { length: 301 },
      (_, i) =>
        'commit refs/heads/main\ncommitter A <a@example.org> ' +
        String(1700000000 + i) +
        ' +0000\ndata 3\nmsg\nM 100644 inline a.ts\ndata 2\na\n\n',
    ).join('');
    execFileSync('git', ['fast-import', '--quiet'], { cwd: bare, input });
    fake = await startFakeGitLab(0, '127.0.0.1', { tls, reposDir: dir });
    const run = (kill: boolean) =>
      spawn(process.execPath, ['test/support/scheduled.mjs', ...(kill ? ['kill'] : [])], {
        env: {
          PATH: process.env.PATH,
          TMPDIR: dir,
          NODE_EXTRA_CA_CERTS: tls.caFile,
          WDW_SCHEDULE_TOKEN_TEST: marker,
          WDW_DATA_DIR: dir,
          GITLAB_DEFAULT_URL: fake?.url,
        },
        timeout: 15000,
      });
    const first = run(true);
    expect(await once(first, 'exit')).toEqual([null, 'SIGKILL']);
    expect(rows()[0]?.state).toBe('running');
    expect(db.select().from(checkpoints).get()?.stage).toBe('partial');
    const second = run(false);
    let output = '';
    second.stdout.on('data', (b: Buffer) => (output += b.toString()));
    second.stderr.on('data', (b: Buffer) => (output += b.toString()));
    expect(await once(second, 'exit')).toEqual([0, null]);
    expect(output.includes(marker)).toBe(false);
    expect(output).toContain('reused 250 commits');
    expect(rows()[0]?.state).toBe('updated');
    expect(
      db
        .select()
        .from(jobs)
        .all()
        .map((j) => j.state),
    ).toEqual(['interrupted', 'done']);
    expect(store.count('analyses')).toBe(1);
    expect(db.$client.serialize().includes(marker)).toBe(false);
  }, 35000);
});
