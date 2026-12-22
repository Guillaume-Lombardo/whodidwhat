import { ByteReader } from './git/byteReader.js';
import { churnLogArgs, type GitContext } from './git/commands.js';
import { isRegularMode, readCommitHeader, readRawEntries } from './git/logParser.js';
import { streamGit } from './git/process.js';
import type { IdentityTable } from './identities.js';
import type { Classifier } from './rules.js';
import type { ChurnDayRow } from './types.js';

const NUL = 0x00;
const COMMIT_START = 0x01;

export interface ChurnOptions {
  ctx: GitContext;
  identities: IdentityTable;
  classifier: Classifier;
  /** Already remapped to this analysis's identity ids. */
  prefix?: { sha: string; rows: ChurnDayRow[]; commits: number };
}

export interface ChurnStats {
  commits: number;
}

/**
 * Churn (PLAN §2): added/removed lines of every non-merge commit reachable from the analysed sha,
 * attributed to the (mailmapped) author and dated by the author date (UTC day). Binaries, symlinks
 * and submodules are skipped; a rename counts only its modified lines (-M). For a type change
 * only the regular-file side is counted.
 */
export async function computeChurn(opts: ChurnOptions, stats?: ChurnStats): Promise<ChurnDayRow[]> {
  const { ctx, identities, classifier } = opts;
  const { prefix } = opts;
  const { child, exited } = streamGit(
    ctx,
    churnLogArgs(prefix ? `${prefix.sha}..${ctx.sha}` : ctx.sha),
  );
  const reader = new ByteReader(child.stdout);
  const days = new Map<string, ChurnDayRow>();
  if (stats && prefix) stats.commits += prefix.commits;
  for (const row of prefix?.rows ?? []) {
    days.set(
      `${row.dayUtc}\0${String(row.identityId)}\0${row.language}\0${row.excluded ? 1 : 0}\0${row.component ?? ''}`,
      {
        ...row,
      },
    );
  }
  try {
    for (;;) {
      const header = await readCommitHeader(reader, false);
      if (!header) break;
      if (stats) stats.commits++;
      const entries = await readRawEntries(reader);
      const identityId = identities.intern(header.authorName, header.authorEmail);
      const dayUtc = new Date(header.authorTime * 1000).toISOString().slice(0, 10);
      for (const e of entries) {
        const first = await reader.readUntil(NUL);
        const stat = (first ?? Buffer.alloc(0)).toString('latin1');
        const tab1 = stat.indexOf('\t');
        const tab2 = stat.indexOf('\t', tab1 + 1);
        if (tab1 === -1 || tab2 === -1) throw new Error(`churn ${header.sha}: malformed numstat`);
        const added = stat.slice(0, tab1);
        const removed = stat.slice(tab1 + 1, tab2);
        const path = stat.slice(tab2 + 1);
        let newPath = path;
        if (path === '') {
          // Rename/copy in -z numstat: "added\tremoved\t\0src\0dst\0".
          await reader.readUntil(NUL);
          newPath = ((await reader.readUntil(NUL)) ?? Buffer.alloc(0)).toString('latin1');
        }
        if (newPath !== e.newPath) throw new Error(`churn ${header.sha}: numstat/raw mismatch`);
        if (added === '-' || removed === '-') continue; // binary
        const oldReg = e.status !== 'A' && isRegularMode(e.oldMode);
        const newReg = e.status !== 'D' && isRegularMode(e.newMode);
        if (!oldReg && !newReg) continue;
        const a = newReg ? Number(added) : 0;
        const r = oldReg ? Number(removed) : 0;
        if (a === 0 && r === 0) continue;
        const cls = classifier.classify(e.status === 'D' ? e.oldPath : e.newPath);
        const key = `${dayUtc}\0${String(identityId)}\0${cls.language}\0${cls.excluded ? 1 : 0}\0${cls.component ?? ''}`;
        let row = days.get(key);
        if (!row) {
          row = {
            dayUtc,
            identityId,
            ...cls,
            added: 0,
            removed: 0,
          };
          days.set(key, row);
        }
        row.added += a;
        row.removed += r;
      }
      const next = await reader.peek();
      if (next !== -1 && next !== COMMIT_START) {
        throw new Error(`churn ${header.sha}: unexpected trailing output`);
      }
    }
    await exited;
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  return [...days.values()].sort(
    (x, y) =>
      (x.dayUtc < y.dayUtc ? -1 : x.dayUtc > y.dayUtc ? 1 : 0) ||
      x.identityId - y.identityId ||
      (x.language < y.language ? -1 : x.language > y.language ? 1 : 0) ||
      ((x.component ?? '') < (y.component ?? '')
        ? -1
        : (x.component ?? '') > (y.component ?? '')
          ? 1
          : 0) ||
      Number(x.excluded) - Number(y.excluded),
  );
}
