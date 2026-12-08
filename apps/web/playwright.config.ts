import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests: the production build served under BASE_PATH=/whodidwhat, against the fake
 * GitLab of test/support (itself under a sub-path, over http with the development flag).
 * Build first: `pnpm test:e2e` does both.
 */
const FAKE_PORT = Number(process.env.WDW_E2E_GITLAB_PORT ?? 4010);
const APP_PORT = Number(process.env.WDW_E2E_APP_PORT ?? 3100);
export const BASE_PATH = '/whodidwhat';
export const FAKE_GITLAB = `http://127.0.0.1:${String(FAKE_PORT)}/gitlab`;
export const MOVED_GITLAB = `http://127.0.0.1:${String(FAKE_PORT)}/moved`;

const dataDir = join(tmpdir(), 'wdw-e2e-data');
mkdirSync(dataDir, { recursive: true });

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${String(APP_PORT)}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: `node test/support/fake-gitlab.ts ${String(FAKE_PORT)}`,
      port: FAKE_PORT,
      reuseExistingServer: false,
    },
    {
      command: `next start --hostname 127.0.0.1 --port ${String(APP_PORT)}`,
      url: `http://127.0.0.1:${String(APP_PORT)}${BASE_PATH}/api/health`,
      reuseExistingServer: false,
      env: {
        BASE_PATH,
        SESSION_SECRET: 'e2e-session-secret-not-used-anywhere-else-0123456789',
        GITLAB_DEFAULT_URL: FAKE_GITLAB,
        GITLAB_ALLOWED_HOSTS: `${FAKE_GITLAB} ${MOVED_GITLAB}`,
        WDW_ALLOW_HTTP_GITLAB: 'true', // the fake GitLab speaks http
        WDW_INSECURE_COOKIE: 'true', // the app is served over http
        WDW_TRUSTED_PROXY_HOPS: '1', // tests act as distinct clients (helpers.ts)
        WDW_DATA_DIR: dataDir,
      },
    },
  ],
});
