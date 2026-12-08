import type { TreeGroupDto } from './types';

export const PICKER_BATCH_SIZE = 500;

/** A subgroup shared without its parent is a root, too. */
export function groupRoots(groups: TreeGroupDto[]): TreeGroupDto[] {
  const ids = new Set(groups.map((g) => g.id));
  return groups
    .filter((g) => g.parentId === null || !ids.has(g.parentId))
    .sort((a, b) => a.fullPath.localeCompare(b.fullPath));
}
