import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { createTestCert } from '../worker/test/support/git-http.ts';
import { createE2eRepos } from './test/support/e2e-repos.ts';

/**
 * End-to-end tests: the production build served under BASE_PATH=/whodidwhat, the worker (built
 * dist), and the fake GitLab of test/support served over HTTPS (under a sub-path) with real git
 * repositories. Nothing in the app is switched into a test mode: the fake GitLab's throwaway
 * certificate is trusted through standard settings only (NODE_EXTRA_CA_CERTS for the web app,
 * WDW_GIT_CA_FILE for git in the worker, the setting a GitLab behind a private CA needs).
 * Build first: `pnpm test:e2e` does both.
 */
const FAKE_PORT = Number(process.env.WDW_E2E_GITLAB_PORT ?? 4010);
const APP_PORT = Number(process.env.WDW_E2E_APP_PORT ?? 3100);
const WORKER_PORT = Number(process.env.WDW_E2E_WORKER_PORT ?? 4020);
export const BASE_PATH = '/whodidwhat';
export const FAKE_GITLAB = `https://127.0.0.1:${String(FAKE_PORT)}/gitlab`;
export const MOVED_GITLAB = `https://127.0.0.1:${String(FAKE_PORT)}/moved`;
const WORKER_SECRET = 'e2e-worker-internal-secret-not-used-anywhere-else-0123';

// The configuration is loaded by the runner and by its workers: set up once (same env).
const root = join(tmpdir(), 'wdw-e2e');
const tlsDir = join(root, 'tls');
const reposDir = join(root, 'repos');
const dataDir = join(root, 'data');
process.env.WDW_E2E_DATA_DIR = dataDir;
if (process.env.WDW_E2E_SETUP !== root) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  createTestCert(tlsDir);
  createE2eRepos(reposDir);
  process.env.WDW_E2E_SETUP = root;
}
const caFile = join(tlsDir, 'cert.pem');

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
      command: `node test/support/fake-gitlab.ts ${String(FAKE_PORT)} ${tlsDir} ${reposDir}`,
      port: FAKE_PORT,
      reuseExistingServer: false,
    },
    {
      command: 'node ../worker/dist/server.js',
      url: `http://127.0.0.1:${String(WORKER_PORT)}/health`,
      reuseExistingServer: false,
      env: {
        WDW_ANALYSIS_RETENTION: 'never',
        WDW_PURGE_INTERVAL: '',
        WDW_DATA_DIR: dataDir,
        WORKER_PORT: String(WORKER_PORT),
        WORKER_INTERNAL_SECRET: WORKER_SECRET,
        GITLAB_DEFAULT_URL: FAKE_GITLAB,
        GITLAB_ALLOWED_HOSTS: `${FAKE_GITLAB} ${MOVED_GITLAB}`,
        NODE_EXTRA_CA_CERTS: caFile,
        WDW_SCHEDULE: JSON.stringify({
          intervalMinutes: 15,
          instances: [
            { url: FAKE_GITLAB, tokenEnv: 'WDW_SCHEDULE_TOKEN_TEST', projects: [{ id: 201 }] },
          ],
        }),
        WDW_SCHEDULE_TOKEN_TEST: 'glpat-project-bot-tok',
        WDW_GIT_CA_FILE: caFile,
        WDW_ALLOW_UNPINNED_GIT: '1', // the runner's git; the pinned one runs in the image
        WDW_MIN_FREE_MB: '0',
        WDW_COMPONENTS: 'Backend=src/**,Interface=web/**,<img src>=scripts/**,Docs=docs/**',
        WDW_EXCLUDE_PATHS: ' *.pem, *.csv, *.csv ',
      },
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
        NODE_EXTRA_CA_CERTS: caFile, // the fake GitLab's throwaway certificate
        WORKER_URL: `http://127.0.0.1:${String(WORKER_PORT)}`,
        WORKER_INTERNAL_SECRET: WORKER_SECRET,
        WDW_INSECURE_COOKIE: 'true', // the app is served over http
        WDW_TRUSTED_PROXY_HOPS: '1', // tests act as distinct clients (helpers.ts)
        WDW_ANALYSIS_RETENTION: 'never',
        WDW_PURGE_INTERVAL: '',
        WDW_DATA_DIR: dataDir,
      },
    },
  ],
});
