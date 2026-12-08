import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, WorkerConfigError } from '../src/config.js';

const SECRET = 'w'.repeat(32);
const BASE = { WORKER_INTERNAL_SECRET: SECRET, GITLAB_DEFAULT_URL: 'https://gitlab.example.com' };

describe('loadWorkerConfig', () => {
  it('reads the defaults', () => {
    expect(loadWorkerConfig(BASE)).toMatchObject({
      dataDir: '/data',
      port: 8080,
      allowedInstances: ['https://gitlab.example.com'],
      concurrency: 1,
      jobTimeoutMs: 30 * 60_000,
      maxRepoBytes: 2048 * 1024 * 1024,
      minFreeBytes: 1024 * 1024 * 1024,
      blameJobs: 4,
      gitCaFile: undefined,
      allowUnpinnedGit: false,
    });
  });

  it('refuses to start without the shared secret, or with a short one', () => {
    for (const secret of [undefined, '', 'short-secret']) {
      expect(() => loadWorkerConfig({ ...BASE, WORKER_INTERNAL_SECRET: secret })).toThrow(
        /WORKER_INTERNAL_SECRET must be set to a random string of at least 32 characters/,
      );
    }
  });

  it('requires GITLAB_DEFAULT_URL, in the allowlist when one is given', () => {
    expect(() => loadWorkerConfig({ WORKER_INTERNAL_SECRET: SECRET })).toThrow(
      /GITLAB_DEFAULT_URL must be set/,
    );
    expect(() => loadWorkerConfig({ ...BASE, GITLAB_ALLOWED_HOSTS: 'other.example.com' })).toThrow(
      /is not in GITLAB_ALLOWED_HOSTS/,
    );
    expect(() => loadWorkerConfig({ ...BASE, GITLAB_DEFAULT_URL: 'not a url' })).toThrow(
      WorkerConfigError,
    );
  });

  it('refuses numbers out of range, naming the variable', () => {
    for (const [name, value] of [
      ['WDW_WORKER_CONCURRENCY', '3'],
      ['WDW_WORKER_CONCURRENCY', '0'],
      ['WDW_JOB_TIMEOUT_MINUTES', '1.5'],
      ['WDW_MAX_REPO_MB', 'big'],
      ['WORKER_PORT', '70000'],
      ['WDW_BLAME_JOBS', '17'],
    ] as const) {
      expect(() => loadWorkerConfig({ ...BASE, [name]: value })).toThrow(
        new RegExp(`^${name} must be an integer from`),
      );
    }
  });
});
