import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { gitConfigArgs, gitEnv, type GitContext } from './commands.js';

export class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

function isUtf8(bytes: Buffer): boolean {
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

/**
 * Builds the argv for `git <args> -- <path>`. Node can only pass valid UTF-8 strings as
 * arguments, so a non-UTF-8 path is passed through `sh` as printf octal escapes.
 */
function buildArgv(
  ctx: GitContext,
  args: string[],
  path?: string,
): { file: string; argv: string[] } {
  const base = [`--git-dir=${ctx.gitDir}`, ...gitConfigArgs(ctx), ...args];
  if (path === undefined) return { file: 'git', argv: base };
  const bytes = Buffer.from(path, 'latin1');
  if (isUtf8(bytes)) return { file: 'git', argv: [...base, '--', bytes.toString('utf8')] };
  let escaped = '';
  for (const b of bytes) escaped += `\\0${b.toString(8).padStart(3, '0')}`;
  // The trailing "x" protects a path ending with a newline from command substitution.
  const script = 'p=$(printf "%b" "$1"; printf x); p=${p%x}; shift; exec git "$@" -- "$p"';
  return { file: 'sh', argv: ['-c', script, 'sh', escaped, ...base] };
}

export function spawnGit(
  ctx: GitContext,
  args: string[],
  path?: string,
): ChildProcessWithoutNullStreams {
  const { file, argv } = buildArgv(ctx, args, path);
  return spawn(file, argv, { env: gitEnv(ctx), stdio: ['pipe', 'pipe', 'pipe'] });
}

const STDERR_LIMIT = 4096;

function collectStderr(child: ChildProcessWithoutNullStreams): () => string {
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8');
  });
  return () => stderr.slice(0, STDERR_LIMIT).trim();
}

/** Waits for a child to exit; rejects with a GitError on a non-zero exit. */
export function waitForExit(
  child: ChildProcessWithoutNullStreams,
  what: string,
  stderr: () => string = collectStderr(child),
): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new GitError(
            `${what} failed (${signal ?? `exit ${String(code)}`}): ${stderr()}`,
            code,
            stderr(),
          ),
        );
    });
  });
}

/** Runs a git command to completion and returns its stdout. */
export async function runGit(ctx: GitContext, args: string[], path?: string): Promise<Buffer> {
  const child = spawnGit(ctx, args, path);
  child.stdin.end();
  const stderr = collectStderr(child);
  const chunks: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => chunks.push(c));
  await waitForExit(child, `git ${args[0] ?? ''}`, stderr);
  return Buffer.concat(chunks);
}

/** Runs a streaming git command: returns the child and a promise for its successful exit. */
export function streamGit(
  ctx: GitContext,
  args: string[],
): { child: ChildProcessWithoutNullStreams; exited: Promise<void> } {
  const child = spawnGit(ctx, args);
  child.stdin.end();
  const exited = waitForExit(child, `git ${args[0] ?? ''}`);
  exited.catch(() => undefined);
  return { child, exited };
}

/** Bounded-concurrency limiter. */
export class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    // A released slot is handed over to the next waiter, so `active` never exceeds `max`.
    if (this.active < this.max) this.active++;
    else await new Promise<void>((r) => this.waiting.push(r));
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}
