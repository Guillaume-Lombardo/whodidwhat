import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALGO_VERSION, CHECKPOINT_LIMIT, checkpointScope, rulesHash } from '@whodidwhat/core';
import { DB_FILE, openDatabase, type Db } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobQueue } from '../src/queue.js';
import { CLI_PATH, runAnalysis } from '../src/runner.js';
import { Store } from '../src/store.js';

const instance = 'https://gitlab.example.test';
const scope = checkpointScope(instance, 1, 'main');
const base = {
  instance,
  projectId: 1,
  branch: 'main',
  algoVersion: ALGO_VERSION,
  rulesHash: rulesHash(),
};
describe('durable checkpoints', () => {
  let dir: string;
  let db: Db;
  let store: Store;
  let sha: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wdw-resume-'));
    db = openDatabase(join(dir, DB_FILE));
    migrateDatabase(db);
    store = new Store(db);
    const gitDir = join(dir, 'repo.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', gitDir]);
    const input = Array.from(
      { length: 801 },
      (_, i) =>
        `commit refs/heads/main\ncommitter Person <a@test> ${String(1700000000 + i)} +0000\ndata 3\nmsg\nM 100644 inline private-name.ts\ndata 6\n${String(i).padStart(5, '0')}\n\n`,
    ).join('');
    execFileSync('git', ['fast-import', '--quiet'], { cwd: gitDir, input });
    sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitDir, encoding: 'utf8' }).trim();
  });
  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function job(jobId: string, force = false) {
    store.createJob({ ...base, expectedSha: sha, id: jobId, force });
    store.startJob(jobId);
    return {
      jobId,
      key: { ...base, sha },
      force,
      gitDir: join(dir, 'repo.git'),
      tmpDir: dir,
      blameJobs: 1,
      excludePaths: [],
    };
  }
  function rows(id: number) {
    return ['identities', 'commits', 'ownership_delta', 'churn_day'].map((table) =>
      (
        db.$client
          .prepare(`select * from ${table} where analysis_id=? order by rowid`)
          .all(id) as Record<string, unknown>[]
      ).map(({ analysis_id: _id, ...rest }) => rest),
    );
  }
  const count = () => db.$client.prepare('select count(*) n from checkpoints').get();
  for (const at of [1, 2])
    for (const target of ['engine', 'worker'])
      it(`resumes after SIGKILL of ${target} at write ${String(at)}`, async () => {
        const args = job('first');
        const controller = new AbortController();
        if (target === 'engine') {
          const original = store.savePartial.bind(store);
          let writes = 0;
          const save = vi.spyOn(store, 'savePartial').mockImplementation((...params) => {
            const ok = original(...params);
            if (ok && ++writes === at) controller.abort(); // Runner kills the detached engine group with SIGKILL.
            return ok;
          });
          await expect(
            runAnalysis({ ...args, store, signal: controller.signal }),
          ).rejects.toMatchObject({ code: 'timeout' });
          save.mockRestore();
        } else {
          const result = spawnSync(
            process.execPath,
            [
              join(import.meta.dirname, 'support/interrupted.mjs'),
              db.$client.name,
              JSON.stringify(args),
              String(at),
            ],
            { encoding: 'utf8', timeout: 15000 },
          );
          expect(result.signal, result.stderr).toBe('SIGKILL');
        }
        expect(store.readyAnalysis(args.key)).toBeUndefined();
        store.recover();
        expect(store.count('analyses')).toBe(0);
        expect(count()).toEqual({ n: 1 });
        const log = vi.fn();
        const opts = { store, log, signal: new AbortController().signal };
        const resumed = await runAnalysis({ ...job('second'), ...opts });
        expect(log).toHaveBeenCalledWith(`job second: reused ${String(at * 250)} commits`);
        const actual = rows(resumed);
        const payload = store.loadCheckpoints(scope)[0];
        expect(payload).toBeTruthy();
        expect(payload).not.toMatch(/private-name|Person|a@test|msg/);
        const load = vi.spyOn(store, 'loadCheckpoints');
        const forced = await runAnalysis({ ...job('third', true), ...opts });
        expect(load).not.toHaveBeenCalled();
        expect(rows(forced)).toEqual(actual);
        expect(count()).toEqual({ n: 1 });
        expect(store.loadCheckpoints(scope)[0]).not.toBe(payload);
        store.discardAnalysis(forced);
        expect(count()).toEqual({ n: 0 });
      }, 30000);

  it('lets the next requester resume twice after abrupt engine exits', async () => {
    const gitDir = join(dir, 'repo.git');
    const log = vi.fn();
    const queue = new JobQueue({
      store,
      workDir: join(dir, 'clones'),
      volumeDir: dir,
      askpassPath: 'unused',
      concurrency: 1,
      jobTimeoutMs: 30000,
      maxRepoBytes: 1 << 30,
      minFreeBytes: 0,
      blameJobs: 1,
      clone: (_request, opts) => {
        mkdirSync(opts.jobDir);
        return Promise.resolve({ sha, gitDir });
      },
      log,
    });
    const request = {
      ...base,
      projectPath: 'group/project',
      expectedSha: sha,
      userId: 1,
      username: 'alice',
      token: 'fake-value',
    };
    await queue.start();
    let engine: ChildProcess | undefined;
    const observe = (message: unknown) => {
      const { process: child } = message as { process: ChildProcess };
      child.once('spawn', () => {
        if (child.spawnargs.includes(CLI_PATH)) engine = child;
      });
    };
    subscribe('child_process', observe);
    try {
      const save = store.savePartial.bind(store);
      let kills = 0;
      vi.spyOn(store, 'savePartial').mockImplementation((...params) => {
        const ok = save(...params);
        if (ok && kills < 2 && engine?.kill('SIGKILL')) kills++;
        return ok;
      });
      for (const cut of [0, 250, 500]) {
        const next = queue.enqueue({ ...request });
        expect(next.state).toBe('queued');
        await queue.whenIdle();
        if (cut)
          expect(log).toHaveBeenCalledWith(`job ${next.jobId}: reused ${String(cut)} commits`);
        expect(!!store.readyAnalysis({ ...base, sha })).toBe(cut === 500);
      }
      expect(kills).toBe(2);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('incremental attempt failed'));
    } finally {
      unsubscribe('child_process', observe);
      queue.close();
    }
  }, 30000);

  it('bounds total payload across scopes, evicting the oldest writes first', () => {
    const bounded = new Store(db, 0, 9);
    const first = job('one');
    const second = job('two');
    const third = job('three');
    bounded.savePartial('one', first.jobId, 'aaaa');
    bounded.savePartial('two', second.jobId, 'bbbb');
    bounded.savePartial('one', first.jobId, 'ccccc');
    const id = bounded.beginAnalysis(third.key, { gitVersion: 'test', firstParentCommits: 1 });
    bounded.publish(third.jobId, id, 1, Date.now(), 'ddd');
    expect(bounded.loadCheckpoints('two')).toEqual([]);
    expect(bounded.loadCheckpoints('one')).toEqual(['ccccc']);
    bounded.savePartial('two', second.jobId, 'eeee');
    expect(bounded.loadCheckpoints('one')).toEqual([]);
    expect(bounded.loadCheckpoints(scope)).toEqual(['ddd']);
    expect(bounded.loadCheckpoints('two')).toEqual(['eeee']);
  });

  it('uses the longest compatible prefix even after an interrupted force refresh', async () => {
    const log = vi.fn();
    const opts = { store, log, signal: new AbortController().signal };
    const expected = rows(await runAnalysis({ ...job('full'), ...opts }));
    const refresh = job('forced', true);
    const controller = new AbortController();
    const save = store.savePartial.bind(store);
    const spy = vi.spyOn(store, 'savePartial').mockImplementation((...args) => {
      const ok = save(...args);
      controller.abort();
      return ok;
    });
    await expect(
      runAnalysis({ ...refresh, store, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'timeout' });
    spy.mockRestore();
    store.recover();
    expect(count()).toEqual({ n: 2 });
    expect(rows(await runAnalysis({ ...job('next'), ...opts }))).toEqual(expected);
    expect(log).toHaveBeenCalledWith('job next: reused 801 commits');
    const broken = job('broken');
    store.savePartial(scope, broken.jobId, 'corrupt');
    store.recover();
    expect(rows(await runAnalysis({ ...job('again'), ...opts }))).toEqual(expected);
    expect(log).toHaveBeenCalledWith('job again: checkpoint rejected: checksum');
    expect(log).toHaveBeenCalledWith('job again: reused 801 commits');
  }, 30000);

  it('replaces corrupt snapshots, expires jobs and analyses, and sheds snapshots under disk pressure', async () => {
    const log = vi.fn();
    const opts = { store, log, signal: new AbortController().signal };
    const expected = rows(await runAnalysis({ ...job('fresh'), ...opts }));
    db.$client.exec('update checkpoints set payload=substr(payload,1,100)');
    expect(rows(await runAnalysis({ ...job('recover'), ...opts }))).toEqual(expected);
    expect(log).toHaveBeenCalledWith('job recover: full replay: checksum');
    const { jobId } = job('building');
    expect(store.savePartial(scope, jobId, 'a'.repeat(CHECKPOINT_LIMIT + 1))).toBe(false);
    expect(store.savePartial(scope, jobId, 'partial')).toBe(true);
    expect(count()).toEqual({ n: 2 });
    const low = new Store(db, Number.MAX_SAFE_INTEGER);
    expect(low.savePartial(scope, jobId, 'short')).toBe(false);
    expect(count()).toEqual({ n: 0 });
    expect(rows(await runAnalysis({ ...job('pressure'), ...opts, store: low }))).toEqual(expected);
    expect(count()).toEqual({ n: 0 });
    await runAnalysis({ ...job('final'), ...opts });
    store.savePartial(scope, jobId, 'partial');
    store.recover();
    store.purgeExpired(null);
    expect(count()).toEqual({ n: 2 });
    store.purgeExpired(1, Date.now() + 1000);
    expect(count()).toEqual({ n: 0 });
  }, 30000);
});
