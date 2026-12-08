import { describe, expect, it } from 'vitest';
import { gitCommandSpecFingerprint } from '../src/git/commands.js';
import { Classifier, DEFAULT_RULES, rulesHash } from '../src/rules.js';
import { ALGO_FINGERPRINTS, ALGO_VERSION } from '../src/version.js';

describe('classification rules', () => {
  const c = new Classifier();

  it.each([
    ['src/index.ts', 'TypeScript', false],
    ['types/x.d.ts', 'TypeScript', false],
    ['app/page.tsx', 'TSX', false],
    ['Dockerfile', 'Dockerfile', false],
    ['docs/README.md', 'Markdown', false],
    ['a/vendor/lib.go', 'Go', true],
    ['node_modules/x/index.js', 'JavaScript', true],
    ['web/app.min.js', 'JavaScript', true],
    ['package-lock.json', 'JSON', true],
    ['sub/pnpm-lock.yaml', 'YAML', true],
    ['go.sum', 'Go Checksums', true],
    ['api/x.pb.go', 'Go', true],
    ['.gitignore', 'Ignore List', false],
    ['noext', 'Other', false],
    ['x.constructor', 'Other', false],
    ['vendor', 'Other', false],
  ])('%s → %s (excluded: %s)', (path, language, excluded) => {
    expect(c.classify(path)).toEqual({ language, excluded });
  });

  it('hashes the rules canonically', () => {
    const reordered = Object.fromEntries(
      Object.entries(DEFAULT_RULES).reverse(),
    ) as typeof DEFAULT_RULES;
    expect(rulesHash(reordered)).toBe(rulesHash());
    expect(rulesHash({ ...DEFAULT_RULES, defaultLanguage: 'Unknown' })).not.toBe(rulesHash());
    expect(rulesHash()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('algorithm version', () => {
  it('matches the fingerprint of the git commands (bump ALGO_VERSION when they change)', () => {
    expect(gitCommandSpecFingerprint()).toBe(ALGO_FINGERPRINTS[ALGO_VERSION]);
  });
});
