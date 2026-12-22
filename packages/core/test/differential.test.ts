import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FixtureRepo, people } from './fixtures/builder.js';
import { checkCuts } from './cuts.js';
import { collect, pinnedGit } from './helpers.js';

function history(root: string, seed: number): FixtureRepo {
  const r = new FixtureRepo(root, 'history');
  let state = seed;
  function pick<T>(items: readonly T[]): T {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return items[Math.floor((state / 2 ** 32) * items.length)] as T;
  }

  const files = new Map<string, string[]>();
  let serial = 0;
  const author = () => pick(Object.values(people));
  const path = () => pick([...files.keys()]);
  const original = Array.from({ length: 10 }, (_, i) => `line ${String(i)}`);
  const edit = (lines: string[]) => lines.with(pick([0, 1, 5, 9]), `edit ${String(serial++)}`);
  function write(name: string, lines: string[]): void {
    files.set(name, lines);
    r.lines(name, lines);
  }
  function create(lines: string[]): void {
    write(`${pick(['src', 'vendor', 'lib'])}/${String(serial++)}.${pick(['py', 'ts'])}`, lines);
  }
  function remove(): string[] {
    const name = path();
    const lines = files.get(name) as string[];
    files.delete(name);
    r.rm(name);
    return lines;
  }

  for (let i = 0; i < 3; i++) {
    create(pick([original, edit(original)]));
    r.commit(author(), 'initial file');
  }

  // Shuffle each batch so even a single seed exercises every operation.
  for (let round = 0; round < 2; round++) {
    const actions = ['create', 'edit', 'delete', 'rename', 'split', 'compete', 'merge'];
    while (actions.length) {
      const action = pick(actions);
      actions.splice(actions.indexOf(action), 1);
      const side = `side-${String(round)}`;
      if (action === 'merge') r.branch(side);
      switch (action) {
        case 'create':
          create(pick([original, edit(original)]));
          break;
        case 'edit':
        case 'merge': {
          const name = path();
          write(name, edit(files.get(name) as string[]));
          break;
        }
        case 'delete':
          remove();
          break;
        case 'rename':
        case 'split':
        case 'compete': {
          const lines = remove();
          const other = action === 'compete' ? remove() : lines;
          create(pick([lines, edit(lines)]));
          if (action !== 'rename') create(pick([other, edit(other), edit(lines)]));
          break;
        }
      }
      r.commit(author(), action);
      if (action === 'merge') r.checkout('main').merge(side, author());
    }
  }
  return r;
}

const start = Number(process.env.WDW_TEST_SEED ?? 12345);
const count = Number(process.env.WDW_TEST_HISTORIES ?? 4);
if (!Number.isInteger(start) || start < 0 || start >= 2 ** 32)
  throw new Error('WDW_TEST_SEED must be an unsigned 32-bit integer');
if (!Number.isSafeInteger(count) || count < 1)
  throw new Error('WDW_TEST_HISTORIES must be a positive integer');

describe.skipIf(!pinnedGit)('differential replay at every first-parent commit', () => {
  for (let i = 0; i < count; i++) {
    const seed = (start + i) >>> 0;
    it(`WDW_TEST_SEED=${String(seed)} WDW_TEST_HISTORIES=1 /repo/node_modules/.bin/vitest run differential`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'wdw-differential-'));
      try {
        const gitDir = history(root, seed).bare();
        const c = await collect({ gitDir, branch: 'main', verify: 'all', churn: false });
        await checkCuts(gitDir);
        expect(c.verify).toHaveLength(c.commits.length);
        expect(c.stats.merges).toBe(2);
        expect(c.verify.filter((v) => v.mismatchCount > 0)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 30000);
  }
});
