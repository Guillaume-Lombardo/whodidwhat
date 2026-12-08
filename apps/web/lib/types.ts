/** DTOs shared by the API routes and the browser (no secrets in here). */

export interface GroupDto {
  id: number;
  name: string;
  fullPath: string;
  fullName: string;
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
