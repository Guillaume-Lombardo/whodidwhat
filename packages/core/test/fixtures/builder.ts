import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type Person = readonly [name: string, email: string];

export const people = {
  alice: ['Alice', 'alice@example.com'],
  bob: ['Bob', 'bob@example.com'],
  carol: ['Carol', 'carol@example.com'],
  dave: ['Dave', 'dave@example.com'],
  erin: ['Erin', 'erin@example.com'],
} as const satisfies Record<string, Person>;

/** A path given as text or raw bytes (non-UTF-8 names). */
export type FixturePath = string | Buffer;

const START = Date.UTC(2024, 0, 1, 9, 0, 0) / 1000;

/**
 * Scripted, deterministic fixture repository: fixed identities, fixed dates (one hour per commit),
 * isolated git configuration. `bare()` returns a bare clone, analysed exactly like production.
 */
export class FixtureRepo {
  readonly work: string;
  private tick = 0;

  constructor(
    private readonly root: string,
    readonly name: string,
  ) {
    this.work = join(root, `${name}.work`);
    mkdirSync(this.work, { recursive: true });
    this.git(['init', '-q', '-b', 'main']);
  }

  private env(author: Person = people.alice, committer: Person = author): NodeJS.ProcessEnv {
    const date = `@${String(START + this.tick * 3600)} +0000`;
    return {
      PATH: process.env.PATH,
      HOME: this.root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      LC_ALL: 'C',
      TZ: 'UTC',
      GIT_AUTHOR_NAME: author[0],
      GIT_AUTHOR_EMAIL: author[1],
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: committer[0],
      GIT_COMMITTER_EMAIL: committer[1],
      GIT_COMMITTER_DATE: date,
    };
  }

  git(args: string[], opts: { author?: Person; allowFail?: boolean } = {}): string {
    try {
      return execFileSync(
        'git',
        ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
        {
          cwd: this.work,
          env: this.env(opts.author),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (err) {
      if (opts.allowFail) return '';
      throw err;
    }
  }

  private abs(path: FixturePath): string | Buffer {
    return typeof path === 'string'
      ? join(this.work, path)
      : Buffer.concat([Buffer.from(`${this.work}/`), path]);
  }

  write(path: FixturePath, content: string | Buffer): this {
    const abs = this.abs(path);
    if (typeof abs === 'string') mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return this;
  }

  /** Writes lines joined by "\n" with a final newline. */
  lines(path: FixturePath, lines: string[]): this {
    return this.write(path, `${lines.join('\n')}\n`);
  }

  rm(path: FixturePath): this {
    rmSync(this.abs(path), { recursive: true, force: true });
    return this;
  }

  mv(from: string, to: string): this {
    mkdirSync(dirname(join(this.work, to)), { recursive: true });
    renameSync(join(this.work, from), join(this.work, to));
    return this;
  }

  symlink(target: string, path: string): this {
    symlinkSync(target, join(this.work, path));
    return this;
  }

  chmod(path: string, mode: number): this {
    chmodSync(join(this.work, path), mode);
    return this;
  }

  /** Records a submodule (gitlink 160000) without cloning anything. */
  gitlink(path: string, sha: string): this {
    mkdirSync(join(this.work, path), { recursive: true });
    this.git(['update-index', '--add', '--cacheinfo', `160000,${sha},${path}`]);
    return this;
  }

  commit(author: Person, message: string, opts: { allowEmpty?: boolean } = {}): string {
    this.tick++;
    this.git(['add', '-A']);
    this.git(
      ['commit', '-q', '--no-verify', ...(opts.allowEmpty ? ['--allow-empty'] : []), '-m', message],
      {
        author,
      },
    );
    return this.head();
  }

  head(): string {
    return this.git(['rev-parse', 'HEAD']).trim();
  }

  branch(name: string, from?: string): this {
    this.git(['checkout', '-q', '-b', name, ...(from ? [from] : [])]);
    return this;
  }

  checkout(name: string): this {
    this.git(['checkout', '-q', name]);
    return this;
  }

  /**
   * Merges `branch` into the current branch as `merger`. If the merge conflicts, `resolve` is
   * called to fix the work tree before the merge commit is created.
   */
  merge(
    branch: string,
    merger: Person,
    opts: { ff?: boolean; resolve?: (repo: FixtureRepo) => void } = {},
  ): string {
    this.tick++;
    const args = [
      'merge',
      '-q',
      opts.ff ? '--ff-only' : '--no-ff',
      '-m',
      `Merge branch '${branch}'`,
      branch,
    ];
    const before = this.head();
    this.git(args, { author: merger, allowFail: true });
    if (this.head() === before) {
      if (!opts.resolve) throw new Error(`merge of ${branch} failed without a resolver`);
      opts.resolve(this);
      this.git(['add', '-A']);
      this.git(['commit', '-q', '--no-verify', '--no-edit'], { author: merger });
    }
    return this.head();
  }

  /** `git merge --squash` then one commit by `author`. */
  squash(branch: string, author: Person): string {
    this.git(['merge', '-q', '--squash', branch], { author });
    return this.commit(author, `Squashed ${branch}`);
  }

  /** Bare clone of the main branch, as the worker would analyse it. */
  bare(): string {
    const path = join(this.root, `${this.name}.git`);
    rmSync(path, { recursive: true, force: true });
    execFileSync(
      'git',
      ['clone', '-q', '--bare', '--single-branch', '--branch', 'main', this.work, path],
      {
        env: this.env(),
        stdio: 'ignore',
      },
    );
    return path;
  }
}
