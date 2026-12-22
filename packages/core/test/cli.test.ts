import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { merges } from './fixtures/fixtures.js';
import { pinnedGit } from './helpers.js';

const pkg = join(import.meta.dirname, '..');

describe.skipIf(!pinnedGit)('wdw-replay CLI', () => {
  const root = mkdtempSync(join(tmpdir(), 'wdw-cli-'));
  let cli: string;
  let gitDir: string;

  beforeAll(() => {
    const out = join(root, 'dist');
    symlinkSync(join(pkg, 'node_modules'), join(root, 'node_modules'), 'dir');
    execFileSync(
      join(pkg, '../../node_modules/.bin/tsc'),
      ['-p', join(pkg, 'tsconfig.build.json'), '--outDir', out],
      {
        stdio: 'inherit',
      },
    );
    cli = join(out, 'cli.js');
    gitDir = merges(root).bare();
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('prints NDJSON records and verifies against blame', () => {
    const res = spawnSync(
      'node',
      [cli, gitDir, '--branch', 'main', '--verify-all', '--jobs', '2'],
      {
        encoding: 'utf8',
      },
    );
    expect(res.stderr).toMatch(/^done: \d+ commits/m);
    expect(res.status).toBe(0);
    const records = res.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; mismatchCount?: number });
    expect(records[0]?.type).toBe('analysis');
    expect(records.at(-1)?.type).toBe('stats');
    const types = new Set(records.map((r) => r.type));
    for (const t of [
      'identity',
      'commit',
      'ownership_delta',
      'verify',
      'churn_day',
      'final_ownership',
    ]) {
      expect(types.has(t)).toBe(true);
    }
    expect(records.filter((r) => r.type === 'verify').every((r) => r.mismatchCount === 0)).toBe(
      true,
    );
  });

  it.each([
    ['--jobs', '--jobs must be a positive integer'],
    ['--verify-points', '--verify-points must be a positive integer'],
    ['--private-path/marker', 'Usage: wdw-replay'],
  ])('prints safe usage for %s', (flag, message) => {
    const res = spawnSync('node', [cli, gitDir, '--branch', 'main', flag, '0'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain(message);
    expect(res.stderr).not.toContain('private-path');
  });

  it('handles a numeric Git exit code without leaking paths or a stack trace', () => {
    writeFileSync(join(root, 'git'), '#!/bin/sh\necho private-marker/file >&2\nexit 1\n', {
      mode: 0o755,
    });
    const res = spawnSync(process.execPath, [cli, gitDir, '--branch', 'main'], {
      env: { PATH: root },
      encoding: 'utf8',
    });
    expect(res.stderr).toBe('error: Replay failed.\n');
    expect(res.status).toBe(2);
  });

  it('rejects bad usage with exit code 2', () => {
    expect(spawnSync('node', [cli, gitDir], { encoding: 'utf8' }).status).toBe(2);
    expect(spawnSync('node', [cli, gitDir, '--branch', 'nope'], { encoding: 'utf8' }).status).toBe(
      2,
    );
    expect(
      spawnSync('node', [cli, gitDir, '--branch', 'main', '--sha', 'zz'], { encoding: 'utf8' })
        .status,
    ).toBe(2);
    const badOut = spawnSync(
      'node',
      [cli, gitDir, '--branch', 'main', '--out', join(root, 'missing', 'out.ndjson')],
      { encoding: 'utf8' },
    );
    expect(badOut.status).toBe(2);
    expect(badOut.stderr).toMatch(/^error: .*ENOENT/m);
  });

  it('refuses a repository with local attributes', () => {
    const attributes = join(gitDir, 'info', 'attributes');
    writeFileSync(attributes, '# comment only\n');
    try {
      expect(spawnSync('node', [cli, gitDir, '--branch', 'main', '--no-churn']).status).toBe(0);
      writeFileSync(attributes, '* -diff\n');
      const res = spawnSync('node', [cli, basename(gitDir), '--branch', 'main'], {
        cwd: dirname(gitDir),
        encoding: 'utf8',
      });
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(/defines attributes/);
    } finally {
      rmSync(attributes, { force: true });
    }
  });
});
