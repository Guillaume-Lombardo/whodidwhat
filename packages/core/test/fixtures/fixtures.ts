import { FixtureRepo, people } from './builder.js';

const { alice, bob, carol, dave, erin } = people;

const NUL = '\0';

/** Raw (non-UTF-8) file name: "caf\xe9.txt" in latin1. */
export const LATIN1_NAME = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]);

/**
 * Linear history: edits, renames with changes, no-EOL, CRLF, empty commit, mode-only change,
 * quoted / non-UTF-8 paths, deletions.
 */
export function linear(root: string): FixtureRepo {
  const r = new FixtureRepo(root, 'linear');
  r.lines('src/app.ts', [
    'import x from "x";',
    'const a = 1;',
    'const b = 2;',
    'export default a + b;',
    'x();',
  ])
    .write('README.md', '# Title\nno final newline')
    .write('crlf.txt', 'one\r\ntwo\r\nthree\r\n')
    .lines('script.sh', ['#!/bin/sh', 'echo hi'])
    .lines('doomed.py', ['print(1)', 'print(2)']);
  r.commit(alice, 'initial');

  r.lines('src/app.ts', [
    'import x from "x";',
    'const a = 10;',
    'const b = 2;',
    'export default a + b;',
    'x();',
  ]).write('README.md', '# Title\nno final newline\nnow with more\n');
  r.commit(bob, 'edit app and readme');

  r.commit(carol, 'empty', { allowEmpty: true });

  r.chmod('script.sh', 0o755);
  r.commit(alice, 'mode only');

  r.mv('src/app.ts', 'lib/main.ts');
  r.lines('lib/main.ts', [
    'import x from "x";',
    'const a = 10;',
    'const b = 2;',
    'export default a + b;',
    'x(1);',
  ]);
  r.commit(bob, 'rename with change');

  r.write('crlf.txt', 'one\r\nTWO\r\nthree\r\nfour');
  r.commit(carol, 'crlf edit, no EOL');

  r.lines(LATIN1_NAME, ['latin1 name'])
    .lines('we ird "q".txt', ['spaces and quotes'])
    .lines(':colon.txt', ['leading colon'])
    .lines('-dash.txt', ['leading dash'])
    .lines('tab\tname.txt', ['tab'])
    .lines('new\nline.txt', ['newline in name'])
    .lines('ünïcödé.md', ['utf-8 name']);
  r.commit(alice, 'odd names');

  r.rm('doomed.py');
  r.lines(LATIN1_NAME, ['latin1 name', 'second line']);
  r.lines('new\nline.txt', ['newline in name', 'more']);
  r.commit(bob, 'delete and edit odd names');

  r.mv('we ird "q".txt', 'moved/we ird "q".txt');
  r.commit(carol, 'pure rename');
  return r;
}

/**
 * Merge-commit MRs: clean merge, conflict resolved with a new line, merge result equal to the
 * second-parent blob, same line added on both sides, squash, fast-forward, rename and delete on
 * the side branch.
 */
export function merges(root: string): FixtureRepo {
  const r = new FixtureRepo(root, 'merges');
  r.lines('f.ts', ['f1', 'f2', 'f3', 'f4', 'f5'])
    .lines('g.ts', ['g1', 'g2', 'g3'])
    .lines('h.ts', ['h1', 'h2', 'h3', 'h4'])
    .lines('k.ts', ['k1', 'k2'])
    .lines('del.ts', ['d1']);
  r.commit(alice, 'initial');

  // MR 1: clean merge.
  r.branch('mr1');
  r.lines('f.ts', ['f1', 'F2 by bob', 'f3', 'f4', 'f5']).lines('n.ts', ['new file by bob']);
  r.commit(bob, 'mr1 change');
  r.checkout('main');
  r.lines('k.ts', ['k1', 'k2', 'k3 alice']);
  r.commit(alice, 'main moves on');
  r.merge('mr1', carol);

  // MR 2: conflict; the merger resolves with a line of their own.
  r.branch('mr2');
  r.lines('g.ts', ['g1', 'G2 by dave', 'g3']);
  r.commit(dave, 'mr2 change');
  r.checkout('main');
  r.lines('g.ts', ['g1', 'G2 by alice', 'g3']);
  r.commit(alice, 'conflicting main change');
  r.merge('mr2', carol, {
    resolve: (repo) => repo.lines('g.ts', ['g1', 'G2 by dave', 'resolution by carol', 'g3']),
  });

  // MR 3: conflict resolved by taking the side branch entirely (result = second-parent blob).
  r.branch('mr3');
  r.lines('h.ts', ['h1', 'H2 bob', 'H3 bob', 'h4', 'h5 bob']);
  r.commit(bob, 'mr3 rewrite');
  r.checkout('main');
  r.lines('h.ts', ['h1', 'h2', 'H3 alice', 'h4']);
  r.commit(alice, 'main edits h');
  r.merge('mr3', carol, { resolve: (repo) => repo.git(['checkout', '--theirs', 'h.ts']) });

  // MR 4: the same line added on both sides, plus another change on the side.
  r.branch('mr4');
  r.lines('f.ts', ['f1', 'F2 by bob', 'f3', 'f4', 'f5', 'same line']);
  r.lines('k.ts', ['k1 erin', 'k2', 'k3 alice']);
  r.commit(erin, 'mr4');
  r.checkout('main');
  r.lines('f.ts', ['f1', 'F2 by bob', 'f3', 'f4', 'f5', 'same line']);
  r.commit(alice, 'same line on main');
  r.merge('mr4', carol);

  // Squash merge.
  r.branch('mr5');
  r.lines('s.ts', ['s1 dave']);
  r.commit(dave, 'mr5 a');
  r.lines('s.ts', ['s1 dave', 's2 dave']);
  r.commit(dave, 'mr5 b');
  r.checkout('main');
  r.squash('mr5', dave);

  // Fast-forward merge: side commits join the first-parent chain.
  r.branch('mr6');
  r.lines('ff.ts', ['ff bob']);
  r.commit(bob, 'mr6 a');
  r.lines('ff.ts', ['ff bob', 'ff erin']);
  r.commit(erin, 'mr6 b');
  r.checkout('main');
  r.merge('mr6', carol, { ff: true });

  // MR 7: rename with change and deletion on the side branch.
  r.branch('mr7');
  r.mv('g.ts', 'lib/g.ts');
  r.lines('lib/g.ts', ['g1', 'G2 by dave', 'resolution by carol', 'g3', 'g4 erin']);
  r.rm('del.ts');
  r.commit(erin, 'mr7 rename');
  r.checkout('main');
  r.lines('k.ts', ['k1 erin', 'k2 alice', 'k3 alice']);
  r.commit(alice, 'main before mr7');
  r.merge('mr7', carol);

  // MR 8: long-lived branch merged twice (criss-cross free), with main merged into the branch.
  r.branch('mr8');
  r.lines('n.ts', ['new file by bob', 'n2 dave']);
  r.commit(dave, 'mr8 a');
  r.checkout('main');
  r.lines('f.ts', ['f1 alice', 'F2 by bob', 'f3', 'f4', 'f5', 'same line']);
  r.commit(alice, 'main f1');
  r.checkout('mr8');
  r.merge('main', dave);
  r.lines('f.ts', ['f1 alice', 'F2 by bob', 'f3 dave', 'f4', 'f5', 'same line']);
  r.commit(dave, 'mr8 b');
  r.checkout('main');
  r.merge('mr8', carol);
  return r;
}

/**
 * Binaries, `.gitattributes` (ignored), text ↔ binary transitions with a common line, symlinks,
 * submodules, type changes, binary renames.
 */
export function binaries(root: string): FixtureRepo {
  const r = new FixtureRepo(root, 'binaries');
  r.write('logo.png', `PNG${NUL}\x01\x02binary`)
    .lines('data.txt', ['header', 'common', 'footer'])
    .symlink('data.txt', 'link')
    .lines('target.md', ['target'])
    .write('.gitattributes', 'data.txt -diff\nnotes.md binary\n*.txt diff=custom\n')
    .write('blob.dat', `a1\na2\na3\na4\na5\na6\na7\na8\n${NUL}\n`)
    .gitlink('vendor/sub', '1111111111111111111111111111111111111111');
  r.commit(alice, 'initial');

  r.lines('notes.md', ['marked binary in .gitattributes', 'still text']);
  r.lines('data.txt', ['header', 'common', 'footer', 'more']);
  r.commit(alice, 'notes and data');

  r.write('data.txt', `header${NUL}\ncommon\nbinary now\n`);
  r.commit(bob, 'data becomes binary');

  r.lines('data.txt', ['new header', 'common', 'footer']);
  r.commit(carol, 'data becomes text again');

  r.rm('link').lines('link', ['link is a file now', 'second']);
  r.rm('target.md').symlink('data.txt', 'target.md');
  r.commit(bob, 'type changes');

  r.write('logo.png', `PNG${NUL}\x01\x02binary v2`);
  r.gitlink('vendor/sub', '2222222222222222222222222222222222222222');
  r.commit(carol, 'binary edit and submodule bump');

  r.mv('logo.png', 'img/logo.png');
  r.mv('blob.dat', 'blob.txt');
  r.write('blob.txt', 'a1\na2\na3\na4\na5\na6\na7\na8\nb9\n');
  r.commit(dave, 'binary renames, one becomes text');

  r.rm('link').symlink('notes.md', 'link');
  r.lines('notes.md', ['marked binary in .gitattributes', 'still text', 'edited by erin']);
  r.commit(erin, 'file back to symlink');

  // Binary → text on a merge's side branch, merged back.
  r.branch('side');
  r.write('img/logo.png', 'not binary anymore\ncommon\n');
  r.commit(bob, 'logo becomes text on side');
  r.checkout('main');
  r.lines('data.txt', ['new header', 'common', 'footer', 'main tail']);
  r.commit(alice, 'main edit');
  r.merge('side', carol);
  return r;
}

/** Renames crossing the exclusion boundary (transfer deltas), a lockfile, churn of renames. */
export function exclusions(root: string): FixtureRepo {
  const r = new FixtureRepo(root, 'exclusions');
  r.lines('src/util.js', ['u1', 'u2', 'u3', 'u4']).lines('package-lock.json', ['{', '}']);
  r.commit(alice, 'initial');

  r.mv('src/util.js', 'vendor/util.js');
  r.commit(bob, 'vendor util (pure rename)');

  r.mv('vendor/util.js', 'lib/util.ts');
  r.lines('lib/util.ts', ['u1', 'u2', 'u3 carol', 'u4']);
  r.commit(carol, 'back to sources, as TypeScript, with a change');

  r.lines('package-lock.json', ['{', '  "lockfileVersion": 3', '}']);
  r.commit(bob, 'lockfile change');
  return r;
}

/** Configured exclusions: renamed files keep their owners across both directions. */
export function configuredExclusions(root: string): FixtureRepo {
  const r = new FixtureRepo(root, 'configured-exclusions');
  r.lines('data/rows.csv', ['row 1', 'row 2', 'row 3', 'row 4'])
    .lines('src/notes.txt', ['note 1', 'note 2'])
    .lines('keys/example.pem', [
      'placeholder 1',
      'placeholder 2',
      'placeholder 3',
      'placeholder 4',
    ]);
  r.commit(alice, 'initial');

  r.mv('data/rows.csv', 'src/rows.txt');
  r.commit(bob, 'move rows to a counted path');

  r.mv('src/notes.txt', 'data/notes.csv');
  r.commit(carol, 'move notes to an excluded path');

  r.lines('keys/example.pem', [
    'placeholder 1',
    'replaced placeholder',
    'placeholder 3',
    'placeholder 4',
    'placeholder 5',
  ]);
  r.lines('src/rows.txt', ['row 1', 'row 2', 'row 3', 'row 4', 'row 5']);
  r.commit(bob, 'edit tracked rows and excluded placeholders');
  return r;
}

/** Mailmap: the analysed revision's .mailmap applies to the whole history. */
export function mailmap(root: string): { repo: FixtureRepo; beforeMailmap: string } {
  const r = new FixtureRepo(root, 'mailmap');
  const oldAlice = ['alice', 'alice@old.example'] as const;
  r.lines('a.ts', ['a1', 'a2']);
  r.commit(oldAlice, 'as old alice');
  r.lines('a.ts', ['a1', 'a2', 'a3']);
  r.commit(alice, 'as alice');
  r.branch('side');
  r.lines('b.ts', ['b1']);
  r.commit(oldAlice, 'side as old alice');
  r.checkout('main');
  const beforeMailmap = r.merge('side', bob);
  r.write('.mailmap', 'Alice <alice@example.com> <alice@old.example>\nBobby <bob@example.com>\n');
  r.commit(bob, 'add mailmap');
  return { repo: r, beforeMailmap };
}

/** Identical files with different histories renamed together: log -M pairing is ambiguous. */
export function ambiguous(root: string): FixtureRepo {
  const r = new FixtureRepo(root, 'ambiguous');
  r.lines('one.txt', ['same', 'content']);
  r.commit(alice, 'alice adds one');
  r.lines('two.txt', ['same', 'content']);
  r.commit(bob, 'bob adds two');
  r.mv('one.txt', 'x/first.txt').mv('two.txt', 'x/second.txt');
  r.commit(carol, 'rename both');
  return r;
}

const ten = Array.from({ length: 10 }, (_, i) => String(i + 1));

/** Only one destination gets the deleted source in log -M. Blame can follow it twice. */
export function splitRename(root: string, destination: string, edited: boolean): FixtureRepo {
  const r = new FixtureRepo(
    root,
    `split-${edited ? 'edited' : 'exact'}-${destination.replace('/', '-')}`,
  );
  r.lines('a.ts', ten).commit(alice, 'original');
  r.mv('a.ts', 'b.ts').lines(destination, edited ? ten.with(-1, '11') : ten);
  r.commit(bob, 'replace one file with two');
  return r;
}

/** Two R entries. Both destinations are closer to Alice's source. */
export function competing(root: string): FixtureRepo {
  const r = new FixtureRepo(root, 'competing');
  r.lines('a.ts', ten).commit(alice, 'original');
  r.lines('b.ts', ten.with(0, 'x').with(1, 'y')).commit(bob, 'similar source');
  r.mv('a.ts', 'c.ts').mv('b.ts', 'd.ts').lines('d.ts', ten.with(-1, '11'));
  r.commit(carol, 'rename both');
  return r;
}
