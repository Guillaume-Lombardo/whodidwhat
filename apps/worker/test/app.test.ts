import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB_FILE, openDatabase, type Db } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { JobQueue } from '../src/queue.js';
import { Store } from '../src/store.js';

describe('worker health', () => {
  let dir: string;
  let db: Db;
  let base: string;
  let server: ReturnType<typeof createApp>;
  const make = (dataDir: string) => {
    const store = new Store(db);
    const queue = new JobQueue({
      store,
      workDir: join(dir, 'clones'),
      volumeDir: dir,
      askpassPath: '/nonexistent',
      concurrency: 1,
      jobTimeoutMs: 1000,
      maxRepoBytes: 1,
      minFreeBytes: 0,
      blameJobs: 1,
    });
    return createApp({
      health: { dataDir, allowUnpinnedGit: true },
      secret: 'x'.repeat(32),
      allowedInstances: [],
      queue,
      store,
    });
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wdw-worker-'));
    db = openDatabase(join(dir, DB_FILE));
    migrateDatabase(db);
    server = make(dir);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('reports ok when git runs and the data dir is writable', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; checks: { dataDir: boolean } };
    expect(body.status).toBe('ok');
    expect(body.checks.dataDir).toBe(true);
  });

  it('fails when the data dir is not writable', async () => {
    const broken = make(join(dir, 'missing'));
    await new Promise<void>((r) => broken.listen(0, '127.0.0.1', r));
    const port = (broken.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${String(port)}/health`);
    await new Promise((r) => broken.close(r));
    expect(res.status).toBe(503);
  });

  it('answers 404 elsewhere', async () => {
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
});
