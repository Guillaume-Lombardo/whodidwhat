import { describe, expect, it } from 'vitest';
import { gitCommandSpecFingerprint } from '../src/git/commands.js';
import {
  Classifier,
  DEFAULT_EXCLUDE_PATHS,
  DEFAULT_RULES,
  parseComponents,
  parseExcludePaths,
  rulesHash,
} from '../src/rules.js';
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

  it('keeps first-match precedence across matcher cache resets', () => {
    const classifier = new Classifier({
      ...DEFAULT_RULES,
      components: parseComponents('API=apps/api/**,Apps=apps/**'),
    });
    const first = classifier.classify('apps/api/first.ts');
    for (let i = 0; i < 2048; i++) classifier.classify(`other/${String(i)}.ts`);
    expect(classifier.classify('apps/api/next.ts').component).toBe('API');
    expect(classifier.classify('apps/web/index.ts').component).toBe('Apps');
    expect(classifier.classify('apps/api/first.ts')).toBe(first);
  });

  const configured = new Classifier({
    ...DEFAULT_RULES,
    excludePaths: [
      '*.csv',
      '*.pem',
      'data/**',
      'docs/*.json',
      '/root.txt',
      'cache/',
      'configs/**/sample?.[jy]ml',
      'docs/\\[draft\\].txt',
      'café.txt',
      '  literal space\\  ',
      'entry[[:digit:]].txt',
      'entry[]].txt',
    ],
  });

  it.each([
    ['rows.csv', true],
    ['nested/.private.pem', true],
    ['nested/rows.CSV', false],
    ['nested/new\nline.csv', true],
    ['odd/\xff.csv', true],
    ['data/rows/deep.txt', true],
    ['other/data/deep.txt', false],
    ['docs/config.json', true],
    ['docs/deep/config.json', false],
    ['nested/docs/config.json', false],
    ['root.txt', true],
    ['nested/root.txt', false],
    ['nested/cache/file.txt', true],
    ['nested/cache', false],
    ['configs/sample1.yml', true],
    ['configs/dev/sample2.jml', true],
    ['configs/dev/sample12.yml', false],
    ['docs/[draft].txt', true],
    [Buffer.from('nested/café.txt').toString('latin1'), true],
    ['pnpm-lock.yaml', true],
    ['literal space ', true],
    ['literal space', false],
    ['entry2.txt', true],
    ['entry].txt', true],
  ])('matches configured path %s with excluded=%s', (path, excluded) => {
    expect(configured.classify(path).excluded).toBe(excluded);
  });

  it('applies the default exclusions when the setting is unset or empty, none disables them', () => {
    expect(parseExcludePaths(undefined)).toEqual([...DEFAULT_EXCLUDE_PATHS]);
    expect(parseExcludePaths('')).toEqual([...DEFAULT_EXCLUDE_PATHS]);
    expect(parseExcludePaths(' none ')).toEqual([]);
    expect(parseExcludePaths('*.pem')).toEqual(['*.pem']);
    const defaults = new Classifier({ ...DEFAULT_RULES, excludePaths: parseExcludePaths('') });
    for (const path of ['data/rows.csv', 'package.json', 'docs/spec.docx', 'a/b.pickle', 'x.zip'])
      expect(defaults.classify(path).excluded).toBe(true);
    for (const path of ['src/index.ts', 'rows.CSV', 'Dockerfile', 'notes.md'])
      expect(defaults.classify(path).excluded).toBe(false);
  });

  it('normalizes configured patterns before hashing and preserves the default key', () => {
    const hash = (excludePaths: string[]) => rulesHash({ ...DEFAULT_RULES, excludePaths });
    expect(hash([])).toBe(rulesHash());
    expect(hash(['*.csv', '*.pem'])).toBe(hash([' *.pem ', '*.csv', '*.pem']));
    expect(hash(['*.csv', '*.pem'])).not.toBe(hash(['*.csv']));
    expect(hash(['*.csv'])).not.toBe(rulesHash());
    expect(hash(['secret\\ '])).toBe(hash(['  secret\\  ']));
    expect(hash(['secret\\ '])).not.toBe(hash(['secret']));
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
