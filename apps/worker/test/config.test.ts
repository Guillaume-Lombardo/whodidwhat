import {
  DEFAULT_RULES,
  rulesHash,
  DEFAULT_EXCLUDE_PATHS,
  parseExcludePaths,
} from '@whodidwhat/core';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, WorkerConfigError } from '../src/config.js';
import { childExcludePaths } from '../src/runner.js';

const SECRET = 'w'.repeat(32);
const BASE = { WORKER_INTERNAL_SECRET: SECRET, GITLAB_DEFAULT_URL: 'https://gitlab.example.com' };

describe('loadWorkerConfig', () => {
  it('keeps the previous worker fingerprint unless labels are configured', () => {
    for (const WDW_COMPONENTS of [undefined, '']) {
      const { excludePaths, components } = loadWorkerConfig({ ...BASE, WDW_COMPONENTS });
      expect(components).toBeUndefined();
      expect(rulesHash({ ...DEFAULT_RULES, excludePaths, components })).toBe(
        '5bb6f356d9cd10a90cd1d34a8b448cb95303b82a659a72ea8255b0cfd32e12e6',
      );
    }
    const { components } = loadWorkerConfig({
      ...BASE,
      WDW_COMPONENTS: 'Web=src/**, Web=pages/**,Py=*.py',
    });
    expect(components?.map((c) => c.name)).toEqual(['Web', 'Web', 'Py']);
  });

  it.each([
    'missing',
    '=private-marker',
    'Other=*',
    'a/b=*',
    'a=',
    'a= !private-marker',
    'a=#comment',
    'a=*.ts,',
    'a=foo\nbar',
    'x'.repeat(65) + '=*',
    'a=' + 'x'.repeat(257),
    Array(101).fill('a=*').join(','),
  ])('rejects invalid component rules without echoing input', (WDW_COMPONENTS) => {
    const load = () => loadWorkerConfig({ ...BASE, WDW_COMPONENTS });
    expect(load).toThrow(WorkerConfigError);
    expect(load).toThrow(/^WDW_COMPONENTS (?!.*private-marker)/);
  });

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
      retention: { analysisRetentionMs: 7 * 86_400_000, purgeIntervalMs: 3_600_000 },
      excludePaths: [...DEFAULT_EXCLUDE_PATHS],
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

  it.each([
    ['1h', '10s', 3_600_000, 10_000],
    [' 12h ', '20m', 43_200_000, 1_200_000],
    ['30d', '2h', 2_592_000_000, 7_200_000],
    ['365d', '1d', 31_536_000_000, 86_400_000],
    ['never', '10s', null, 10_000],
  ])('supports retention %s with interval %s', (retention, interval, age, cadence) => {
    expect(
      loadWorkerConfig({ ...BASE, WDW_ANALYSIS_RETENTION: retention, WDW_PURGE_INTERVAL: interval })
        .retention,
    ).toEqual({ analysisRetentionMs: age, purgeIntervalMs: cadence });
  });

  it.each([
    ['WDW_ANALYSIS_RETENTION', '59m'],
    ['WDW_ANALYSIS_RETENTION', '366d'],
    ['WDW_ANALYSIS_RETENTION', '1.5h'],
    ['WDW_ANALYSIS_RETENTION', '1h 30m'],
    ['WDW_ANALYSIS_RETENTION', '1440'],
    ['WDW_ANALYSIS_RETENTION', 'forever'],
    ['WDW_PURGE_INTERVAL', '9s'],
    ['WDW_PURGE_INTERVAL', '25h'],
    ['WDW_PURGE_INTERVAL', '0m'],
    ['WDW_PURGE_INTERVAL', '-1m'],
    ['WDW_PURGE_INTERVAL', '9999999999999999999d'],
    ['WDW_PURGE_INTERVAL', 'never'],
  ])('rejects invalid %s=%s with a startup error', (name, value) => {
    const load = () => loadWorkerConfig({ ...BASE, [name]: value });
    expect(load).toThrow(WorkerConfigError);
    expect(load).toThrow(new RegExp(`^${name} must be a duration`));
  });

  it('normalizes the configured path exclusions, defaulting when empty and none disabling', () => {
    expect(loadWorkerConfig({ ...BASE, WDW_EXCLUDE_PATHS: '' }).excludePaths).toEqual([
      ...DEFAULT_EXCLUDE_PATHS,
    ]);
    expect(loadWorkerConfig({ ...BASE, WDW_EXCLUDE_PATHS: 'none' }).excludePaths).toEqual([]);
    expect(
      loadWorkerConfig({ ...BASE, WDW_EXCLUDE_PATHS: ' data/**, *.pem,*.csv, *.pem ' })
        .excludePaths,
    ).toEqual(['*.csv', '*.pem', 'data/**']);
    expect(
      loadWorkerConfig({
        ...BASE,
        WDW_EXCLUDE_PATHS: ' secret\\  ,entry[[:digit:]].txt,entry[]].txt',
      }).excludePaths,
    ).toEqual(['entry[[:digit:]].txt', 'entry[]].txt', 'secret\\ ']);
  });

  it.each(['', 'none', 'none,none', '*.pem,none', undefined])(
    'hands the analysis process the same exclusions (%s)',
    (value) => {
      const { excludePaths } = loadWorkerConfig({ ...BASE, WDW_EXCLUDE_PATHS: value });
      expect(parseExcludePaths(childExcludePaths(excludePaths))).toEqual(excludePaths);
    },
  );

  it.each([
    ['*.csv,,*.pem', /pattern 2 is empty/],
    [',*.pem', /pattern 1 is empty/],
    ['*.csv,', /pattern 2 is empty/],
    [' ', /pattern 1 is empty/],
    [`${'é'.repeat(129)}`, /pattern 1 exceeds 256 bytes/],
    [Array<string>(101).fill('*.csv').join(','), /at most 100 patterns/],
    ['*.csv,\t*.pem', /pattern 2 contains a control character/],
    ['*.csv\n*.pem', /pattern 1 contains a control character/],
    ['*.csv\x7f', /pattern 1 contains a control character/],
    ['!*.csv', /pattern 1 must be a positive glob/],
    ['#comment', /pattern 1 must be a positive glob/],
  ])('refuses an invalid exclusion list at startup (%#)', (value, reason) => {
    const load = () => loadWorkerConfig({ ...BASE, WDW_EXCLUDE_PATHS: value });
    expect(load).toThrow(WorkerConfigError);
    expect(load).toThrow(new RegExp(`^WDW_EXCLUDE_PATHS .*${reason.source}`));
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

describe('schedule configuration', () => {
  const entry = {
    url: BASE.GITLAB_DEFAULT_URL,
    tokenFile: '/run/secrets/gitlab',
    projects: [{ id: 7 }],
  };
  const valid = { intervalMinutes: 15, instances: [entry] };
  it('is off by default and accepts only references per allowed HTTPS instance', () => {
    expect(loadWorkerConfig(BASE).schedule).toEqual([]);
    expect(loadWorkerConfig({ ...BASE, WDW_SCHEDULE: JSON.stringify(valid) }).schedule).toEqual([
      {
        instance: entry.url,
        projectId: 7,
        selector: '',
        intervalMs: 900000,
        secret: { file: entry.tokenFile },
      },
    ]);
    for (const value of [
      '{private-marker',
      {},
      { ...valid, intervalMinutes: 14 },
      { ...valid, instances: [entry, entry] },
      ...[
        { url: 'evil.example.com' },
        { url: 'http://gitlab.example.com' },
        { token: 'private-marker' },
        { tokenFile: 'relative' },
        { tokenEnv: 'WORKER_INTERNAL_SECRET', tokenFile: undefined },
        { projects: [{ id: 0 }] },
        { projects: [{ id: 1, branch: '../ref' }] },
        { projects: [{ id: 1 }, { id: 1, branch: 'dev' }] },
      ].map((over) => ({ ...valid, instances: [{ ...entry, ...over }] })),
    ]) {
      const WDW_SCHEDULE = typeof value === 'string' ? value : JSON.stringify(value);
      expect(() => loadWorkerConfig({ ...BASE, WDW_SCHEDULE })).toThrow(
        /^WDW_SCHEDULE (?!.*private-marker)/,
      );
    }
  });
});
