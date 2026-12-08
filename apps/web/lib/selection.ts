/**
 * The selection lives in the URL so it can be shared: one `p` parameter per project,
 * `p=<project id>:<branch>`, plus `i=<instance base URL>` because project ids are local to a GitLab
 * instance. Git forbids `:` in branch names, so the first `:` splits unambiguously; a bare
 * `p=<id>` means the project's default branch.
 */

export interface SelectionEntry {
  id: number;
  /** null = default branch of the project. */
  branch: string | null;
}

export const SELECTION_PARAM = 'p';
export const INSTANCE_PARAM = 'i';
/** Budget for the selection in the query string (Node rejects request heads over 16 KiB). */
export const MAX_SELECTION_QUERY_LENGTH = 8000;

const MAX_BRANCH_LENGTH = 255;

/**
 * Branch names as git accepts them (`git check-ref-format --branch`, conservatively): a branch
 * from a shared link must never look like an option, a revision expression or a path trick.
 */
export function isValidBranchName(branch: string): boolean {
  return (
    branch !== '' &&
    branch.length <= MAX_BRANCH_LENGTH &&
    branch !== '@' &&
    !branch.startsWith('-') &&
    !branch.startsWith('/') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock') &&
    !branch.includes('..') &&
    !branch.includes('@{') &&
    !branch.includes('//') &&
    !branch.includes('/.') &&
    !branch.startsWith('.') &&
    !branch.includes('.lock/') &&
    !/[\s~^:?*[\\]|\p{Cc}/u.test(branch)
  );
}

export function parseEntry(value: string): SelectionEntry | null {
  const colon = value.indexOf(':');
  const idPart = colon === -1 ? value : value.slice(0, colon);
  if (!/^[1-9]\d{0,15}$/.test(idPart)) return null;
  const id = Number(idPart);
  if (!Number.isSafeInteger(id)) return null;
  if (colon === -1) return { id, branch: null };
  const branch = value.slice(colon + 1);
  return isValidBranchName(branch) ? { id, branch } : null;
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

/**
 * Replaces the selection (and its instance) in a query string, keeping the other parameters.
 * An empty selection removes both.
 */
export function selectionSearch(
  current: string,
  entries: readonly SelectionEntry[],
  instance: string | null,
): string {
  const params = new URLSearchParams(current);
  params.delete(SELECTION_PARAM);
  params.delete(INSTANCE_PARAM);
  if (entries.length > 0 && instance !== null) params.set(INSTANCE_PARAM, instance);
  for (const entry of entries) params.append(SELECTION_PARAM, formatEntry(entry));
  const s = params.toString();
  return s === '' ? '' : `?${s}`;
}

/** Whether a selection still fits in a shareable URL. */
export function fitsInUrl(entries: readonly SelectionEntry[], instance: string | null): boolean {
  return selectionSearch('', entries, instance).length <= MAX_SELECTION_QUERY_LENGTH;
}
