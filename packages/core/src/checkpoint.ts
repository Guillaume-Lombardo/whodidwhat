import { createHash, randomBytes } from 'node:crypto';
import { ByteReader } from './git/byteReader.js';
import { CHURN_FORMAT, lsTreeArgs, type GitContext } from './git/commands.js';
import { isRegularMode, readCommitHeader } from './git/logParser.js';
import { runGit, streamGit } from './git/process.js';
import { IdentityTable } from './identities.js';
import type { Replay, ReplayCommitEvent, ReplayPrefix } from './replay.js';
import type { ChurnDayRow, Identity } from './types.js';
import { ALGO_VERSION } from './version.js';

export const CHECKPOINT_LIMIT = 8 * 1024 * 1024;
const FORMAT = 2;

export interface CheckpointOptions {
  scope: string;
  input: readonly string[];
  /** Called with a complete snapshot, or null when it exceeds the budget. */
  save: (payload: string | null, final: boolean) => Promise<void>;
  report: (reason: string) => void;
}

interface Compatibility {
  format: number;
  scope: string;
  algorithm: number;
  git: string;
  rules: string;
  objectFormat: string;
  mailmap: string;
}

type Event = Omit<ReplayCommitEvent, 'newIdentities'> & { identityCount: number };
type Churn = { rows: ChurnDayRow[]; commits: number };
interface Snapshot {
  key: Compatibility;
  salt: string;
  authors: string[];
  events: Event[];
  files: [string, readonly number[]][];
  fileCount: number;
  blames: number;
  probes: string[];
  churn?: Churn;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function checkpointScope(instance: string, projectId: number, branch: string): string {
  return digest(JSON.stringify([instance, projectId, branch]));
}

function authorKey(salt: string, name: string, email: string): string {
  return digest(JSON.stringify([salt, name, email]));
}

function pathKey(salt: string, path: string): string {
  return createHash('sha256').update(salt).update(path, 'latin1').digest('hex');
}

export async function compatibility(
  ctx: GitContext,
  scope: string,
  git: string,
  rules: string,
  objectFormat: string,
): Promise<Compatibility> {
  const shallow = await runGit(ctx, ['rev-parse', '--is-shallow-repository']);
  if (shallow.toString().trim() !== 'false') throw new Error('incomplete history');
  // Empty output means absent. Include mode and object id, also for non-regular entries.
  const mailmap = digest(
    (await runGit(ctx, ['ls-tree', '-z', ctx.sha, '--', '.mailmap'])).toString(),
  );
  return { format: FORMAT, scope, algorithm: ALGO_VERSION, git, rules, objectFormat, mailmap };
}

class Invalid extends Error {}

async function recoverFiles(ctx: GitContext, sha: string, data: Snapshot, count: number) {
  const pending = new Map(data.files);
  const files = new Map<string, number[]>();
  if (pending.size !== data.files.length || pending.size !== data.fileCount)
    throw new Invalid('incomplete path index');
  const { child, exited } = streamGit(ctx, lsTreeArgs(sha));
  const reader = new ByteReader(child.stdout);
  try {
    while ((await reader.peek()) !== -1) {
      const entry = (await reader.readUntil(0))?.toString('latin1') ?? '';
      if (!isRegularMode(parseInt(entry, 8))) continue;
      const path = entry.slice(entry.indexOf('\t') + 1);
      const key = pathKey(data.salt, path);
      const owners = pending.get(key);
      if (!owners) continue;
      if (!owners.every((id) => Number.isSafeInteger(id) && id >= 0 && id < count))
        throw new Invalid('invalid owner');
      files.set(path, [...owners]);
      pending.delete(key);
    }
    await exited;
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  if (pending.size) throw new Invalid('missing path');
  return files;
}

/** Recover names from the authorised clone. The new head can interleave old and new
 * topics, so churn-only ids must follow the full log's order, even for empty commits. */
async function recoverAuthors(ctx: GitContext, data: Snapshot) {
  const authors = new Map<string, [string, string]>();
  const churnOrder = new Set<string>();
  const { child, exited } = streamGit(ctx, ['log', '-z', CHURN_FORMAT, ctx.sha, '--']);
  const reader = new ByteReader(child.stdout);
  let commits = 0;
  try {
    for (;;) {
      const h = await readCommitHeader(reader, false);
      if (!h) break;
      const key = authorKey(data.salt, h.authorName, h.authorEmail);
      authors.set(key, [h.authorName, h.authorEmail]);
      if (h.parents.length < 2) {
        churnOrder.add(key);
        commits++;
      }
    }
    await exited;
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  const saved = data.authors.map((key) => {
    const author = authors.get(key);
    if (!author) throw new Invalid('unknown author');
    return author;
  });
  return { saved, commits, order: [...churnOrder].map((key) => authors.get(key)!) };
}

export async function restore(
  ctx: GitContext,
  key: Compatibility,
  options: CheckpointOptions,
  total: number,
) {
  if (!options.input.length) return;
  const candidates: Snapshot[] = [];
  const reasons: string[] = [];
  const reject = (err: unknown) =>
    reasons.push(err instanceof Invalid ? err.message : 'unreadable checkpoint');
  for (const input of options.input) {
    try {
      const text = input.slice(64);
      if (Buffer.byteLength(input) > CHECKPOINT_LIMIT || digest(text) !== input.slice(0, 64))
        throw new Invalid('checksum');
      const data = JSON.parse(text) as Snapshot;
      for (const k of Object.keys(key) as (keyof Compatibility)[]) {
        if (data.key[k] !== key[k]) throw new Invalid(k);
      }
      const last = data.events.at(-1);
      if (!last || last.commit.idx + 1 !== data.events.length || data.events.length > total)
        throw new Invalid('prefix length');
      candidates.push(data);
    } catch (err) {
      reject(err);
    }
  }
  // An interrupted forced refresh can be shorter than the last published analysis.
  candidates.sort(
    (a, b) => b.events.length - a.events.length || Number(!!b.churn) - Number(!!a.churn),
  );
  for (const data of candidates) {
    try {
      const result = await recover(ctx, data, total);
      if (reasons.length) options.report(`checkpoint rejected: ${reasons.join(', ')}`);
      options.report(`reused ${String(result.events.length)} commits`);
      return result;
    } catch (err) {
      reject(err);
    }
  }
  options.report(`full replay: ${reasons.join(', ')}`);
}

async function recover(ctx: GitContext, data: Snapshot, total: number) {
  const last = data.events.at(-1)!;
  // Compare every recorded sha, including the root, also excluding shallow/grafted prefixes.
  const chain = (await runGit(ctx, ['rev-list', '--reverse', '--first-parent', ctx.sha]))
    .toString()
    .trim()
    .split('\n');
  if (
    chain.length !== total ||
    !data.events.every(({ commit }, i) => commit.idx === i && commit.sha === chain[i])
  )
    throw new Invalid('first-parent history');
  const files = await recoverFiles(ctx, last.commit.sha, data, last.identityCount);
  const authors = await recoverAuthors(ctx, data);
  const identities = new IdentityTable();
  const events: ReplayCommitEvent[] = [];
  for (const { commit, deltas, identityCount } of data.events) {
    while (identities.list.length < identityCount) {
      const id = identities.list.length;
      if (identities.intern(...authors.saved[id]!) !== id) throw new Invalid('duplicate author');
    }
    if (identityCount !== identities.list.length || !Array.isArray(deltas))
      throw new Invalid('incomplete event');
    events.push({ commit, deltas, newIdentities: identities.drain() });
  }
  if (!Array.isArray(data.probes) || !Number.isSafeInteger(data.blames) || data.blames < 0)
    throw new Invalid('incomplete counters');
  const prefix: ReplayPrefix = {
    tip: last.commit,
    files,
    probes: data.probes,
    blames: data.blames,
    merges: events.filter((e) => e.commit.isMerge).length,
  };
  const churn = data.churn;
  if (
    churn &&
    (!Array.isArray(churn.rows) ||
      !Number.isSafeInteger(churn.commits) ||
      churn.commits < 0 ||
      churn.commits > authors.commits ||
      !churn.rows.every((r) => authors.saved[r.identityId]))
  )
    throw new Invalid('incomplete churn');

  return {
    events,
    identities,
    prefix,
    churn: churn && {
      total: authors.commits,
      remap() {
        for (const [name, email] of authors.order) identities.intern(name, email);
        const ids = authors.saved.map(([name, email]) => identities.intern(name, email));
        return {
          sha: last.commit.sha,
          commits: churn.commits,
          rows: churn.rows.map((row) => ({ ...row, identityId: ids[row.identityId]! })),
        };
      },
    },
  };
}

/** Bound prefix buffering independently of the size of the repository. */
export class Recorder {
  private events: Event[] = [];
  private bytes = 0;
  constructor(
    private key: Compatibility,
    private options: CheckpointOptions,
  ) {}

  append({ commit, deltas, newIdentities }: ReplayCommitEvent) {
    if (this.bytes > CHECKPOINT_LIMIT) return;
    const identityCount = (this.events.at(-1)?.identityCount ?? 0) + newIdentities.length;
    const event = { commit, deltas, identityCount };
    this.bytes += Buffer.byteLength(JSON.stringify(event));
    if (this.bytes > CHECKPOINT_LIMIT) this.events = [];
    else this.events.push(event);
  }

  async write(replay: Replay, identities: Identity[], churn?: Churn) {
    const payload = this.encode(replay, identities, churn);
    if (payload === null) this.options.report('checkpoint size limit');
    await this.options.save(payload, !!churn);
  }

  private encode(replay: Replay, identities: Identity[], churn?: Churn): string | null {
    let budget =
      CHECKPOINT_LIMIT -
      this.bytes -
      identities.length * 64 -
      replay.probes.size * 40 -
      (churn?.rows.length ?? 0) * 64;
    if (budget < 0) return null;
    const salt = randomBytes(16).toString('hex');
    const files: Snapshot['files'] = [];
    for (const [path, owners] of replay.snapshot()) {
      budget -= 64 + owners.length * 2;
      if (budget < 0) return null;
      files.push([pathKey(salt, path), owners]);
    }
    const data: Snapshot = {
      key: this.key,
      salt,
      authors: identities.map((i) => authorKey(salt, i.name, i.email)),
      events: this.events,
      files,
      fileCount: replay.snapshot().size,
      probes: [...replay.probes],
      blames: replay.stats.blames,
      churn,
    };
    const text = JSON.stringify(data);
    return Buffer.byteLength(text) + 64 > CHECKPOINT_LIMIT ? null : digest(text) + text;
  }
}
