import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyBasePath, PLACEHOLDER, validateBasePath } from '../scripts/base-path.mjs';

describe('validateBasePath', () => {
  it.each(['', '/whodidwhat', '/a/b-c/d_e.f', '/A1'])('accepts %j', (v) => {
    expect(validateBasePath(v)).toBe(v);
  });
  it('treats undefined as root', () => {
    expect(validateBasePath(undefined)).toBe('');
  });
  it.each([
    '/',
    'whodidwhat',
    '/whodidwhat/',
    '//x',
    '/a//b',
    '/a b',
    '/a?b',
    '/..',
    '/a/./b',
    '/é',
    '/a%2f',
    PLACEHOLDER,
    `/x${PLACEHOLDER}`,
  ])('rejects %j', (v) => {
    expect(() => validateBasePath(v)).toThrow();
  });
});

describe('applyBasePath', () => {
  let dir: string;
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function fixture(): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), 'wdw-web-'));
    await mkdir(join(dir, 'node_modules'));
    await writeFile(join(dir, 'server.js'), `const c={"basePath":"${PLACEHOLDER}"};`);
    await writeFile(
      join(dir, 'page.html'),
      `<script src="${PLACEHOLDER}/_next/static/a.js"></script>`,
    );
    await writeFile(
      join(dir, 'routes.json'),
      JSON.stringify({ basePath: PLACEHOLDER, regex: `^${PLACEHOLDER}/$` }),
    );
    await writeFile(join(dir, 'node_modules', 'x.js'), PLACEHOLDER);
    await writeFile(join(dir, 'image.png'), PLACEHOLDER);
  }

  it('rewrites text files to the base path', async () => {
    await fixture();
    await applyBasePath(dir, '/team.x/whodidwhat');
    expect(await readFile(join(dir, 'server.js'), 'utf8')).toBe(
      'const c={"basePath":"/team.x/whodidwhat"};',
    );
    expect(await readFile(join(dir, 'page.html'), 'utf8')).toContain(
      '"/team.x/whodidwhat/_next/static/a.js"',
    );
    const { regex } = JSON.parse(await readFile(join(dir, 'routes.json'), 'utf8')) as {
      regex: string;
    };
    expect(new RegExp(regex).test('/team.x/whodidwhat/')).toBe(true);
    expect(new RegExp(regex).test('/teamYx/whodidwhat/')).toBe(false);
    expect(await readFile(join(dir, 'node_modules', 'x.js'), 'utf8')).toBe(PLACEHOLDER);
    expect(await readFile(join(dir, 'image.png'), 'utf8')).toBe(PLACEHOLDER);
  });

  it('rewrites to the root when empty', async () => {
    await fixture();
    await applyBasePath(dir, '');
    expect(await readFile(join(dir, 'page.html'), 'utf8')).toContain('"/_next/static/a.js"');
  });
});
