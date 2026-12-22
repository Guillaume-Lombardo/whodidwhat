/** DTOs shared by the API routes and the browser (no secrets in here). */

import type { AggregateData } from './aggregate';
import type { IdentityGroups } from './people';

export interface GroupDto {
  id: number;
  name: string;
  fullPath: string;
  fullName: string;
}

export interface TreeGroupDto extends GroupDto {
  parentId: number | null;
}

export interface ProjectDto {
  id: number;
  name: string;
  pathWithNamespace: string;
  nameWithNamespace: string;
  /** null for an empty repository (nothing to analyse). */
  defaultBranch: string | null;
  webUrl: string | null;
  archived: boolean;
}

export interface RecentAnalysis {
  id: number;
  name: string;
  path: string;
  branch: string;
  analysedAt: number;
  shortSha: string;
  current: boolean;
}

export interface BranchDto {
  name: string;
  default: boolean;
}

export interface ProjectLookup {
  id: number;
  /** null when the viewer's token cannot see the project. */
  project: ProjectDto | null;
  /** Whether the selected branch exists (null when the project is not visible). */
  branchExists: boolean | null;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

export type JobStatus =
  | {
      state: 'queued' | 'running';
      sha: string;
      phase: string;
      done: number;
      total: number;
      startedAt: number | null;
    }
  | { state: 'failed'; sha: string; code: string; message: string }
  | { state: 'interrupted'; sha: string };

/** Status of the analysis of one branch at its current head (as seen by the viewer). */
export type AnalysisStatus =
  | {
      state: 'ready';
      refresh?: JobStatus;
      sha: string;
      rulesHash: string;
      publishedAt: number;
      commits: number;
      durationMs: number | null;
    }
  | JobStatus
  | {
      state: 'missing';
      sha: string;
      /** A job for this head ended without its analysis: the branch moved while it ran. */
      jobEnded?: boolean;
    };

/** Status of a branch for one viewer: its analysis, or the refusal of the access check. */
export type BranchAccessStatus =
  AnalysisStatus | { state: 'denied'; reason: string; message: string };

/** Per-project answer of the status route: the access check comes first. */
export interface ProjectAnalysisStatus {
  id: number;
  branch: string;
  status: BranchAccessStatus;
}

/** One project of an aggregated dashboard: in the data only when ready and granted. */
export interface AggregateProject extends ProjectAnalysisStatus {
  /** `path_with_namespace` at analysis time (included projects only). */
  path: string | null;
  included: boolean;
}

export interface AggregateView {
  projects: AggregateProject[];
  /** null when no project of the selection is ready and granted. */
  data: AggregateData | null;
}

export interface DashboardData {
  analysis: {
    projectId: number;
    branch: string;
    sha: string;
    publishedAt: number;
    durationMs: number | null;
    commits: number;
  };
  identities: { id: number; name: string; email: string }[];
  /** Parallel dictionaries indexed by file class. Languages alone when components are off. */
  languages: string[];
  components?: string[];
  /**
   * Per first-parent commit (index = commit idx): x-axis time (epoch s), short sha, author
   * identity, merge flag (1 = merge).
   */
  commits: { time: number[]; sha: string[]; author: number[]; merge: number[] };
  /** [commitIdx, identityId, languageIdx, delta] of non-excluded lines. */
  deltas: number[][];
  /** [epoch day (UTC), identityId, languageIdx, added, removed] of non-excluded lines. */
  churn: number[][];
  /** Surviving lines left out of the charts by the exclusion rules. */
  excludedLines: number;
  /** The viewer's people and main teams of these identities (applied at read time). */
  groups: IdentityGroups;
}

export interface ScheduleStatus {
  branch: string | null;
  state: 'pending' | 'running' | 'updated' | 'unchanged' | 'failed';
  lastAt: number | null;
  nextAt: number;
  error: string | null;
}
