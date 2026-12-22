import { blameForReplay, type LocalOwners } from './git/blame.js';
import { ByteReader } from './git/byteReader.js';
import { BlobProbe } from './git/catFile.js';
import { replayLogArgs, type GitContext } from './git/commands.js';
import {
  isRegularMode,
  parseReplayLog,
  type EntryWithPatch,
  type LogCommit,
} from './git/logParser.js';
import { Limiter, streamGit } from './git/process.js';
import type { IdentityTable } from './identities.js';
import type { Classifier } from './rules.js';
import type {
  CommitMeta,
  FileClass,
  FinalOwnershipRow,
  Identity,
  OwnershipDeltaRow,
} from './types.js';

/**
 * File operations of one first-parent commit, decided from content only (patch blocks and blob
 * binaryness), so that blames can start before the commit is applied.
 */
type Op =
  /** Remove the file at `path` if it is tracked (deleted, became binary, or replaced). */
  | { kind: 'drop'; path: string }
  /** Move `from` → `to` (same path if not renamed) and apply zero-context hunks. */
  | { kind: 'patch'; from: string; to: string; hunks: number[] }
  /** New text file built from hunks against the empty file. */
  | { kind: 'add'; path: string; hunks: number[] }
  /** Owners replaced by a full-file blame (merges, competing renames, binary → text). */
  | { kind: 'blame'; path: string; owners: Promise<LocalOwners> };

interface Planned {
  commit: LogCommit;
  idx: number;
  ops: Op[];
  probes: string[];
}

export interface ReplayCommitEvent {
  commit: CommitMeta;
  /** Identities first referenced by this commit (or earlier), in id order. */
  newIdentities: Identity[];
  /** Ownership deltas of this commit, zero deltas omitted, sorted. */
  deltas: OwnershipDeltaRow[];
}

export interface ReplayPrefix {
  tip: CommitMeta;
  files: Map<string, number[]>;
  probes: string[];
  blames: number;
  merges: number;
}

export interface ReplayOptions {
  prefix?: ReplayPrefix;
  ctx: GitContext;
  identities: IdentityTable;
  classifier: Classifier;
  /** Concurrent `git blame` processes. */
  blameConcurrency: number;
  /** First-parent commits planned ahead of the one being applied. */
  lookahead?: number;
}

export interface ReplayStats {
  commits: number;
  merges: number;
  blames: number;
  blobProbes: number;
}

const noop = (): void => undefined;

function applyHunks(
  old: readonly number[],
  hunks: readonly number[],
  author: number,
  where: string,
): number[] {
  const out: number[] = [];
  let oldPos = 0;
  for (let i = 0; i < hunks.length; i += 4) {
    const os = hunks[i] ?? 0;
    const oc = hunks[i + 1] ?? 0;
    const ns = hunks[i + 2] ?? 0;
    const nc = hunks[i + 3] ?? 0;
    const start = oc === 0 ? os : os - 1;
    if (start < oldPos || start + oc > old.length) {
      throw new Error(
        `${where}: hunk -${String(os)},${String(oc)} out of range (${String(old.length)} lines)`,
      );
    }
    for (let j = oldPos; j < start; j++) out.push(old[j] ?? -1);
    if (out.length !== (nc === 0 ? ns : ns - 1)) {
      throw new Error(`${where}: hunk +${String(ns)},${String(nc)} does not line up`);
    }
    for (let k = 0; k < nc; k++) out.push(author);
    oldPos = start + oc;
  }
  for (let j = oldPos; j < old.length; j++) out.push(old[j] ?? -1);
  return out;
}

/**
 * log -M consumes each deleted source once. Blame searches independently for each new path,
 * so an A may reuse an R's source, and an R may prefer a source taken by another destination.
 * With no rename or just one destination there is no competition. A matched R is safe with
 * only one source, or with a unique exact match (Git pairs exact blobs before similarity).
 * Count regular sources, including unpaired deletions, in linear time and space per commit.
 */
function competingDestinations(entries: EntryWithPatch[]): Set<EntryWithPatch> {
  const result = new Set<EntryWithPatch>();
  if (!entries.some((e) => e.status === 'R' && isRegularMode(e.newMode))) return result;

  const copies = new Map<string, number>();
  let sources = 0;
  let destinations = 0;
  for (const e of entries) {
    if ((e.status === 'R' || e.status === 'D') && isRegularMode(e.oldMode)) {
      sources++;
      copies.set(e.oldSha, (copies.get(e.oldSha) ?? 0) + 1);
    }
    // Even a symlink can change basename uniqueness in Git's rename detection.
    if (e.status === 'R' || e.status === 'A') destinations++;
  }
  if (destinations < 2) return result;
  for (const e of entries) {
    if (!isRegularMode(e.newMode)) continue;
    if (
      e.status === 'A' ||
      (e.status === 'R' && sources > 1 && (e.oldSha !== e.newSha || copies.get(e.oldSha) !== 1))
    )
      result.add(e);
  }
  return result;
}

/**
 * First-parent replay (PLAN §1). Maintains, per tracked text file, the array of line owners and
 * yields one event per first-parent commit with that commit's ownership deltas.
 */
export class Replay {
  private readonly state: Map<string, number[]>;
  readonly probes: Set<string>;
  private readonly classes: FileClass[] = [];
  private readonly classIds = new Map<string, number>();
  private readonly pathClass = new Map<string, number>();
  /** Blame slots, shared with the oracle so that `blameConcurrency` bounds both. */
  readonly limiter: Limiter;
  private closed = false;
  private readonly lookahead: number;
  private lastAxis = -Infinity;
  readonly stats: ReplayStats = { commits: 0, merges: 0, blames: 0, blobProbes: 0 };

  constructor(private readonly opts: ReplayOptions) {
    const prefix = opts.prefix;
    this.state = prefix?.files ?? new Map<string, number[]>();
    this.probes = new Set(prefix?.probes);
    if (prefix) {
      this.lastAxis = Date.parse(prefix.tip.axisDate) / 1000;
      this.stats.commits = prefix.tip.idx + 1;
      this.stats.merges = prefix.merges;
      this.stats.blames = prefix.blames;
      this.stats.blobProbes = this.probes.size;
    }
    this.limiter = new Limiter(Math.max(1, opts.blameConcurrency));
    this.lookahead = Math.max(1, opts.lookahead ?? 64);
  }

  /** Live per-file owners at the last yielded commit. Do not mutate. */
  snapshot(): ReadonlyMap<string, readonly number[]> {
    return this.state;
  }

  async *run(): AsyncGenerator<ReplayCommitEvent> {
    const { ctx } = this.opts;
    const { child, exited } = streamGit(
      ctx,
      replayLogArgs(this.opts.prefix ? `${this.opts.prefix.tip.sha}..${ctx.sha}` : ctx.sha),
    );
    const reader = new ByteReader(child.stdout);
    const probe = new BlobProbe(ctx);
    const window: Promise<Planned>[] = [];
    try {
      let idx = this.stats.commits;
      for await (const commit of parseReplayLog(reader)) {
        const planned = this.plan(commit, idx++, probe);
        planned.catch(noop);
        window.push(planned);
        if (window.length > this.lookahead)
          yield await this.apply(await (window.shift() as Promise<Planned>));
      }
      while (window.length > 0) yield await this.apply(await (window.shift() as Promise<Planned>));
      await exited;
    } finally {
      // Prefetched blames still queued must not start once the consumer has stopped.
      this.closed = true;
      if (child.exitCode === null) child.kill('SIGKILL');
      probe.kill();
      for (const p of window) p.catch(noop);
    }
  }

  private classOf(path: string): number {
    let id = this.pathClass.get(path);
    if (id === undefined) {
      const cls = this.opts.classifier.classify(path);
      const key = `${cls.language}\0${cls.excluded ? 1 : 0}`;
      id = this.classIds.get(key);
      if (id === undefined) {
        id = this.classes.length;
        this.classes.push(cls);
        this.classIds.set(key, id);
      }
      this.pathClass.set(path, id);
    }
    return id;
  }

  private startBlame(sha: string, path: string): Op {
    const owners = this.limiter.run(() =>
      this.closed
        ? Promise.reject(new Error('replay closed'))
        : blameForReplay(this.opts.ctx, sha, path),
    );
    owners.catch(noop);
    return { kind: 'blame', path, owners };
  }

  private async plan(commit: LogCommit, idx: number, probe: BlobProbe): Promise<Planned> {
    const competing = commit.parents.length > 1 ? undefined : competingDestinations(commit.entries);
    // Lookahead may have started work beyond a checkpoint. Only count applied operations.
    const probes: string[] = [];
    const tracked = {
      isBinary(sha: string) {
        probes.push(sha);
        return probe.isBinary(sha);
      },
    };
    const ops: Op[] = [];
    for (const e of commit.entries) {
      if (!competing || competing.has(e)) await this.planBlameEntry(commit, e, tracked, ops);
      else await this.planEntry(commit, e, tracked, ops);
    }
    return { commit, idx, ops, probes };
  }

  private async planEntry(
    commit: LogCommit,
    e: EntryWithPatch,
    probe: Pick<BlobProbe, 'isBinary'>,
    ops: Op[],
  ): Promise<void> {
    const oldReg = e.status !== 'A' && isRegularMode(e.oldMode);
    const newReg = e.status !== 'D' && isRegularMode(e.newMode);
    const [first, second] = e.blocks;
    switch (e.status) {
      case 'D':
        if (oldReg) ops.push({ kind: 'drop', path: e.oldPath });
        return;
      case 'A':
        if (newReg && first && !first.binary)
          ops.push({ kind: 'add', path: e.newPath, hunks: first.hunks });
        return;
      case 'T':
        if (oldReg) ops.push({ kind: 'drop', path: e.oldPath });
        if (newReg && second && !second.binary)
          ops.push({ kind: 'add', path: e.newPath, hunks: second.hunks });
        return;
      case 'M':
      case 'R': {
        if (!first) throw new Error(`commit ${commit.sha}: missing patch block`);
        if (oldReg && newReg && !first.binary) {
          ops.push({ kind: 'patch', from: e.oldPath, to: e.newPath, hunks: first.hunks });
          return;
        }
        const [oldBin, newBin] = await Promise.all([
          oldReg ? probe.isBinary(e.oldSha) : Promise.resolve(true),
          newReg ? probe.isBinary(e.newSha) : Promise.resolve(true),
        ]);
        if (!oldBin) ops.push({ kind: 'drop', path: e.oldPath });
        // Binary (or non-regular) → text: owners rebuilt by a full-file blame, like the oracle.
        if (!newBin) {
          if (!oldBin) throw new Error(`commit ${commit.sha}: binary patch between two text blobs`);
          ops.push(this.startBlame(commit.sha, e.newPath));
        }
        return;
      }
      default:
        throw new Error(`commit ${commit.sha}: unsupported raw status ${e.status}`);
    }
  }

  /** Drop the old side and re-blame the destination if it is text. */
  private async planBlameEntry(
    commit: LogCommit,
    e: EntryWithPatch,
    probe: Pick<BlobProbe, 'isBinary'>,
    ops: Op[],
  ): Promise<void> {
    const oldReg = e.status !== 'A' && isRegularMode(e.oldMode);
    const newReg = e.status !== 'D' && isRegularMode(e.newMode);
    if (!['A', 'D', 'M', 'R', 'T'].includes(e.status)) {
      throw new Error(`commit ${commit.sha}: unsupported raw status ${e.status}`);
    }
    if (oldReg) ops.push({ kind: 'drop', path: e.oldPath });
    if (!newReg) return;
    const block = e.status === 'T' ? e.blocks[1] : e.blocks[0];
    if (!block) throw new Error(`commit ${commit.sha}: missing patch block`);
    const isText =
      e.status === 'A' || e.status === 'T'
        ? !block.binary
        : !block.binary && block.hunks.length > 0
          ? true
          : !(await probe.isBinary(e.newSha));
    if (isText) ops.push(this.startBlame(commit.sha, e.newPath));
  }

  private async apply(planned: Planned): Promise<ReplayCommitEvent> {
    const { commit, idx, ops } = planned;
    const { identities } = this.opts;
    const author = identities.intern(commit.authorName, commit.authorEmail);
    const deltas = new Map<string, number>();
    const add = (owners: readonly number[], classId: number, sign: 1 | -1): void => {
      for (const owner of owners) {
        const key = `${String(owner)}:${String(classId)}`;
        deltas.set(key, (deltas.get(key) ?? 0) + sign);
      }
    };
    const where = `commit ${commit.sha}`;

    // Phase 1: take every old side out of the state. Phase 2: put the new sides in.
    const taken = new Map<string, number[]>();
    for (const op of ops) {
      const from = op.kind === 'drop' ? op.path : op.kind === 'patch' ? op.from : undefined;
      if (from === undefined) continue;
      const owners = this.state.get(from);
      if (owners) {
        this.state.delete(from);
        add(owners, this.classOf(from), -1);
        taken.set(from, owners);
      }
    }
    for (const op of ops) {
      let owners: number[];
      let path: string;
      if (op.kind === 'drop') continue;
      if (op.kind === 'patch') {
        const old = taken.get(op.from);
        if (!old) {
          // Old side untracked: a binary blob renamed or re-moded without content change.
          if (op.hunks.length > 0) throw new Error(`${where}: hunks for untracked ${op.from}`);
          continue;
        }
        owners = applyHunks(old, op.hunks, author, `${where} ${op.to}`);
        path = op.to;
      } else if (op.kind === 'add') {
        owners = applyHunks([], op.hunks, author, `${where} ${op.path}`);
        path = op.path;
      } else {
        this.stats.blames++;
        const local = await op.owners;
        const ids = local.authors.map(([name, email]) => identities.intern(name, email));
        owners = local.lines.map((i) => ids[i] ?? -1);
        path = op.path;
      }
      if (this.state.has(path)) throw new Error(`${where}: ${path} written twice`);
      this.state.set(path, owners);
      add(owners, this.classOf(path), 1);
    }

    const isMerge = commit.parents.length > 1;
    for (const sha of planned.probes) this.probes.add(sha);
    this.stats.blobProbes = this.probes.size;
    this.stats.commits++;
    if (isMerge) this.stats.merges++;
    const committerTime = commit.committerTime ?? commit.authorTime;
    this.lastAxis = Math.max(this.lastAxis, committerTime);
    const rows: OwnershipDeltaRow[] = [];
    for (const [key, delta] of deltas) {
      if (delta === 0) continue;
      const [owner, classId] = key.split(':').map(Number) as [number, number];
      const cls = this.classes[classId] as FileClass;
      rows.push({
        commitIdx: idx,
        identityId: owner,
        language: cls.language,
        excluded: cls.excluded,
        delta,
      });
    }
    rows.sort(compareRows);
    return {
      commit: {
        idx,
        sha: commit.sha,
        parents: commit.parents,
        isMerge,
        authorDate: isoSeconds(commit.authorTime),
        committerDate: isoSeconds(committerTime),
        axisDate: isoSeconds(this.lastAxis),
        identityId: author,
      },
      newIdentities: identities.drain(),
      deltas: rows,
    };
  }

  /** Surviving lines at the last applied commit, by identity and class. */
  finalOwnership(): FinalOwnershipRow[] {
    const counts = new Map<string, number>();
    for (const [path, owners] of this.state) {
      const classId = this.classOf(path);
      for (const owner of owners) {
        const key = `${String(owner)}:${String(classId)}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const rows: FinalOwnershipRow[] = [];
    for (const [key, lines] of counts) {
      const [owner, classId] = key.split(':').map(Number) as [number, number];
      const cls = this.classes[classId] as FileClass;
      rows.push({ identityId: owner, language: cls.language, excluded: cls.excluded, lines });
    }
    return rows.sort(compareRows);
  }
}

function compareRows(
  a: { identityId: number; language: string; excluded: boolean },
  b: { identityId: number; language: string; excluded: boolean },
): number {
  if (a.identityId !== b.identityId) return a.identityId - b.identityId;
  if (a.language !== b.language) return a.language < b.language ? -1 : 1;
  return Number(a.excluded) - Number(b.excluded);
}

export function isoSeconds(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().replace('.000Z', 'Z');
}
