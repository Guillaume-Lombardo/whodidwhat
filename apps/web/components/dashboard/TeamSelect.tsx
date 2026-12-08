import type { TeamDoc } from '@/lib/people';
import { teamHierarchy, teamPathLabel, unassignedTeam } from '@/lib/team-hierarchy';

export function TeamSelect({
  teams,
  mode,
  value,
  onChange,
}: {
  teams: readonly TeamDoc[];
  mode: 'level' | 'filter';
  value: string;
  onChange: (value: string) => void;
}) {
  const level = mode === 'level';
  const options = [...teamHierarchy(teams).values()].filter((t) => !level || t.hasChildren);
  if (level && options.length === 0) return null;
  const label = level ? 'Team level' : 'Filter by team';
  return (
    <label className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
      {label}
      <select
        className="max-w-56 rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{level ? 'Top-level teams' : 'All teams'}</option>
        {options.map((t) => (
          <option key={t.key} value={t.key}>
            {teamPathLabel(t.path)}
          </option>
        ))}
        {!level && <option value={unassignedTeam.key}>{unassignedTeam.name}</option>}
      </select>
    </label>
  );
}
