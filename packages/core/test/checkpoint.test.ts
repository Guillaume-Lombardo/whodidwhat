import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkpointScope } from '../src/checkpoint.js';
import { capture, checkCuts, outputs } from './cuts.js';
import { FixtureRepo, people } from './fixtures/builder.js';
import {
  ambiguous,
  binaries,
  competing,
  configuredExclusions,
  exclusions,
  linear,
  mailmap,
  merges,
  splitRename,
} from './fixtures/fixtures.js';
import { collect, pinnedGit } from './helpers.js';

describe.skipIf(!pinnedGit)('checkpoint replay', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wdw-cuts-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  for (const build of [
    linear,
    merges,
    binaries,
    ambiguous,
    competing,
    configuredExclusions,
    exclusions,
  ]) {
    it(build.name, async () => checkCuts(build(root).bare()), 30000);
  }
  for (const edited of [true, false])
    it(`split rename, edited=${String(edited)}`, async () =>
      checkCuts(splitRename(root, 'vendor/b.py', edited).bare()));

  it('counts old topics on first reach, including churn-only authors in log order', async () => {
    const r = new FixtureRepo(root, 'topics');
    r.write('a.ts', 'a\n').commit(people.alice, 'root');
    r.branch('old').write('b.ts', 'removed\n').commit(people.bob, 'old addition');
    r.rm('b.ts').commit(people.bob, 'old deletion');
    r.checkout('main')
      .branch('new')
      .write('c.ts', 'removed too\n')
      .commit(people.carol, 'new addition');
    r.rm('c.ts').commit(people.carol, 'new deletion');
    r.checkout('main').merge('new', people.alice);
    r.commit(people.alice, 'empty', { allowEmpty: true });
    r.merge('old', people.alice);
    await checkCuts(r.bare());
  });

  it('rejects mismatched keys, truncated or changed bytes, and missing state', async () => {
    const r = new FixtureRepo(root, 'key');
    r.write('private-file.ts', 'unique source text\n').commit(people.alice, 'private message');
    const opts = { gitDir: r.bare(), branch: 'main' };
    const cut = capture();
    const expected = outputs(await collect({ ...opts, checkpoint: cut.checkpoint }));
    const input = cut.snapshots[0]!;
    expect(input).not.toMatch(
      /private-file|unique source|private message|Alice|alice@example|https:/,
    );
    async function fallback(input: string, reason: string, scope?: string) {
      const run = capture(input, scope);
      expect(outputs(await collect({ ...opts, checkpoint: run.checkpoint }))).toEqual(expected);
      expect(run.reports).toEqual(['full replay: ' + reason]);
    }
    await fallback(input.slice(0, -1), 'checksum');
    await fallback(input + 'x', 'checksum');
    const invalid = JSON.parse(input.slice(64)) as { churn: { commits: number } };
    invalid.churn.commits = -1;
    const malformed = JSON.stringify(invalid);
    await fallback(
      createHash('sha256').update(malformed).digest('hex') + malformed,
      'incomplete churn',
    );
    for (const scope of [
      checkpointScope('https://other.test', 1, 'main'),
      checkpointScope('https://example.test', 2, 'main'),
      checkpointScope('https://example.test', 1, 'topic'),
    ])
      await fallback(input, 'scope', scope);
    for (const field of [
      'format',
      'algorithm',
      'git',
      'rules',
      'objectFormat',
      'mailmap',
      'events',
      'files',
    ]) {
      const data = JSON.parse(input.slice(64)) as {
        key: Record<string, unknown>;
        events: unknown[];
        files: [string, number[]][];
      };
      if (field === 'events') data.events = [];
      else if (field === 'files') data.files[0]![0] = 'absent';
      else data.key[field] = 'different';
      const text = JSON.stringify(data);
      await fallback(
        createHash('sha256').update(text).digest('hex') + text,
        field === 'events' ? 'prefix length' : field === 'files' ? 'missing path' : field,
      );
    }
  }, 30000);

  it('replays rewritten history and rejects a shallow repository', async () => {
    const r = new FixtureRepo(root, 'rewritten');
    const first = r.write('file.ts', 'old\n').commit(people.alice, 'old');
    r.write('file.ts', 'new\n').commit(people.bob, 'new');
    const opts = { gitDir: r.bare(), branch: 'main' };
    const cut = capture();
    await collect({ ...opts, checkpoint: cut.checkpoint });
    r.git(['reset', '--hard', first]);
    r.write('file.ts', 'other\n').commit(people.carol, 'rewritten');
    r.bare();
    const run = capture(cut.snapshots[0]);
    expect(outputs(await collect({ ...opts, checkpoint: run.checkpoint }))).toEqual(
      outputs(await collect(opts)),
    );
    expect(run.reports).toEqual(['full replay: first-parent history']);
    writeFileSync(join(opts.gitDir, 'shallow'), r.head() + '\n');
    const shallow = capture(run.snapshots[0]);
    expect(outputs(await collect({ ...opts, checkpoint: shallow.checkpoint }))).toEqual(
      outputs(await collect(opts)),
    );
    expect(shallow.reports).toEqual(['full replay: repository compatibility unavailable']);
    expect(shallow.snapshots).toHaveLength(0);
  });

  it('rejects changed mailmap and second-parent ancestry', async () => {
    const { repo, beforeMailmap } = mailmap(root);
    repo.branch('topic').write('x.ts', 'x\n');
    const side = repo.commit(people.carol, 'topic');
    repo.checkout('main').write('a.ts', 'new\n').commit(people.alice, 'main');
    repo.merge('topic', people.bob);
    const opts = { gitDir: repo.bare(), branch: 'main' };
    const expected = outputs(await collect(opts));
    for (const [sha, reason] of [
      [beforeMailmap, 'mailmap'],
      [side, 'first-parent history'],
      [repo.head(), ''],
    ] as const) {
      const cut = capture();
      await collect({ ...opts, sha, checkpoint: cut.checkpoint });
      const resumed = capture(cut.snapshots[0]);
      expect(outputs(await collect({ ...opts, checkpoint: resumed.checkpoint }))).toEqual(expected);
      expect(resumed.reports).toEqual([
        reason ? 'full replay: ' + reason : `reused ${String(expected.commits.length)} commits`,
      ]);
    }
  });
});
