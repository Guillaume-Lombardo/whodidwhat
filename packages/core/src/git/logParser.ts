import type { ByteReader } from './byteReader.js';

const NUL = 0x00;
const LF = 0x0a;
const COMMIT_START = 0x01;
const FIELD_SEP = '\x02';
const COLON = 0x3a;

/** One `--raw -z` entry. Paths are binary strings (latin1, one char per byte). */
export interface RawEntry {
  /** A, D, M, T, R, C (U/X never occur on committed trees). */
  status: string;
  oldMode: number;
  newMode: number;
  oldSha: string;
  newSha: string;
  oldPath: string;
  newPath: string;
}

/** Hunks of a zero-context patch block, flattened as [oldStart, oldCount, newStart, newCount]*. */
export interface PatchBlock {
  binary: boolean;
  hunks: number[];
}

export interface EntryWithPatch extends RawEntry {
  /** One block, or two for a type change (deletion + creation). */
  blocks: PatchBlock[];
}

export interface CommitHeader {
  sha: string;
  parents: string[];
  authorTime: number;
  /** Committer time for the replay log, undefined in the churn log. */
  committerTime?: number;
  authorName: string;
  authorEmail: string;
}

export interface LogCommit extends CommitHeader {
  entries: EntryWithPatch[];
}

const S_IFMT = 0o170000;
export const isRegularMode = (mode: number): boolean => (mode & S_IFMT) === 0o100000;

function parseHeader(bytes: Buffer, withCommitter: boolean): CommitHeader {
  const fields = bytes.toString('utf8').split(FIELD_SEP);
  const expected = withCommitter ? 6 : 5;
  if (fields.length !== expected) {
    throw new Error(
      `unsupported commit header (control character in identity?): ${fields[0] ?? ''}`,
    );
  }
  const [sha = '', parents = '', at = '', ...rest] = fields;
  const committerTime = withCommitter ? Number(rest.shift()) : undefined;
  const [authorName = '', authorEmail = ''] = rest;
  const header: CommitHeader = {
    sha,
    parents: parents === '' ? [] : parents.split(' '),
    authorTime: Number(at),
    authorName,
    authorEmail,
  };
  if (committerTime !== undefined) header.committerTime = committerTime;
  return header;
}

/** Reads the commit header (after \x01, up to NUL) and the optional newline that follows it. */
export async function readCommitHeader(
  reader: ByteReader,
  withCommitter: boolean,
): Promise<CommitHeader | null> {
  const b = await reader.peek();
  if (b === -1) return null;
  if (b !== COMMIT_START) throw new Error(`unexpected byte 0x${b.toString(16)} at commit start`);
  reader.skip(1);
  const header = parseHeader((await reader.readUntil(NUL)) ?? Buffer.alloc(0), withCommitter);
  if ((await reader.peek()) === LF) reader.skip(1);
  return header;
}

/** Reads consecutive `:old new sha sha status\0path\0[path\0]` entries. */
export async function readRawEntries(reader: ByteReader): Promise<RawEntry[]> {
  const entries: RawEntry[] = [];
  while ((await reader.peek()) === COLON) {
    const meta = ((await reader.readUntil(NUL)) ?? Buffer.alloc(0)).toString('latin1');
    const parts = meta.slice(1).split(' ');
    if (parts.length !== 5) throw new Error(`malformed raw entry: ${meta}`);
    const [oldMode = '', newMode = '', oldSha = '', newSha = '', statusField = ''] = parts;
    const status = statusField.charAt(0);
    const first = ((await reader.readUntil(NUL)) ?? Buffer.alloc(0)).toString('latin1');
    let second = first;
    if (status === 'R' || status === 'C') {
      second = ((await reader.readUntil(NUL)) ?? Buffer.alloc(0)).toString('latin1');
    }
    entries.push({
      status,
      oldMode: parseInt(oldMode, 8),
      newMode: parseInt(newMode, 8),
      oldSha,
      newSha,
      oldPath: first,
      newPath: second,
    });
  }
  return entries;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT = Buffer.from('diff --git ');
const BINARY_FILES = Buffer.from('Binary files ');

/** Reads `-p -U0` patch blocks until the next commit or end of stream. */
async function readPatchBlocks(reader: ByteReader): Promise<PatchBlock[]> {
  const blocks: PatchBlock[] = [];
  let current: PatchBlock | undefined;
  for (;;) {
    const b = await reader.peek();
    if (b === -1 || b === COMMIT_START) return blocks;
    // Content lines (and the ---/+++ headers) carry no information we need: skip them.
    if (b === 0x2b /* + */ || b === 0x2d /* - */ || b === 0x20 || b === 0x5c /* \ */) {
      await reader.skipUntil(LF);
      continue;
    }
    const line = (await reader.readUntil(LF, true)) ?? Buffer.alloc(0);
    if (line.subarray(0, DIFF_GIT.length).equals(DIFF_GIT)) {
      current = { binary: false, hunks: [] };
      blocks.push(current);
    } else if (!current) {
      throw new Error(`patch line outside of a block: ${line.toString('latin1').slice(0, 80)}`);
    } else if (line[0] === 0x40 /* @ */) {
      const m = HUNK_RE.exec(line.toString('latin1'));
      if (!m) throw new Error(`malformed hunk header: ${line.toString('latin1').slice(0, 80)}`);
      current.hunks.push(
        Number(m[1]),
        m[2] === undefined ? 1 : Number(m[2]),
        Number(m[3]),
        m[4] === undefined ? 1 : Number(m[4]),
      );
    } else if (line.subarray(0, BINARY_FILES.length).equals(BINARY_FILES)) {
      current.binary = true;
    }
  }
}

/**
 * Parses the replay log (`replayLogArgs`): per commit, the header, the raw entries and the patch
 * blocks, matched to the entries by order (a type change has two blocks).
 */
export async function* parseReplayLog(reader: ByteReader): AsyncGenerator<LogCommit> {
  for (;;) {
    const header = await readCommitHeader(reader, true);
    if (!header) return;
    const raw = await readRawEntries(reader);
    if ((await reader.peek()) === NUL) reader.skip(1);
    const blocks = await readPatchBlocks(reader);
    const expected = raw.reduce((n, e) => n + (e.status === 'T' ? 2 : 1), 0);
    if (blocks.length !== expected) {
      throw new Error(
        `commit ${header.sha}: ${String(blocks.length)} patch blocks for ${String(raw.length)} raw entries`,
      );
    }
    let i = 0;
    const entries = raw.map((e): EntryWithPatch => {
      const n = e.status === 'T' ? 2 : 1;
      const own = blocks.slice(i, i + n);
      i += n;
      return { ...e, blocks: own };
    });
    yield { ...header, entries };
  }
}
