import { spawn as nodeSpawn } from 'node:child_process';
import { chmod, mkdir, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidBranchName, isValidProjectPath } from '@whodidwhat/core/shared';

/**
 * Hardened clone (PLAN §3). The URL is built from the allowed instance base URL and the project's
 * `path_with_namespace` (never `http_url_to_repo`); HTTPS only; the token reaches git through
 * `GIT_ASKPASS` and environment variables, never through argv, the URL or a file; no credential
 * helper, hooks, redirects, tags, LFS or submodules; stderr is classified, kept out of logs and
 * never shown to users.
 */

export type CloneErrorCode =
  | 'head_changed'
  | 'invalid_request'
  | 'protocol_refused'
  | 'clone_denied'
  | 'clone_not_found'
  | 'branch_not_found'
  | 'redirect'
  | 'repo_too_large'
  | 'disk_full'
  | 'timeout'
  | 'clone_failed';

const MESSAGES: Record<CloneErrorCode, string> = {
  head_changed: 'The cloned head differs from the checked branch.',
  invalid_request: 'The analysis request is invalid.',
  protocol_refused: 'Repositories are only cloned over HTTPS.',
  clone_denied: 'GitLab refused to let the token download the code (read_repository needed).',
  clone_not_found: 'The repository was not found on GitLab.',
  branch_not_found: 'The branch no longer exists on GitLab.',
  redirect: 'GitLab answered the clone with a redirect, which is never followed.',
  repo_too_large: 'The repository is larger than the size this server accepts.',
  disk_full: 'Not enough free disk space on the server to clone the repository.',
  timeout: 'The analysis took longer than the time limit.',
  clone_failed: 'The repository could not be cloned.',
};

/** Remote output is untrusted. Only these literals and a process exit code may reach logs. */
function cloneCause(stderr: string, spawnCode?: string) {
  if (spawnCode === 'ENOENT') return 'git_missing';
  if (spawnCode === 'ENOSPC' || /no space left on device|disk quota exceeded/i.test(stderr))
    return 'disk_full';
  if (/could not resolve (host|proxy)|name or service not known/i.test(stderr)) return 'dns';
  if (
    /SSL certificate|certificate subject name|server verification failed|certificate (verification|verify) failed|server certificate|unable to get local issuer|error setting certificate/i.test(
      stderr,
    )
  )
    return 'tls_certificate';
  if (/returned error: 429|HTTP 429/i.test(stderr)) return 'rate_limited';
  if (/returned error: 5\d\d|HTTP 5\d\d/i.test(stderr)) return 'server_5xx';
  if (/failed to connect|couldn't connect|connection refused/i.test(stderr))
    return 'connection_failed';
  if (
    /SSL_ERROR_SYSCALL|connection reset|unexpected disconnect|early EOF|recv failure|timed out|operation too slow|empty reply|connection was terminated/i.test(
      stderr,
    )
  )
    return 'connection_lost';
  return 'unknown';
}

export class CloneError extends Error {
  readonly diagnostic: string;
  constructor(
    readonly code: CloneErrorCode,
    stderr = '',
    exit: number | null = null,
    spawnCode?: string,
  ) {
    super(MESSAGES[code]);
    this.name = 'CloneError';
    const reason = code === 'clone_failed' ? 'cause=' + cloneCause(stderr, spawnCode) : '';
    this.diagnostic = Number.isInteger(exit) ? (reason + ' exit=' + String(exit)).trim() : reason;
  }
}

export interface CloneRequest {
  /** Normalized, allowed instance base URL. */
  instance: string;
  projectPath: string;
  branch: string;
  /** GitLab username of the token's user (sent with the token, as GitLab documents for HTTPS). */
  username: string;
  token: string;
}

export interface CloneOptions {
  /** Directory of this job; the bare repository is created in `<jobDir>/repo.git`. */
  jobDir: string;
  /** Directory measured for free space (the data volume). */
  volumeDir: string;
  askpassPath: string;
  signal: AbortSignal;
  maxRepoBytes: number;
  minFreeBytes: number;
  /** CA bundle for git (GIT_SSL_CAINFO). */
  caFile?: string | undefined;
  /** How often the clone's size and the free space are checked. */
  watchIntervalMs?: number;
  /** Tests: observes every spawned process (argv and environment). */
  spawn?: typeof nodeSpawn;
}

/** `GIT_ASKPASS` program: answers git's prompts from the environment of the git process only. */
const ASKPASS_SCRIPT = `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' "$WDW_GIT_USERNAME" ;;
  Password*) printf '%s\\n' "$WDW_GIT_PASSWORD" ;;
  *) exit 1 ;;
esac
`;

export async function installAskpass(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'git-askpass.sh');
  await writeFile(path, ASKPASS_SCRIPT, { mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

/** Clone URL: allowed instance base URL + encoded path segments + `.git`. HTTPS only. */
export function cloneUrl(instance: string, projectPath: string): string {
  let url: URL;
  try {
    url = new URL(instance);
  } catch {
    throw new CloneError('invalid_request');
  }
  if (url.protocol !== 'https:') throw new CloneError('protocol_refused');
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new CloneError('invalid_request');
  }
  if (!isValidProjectPath(projectPath)) throw new CloneError('invalid_request');
  const path = projectPath.split('/').map(encodeURIComponent).join('/');
  return `${instance.replace(/\/+$/, '')}/${path}.git`;
}

/** Environment of git processes: nothing inherited but PATH. */
export function baseGitEnv(home: string, caFile: string | undefined): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_PROTOCOL_FROM_USER: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    LC_ALL: 'C',
    ...(caFile ? { GIT_SSL_CAINFO: caFile } : {}),
  };
}

/** `-c` options of the clone. */
export const CLONE_CONFIG: readonly string[] = [
  'credential.helper=',
  'core.hooksPath=/dev/null',
  'http.followRedirects=false',
  'protocol.allow=never',
  'protocol.https.allow=always',
  'http.lowSpeedLimit=1000',
  'http.lowSpeedTime=120',
  'filter.lfs.required=false',
  'filter.lfs.process=',
  'filter.lfs.smudge=',
  'submodule.recurse=false',
  'fetch.recurseSubmodules=false',
  'transfer.bundleURI=false',
];

export function cloneArgs(url: string, branch: string, dest: string): string[] {
  return [
    ...CLONE_CONFIG.flatMap((c) => ['-c', c]),
    'clone',
    '--bare',
    '--single-branch',
    '--no-tags',
    '--template=',
    '--branch',
    branch,
    '--',
    url,
    dest,
  ];
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(path);
    else if (entry.isFile())
      total += await stat(path).then(
        (s) => s.size,
        () => 0,
      );
  }
  return total;
}

async function freeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
}

function classify(stderr: string): CloneErrorCode {
  if (/transport '[^']*' not allowed|unsupported protocol/i.test(stderr)) return 'protocol_refused';
  if (/returned error: 30\d|redirect/i.test(stderr)) return 'redirect';
  if (/Remote branch .* not found/i.test(stderr)) return 'branch_not_found';
  if (
    /Authentication failed|returned error: 40[13]|could not read (Username|Password)/i.test(stderr)
  )
    return 'clone_denied';
  if (/returned error: 404|repository .* not found/i.test(stderr)) return 'clone_not_found';
  return 'clone_failed';
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(
  spawn: typeof nodeSpawn,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal: AbortSignal,
  onSpawn?: (kill: () => void) => void,
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    onSpawn?.(kill);
    const onAbort = () => kill();
    signal.addEventListener('abort', onAbort, { once: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      if (stdout.length < 65536) stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 65536) stderr += c.toString('utf8');
    });
    child.once('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Clones `request.branch` into `<jobDir>/repo.git` and returns the cloned head sha: the analysis
 * runs on exactly that commit. On failure the clone directory is removed and a CloneError with a
 * user-facing message and a fixed diagnostic is thrown.
 */
export async function hardenedClone(
  request: CloneRequest,
  opts: CloneOptions,
): Promise<{ gitDir: string; sha: string }> {
  if (!isValidBranchName(request.branch) || !/^[\w.-]{1,255}$/.test(request.username)) {
    throw new CloneError('invalid_request');
  }
  const url = cloneUrl(request.instance, request.projectPath);
  const spawn = opts.spawn ?? nodeSpawn;
  await mkdir(opts.jobDir, { recursive: true, mode: 0o700 });
  const home = join(opts.jobDir, 'home');
  await mkdir(home, { mode: 0o700 });
  const gitDir = join(opts.jobDir, 'repo.git');

  if ((await freeBytes(opts.volumeDir)) < opts.minFreeBytes) throw new CloneError('disk_full');

  const env: NodeJS.ProcessEnv = {
    ...baseGitEnv(home, opts.caFile),
    GIT_ASKPASS: opts.askpassPath,
    WDW_GIT_USERNAME: request.username,
    WDW_GIT_PASSWORD: request.token,
  };
  let limit: CloneErrorCode | null = null;
  let killClone: (() => void) | undefined;
  const watcher = setInterval(() => {
    void (async () => {
      if (limit !== null) return;
      const [size, free] = await Promise.all([
        dirSize(gitDir),
        freeBytes(opts.volumeDir).catch(() => Infinity),
      ]);
      if (size > opts.maxRepoBytes) limit = 'repo_too_large';
      else if (free < opts.minFreeBytes) limit = 'disk_full';
      if (limit !== null) killClone?.();
    })();
  }, opts.watchIntervalMs ?? 1000);
  let result: Run;
  try {
    result = await run(
      spawn,
      cloneArgs(url, request.branch, gitDir),
      env,
      opts.jobDir,
      opts.signal,
      (k) => {
        killClone = k;
      },
    );
  } catch (err) {
    await rm(gitDir, { recursive: true, force: true });
    throw new CloneError('clone_failed', '', null, (err as NodeJS.ErrnoException).code);
  } finally {
    clearInterval(watcher);
    // The token is only needed by the clone: drop the environment that holds it.
    delete env.WDW_GIT_PASSWORD;
  }
  if (limit === null && result.code === 0) {
    // A fast clone can finish between two measurements: measure once more.
    if ((await dirSize(gitDir)) > opts.maxRepoBytes) limit = 'repo_too_large';
    else if ((await freeBytes(opts.volumeDir).catch(() => Infinity)) < opts.minFreeBytes)
      limit = 'disk_full';
  }
  const failure: CloneErrorCode | null = opts.signal.aborted
    ? 'timeout'
    : (limit ?? (result.code === 0 ? null : classify(result.stderr)));
  if (failure !== null) {
    await rm(gitDir, { recursive: true, force: true });
    throw new CloneError(failure, result.stderr, result.code);
  }

  const head = await run(
    spawn,
    [
      '--git-dir',
      gitDir,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `refs/heads/${request.branch}^{commit}`,
    ],
    baseGitEnv(home, undefined),
    opts.jobDir,
    opts.signal,
  );
  const sha = head.stdout.trim();
  if (head.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
    await rm(gitDir, { recursive: true, force: true });
    throw new CloneError('clone_failed', head.stderr, head.code);
  }
  return { gitDir, sha };
}
