import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FixtureRepo, people } from './fixtures/builder.js';
import { openRepository } from '../src/analyze.js';
import { blameForOracle } from '../src/git/blame.js';
import { lsTreeArgs } from '../src/git/commands.js';
import { runGit } from '../src/git/process.js';
import { DEFAULT_RULES, parseComponents } from '../src/rules.js';
import { capture, outputs, checkCuts } from './cuts.js';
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

// The generator and the transfer fixture contain only regular text files.
// Derive the expected buckets from tree paths independently of the classifier.
const rules = { ...DEFAULT_RULES, components: parseComponents('Core=src/**,Scripts=*.py') };
async function checkComponents(gitDir: string) {
  const c = await collect({ gitDir, branch: 'main', rules });
  const { ctx, dispose } = await openRepository(gitDir, 'main');
  const actual = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, n: number) => {
    const total = (map.get(key) ?? 0) + n;
    if (total) map.set(key, total);
    else map.delete(key);
  };
  try {
    for (const commit of c.commits) {
      for (const row of c.deltas.filter((d) => d.commitIdx === commit.idx))
        add(actual, JSON.stringify([row.component, row.excluded, row.identityId]), row.delta);
      const expected = new Map<string, number>();
      const tree = await runGit(ctx, lsTreeArgs(commit.sha));
      for (const entry of tree.toString('latin1').split('\0').filter(Boolean)) {
        const path = entry.slice(entry.indexOf('\t') + 1);
        const component = path.startsWith('src/')
          ? 'Core'
          : path.endsWith('.py')
            ? 'Scripts'
            : 'Other';
        const owners = await blameForOracle(
          ctx,
          commit.sha,
          path,
          (name, email) => c.identities.find((i) => i.name === name && i.email === email)!.id,
        );
        for (const owner of owners)
          add(expected, JSON.stringify([component, path.startsWith('vendor/'), owner]), 1);
      }
      expect(actual).toEqual(expected);
    }
  } finally {
    await dispose();
  }
  return c;
}

const start = Number(process.env.WDW_TEST_SEED ?? 12345);
const count = Number(process.env.WDW_TEST_HISTORIES ?? 4);
if (!Number.isInteger(start) || start < 0 || start >= 2 ** 32)
  throw new Error('WDW_TEST_SEED must be an unsigned 32-bit integer');
if (!Number.isSafeInteger(count) || count < 1)
  throw new Error('WDW_TEST_HISTORIES must be a positive integer');

describe.skipIf(!pinnedGit)('differential replay at every first-parent commit', () => {
  it('transfers surviving lines across labels and exclusions and invalidates reordered rules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wdw-transfer-'));
    try {
      const r = new FixtureRepo(root, 'transfer');
      r.write('src/hidden-marker.py', 'one\ntwo\n').commit(people.alice, 'root');
      r.mv('src/hidden-marker.py', 'lib/hidden-marker.py').commit(people.bob, 'move');
      r.mv('lib/hidden-marker.py', 'vendor/hidden-marker.py').commit(people.bob, 'exclude');
      const gitDir = r.bare();
      const c = await checkComponents(gitDir);
      expect(c.deltas.filter((d) => d.commitIdx === 1).map((d) => [d.component, d.delta])).toEqual([
        ['Core', -2],
        ['Scripts', 2],
      ]);
      expect(c.churn.map((r) => [r.component, r.added])).toEqual([['Core', 2]]);
      await checkCuts(gitDir, rules);
      const saved = capture();
      const options = { gitDir, branch: 'main', rules };
      await collect({ ...options, checkpoint: saved.checkpoint });
      expect(saved.snapshots[0]).not.toMatch(/hidden-marker|src\/|lib\/|vendor\//);
      const run = capture(saved.snapshots[0]);
      const changed = {
        ...options,
        rules: { ...rules, components: rules.components!.toReversed() },
      };
      expect(outputs(await collect({ ...changed, checkpoint: run.checkpoint }))).toEqual(
        outputs(await collect(changed)),
      );
      expect(run.reports).toEqual(['full replay: rules']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  for (let i = 0; i < count; i++) {
    const seed = (start + i) >>> 0;
    it(`WDW_TEST_SEED=${String(seed)} WDW_TEST_HISTORIES=1 /repo/node_modules/.bin/vitest run differential`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'wdw-differential-'));
      try {
        const gitDir = history(root, seed).bare();
        const c = await collect({ gitDir, branch: 'main', verify: 'all', churn: false });
        await checkComponents(gitDir);
        await checkCuts(gitDir, rules);
        expect(c.verify).toHaveLength(c.commits.length);
        expect(c.stats.merges).toBe(2);
        expect(c.verify.filter((v) => v.mismatchCount > 0)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 30000);
  }
});
