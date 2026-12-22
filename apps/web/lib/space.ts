import type { BucketChoice, GroupBy } from './aggregate';

export interface Branch {
  id: number;
  branch: string;
}

export interface Settings {
  /** A combined link can contain just one explicit branch plus ignored bare ids. */
  combined?: boolean;
  by: GroupBy;
  teamLevel: string;
  teamFilter: string;
  top: number;
  bucket: BucketChoice;
  axis: 'time' | 'commit';
  filters: { component?: string[]; lang: string[]; project: string[]; group: string[] };
}

export interface SavedView {
  id: string;
  /** A favourite is a single pinned branch with no name or display settings. */
  name: string | null;
  entries: Branch[];
  settings: Settings | null;
}

export interface Space {
  revision: string | null;
  items: SavedView[];
}

export interface OpenView {
  space: Space;
  item: SavedView;
  /** In entry order. Only branches checked with the current token have a label. */
  labels: (string | null)[];
}

export type SpaceChange =
  | { op: 'save'; id?: string; name: string; settings: Settings; entries: Branch[] }
  | { op: 'pin'; entry: Branch }
  | { op: 'rename'; id: string; name: string }
  | { op: 'remove'; id: string }
  | { op: 'clear' };

export const spaceOwner = (instance: string, userId: number) =>
  encodeURIComponent(`${instance} ${String(userId)}`);
