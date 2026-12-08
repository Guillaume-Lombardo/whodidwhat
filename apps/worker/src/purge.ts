import type { RetentionConfig } from '@whodidwhat/core/shared';
import type { Store } from './store.js';

/** Run a pass immediately, then keep the age-based schedule independent of the head sweep. */
export function startPurge(store: Store, config: RetentionConfig): NodeJS.Timeout {
  const purge = (): void => {
    try {
      const done = store.purgeExpired(config.analysisRetentionMs);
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
  return setInterval(purge, config.purgeIntervalMs).unref();
}
