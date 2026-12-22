import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DB_FILE, openDatabase, schedules } from '@whodidwhat/core/db';
import { installAskpass } from '../../dist/clone.js';
import { JobQueue } from '../../dist/queue.js';
import { startSchedule } from '../../dist/schedule.js';
import { Store } from '../../dist/store.js';

const dir = process.env.WDW_DATA_DIR;
const store = new Store(openDatabase(join(dir, DB_FILE)));
if (process.argv.includes('kill')) {
  const save = store.savePartial.bind(store);
  store.savePartial = (...args) => {
    if (save(...args)) process.kill(process.pid, 'SIGKILL');
    return false;
  };
}
const queue = new JobQueue({
  store,
  workDir: join(dir, 'clones'),
  volumeDir: dir,
  askpassPath: await installAskpass(dir),
  concurrency: 1,
  jobTimeoutMs: 10000,
  maxRepoBytes: 1 << 30,
  minFreeBytes: 0,
  blameJobs: 1,
  caFile: process.env.NODE_EXTRA_CA_CERTS,
});
await queue.start();
const stop = startSchedule(
  [
    {
      instance: process.env.GITLAB_DEFAULT_URL,
      projectId: 101,
      selector: '',
      intervalMs: 900000,
      secret: { env: 'WDW_SCHEDULE_TOKEN_TEST' },
    },
  ],
  store,
  queue,
);
do {
  await wait(50);
} while (['running', 'pending'].includes(store.db.select().from(schedules).get().state));
stop();
store.db.$client.close();
