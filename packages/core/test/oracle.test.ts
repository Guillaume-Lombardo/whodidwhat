import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openRepository } from '../src/analyze.js';
import { IdentityTable } from '../src/identities.js';
import { Replay } from '../src/replay.js';
import { Classifier, DEFAULT_RULES, rulesHash } from '../src/rules.js';
import { verifyOwnership } from '../src/verify.js';
import {
  ambiguous,
  binaries,
  competing,
  configuredExclusions,
  exclusions,
  LATIN1_NAME,
  linear,
  mailmap,
  merges,
  splitRename,
} from './fixtures/fixtures.js';
import { FixtureRepo, people } from './fixtures/builder.js';
import { collect, finalByKey, nameOf, pinnedGit, sumDeltas, type Collected } from './helpers.js';

const root = mkdtempSync(join(tmpdir(), 'wdw-fixtures-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Invariants that hold for every analysis. */
function checkInvariants(c: Collected): void {
  // Cumulated deltas equal the final ownership.
  expect(sumDeltas(c)).toEqual(finalByKey(c));
  // Commit indexes are dense and the axis is monotonic.
  c.commits.forEach((commit, i) => {
    expect(commit.idx).toBe(i);
    if (i > 0) expect(commit.axisDate >= (c.commits[i - 1]?.axisDate ?? '')).toBe(true);
  });
  expect(c.commits.length).toBe(c.analysis.firstParentCommits);
  // No zero deltas, no duplicate keys within a commit.
  const seen = new Set<string>();
  for (const d of c.deltas) {
    expect(d.delta).not.toBe(0);
    const key = `${String(d.commitIdx)}|${String(d.identityId)}|${d.language}|${String(d.excluded)}`;
    expect(seen.has(key)).toBe(false);
    seen.add(key);
  }
}

/** Ownership equals `git blame --porcelain` at every first-parent commit. */
function expectOracle(c: Collected): void {
  expect(c.verify.length).toBe(c.commits.length);
  for (const v of c.verify) {
    expect({ commit: v.commitIdx, mismatches: v.mismatches }).toEqual({
      commit: v.commitIdx,
      mismatches: [],
    });
  }
  expect(c.stats.verifyFailures).toBe(0);
}

/** Final per-file owners (names), keyed by path decoded as UTF-8 (latin1 kept for invalid names). */
async function ownersAtEnd(gitDir: string, sha?: string): Promise<Record<string, string[]>> {
  const { ctx, dispose } = await openRepository(gitDir, 'main', sha);
  try {
    const identities = new IdentityTable();
    const replay = new Replay({
      ctx,
      identities,
      classifier: new Classifier(),
      blameConcurrency: 2,
    });
    for await (const _ of replay.run());
    const out: Record<string, string[]> = {};
    for (const [path, owners] of replay.snapshot()) {
      const bytes = Buffer.from(path, 'latin1');
      const utf8 = bytes.toString('utf8');
      out[Buffer.from(utf8).equals(bytes) ? utf8 : path] = owners.map(
        (id) => identities.get(id).name,
      );
    }
    return out;
  } finally {
    await dispose();
  }
}

/** Churn summed over days: "name|language|excluded" → [added, removed]. */
function churnByKey(c: Collected): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const r of c.churn) {
    const key = `${nameOf(c, r.identityId)}|${r.language}|${String(r.excluded)}`;
    const cur = out[key] ?? [0, 0];
    out[key] = [cur[0] + r.added, cur[1] + r.removed];
  }
  return out;
}

function deltasOf(c: Collected, idx: number): Record<string, number> {
  return sumDeltas(
    c,
    c.deltas.filter((d) => d.commitIdx === idx),
  );
}

describe.skipIf(!pinnedGit)('replay engine vs git blame oracle', () => {
  describe('linear history', () => {
    let gitDir: string;
    let c: Collected;
    beforeAll(async () => {
      gitDir = linear(root).bare();
      c = await collect({ gitDir, branch: 'main', verify: 'all' });
    });

    it('matches blame at every commit', () => {
      expectOracle(c);
      checkInvariants(c);
    });

    it('emits zero-delta points for the empty and the mode-only commits', () => {
      expect(c.commits.map((x) => x.idx)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      expect(deltasOf(c, 2)).toEqual({});
      expect(deltasOf(c, 3)).toEqual({});
    });

    it('tracks renames, no-EOL, CRLF and odd paths', async () => {
      const owners = await ownersAtEnd(gitDir);
      expect(owners).toEqual({
        'lib/main.ts': ['Alice', 'Bob', 'Alice', 'Alice', 'Bob'],
        'README.md': ['Alice', 'Bob', 'Bob'],
        'crlf.txt': ['Alice', 'Carol', 'Alice', 'Carol'],
        'script.sh': ['Alice', 'Alice'],
        [LATIN1_NAME.toString('latin1')]: ['Alice', 'Bob'],
        'moved/we ird "q".txt': ['Alice'],
        ':colon.txt': ['Alice'],
        '-dash.txt': ['Alice'],
        'tab\tname.txt': ['Alice'],
        'new\nline.txt': ['Alice', 'Bob'],
        'ünïcödé.md': ['Alice'],
      });
    });

    it('computes churn per author, language and exclusion; renames count modified lines only', () => {
      expect(churnByKey(c)).toEqual({
        'Alice|TypeScript|false': [5, 0],
        'Alice|Markdown|false': [3, 0],
        'Alice|Text|false': [9, 0],
        'Alice|Shell|false': [2, 0],
        'Alice|Python|false': [2, 0],
        'Bob|TypeScript|false': [2, 2],
        'Bob|Markdown|false': [2, 1],
        'Bob|Text|false': [2, 0],
        'Bob|Python|false': [0, 2],
        'Carol|Text|false': [2, 1],
      });
      expect(new Set(c.churn.map((r) => r.dayUtc))).toEqual(new Set(['2024-01-01']));
    });
  });

  describe('merge-commit MRs', () => {
    let gitDir: string;
    let c: Collected;
    beforeAll(async () => {
      gitDir = merges(root).bare();
      c = await collect({ gitDir, branch: 'main', verify: 'all' });
    });

    it('matches blame at every commit', () => {
      expectOracle(c);
      checkInvariants(c);
      expect(c.stats.merges).toBe(6);
      expect(c.stats.blames).toBeGreaterThanOrEqual(6);
    });

    it('re-attributes merged lines to their authors', async () => {
      expect(await ownersAtEnd(gitDir)).toEqual({
        // f1 alice, F2 from mr1 (bob), f3 from mr8 (dave), "same line" added on both sides: the
        // first parent's (alice), as blame does.
        'f.ts': ['Alice', 'Bob', 'Dave', 'Alice', 'Alice', 'Alice'],
        // Conflict resolved by the merger: the resolution line stays with the merger.
        'lib/g.ts': ['Alice', 'Dave', 'Carol', 'Alice', 'Erin'],
        // Merge result equal to the second-parent blob: alice's main-side edit is gone.
        'h.ts': ['Alice', 'Bob', 'Bob', 'Alice', 'Bob'],
        'k.ts': ['Erin', 'Alice', 'Alice'],
        'n.ts': ['Bob', 'Dave'],
        's.ts': ['Dave', 'Dave'],
        'ff.ts': ['Bob', 'Erin'],
      });
    });

    it('dates the timeline by first-parent committer date', () => {
      const merge = c.commits.find((x) => x.isMerge);
      expect(merge && nameOf(c, merge.identityId)).toBe('Carol');
      expect(
        c.commits.every((x) => x.parents.length === (x.isMerge ? 2 : x.idx === 0 ? 0 : 1)),
      ).toBe(true);
    });

    it('counts side-branch commits in churn but not merges', () => {
      const churn = churnByKey(c);
      expect(churn['Dave|TypeScript|false']).toBeDefined();
      expect(churn['Carol|TypeScript|false']).toBeUndefined();
    });

    it('is deterministic', async () => {
      const again = await collect({ gitDir, branch: 'main', jobs: 8, verify: 'all' });
      const strip = (x: Collected) => ({ ...x, stats: { ...x.stats, durationMs: 0 } });
      expect(strip(again)).toEqual(strip(c));
    });
  });

  describe('binaries, attributes, symlinks, submodules, type changes', () => {
    let gitDir: string;
    let c: Collected;
    beforeAll(async () => {
      gitDir = binaries(root).bare();
      c = await collect({ gitDir, branch: 'main', verify: 'all' });
    });

    it('matches blame at every commit', () => {
      expectOracle(c);
      checkInvariants(c);
    });

    it('tracks text files only, ignoring .gitattributes', async () => {
      expect(await ownersAtEnd(gitDir)).toEqual({
        // text → binary → text: "common" (in all three versions) goes back to alice.
        'data.txt': ['Carol', 'Alice', 'Carol', 'Alice'],
        // `binary` in .gitattributes is ignored: still tracked.
        'notes.md': ['Alice', 'Alice', 'Erin'],
        '.gitattributes': ['Alice', 'Alice', 'Alice'],
        // Binary renamed into a text file: lines common with the binary blob keep their owner.
        'blob.txt': [...Array<string>(8).fill('Alice'), 'Dave'],
        // Binary → text on a side branch, merged.
        'img/logo.png': ['Bob', 'Bob'],
      });
    });

    it('removes every line when a file becomes binary', () => {
      // Commit 2: data.txt becomes binary (4 lines by alice).
      expect(deltasOf(c, 2)).toEqual({ 'Alice|Text|false': -4 });
    });
  });

  it('replays configured exclusions and transfers ownership on renames across them', async () => {
    const gitDir = configuredExclusions(root).bare();
    const baseline = await collect({ gitDir, branch: 'main', verify: 'all' });
    const rules = { ...DEFAULT_RULES, excludePaths: ['*.csv', '*.pem'] };
    const filtered = await collect({ gitDir, branch: 'main', rules, verify: 'all' });
    expectOracle(filtered);
    checkInvariants(filtered);
    expect(filtered.verify).toEqual(baseline.verify);
    expect(filtered.analysis.rulesHash).toBe(rulesHash(rules));
    expect(filtered.analysis.rulesHash).not.toBe(baseline.analysis.rulesHash);

    expect(deltasOf(filtered, 1)).toEqual({ 'Alice|CSV|true': -4, 'Alice|Text|false': 4 });
    expect(deltasOf(filtered, 2)).toEqual({ 'Alice|Text|false': -2, 'Alice|CSV|true': 2 });
    expect(finalByKey(filtered)).toEqual({
      'Alice|CSV|true': 2,
      'Alice|Other|true': 3,
      'Alice|Text|false': 4,
      'Bob|Other|true': 2,
      'Bob|Text|false': 1,
    });
    expect(churnByKey(filtered)).toEqual({
      'Alice|CSV|true': [4, 0],
      'Alice|Other|true': [4, 0],
      'Alice|Text|false': [2, 0],
      'Bob|Other|true': [2, 1],
      'Bob|Text|false': [1, 0],
    });
  });

  describe('exclusion-crossing renames', () => {
    let c: Collected;
    beforeAll(async () => {
      c = await collect({ gitDir: exclusions(root).bare(), branch: 'main', verify: 'all' });
    });

    it('matches blame at every commit', () => {
      expectOracle(c);
      checkInvariants(c);
    });

    it('emits transfer deltas between classes', () => {
      expect(deltasOf(c, 0)).toEqual({ 'Alice|JavaScript|false': 4, 'Alice|JSON|true': 2 });
      expect(deltasOf(c, 1)).toEqual({ 'Alice|JavaScript|false': -4, 'Alice|JavaScript|true': 4 });
      expect(deltasOf(c, 2)).toEqual({
        'Alice|JavaScript|true': -4,
        'Alice|TypeScript|false': 3,
        'Carol|TypeScript|false': 1,
      });
      expect(deltasOf(c, 3)).toEqual({ 'Bob|JSON|true': 1 });
    });

    it('counts only modified lines of renames in churn', () => {
      expect(churnByKey(c)).toEqual({
        'Alice|JavaScript|false': [4, 0],
        'Alice|JSON|true': [2, 0],
        'Carol|TypeScript|false': [1, 1],
        'Bob|JSON|true': [1, 0],
      });
    });
  });

  describe('mailmap', () => {
    let gitDir: string;
    let beforeMailmap: string;
    let c: Collected;
    beforeAll(async () => {
      const f = mailmap(root);
      gitDir = f.repo.bare();
      beforeMailmap = f.beforeMailmap;
      c = await collect({ gitDir, branch: 'main', verify: 'all' });
    });

    it('matches blame at every commit', () => {
      expectOracle(c);
      checkInvariants(c);
    });

    it("applies the analysed revision's .mailmap to all history", () => {
      expect(c.identities.map((i) => `${i.name} <${i.email}>`).sort()).toEqual([
        'Alice <alice@example.com>',
        'Bobby <bob@example.com>',
      ]);
    });

    it('uses no mailmap when the analysed revision has none', async () => {
      const early = await collect({ gitDir, branch: 'main', sha: beforeMailmap, verify: 'all' });
      expectOracle(early);
      expect(early.identities.map((i) => `${i.name} <${i.email}>`).sort()).toEqual([
        'Alice <alice@example.com>',
        'Bob <bob@example.com>',
        'alice <alice@old.example>',
      ]);
    });
  });

  describe('competing rename destinations', () => {
    it.each([false, true])('follows a deleted source twice (edited: %s)', async (edited) => {
      const gitDir = splitRename(root, 'c.ts', edited).bare();
      const c = await collect({ gitDir, branch: 'main', verify: 'all' });
      expectOracle(c);
      checkInvariants(c);
      expect(c.stats.blames).toBe(1);
      expect(churnByKey(c)['Bob|TypeScript|false']).toEqual([10, 0]);
    });

    it('classifies the extra destination by its current path', async () => {
      const gitDir = splitRename(root, 'vendor/c.py', true).bare();
      const c = await collect({ gitDir, branch: 'main', verify: 'all' });
      expectOracle(c);
      expect(deltasOf(c, 1)).toEqual({ 'Alice|Python|true': 9, 'Bob|Python|true': 1 });
    });

    it.each([
      ['identical', ambiguous],
      ['similar', competing],
    ] as const)('follows blame for %s sources', async (_, fixture) => {
      const c = await collect({ gitDir: fixture(root).bare(), branch: 'main', verify: 'all' });
      expectOracle(c);
      checkInvariants(c);
    });

    it.each(['add', 'move'])('handles a matching symlink basename (%s)', async (action) => {
      const r = new FixtureRepo(root, `symlink-${action}`);
      const lines = Array.from({ length: 20 }, (_, i) => String(i + 1));
      r.lines('old/a.ts', lines);
      if (action === 'move') r.symlink('a.ts', 'b.ts');
      r.commit(people.alice, 'closer content');
      r.lines('old/b.ts', lines.with(0, 'X')).commit(people.bob, 'matching basename');
      r.rm('old/a.ts').rm('old/b.ts').lines('new/b.ts', lines.with(9, 'Y'));
      // The symlink changes whether Git sees a unique basename during rename detection.
      if (action === 'move') r.mv('b.ts', 'sym/b.ts');
      else r.symlink('a.ts', 'b.ts');
      r.commit(people.carol, 'rename and change symlink');
      const c = await collect({ gitDir: r.bare(), branch: 'main', verify: 'all' });
      expectOracle(c);
      expect(c.stats.blames).toBe(1);
    });

    it('keeps unique exact moves and a lone edited rename on the patch path', async () => {
      const r = new FixtureRepo(root, 'bulk');
      for (let i = 0; i < 20; i++) r.lines(`old/${String(i)}.ts`, ['common', String(i)]);
      r.commit(people.alice, 'originals');
      r.mv('old', 'new').commit(people.bob, 'move directory');
      r.mv('new/0.ts', 'edited.ts').lines('edited.ts', ['common', '1!']);
      r.commit(people.carol, 'rename with edit');
      const c = await collect({ gitDir: r.bare(), branch: 'main', verify: 'all' });
      expectOracle(c);
      expect(c.stats.blames).toBe(0);
    });
  });

  it('reports mismatches when ownership differs from blame', async () => {
    const gitDir = join(root, 'linear.git');
    const { ctx, dispose } = await openRepository(gitDir, 'main');
    try {
      const identities = new IdentityTable();
      const replay = new Replay({
        ctx,
        identities,
        classifier: new Classifier(),
        blameConcurrency: 2,
      });
      for await (const _ of replay.run());
      const tampered = new Map(replay.snapshot());
      const readme = tampered.get('README.md') ?? [];
      tampered.set('README.md', [
        ...readme.slice(0, -1),
        identities.intern('Mallory', 'm@example.com'),
      ]);
      tampered.delete('script.sh');
      tampered.set('ghost.txt', []);
      const result = await verifyOwnership(ctx, ctx.sha, tampered, identities, 2);
      expect(result.mismatchCount).toBe(3);
      expect(result.mismatches.map((m) => [m.path, m.line])).toEqual([
        ['README.md', 3],
        ['ghost.txt', 0],
        ['script.sh', 0],
      ]);
    } finally {
      await dispose();
    }
  });
});
