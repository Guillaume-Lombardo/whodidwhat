import { foldName, teamKey, type TeamDoc, UNASSIGNED_KEY, UNASSIGNED_TEAM } from './people';

interface TeamNode {
  key: string;
  name: string;
  path: string[];
  hasChildren: boolean;
}

/** Preorder with a canonical path for each team. The input forest is already validated. */
export function teamHierarchy(teams: readonly TeamDoc[]) {
  const children = new Map<string | null, TeamDoc[]>();
  for (const team of teams) {
    const siblings = children.get(team.parent) ?? [];
    siblings.push(team);
    children.set(team.parent, siblings);
  }
  const nodes = new Map<string, TeamNode>();
  function visit(parent: string | null, ancestors: string[]) {
    for (const team of children.get(parent) ?? []) {
      const key = teamKey(team.name);
      const path = [...ancestors, team.name];
      nodes.set(key, { key, name: team.name, path, hasChildren: children.has(team.name) });
      visit(team.name, path);
    }
  }
  visit(null, []);
  return nodes;
}

/** Quote names that could be confused with several path segments. */
export function teamPathLabel(path: readonly string[]): string {
  return path
    .map((name) => (name.includes(' / ') || name.includes('"') ? JSON.stringify(name) : name))
    .join(' / ');
}

/** Expand the path to one team, keeping every branch outside that path rolled up. */
export function teamRollup(hierarchy: ReturnType<typeof teamHierarchy>, level: string) {
  const expanded = new Set(hierarchy.get(level)?.path ?? []);
  return new Map(
    [...hierarchy.values()].map(({ key, name, path }) => {
      const bucket = path.find((ancestor) => !expanded.has(ancestor));
      return [
        key,
        bucket === undefined
          ? { key: `d\n${foldName(name)}`, name: `${name} (direct)` }
          : { key: teamKey(bucket), name: bucket },
      ];
    }),
  );
}

/** Team filters match a person's main team or any of its ancestors. */
export function teamMatches(
  hierarchy: ReturnType<typeof teamHierarchy>,
  main: string,
  filter: string,
): boolean {
  return (
    filter === '' ||
    main === filter ||
    (hierarchy.get(main)?.path.some((name) => teamKey(name) === filter) ?? false)
  );
}

export const unassignedTeam = { key: UNASSIGNED_KEY, name: UNASSIGNED_TEAM };
