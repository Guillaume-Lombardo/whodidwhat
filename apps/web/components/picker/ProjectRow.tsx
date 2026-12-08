'use client';

import type { FuzzyMatch } from '@/lib/fuzzy';
import type { ProjectDto } from '@/lib/types';
import { Badge, Checkbox } from '../ui';
import { Highlighted } from './Highlighted';
import type { PickerApi } from './Picker';

export function ProjectRow({
  project,
  api,
  showNamespace,
  nameMatch,
  pathMatch,
}: {
  project: ProjectDto;
  api: PickerApi;
  showNamespace: boolean;
  nameMatch?: FuzzyMatch | null;
  pathMatch?: FuzzyMatch | null;
}) {
  const empty = project.defaultBranch === null;
  const selected = api.isSelected(project.id);
  return (
    <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/60">
      <Checkbox
        checked={selected}
        disabled={empty && !selected}
        label={`Select project ${project.nameWithNamespace}`}
        onChange={(checked) => (checked ? api.add([project]) : api.remove([project.id]))}
      />
      <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-zinc-400" aria-hidden="true">
        <path
          d="M3 2.5h7l3 3v8H3z M10 2.5v3h3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </svg>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm">
          <Highlighted text={project.name} match={nameMatch} />
        </div>
        {showNamespace && (
          <div className="truncate text-xs text-zinc-500">
            <Highlighted text={project.pathWithNamespace} match={pathMatch} />
          </div>
        )}
      </div>
      {project.archived && <Badge>Archived</Badge>}
      {empty && <Badge title="This repository has no commits">Empty</Badge>}
    </div>
  );
}
