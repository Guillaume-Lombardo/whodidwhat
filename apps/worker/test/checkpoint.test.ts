import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALGO_VERSION, CHECKPOINT_LIMIT, checkpointScope, rulesHash } from '@whodidwhat/core';
import { DB_FILE, openDatabase, type Db } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAnalysis } from '../src/runner.js';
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
        const payload = store.loadCheckpoint(scope);
        expect(payload).toBeTruthy();
        expect(payload).not.toMatch(/private-name|Person|a@test|msg/);
        const load = vi.spyOn(store, 'loadCheckpoint');
        const forced = await runAnalysis({ ...job('third', true), ...opts });
        expect(load).not.toHaveBeenCalled();
        expect(rows(forced)).toEqual(actual);
        expect(count()).toEqual({ n: 1 });
        expect(store.loadCheckpoint(scope)).not.toBe(payload);
        store.discardAnalysis(forced);
        expect(count()).toEqual({ n: 0 });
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
