import { createHash } from 'node:crypto';

/**
 * Every git invocation of the engine, the churn pass and the oracle is built here, so the exact
 * commands are fixed in one place and fingerprinted (see ALGO_FINGERPRINTS in ../version.ts).
 */

export const EMPTY_TREE: Readonly<Record<string, string>> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};

/** git's default core.bigFileThreshold (512 MiB), pinned: larger blobs are binary for git. */
export const BIG_FILE_THRESHOLD = 512 * 1024 * 1024;

/** Diff algorithm shared by the replay diff, churn numstat and blame. */
export const DIFF_ALGORITHM = 'myers';

/** Context of one analysis: the repository and the analysed (immutable) commit. */
export interface GitContext {
  /** Path to the bare repository. */
  gitDir: string;
  /** Analysed commit sha; its `.mailmap` is applied to all history. */
  sha: string;
  /** Empty tree id for the repository's object format (attribute source). */
  emptyTree: string;
  /** Empty directory used as HOME / XDG_CONFIG_HOME. */
  emptyHome: string;
}

/** Process environment for every git command: nothing inherited but PATH. */
export function gitEnv(ctx: Pick<GitContext, 'emptyTree' | 'emptyHome'>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: ctx.emptyHome,
    XDG_CONFIG_HOME: ctx.emptyHome,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_ATTR_SOURCE: ctx.emptyTree,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    TZ: 'UTC',
  };
}

/**
 * `-c` overrides placed before the subcommand. They neutralise repository config that could
 * change the output (the bare repo's own config is still read) and fix the shared settings.
 */
export function gitConfigArgs(ctx: Pick<GitContext, 'sha' | 'emptyTree'>): string[] {
  const config: [string, string][] = [
    ['core.quotePath', 'false'],
    ['core.bigFileThreshold', String(BIG_FILE_THRESHOLD)],
    ['core.attributesFile', '/dev/null'],
    ['attr.tree', ctx.emptyTree],
    ['mailmap.blob', `${ctx.sha}:.mailmap`],
    ['mailmap.file', ''],
    ['diff.renameLimit', '0'],
    ['diff.renames', 'true'],
    ['diff.algorithm', DIFF_ALGORITHM],
    ['diff.indentHeuristic', 'true'],
    ['diff.interHunkContext', '0'],
    ['diff.relative', 'false'],
    ['diff.noprefix', 'false'],
    ['diff.mnemonicPrefix', 'false'],
    ['diff.external', ''],
    ['diff.colorMoved', 'no'],
    ['diff.suppressBlankEmpty', 'false'],
    ['log.showSignature', 'false'],
    ['log.showRoot', 'true'],
    ['log.follow', 'false'],
    ['log.decorate', 'false'],
    ['blame.ignoreRevsFile', ''],
    ['blame.markIgnoredLines', 'false'],
    ['blame.markUnblamableLines', 'false'],
    ['i18n.logOutputEncoding', 'UTF-8'],
    ['color.ui', 'never'],
  ];
  return config.flatMap(([k, v]) => ['-c', `${k}=${v}`]);
}

const DIFF_FLAGS = [
  '-O/dev/null',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  `--diff-algorithm=${DIFF_ALGORITHM}`,
  '--indent-heuristic',
];

/** Header of each commit in log output: \x01 sha \x02 parents \x02 at \x02 ct \x02 aN \x02 aE \0 */
export const LOG_FORMAT = '--format=%x01%H%x02%P%x02%at%x02%ct%x02%aN%x02%aE';
export const CHURN_FORMAT = '--format=%x01%H%x02%P%x02%at%x02%aN%x02%aE';

/** First-parent replay: raw entries (-z, exact paths/modes) + zero-context hunks. */
export function replayLogArgs(sha: string): string[] {
  return [
    'log',
    '--first-parent',
    '--reverse',
    '--root',
    '--diff-merges=first-parent',
    '-M',
    '--raw',
    '-p',
    '-U0',
    '-z',
    '--no-abbrev',
    ...DIFF_FLAGS,
    LOG_FORMAT,
    sha,
    '--',
  ];
}

/** Churn: every non-merge commit reachable from the analysed sha. */
export function churnLogArgs(sha: string): string[] {
  return [
    'log',
    '--no-merges',
    '--root',
    '-M',
    '--raw',
    '--numstat',
    '-z',
    '--no-abbrev',
    ...DIFF_FLAGS,
    CHURN_FORMAT,
    sha,
    '--',
  ];
}

/** Full-file blame used by the replay for merges, competing renames and binary → text transitions. */
export function replayBlameArgs(sha: string): string[] {
  return ['blame', '--incremental', ...BLAME_FLAGS, sha];
}

/** Oracle blame (porcelain, full history, no --first-parent). */
export function oracleBlameArgs(sha: string): string[] {
  return ['blame', '--porcelain', ...BLAME_FLAGS, sha];
}

const BLAME_FLAGS = [`--diff-algorithm=${DIFF_ALGORITHM}`, '--indent-heuristic'];

export const CAT_FILE_ARGS = ['cat-file', '--batch'];

export function lsTreeArgs(sha: string): string[] {
  return ['ls-tree', '-r', '-z', '--full-tree', sha];
}

/** Binary heuristic window, as in git's buffer_is_binary(). */
export const BINARY_PROBE_BYTES = 8000;

/** Fingerprint of the command specification, compared against ALGO_FINGERPRINTS. */
export function gitCommandSpecFingerprint(): string {
  const sample = { sha: '<sha>', emptyTree: '<empty-tree>', emptyHome: '<home>' };
  const spec = {
    env: gitEnv(sample),
    config: gitConfigArgs(sample),
    replay: replayLogArgs('<sha>'),
    churn: churnLogArgs('<sha>'),
    blame: replayBlameArgs('<sha>'),
    oracle: oracleBlameArgs('<sha>'),
    catFile: CAT_FILE_ARGS,
    lsTree: lsTreeArgs('<sha>'),
    binaryProbe: BINARY_PROBE_BYTES,
    bigFileThreshold: BIG_FILE_THRESHOLD,
  };
  const { PATH: _path, ...env } = spec.env;
  return createHash('sha256')
    .update(JSON.stringify({ ...spec, env }))
    .digest('hex')
    .slice(0, 16);
}
