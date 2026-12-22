/** A mailmapped git identity, interned to a small integer id. */
export interface Identity {
  id: number;
  name: string;
  email: string;
}

/** Metadata of one first-parent commit (PLAN §2). */
export interface CommitMeta {
  /** First-parent rank, 0 = root of the first-parent chain. */
  idx: number;
  sha: string;
  parents: string[];
  isMerge: boolean;
  /** Author date, ISO 8601 UTC. */
  authorDate: string;
  /** Committer date, ISO 8601 UTC. */
  committerDate: string;
  /** Ownership x-axis: committer date made monotonic, max(previous axis, committer date). */
  axisDate: string;
  /** Mailmapped author identity. */
  identityId: number;
}

/** Row of `ownership_delta` (PLAN §2), without the analysis id. */
export interface OwnershipDeltaRow {
  commitIdx: number;
  identityId: number;
  language: string;
  component?: string;
  excluded: boolean;
  delta: number;
}

/** Row of `churn_day` (PLAN §2), without the analysis id. */
export interface ChurnDayRow {
  /** UTC day of the author date, YYYY-MM-DD. */
  dayUtc: string;
  identityId: number;
  language: string;
  component?: string;
  excluded: boolean;
  added: number;
  removed: number;
}

/** Surviving lines at the analysed commit, aggregated by identity and class. */
export interface FinalOwnershipRow {
  identityId: number;
  language: string;
  component?: string;
  excluded: boolean;
  lines: number;
}

export interface FileClass {
  language: string;
  component?: string;
  excluded: boolean;
}
