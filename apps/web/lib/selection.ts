/**
 * The selection lives in the URL so it can be shared: one `p` parameter per project,
 * `p=<project id>:<branch>`. Git forbids `:` in branch names, so the first `:` splits
 * unambiguously; a bare `p=<id>` means the project's default branch.
 */

export interface SelectionEntry {
  id: number;
  /** null = default branch of the project. */
  branch: string | null;
}

export const SELECTION_PARAM = 'p';

const MAX_BRANCH_LENGTH = 255;

export function parseEntry(value: string): SelectionEntry | null {
  const colon = value.indexOf(':');
  const idPart = colon === -1 ? value : value.slice(0, colon);
  if (!/^[1-9]\d{0,15}$/.test(idPart)) return null;
  const id = Number(idPart);
  if (!Number.isSafeInteger(id)) return null;
  if (colon === -1) return { id, branch: null };
  const branch = value.slice(colon + 1);
  if (branch === '' || branch.length > MAX_BRANCH_LENGTH || /[\s:]|\p{Cc}/u.test(branch)) {
    return null;
  }
  return { id, branch };
}

/** Parses `p` values; invalid entries are dropped, duplicates keep their first occurrence. */
export function parseSelection(values: readonly string[], max: number): SelectionEntry[] {
  const seen = new Set<number>();
  const entries: SelectionEntry[] = [];
  for (const value of values) {
    const entry = parseEntry(value);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
    if (entries.length >= max) break;
  }
  return entries;
}

export function formatEntry(entry: SelectionEntry): string {
  return entry.branch === null ? String(entry.id) : `${String(entry.id)}:${entry.branch}`;
}

/** Replaces the selection in a query string, keeping the other parameters. */
export function selectionSearch(current: string, entries: readonly SelectionEntry[]): string {
  const params = new URLSearchParams(current);
  params.delete(SELECTION_PARAM);
  for (const entry of entries) params.append(SELECTION_PARAM, formatEntry(entry));
  const s = params.toString();
  return s === '' ? '' : `?${s}`;
}
