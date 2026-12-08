import { blameForOracle } from './git/blame.js';
import { BlobProbe } from './git/catFile.js';
import { lsTreeArgs, type GitContext } from './git/commands.js';
import { isRegularMode } from './git/logParser.js';
import { Limiter, runGit } from './git/process.js';
import type { IdentityTable } from './identities.js';

export interface OwnershipMismatch {
  path: string;
  /** 1-based line, or 0 for a file-level mismatch (tracked set or line count). */
  line: number;
  expected: string;
  actual: string;
}

export interface VerifyResult {
  sha: string;
  files: number;
  lines: number;
  /** Total number of mismatching lines/files; `mismatches` holds the first ones. */
  mismatchCount: number;
  mismatches: OwnershipMismatch[];
}

/** Text regular files of a commit's tree, as binary-string paths. */
async function trackedFiles(ctx: GitContext, sha: string, probe: BlobProbe): Promise<string[]> {
  const out = await runGit(ctx, lsTreeArgs(sha));
  const files: { path: string; blob: string }[] = [];
  let pos = 0;
  while (pos < out.length) {
    const end = out.indexOf(0, pos);
    const entry = out.subarray(pos, end === -1 ? out.length : end).toString('latin1');
    pos = end === -1 ? out.length : end + 1;
    const tab = entry.indexOf('\t');
    const [mode = '', type = '', blob = ''] = entry.slice(0, tab).split(' ');
    if (type === 'blob' && isRegularMode(parseInt(mode, 8)))
      files.push({ path: entry.slice(tab + 1), blob });
  }
  const binary = await Promise.all(files.map((f) => probe.isBinary(f.blob)));
  return files.filter((_, i) => !binary[i]).map((f) => f.path);
}

const MAX_REPORTED = 50;

/**
 * Oracle: compares the replay ownership at `sha` with `git blame --porcelain <sha>` (full history,
 * no --first-parent) for every text file and line.
 */
export async function verifyOwnership(
  ctx: GitContext,
  sha: string,
  owners: ReadonlyMap<string, readonly number[]>,
  identities: IdentityTable,
  /** Blame concurrency, or a limiter shared with the replay. */
  concurrency: number | Limiter,
): Promise<VerifyResult> {
  const probe = new BlobProbe(ctx);
  const mismatches: OwnershipMismatch[] = [];
  let mismatchCount = 0;
  const report = (m: OwnershipMismatch): void => {
    mismatchCount++;
    if (mismatches.length < MAX_REPORTED) mismatches.push(m);
  };
  // The oracle never adds identities to the replay's table: unknown authors get negative ids.
  const unknown: string[] = [];
  const lookup = (name: string, email: string): number => {
    const id = identities.lookup(name, email);
    if (id !== undefined) return id;
    const label = `${name} <${email}>`;
    let i = unknown.indexOf(label);
    if (i === -1) i = unknown.push(label) - 1;
    return -1 - i;
  };
  const who = (id: number | undefined): string => {
    if (id === undefined) return '(none)';
    if (id < 0) return `${unknown[-1 - id] ?? '?'} (unknown to replay)`;
    const identity = identities.list[id];
    return identity ? `${identity.name} <${identity.email}>` : `#${String(id)}`;
  };
  try {
    const expectedFiles = await trackedFiles(ctx, sha, probe);
    const expectedSet = new Set(expectedFiles);
    for (const path of owners.keys()) {
      if (!expectedSet.has(path))
        report({ path, line: 0, expected: '(not a text file)', actual: 'tracked' });
    }
    const limiter =
      concurrency instanceof Limiter ? concurrency : new Limiter(Math.max(1, concurrency));
    let lines = 0;
    await Promise.all(
      expectedFiles.map((path) =>
        limiter.run(async () => {
          const expected = await blameForOracle(ctx, sha, path, lookup);
          lines += expected.length;
          const actual = owners.get(path);
          if (!actual) {
            report({ path, line: 0, expected: 'tracked', actual: '(not tracked)' });
            return;
          }
          if (actual.length !== expected.length) {
            report({
              path,
              line: 0,
              expected: `${String(expected.length)} lines`,
              actual: `${String(actual.length)} lines`,
            });
          }
          const n = Math.min(actual.length, expected.length);
          for (let i = 0; i < n; i++) {
            if (actual[i] !== expected[i])
              report({ path, line: i + 1, expected: who(expected[i]), actual: who(actual[i]) });
          }
        }),
      ),
    );
    mismatches.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
    return { sha, files: expectedFiles.length, lines, mismatchCount, mismatches };
  } finally {
    await probe.close();
  }
}
