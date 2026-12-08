import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB_FILE, openDatabase } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { createApp } from './app.js';
import { installAskpass } from './clone.js';
import { loadWorkerConfig, WorkerConfigError } from './config.js';
import { JobQueue } from './queue.js';
import { Store } from './store.js';

const SWEEP_INTERVAL_MS = 60_000;
/** The 7-day purge runs at start and then this often. */
const PURGE_INTERVAL_MS = 3_600_000;

async function main(): Promise<void> {
  const config = loadWorkerConfig(process.env);
  // The worker owns the schema: migrations run before the health check can pass.
  const db = openDatabase(join(config.dataDir, DB_FILE));
  migrateDatabase(db);
  const store = new Store(db);
  try {
    if (store.enableIncrementalVacuum())
      process.stdout.write('worker: incremental vacuum enabled\n');
  } catch (err) {
    // The web app may hold a read transaction: the next start tries again.
    process.stderr.write(`worker: vacuum skipped: ${(err as Error).message}\n`);
  }
  const workDir = join(config.dataDir, 'clones');
  // Outside the shared volume: the web container (same UID) must not be able to replace it.
  const askpassPath = await installAskpass(await mkdtemp(join(tmpdir(), 'wdw-askpass-')));
  const queue = new JobQueue({
    store,
    workDir,
    volumeDir: config.dataDir,
    askpassPath,
    concurrency: config.concurrency,
    jobTimeoutMs: config.jobTimeoutMs,
    maxRepoBytes: config.maxRepoBytes,
    minFreeBytes: config.minFreeBytes,
    blameJobs: config.blameJobs,
    caFile: config.gitCaFile,
  });
  const recovered = await queue.start();
  if (recovered.interrupted > 0 || recovered.discarded > 0) {
    process.stdout.write(
      `worker: ${String(recovered.interrupted)} interrupted jobs, ${String(recovered.discarded)} unpublished analyses removed\n`,
    );
  }
  const purge = (): void => {
    try {
      const done = store.purgeExpired();
      if (done.analyses + done.orphans + done.jobs > 0) {
        process.stdout.write(
          `worker: purge removed ${String(done.analyses)} analyses, ${String(done.orphans)} orphan rows, ${String(done.jobs)} jobs; ${String(done.freedPages)} pages freed\n`,
        );
      }
    } catch (err) {
      process.stderr.write(`worker: purge failed: ${(err as Error).message}\n`);
    }
  };
  purge();
  let lastPurge = Date.now();
  const sweep = setInterval(() => {
    try {
      store.sweep();
      store.sweepJobs();
    } catch (err) {
      process.stderr.write(`worker: sweep failed: ${(err as Error).message}\n`);
    }
    if (Date.now() - lastPurge >= PURGE_INTERVAL_MS) {
      lastPurge = Date.now();
      purge();
    }
  }, SWEEP_INTERVAL_MS);
  sweep.unref();
  const app = createApp({
    health: { dataDir: config.dataDir, allowUnpinnedGit: config.allowUnpinnedGit },
    secret: config.internalSecret,
    allowedInstances: config.allowedInstances,
    queue,
    store,
  });
  app.listen(config.port, '0.0.0.0', () => {
    process.stdout.write(`worker listening on :${String(config.port)}\n`);
  });
  const stop = (): void => {
    queue.close();
    app.close(() => {
      db.$client.close();
      process.exit(0);
    });
    // Running jobs are not waited for: they become `interrupted` at the next start.
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `worker: ${err instanceof WorkerConfigError ? err.message : `failed to start: ${(err as Error).message}`}\n`,
  );
  process.exit(1);
});
