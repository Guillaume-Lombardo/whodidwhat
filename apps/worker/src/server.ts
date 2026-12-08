import { createApp } from './app.js';

const port = Number(process.env.WORKER_PORT ?? 8080);
const app = createApp({
  dataDir: process.env.WDW_DATA_DIR ?? '/data',
  allowUnpinnedGit: process.env.WDW_ALLOW_UNPINNED_GIT === '1',
});
app.listen(port, '0.0.0.0', () => {
  process.stdout.write(`worker listening on :${String(port)}\n`);
});
const stop = (): void => {
  app.close(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
