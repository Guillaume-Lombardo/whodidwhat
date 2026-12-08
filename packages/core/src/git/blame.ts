import { oracleBlameArgs, replayBlameArgs, type GitContext } from './commands.js';
import { runGit } from './process.js';

/** Interns a (mailmapped) author into an identity id. */
export type InternIdentity = (name: string, email: string) => number;

const HEADER_RE = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+)(?: (\d+))?$/;

function stripAngles(mail: string): string {
  return mail.startsWith('<') && mail.endsWith('>') ? mail.slice(1, -1) : mail;
}

function splitLines(out: Buffer): string[] {
  // Keys are ASCII; author values are UTF-8 (git re-encodes to i18n.logOutputEncoding).
  const text = out.toString('utf8');
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Tracks per-commit authors as they appear in blame output. */
class AuthorTable {
  private readonly names = new Map<string, string>();
  private readonly mails = new Map<string, string>();
  private readonly ids = new Map<string, number>();

  constructor(private readonly intern: InternIdentity) {}

  meta(sha: string, line: string): void {
    if (line.startsWith('author ')) this.names.set(sha, line.slice(7));
    else if (line.startsWith('author-mail ')) this.mails.set(sha, stripAngles(line.slice(12)));
  }

  identity(sha: string): number {
    let id = this.ids.get(sha);
    if (id === undefined) {
      const name = this.names.get(sha);
      const mail = this.mails.get(sha);
      if (name === undefined || mail === undefined) throw new Error(`blame: no author for ${sha}`);
      id = this.intern(name, mail);
      this.ids.set(sha, id);
    }
    return id;
  }
}

function checkComplete(owners: (number | undefined)[], what: string): number[] {
  for (let i = 0; i < owners.length; i++) {
    if (owners[i] === undefined) throw new Error(`${what}: line ${String(i + 1)} not blamed`);
  }
  return owners as number[];
}

/** Parses `git blame --incremental` output into an owner per line. */
export function parseIncrementalBlame(out: Buffer, intern: InternIdentity): number[] {
  const authors = new AuthorTable(intern);
  const ranges: [sha: string, final: number, count: number][] = [];
  let current: string | undefined;
  for (const line of splitLines(out)) {
    if (current === undefined) {
      const m = HEADER_RE.exec(line);
      if (!m || m[4] === undefined) throw new Error(`blame --incremental: bad header "${line}"`);
      current = m[1] ?? '';
      ranges.push([current, Number(m[3]), Number(m[4])]);
    } else if (line.startsWith('filename ')) {
      current = undefined;
    } else {
      authors.meta(current, line);
    }
  }
  const owners: (number | undefined)[] = [];
  for (const [sha, final, count] of ranges) {
    const id = authors.identity(sha);
    for (let i = 0; i < count; i++) owners[final - 1 + i] = id;
  }
  return checkComplete(owners, 'blame --incremental');
}

/** Parses `git blame --porcelain` output into an owner per line (oracle). */
export function parsePorcelainBlame(out: Buffer, intern: InternIdentity): number[] {
  const authors = new AuthorTable(intern);
  const lineSha: (string | undefined)[] = [];
  let current: string | undefined;
  let final = 0;
  for (const line of splitLines(out)) {
    if (line.startsWith('\t')) {
      if (current === undefined) throw new Error('blame --porcelain: content before header');
      lineSha[final - 1] = current;
      current = undefined;
      continue;
    }
    if (current === undefined) {
      const m = HEADER_RE.exec(line);
      if (!m) throw new Error(`blame --porcelain: bad header "${line}"`);
      current = m[1] ?? '';
      final = Number(m[3]);
    } else {
      authors.meta(current, line);
    }
  }
  const owners = lineSha.map((sha) => (sha === undefined ? undefined : authors.identity(sha)));
  return checkComplete(owners, 'blame --porcelain');
}

/**
 * Owners with authors kept local to one blame, so concurrent blames do not intern identities in
 * a nondeterministic order; the replay interns `authors` when it applies the result.
 */
export interface LocalOwners {
  authors: [name: string, email: string][];
  lines: number[];
}

export async function blameForReplay(
  ctx: GitContext,
  commit: string,
  path: string,
): Promise<LocalOwners> {
  const out = await runGit(ctx, replayBlameArgs(commit), path);
  const authors: [string, string][] = [];
  const index = new Map<string, number>();
  const lines = parseIncrementalBlame(out, (name, email) => {
    const key = `${name}\0${email}`;
    let i = index.get(key);
    if (i === undefined) {
      i = authors.length;
      authors.push([name, email]);
      index.set(key, i);
    }
    return i;
  });
  return { authors, lines };
}

export async function blameForOracle(
  ctx: GitContext,
  commit: string,
  path: string,
  intern: InternIdentity,
): Promise<number[]> {
  return parsePorcelainBlame(await runGit(ctx, oracleBlameArgs(commit), path), intern);
}
