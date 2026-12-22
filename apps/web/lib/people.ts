/**
 * People & teams (PLAN §5): a viewer's own configuration merging git identities (mailmapped name
 * and email, as the analyses store them) into people, and people into teams. Pure functions, used
 * by the API routes (validation, changes, import, read-time grouping) and by the browser
 * (suggestions, display). Applied at read time only: analyses and their caches never change.
 *
 * The stored document is also the import/export format (see README).
 *
 * - An identity is matched by its exact name and its email without case (as git compares
 *   emails); it belongs to at most one person.
 * - Person and team names are unique without case. A person has 1..n identities and 0..n teams;
 *   the first team is the person's main team: the "by team" view counts each person in that team
 *   only, so stacked areas stay additive and the total never changes. People without a team and
 *   identities in no person are counted as "Unassigned".
 */

export const PEOPLE_FORMAT = 'whodidwhat-people';
export const PEOPLE_VERSION = 2;

export interface IdentityRef {
  name: string;
  email: string;
}

export interface PersonDoc {
  name: string;
  /** Team names; the first one is the main team. */
  teams: string[];
  identities: IdentityRef[];
}

export interface TeamDoc {
  name: string;
  /** Canonical team name, or null for a top-level team. */
  parent: string | null;
}

export interface PeopleDoc {
  format: typeof PEOPLE_FORMAT;
  version: typeof PEOPLE_VERSION;
  teams: TeamDoc[];
  people: PersonDoc[];
}

export const PEOPLE_LIMITS = {
  /** Includes room for the parent field on each of 500 existing v1 teams. */
  bytes: 1_007_000,
  people: 5000,
  teams: 500,
  identities: 20_000,
  identitiesPerPerson: 500,
  teamsPerPerson: 20,
  personName: 200,
  teamName: 100,
  teamDepth: 5,
  identityName: 256,
  email: 320,
} as const;

export class PeopleError extends Error {
  constructor(
    readonly code: 'invalid_document' | 'bad_request' | 'not_found' | 'name_taken' | 'too_large',
    message: string,
  ) {
    super(message);
    this.name = 'PeopleError';
  }
}

export function emptyPeopleDoc(): PeopleDoc {
  return { format: PEOPLE_FORMAT, version: PEOPLE_VERSION, teams: [], people: [] };
}

/** Identity key: exact name, email without case (the aggregation's identity grouping). */
export function identityKey(i: IdentityRef): string {
  return `${i.name}\n${i.email.toLowerCase()}`;
}

/** Person and team names are compared without case. */
export function foldName(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// Strict validation (stored documents, imports, change requests)

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Control characters (git names and emails never hold any; a newline would break identity keys).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function invalid(path: string, message: string): PeopleError {
  return new PeopleError('invalid_document', `${path}: ${message}`);
}

function checkKeys(
  v: Record<string, unknown>,
  path: string,
  required: string[],
  optional: string[] = [],
): void {
  for (const k of Object.keys(v))
    if (!required.includes(k) && !optional.includes(k)) throw invalid(path, `unknown field "${k}"`);
  for (const k of required) if (!(k in v)) throw invalid(path, `missing field "${k}"`);
}

function text(v: unknown, path: string, max: number): string {
  if (typeof v !== 'string') throw invalid(path, 'must be a string');
  if (v.length > max) throw invalid(path, `must be at most ${String(max)} characters`);
  if (CONTROL.test(v)) throw invalid(path, 'must not contain control characters');
  return v;
}

/** A person or team name: trimmed, 1..max characters. */
function displayName(v: unknown, path: string, max: number): string {
  const s = text(v, path, max).trim();
  if (s === '') throw invalid(path, 'must not be empty');
  return s;
}

function list(v: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(v)) throw invalid(path, 'must be an array');
  if (v.length > max) throw invalid(path, `must hold at most ${String(max)} entries`);
  return v;
}

function identityRef(v: unknown, path: string): IdentityRef {
  if (!isPlainObject(v)) throw invalid(path, 'must be an object');
  checkKeys(v, path, ['name', 'email']);
  return {
    name: text(v.name, `${path}.name`, PEOPLE_LIMITS.identityName),
    email: text(v.email, `${path}.email`, PEOPLE_LIMITS.email),
  };
}

/**
 * Parses and validates a document (stored, or imported: `exportedAt` and `instance` are accepted
 * and dropped). Unknown fields, wrong types, duplicates, unknown teams and limits are refused.
 */
export function parsePeopleDoc(value: unknown): PeopleDoc {
  if (!isPlainObject(value)) throw invalid('document', 'must be a JSON object');
  checkKeys(
    value,
    'document',
    ['format', 'version', 'teams', 'people'],
    ['exportedAt', 'instance'],
  );
  if (value.format !== PEOPLE_FORMAT) throw invalid('format', `must be "${PEOPLE_FORMAT}"`);
  if (value.version !== 1 && value.version !== PEOPLE_VERSION)
    throw invalid('version', 'must be 1 or 2');
  const legacy = value.version === 1;
  const teams: TeamDoc[] = [];
  const teamNames = new Map<string, string>();
  list(value.teams, 'teams', PEOPLE_LIMITS.teams).forEach((t, i) => {
    const path = `teams[${String(i)}]`;
    if (!isPlainObject(t)) throw invalid(path, 'must be an object');
    checkKeys(t, path, legacy ? ['name'] : ['name', 'parent']);
    const name = displayName(t.name, `${path}.name`, PEOPLE_LIMITS.teamName);
    if (teamNames.has(foldName(name))) throw invalid(`${path}.name`, `duplicate team "${name}"`);
    teamNames.set(foldName(name), name);
    const parent =
      legacy || t.parent === null
        ? null
        : displayName(t.parent, `${path}.parent`, PEOPLE_LIMITS.teamName);
    teams.push({ name, parent });
  });
  teams.forEach((team, i) => {
    if (team.parent === null) return;
    const canonical = teamNames.get(foldName(team.parent));
    if (canonical === undefined)
      throw invalid(`teams[${String(i)}].parent`, `unknown parent "${team.parent}"`);
    team.parent = canonical;
  });
  validateTeamTree(teams);
  const people: PersonDoc[] = [];
  const personNames = new Set<string>();
  const owners = new Map<string, string>();
  let total = 0;
  list(value.people, 'people', PEOPLE_LIMITS.people).forEach((p, i) => {
    const path = `people[${String(i)}]`;
    if (!isPlainObject(p)) throw invalid(path, 'must be an object');
    checkKeys(p, path, ['name', 'teams', 'identities']);
    const name = displayName(p.name, `${path}.name`, PEOPLE_LIMITS.personName);
    if (personNames.has(foldName(name)))
      throw invalid(`${path}.name`, `duplicate person "${name}"`);
    personNames.add(foldName(name));
    const personTeams: string[] = [];
    list(p.teams, `${path}.teams`, PEOPLE_LIMITS.teamsPerPerson).forEach((t, j) => {
      const tPath = `${path}.teams[${String(j)}]`;
      const canonical = teamNames.get(foldName(text(t, tPath, PEOPLE_LIMITS.teamName).trim()));
      if (canonical === undefined) throw invalid(tPath, 'names no team of "teams"');
      if (personTeams.includes(canonical)) throw invalid(tPath, `duplicate team "${canonical}"`);
      personTeams.push(canonical);
    });
    const ids = list(p.identities, `${path}.identities`, PEOPLE_LIMITS.identitiesPerPerson);
    if (ids.length === 0) throw invalid(`${path}.identities`, 'must hold at least one identity');
    const identities = ids.map((v, j) => {
      const iPath = `${path}.identities[${String(j)}]`;
      const ref = identityRef(v, iPath);
      const key = identityKey(ref);
      const owner = owners.get(key);
      if (owner !== undefined)
        throw invalid(iPath, `identity already belongs to "${owner}" (one person per identity)`);
      owners.set(key, name);
      return ref;
    });
    total += identities.length;
    if (total > PEOPLE_LIMITS.identities)
      throw invalid('people', `must hold at most ${String(PEOPLE_LIMITS.identities)} identities`);
    people.push({ name, teams: personTeams, identities });
  });
  return { format: PEOPLE_FORMAT, version: PEOPLE_VERSION, teams, people };
}

/** Validate the entire forest so moving a subtree checks the depth of its descendants too. */
function validateTeamTree(teams: readonly TeamDoc[]): void {
  const parents = new Map(teams.map((t) => [t.name, t.parent]));
  for (const team of teams) {
    const seen = new Set([team.name]);
    let parent = team.parent;
    while (parent !== null) {
      if (seen.has(parent)) throw invalid('teams', `parent cycle involving "${parent}"`);
      seen.add(parent);
      parent = parents.get(parent) ?? null;
    }
    if (seen.size > PEOPLE_LIMITS.teamDepth)
      throw invalid(
        'teams',
        `"${team.name}" exceeds the maximum team depth of ${String(PEOPLE_LIMITS.teamDepth)}`,
      );
  }
}

/** Serializes a document, refusing one over the size limit. */
export function serializePeopleDoc(doc: PeopleDoc): string {
  const json = JSON.stringify(doc);
  if (new TextEncoder().encode(json).byteLength > PEOPLE_LIMITS.bytes)
    throw new PeopleError(
      'too_large',
      `The configuration would exceed ${String(PEOPLE_LIMITS.bytes)} bytes.`,
    );
  return json;
}

// ---------------------------------------------------------------------------------------------
// Changes

export type PeopleOp =
  | { op: 'merge'; identities: IdentityRef[]; people: string[]; name?: string }
  | {
      op: 'assign';
      identities: IdentityRef[];
      people: string[];
      team: string;
      /** Make the team the main team of every target (default true). */
      main?: boolean;
    }
  | { op: 'unassign'; people: string[]; team: string }
  | { op: 'mainTeam'; person: string; team: string }
  | { op: 'renamePerson'; person: string; name: string }
  | { op: 'renameTeam'; team: string; name: string }
  | { op: 'createTeam'; name: string; parent?: string | null }
  | { op: 'moveTeam'; team: string; parent: string | null }
  | { op: 'detach'; identities: IdentityRef[] }
  | { op: 'deletePeople'; people: string[] }
  | { op: 'deleteTeam'; team: string };

const OP_FIELDS: Record<PeopleOp['op'], [string[], string[]]> = {
  merge: [['identities', 'people'], ['name']],
  assign: [['identities', 'people', 'team'], ['main']],
  unassign: [['people', 'team'], []],
  mainTeam: [['person', 'team'], []],
  renamePerson: [['person', 'name'], []],
  renameTeam: [['team', 'name'], []],
  createTeam: [['name'], ['parent']],
  moveTeam: [['team', 'parent'], []],
  detach: [['identities'], []],
  deletePeople: [['people'], []],
  deleteTeam: [['team'], []],
};

/** At most this many identities or people in one change. */
export const MAX_OP_ITEMS = 2000;

/** Validates a change request (`revision` and `op` are read by the route). */
export function parsePeopleOp(value: unknown): PeopleOp {
  if (!isPlainObject(value) || typeof value.op !== 'string' || !Object.hasOwn(OP_FIELDS, value.op))
    throw new PeopleError('bad_request', 'Unknown change.');
  const op = value.op as PeopleOp['op'];
  const [required, optional] = OP_FIELDS[op];
  const body = { ...value };
  delete body.op;
  delete body.revision;
  delete body.owner;
  try {
    checkKeys(body, 'change', required, optional);
    const out: Record<string, unknown> = { op };
    for (const [k, v] of Object.entries(body)) {
      if (k === 'identities')
        out[k] = list(v, k, MAX_OP_ITEMS).map((x, i) => identityRef(x, `${k}[${String(i)}]`));
      else if (k === 'people')
        out[k] = list(v, k, MAX_OP_ITEMS).map((x, i) =>
          displayName(x, `${k}[${String(i)}]`, PEOPLE_LIMITS.personName),
        );
      else if (k === 'main') {
        if (typeof v !== 'boolean') throw invalid(k, 'must be a boolean');
        out[k] = v;
      } else if (k === 'person') out[k] = displayName(v, k, PEOPLE_LIMITS.personName);
      else if (k === 'team') out[k] = displayName(v, k, PEOPLE_LIMITS.teamName);
      else if (k === 'parent')
        out[k] = v === null ? null : displayName(v, k, PEOPLE_LIMITS.teamName);
      else if (k === 'name')
        out[k] =
          op === 'renameTeam' || op === 'createTeam'
            ? displayName(v, k, PEOPLE_LIMITS.teamName)
            : displayName(v, k, PEOPLE_LIMITS.personName);
    }
    return out as PeopleOp;
  } catch (err) {
    if (err instanceof PeopleError) throw new PeopleError('bad_request', err.message);
    throw err;
  }
}

/** Index of each person by folded name (built once per change: changes name thousands). */
function nameIndex(doc: PeopleDoc): Map<string, number> {
  return new Map(doc.people.map((p, i) => [foldName(p.name), i]));
}

function personIndex(names: ReadonlyMap<string, number>, name: string): number {
  const i = names.get(foldName(name));
  if (i === undefined) throw new PeopleError('not_found', `No person named "${name}".`);
  return i;
}

function findTeam(doc: PeopleDoc, name: string): TeamDoc {
  const team = doc.teams.find((t) => foldName(t.name) === foldName(name));
  if (!team) throw new PeopleError('not_found', `No team named "${name}".`);
  return team;
}

function ownerIndex(doc: PeopleDoc): Map<string, number> {
  const owners = new Map<string, number>();
  doc.people.forEach((p, i) => {
    for (const id of p.identities) owners.set(identityKey(id), i);
  });
  return owners;
}

function nameTaken(doc: PeopleDoc, name: string, except: ReadonlySet<number> = new Set()): boolean {
  return doc.people.some((p, i) => !except.has(i) && foldName(p.name) === foldName(name));
}

/** Folded names in use, and the next number tried per base name (see `freePersonName`). */
interface NameTaker {
  taken: Set<string>;
  next: Map<string, number>;
}

const nameTaker = (doc: PeopleDoc): NameTaker => ({
  taken: new Set(doc.people.map((p) => foldName(p.name))),
  next: new Map(),
});

/**
 * A free person name for a loose identity, marked as taken: its name, else with its email, else
 * numbered. Constant time per name (a change may hold thousands of identities with one name).
 */
function freePersonName(names: NameTaker, id: IdentityRef): string {
  const base = (id.name.trim() || id.email.trim() || 'Unnamed').slice(0, 150).trim();
  const take = (c: string) => {
    names.taken.add(foldName(c));
    return c;
  };
  for (const c of [base, `${base} <${id.email}>`.slice(0, PEOPLE_LIMITS.personName).trim()])
    if (!names.taken.has(foldName(c))) return take(c);
  const folded = foldName(base);
  for (let n = names.next.get(folded) ?? 2; ; n++) {
    const c = `${base} (${String(n)})`;
    if (!names.taken.has(foldName(c))) {
      names.next.set(folded, n + 1);
      return take(c);
    }
  }
}

/** The people and loose identities a change targets (people named, then identities' owners). */
function targets(
  doc: PeopleDoc,
  people: string[],
  identities: IdentityRef[],
): { persons: number[]; loose: IdentityRef[] } {
  const owners = ownerIndex(doc);
  const names = nameIndex(doc);
  const chosen = new Set<number>();
  const persons: number[] = [];
  const add = (i: number) => {
    if (!chosen.has(i)) persons.push(i);
    chosen.add(i);
  };
  for (const name of people) add(personIndex(names, name));
  const loose = new Map<string, IdentityRef>();
  for (const id of identities) {
    const owner = owners.get(identityKey(id));
    if (owner !== undefined) add(owner);
    else loose.set(identityKey(id), id);
  }
  return { persons, loose: [...loose.values()] };
}

function addTeam(doc: PeopleDoc, name: string): string {
  const existing = doc.teams.find((t) => foldName(t.name) === foldName(name));
  if (existing) return existing.name;
  doc.teams.push({ name, parent: null });
  return name;
}

/** Applies one change to a copy of `doc`; the result is checked against the limits. */
export function applyPeopleOp(current: PeopleDoc, op: PeopleOp): PeopleDoc {
  const doc = structuredClone(current);
  switch (op.op) {
    case 'merge': {
      const { persons, loose } = targets(doc, op.people, op.identities);
      if (persons.length + loose.length < 2)
        throw new PeopleError('bad_request', 'Select at least two identities or people to merge.');
      const first = persons[0];
      const name =
        op.name ?? (first !== undefined ? doc.people[first]?.name : undefined) ?? loose[0]?.name;
      if (!name?.trim()) throw new PeopleError('bad_request', 'Give the person a name.');
      if (nameTaken(doc, name, new Set(persons)))
        throw new PeopleError('name_taken', `Another person is already named "${name}".`);
      const teams: string[] = [];
      const identities: IdentityRef[] = [];
      for (const i of persons) {
        const p = doc.people[i];
        if (!p) continue;
        for (const t of p.teams) if (!teams.includes(t)) teams.push(t);
        identities.push(...p.identities);
      }
      identities.push(...loose);
      if (teams.length > PEOPLE_LIMITS.teamsPerPerson)
        throw new PeopleError(
          'too_large',
          `Together they are in ${String(teams.length)} teams; a person can be in ${String(PEOPLE_LIMITS.teamsPerPerson)}.`,
        );
      const merged: PersonDoc = { name: name.trim(), teams, identities };
      const at = first ?? doc.people.length;
      const gone = new Set(persons);
      const kept = doc.people.filter((_, i) => !gone.has(i));
      const before = doc.people.slice(0, at).filter((_, i) => !gone.has(i)).length;
      kept.splice(before, 0, merged);
      doc.people = kept;
      break;
    }
    case 'assign': {
      const { persons, loose } = targets(doc, op.people, op.identities);
      if (persons.length + loose.length === 0)
        throw new PeopleError('bad_request', 'Select identities or people to assign.');
      const team = addTeam(doc, op.team);
      if (doc.people.length + loose.length > PEOPLE_LIMITS.people)
        throw new PeopleError('too_large', `At most ${String(PEOPLE_LIMITS.people)} people.`);
      const names = nameTaker(doc);
      for (const id of loose) {
        doc.people.push({ name: freePersonName(names, id), teams: [], identities: [id] });
        persons.push(doc.people.length - 1);
      }
      for (const i of persons) {
        const p = doc.people[i];
        if (!p) continue;
        const main = op.main !== false;
        if (p.teams.includes(team)) {
          if (main) p.teams = [team, ...p.teams.filter((t) => t !== team)];
        } else {
          if (p.teams.length >= PEOPLE_LIMITS.teamsPerPerson)
            throw new PeopleError(
              'too_large',
              `"${p.name}" already has ${String(PEOPLE_LIMITS.teamsPerPerson)} teams.`,
            );
          if (main) p.teams.unshift(team);
          else p.teams.push(team);
        }
      }
      break;
    }
    case 'unassign': {
      const team = findTeam(doc, op.team).name;
      const names = nameIndex(doc);
      for (const name of op.people) {
        const p = doc.people[personIndex(names, name)];
        if (p) p.teams = p.teams.filter((t) => t !== team);
      }
      break;
    }
    case 'mainTeam': {
      const team = findTeam(doc, op.team).name;
      const p = doc.people[personIndex(nameIndex(doc), op.person)];
      if (!p?.teams.includes(team))
        throw new PeopleError('bad_request', `"${op.person}" is not in team "${team}".`);
      p.teams = [team, ...p.teams.filter((t) => t !== team)];
      break;
    }
    case 'renamePerson': {
      const i = personIndex(nameIndex(doc), op.person);
      if (nameTaken(doc, op.name, new Set([i])))
        throw new PeopleError('name_taken', `Another person is already named "${op.name}".`);
      const p = doc.people[i];
      if (p) p.name = op.name;
      break;
    }
    case 'renameTeam': {
      const old = findTeam(doc, op.team).name;
      if (doc.teams.some((t) => t.name !== old && foldName(t.name) === foldName(op.name)))
        throw new PeopleError('name_taken', `Another team is already named "${op.name}".`);
      for (const t of doc.teams) {
        if (t.name === old) t.name = op.name;
        if (t.parent === old) t.parent = op.name;
      }
      for (const p of doc.people) p.teams = p.teams.map((t) => (t === old ? op.name : t));
      break;
    }
    case 'createTeam': {
      if (doc.teams.some((t) => foldName(t.name) === foldName(op.name)))
        throw new PeopleError('name_taken', `A team is already named "${op.name}".`);
      const parent = op.parent == null ? null : findTeam(doc, op.parent).name;
      doc.teams.push({ name: op.name, parent });
      validateTeamChange(doc.teams);
      break;
    }
    case 'moveTeam': {
      findTeam(doc, op.team).parent = op.parent === null ? null : findTeam(doc, op.parent).name;
      validateTeamChange(doc.teams);
      break;
    }
    case 'detach': {
      const keys = new Set(op.identities.map(identityKey));
      for (const p of doc.people)
        p.identities = p.identities.filter((i) => !keys.has(identityKey(i)));
      doc.people = doc.people.filter((p) => p.identities.length > 0);
      break;
    }
    case 'deletePeople': {
      const names = nameIndex(doc);
      const gone = new Set(op.people.map((name) => personIndex(names, name)));
      doc.people = doc.people.filter((_, i) => !gone.has(i));
      break;
    }
    case 'deleteTeam': {
      const team = findTeam(doc, op.team);
      doc.teams = doc.teams.filter((t) => t !== team);
      for (const t of doc.teams) if (t.parent === team.name) t.parent = team.parent;
      for (const p of doc.people) p.teams = p.teams.filter((t) => t !== team.name);
      break;
    }
  }
  return checkDoc(doc);
}

function validateTeamChange(teams: readonly TeamDoc[]): void {
  try {
    validateTeamTree(teams);
  } catch (err) {
    if (err instanceof PeopleError) throw new PeopleError('bad_request', err.message);
    throw err;
  }
}

/** Re-validates a changed document (limits, uniqueness). */
function checkDoc(doc: PeopleDoc): PeopleDoc {
  try {
    const parsed = parsePeopleDoc(JSON.parse(JSON.stringify(doc)));
    serializePeopleDoc(parsed);
    return parsed;
  } catch (err) {
    if (err instanceof PeopleError && err.code === 'invalid_document')
      throw new PeopleError('too_large', `The change was refused: ${err.message}.`);
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Import

export type ImportMode = 'merge' | 'replace';

export interface ImportConflict {
  identity: IdentityRef;
  /** Person the identity stays with. */
  keptIn: string;
  /** Imported person that also claimed it. */
  ignoredFrom: string;
}

export interface ImportReport {
  mode: ImportMode;
  teamsAdded: number;
  peopleAdded: number;
  peopleUpdated: number;
  identitiesAdded: number;
  /** Imported people left out because all their identities were conflicts. */
  peopleSkipped: number;
  conflicts: ImportConflict[];
  /** Conflicts beyond those listed. */
  moreConflicts: number;
  parentConflicts: { team: string; keptParent: string | null; ignoredParent: string | null }[];
  moreParentConflicts: number;
}

const MAX_REPORTED_CONFLICTS = 100;

/**
 * Imports a validated document. `replace`: it becomes the configuration. `merge`: teams are
 * added by name; an imported person joins the existing person of the same name (identities and
 * teams added, the existing main team kept) or is added; an identity that already belongs to
 * another person stays there and is reported as a conflict.
 */
export function importPeopleDoc(
  current: PeopleDoc,
  incoming: PeopleDoc,
  mode: ImportMode,
): { doc: PeopleDoc; report: ImportReport } {
  const report: ImportReport = {
    mode,
    teamsAdded: 0,
    peopleAdded: 0,
    peopleUpdated: 0,
    identitiesAdded: 0,
    peopleSkipped: 0,
    conflicts: [],
    moreConflicts: 0,
    parentConflicts: [],
    moreParentConflicts: 0,
  };
  if (mode === 'replace') {
    const doc = checkDoc(incoming);
    report.teamsAdded = doc.teams.length;
    report.peopleAdded = doc.people.length;
    report.identitiesAdded = doc.people.reduce((a, p) => a + p.identities.length, 0);
    return { doc, report };
  }
  const doc = structuredClone(current);
  const existingTeams = new Map(doc.teams.map((t) => [foldName(t.name), t]));
  const teamNames = new Map(incoming.teams.map((t) => [foldName(t.name), t.name]));
  for (const [key, t] of existingTeams) teamNames.set(key, t.name);
  const canonicalTeam = (name: string) => teamNames.get(foldName(name)) ?? name;
  for (const t of incoming.teams) {
    const parent = t.parent === null ? null : canonicalTeam(t.parent);
    const existing = existingTeams.get(foldName(t.name));
    if (!existing) {
      doc.teams.push({ name: t.name, parent });
      report.teamsAdded++;
    } else if (existing.parent !== parent) {
      if (report.parentConflicts.length < MAX_REPORTED_CONFLICTS)
        report.parentConflicts.push({
          team: existing.name,
          keptParent: existing.parent,
          ignoredParent: parent,
        });
      else report.moreParentConflicts++;
    }
  }
  // Existing parents win, so attaching new teams can exceed the depth of either input forest.
  validateTeamTree(doc.teams);
  if (doc.teams.length > PEOPLE_LIMITS.teams)
    throw new PeopleError(
      'too_large',
      `The import would make ${String(doc.teams.length)} teams; at most ${String(PEOPLE_LIMITS.teams)}.`,
    );
  // Indexes built once and kept up to date (an import holds thousands of people).
  const owners = ownerIndex(doc);
  const names = nameIndex(doc);
  for (const p of incoming.people) {
    const existing = names.get(foldName(p.name)) ?? -1;
    const fresh: IdentityRef[] = [];
    for (const id of p.identities) {
      const owner = owners.get(identityKey(id));
      if (owner === undefined) fresh.push(id);
      else if (owner !== existing) {
        if (report.conflicts.length < MAX_REPORTED_CONFLICTS)
          report.conflicts.push({
            identity: id,
            keptIn: doc.people[owner]?.name ?? '',
            ignoredFrom: p.name,
          });
        else report.moreConflicts++;
      }
    }
    const teams = p.teams.map(canonicalTeam);
    const target = doc.people[existing];
    if (target) {
      const newTeams = teams.filter((t) => !target.teams.includes(t));
      if (fresh.length > 0 || newTeams.length > 0) report.peopleUpdated++;
      target.identities.push(...fresh);
      target.teams.push(...newTeams);
      for (const id of fresh) owners.set(identityKey(id), existing);
    } else if (fresh.length > 0) {
      const at = doc.people.push({ name: p.name, teams, identities: fresh }) - 1;
      names.set(foldName(p.name), at);
      for (const id of fresh) owners.set(identityKey(id), at);
      report.peopleAdded++;
    } else {
      report.peopleSkipped++;
    }
    report.identitiesAdded += fresh.length;
  }
  return { doc: checkDoc(doc), report };
}

/** The export: the stored document, stamped (both stamps are ignored on import). */
export function exportPeopleDoc(doc: PeopleDoc, instance: string, now = new Date()) {
  return {
    format: doc.format,
    version: doc.version,
    exportedAt: now.toISOString(),
    instance,
    teams: doc.teams,
    people: doc.people,
  };
}

// ---------------------------------------------------------------------------------------------
// Suggestions

/** Accents, case, punctuation and word order ignored: "Martin, Élodie" ~ "elodie martin". */
export function nameMatchKey(name: string): string | null {
  const words = name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .sort();
  const key = words.join(' ');
  return key.replace(/ /g, '').length >= 3 ? key : null;
}

/** Local parts shared by unrelated people (bots, defaults). */
const GENERIC_LOCAL_PARTS = new Set([
  'admin',
  'bot',
  'build',
  'ci',
  'contact',
  'deploy',
  'dev',
  'developer',
  'git',
  'github',
  'gitlab',
  'info',
  'mail',
  'noreply',
  'root',
  'support',
  'test',
  'ubuntu',
  'user',
]);

/** Email local part without case, accents, `+tag` or separators: "J.Doe+ci@x" ~ "jdoe@y". */
export function emailMatchKey(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at <= 0) return null;
  let local = email
    .slice(0, at)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  // GitHub's no-reply addresses: <id>+<login>@users.noreply.github.com.
  local = /^\d+\+(.+)$/.exec(local)?.[1] ?? local;
  local = local.split('+')[0] ?? '';
  local = local.replace(/[^\p{L}\p{N}]+/gu, '');
  if (local.length < 3 || GENERIC_LOCAL_PARTS.has(local) || /^\d+$/.test(local)) return null;
  return local;
}

export interface Suggestion {
  /** Stable id (sorted members). */
  id: string;
  reason: 'name' | 'email';
  /** Existing people involved (merged together with the identities). */
  people: string[];
  /** Identities in no person yet. */
  identities: IdentityRef[];
  /** Name the merged person gets. */
  name: string;
}

export const MAX_SUGGESTIONS = 50;

/** Analysed branches looked at for the identity list, most recent first (each one costs an access check). */
export const MAX_PEOPLE_BRANCHES = 200;

/**
 * Groups of identities and people that look like one person (same name or same email local
 * part, ignoring accents, case and punctuation) and are not one person yet. `seen` gives lines,
 * used to order the suggestions and to choose the name.
 */
export function peopleSuggestions(
  doc: PeopleDoc,
  seen: readonly (IdentityRef & { lines: number })[],
): Suggestion[] {
  const owners = ownerIndex(doc);
  const lines = new Map<string, number>();
  const all = new Map<string, IdentityRef>();
  for (const s of seen) {
    const k = identityKey(s);
    lines.set(k, (lines.get(k) ?? 0) + s.lines);
    all.set(k, { name: s.name, email: s.email });
  }
  for (const p of doc.people) for (const id of p.identities) all.set(identityKey(id), id);
  // A unit is a person (all its identities) or a loose identity.
  const unitOf = (k: string) => {
    const owner = owners.get(k);
    return owner === undefined ? `i\n${k}` : `p\n${String(owner)}`;
  };
  const groups = new Map<string, { reason: 'name' | 'email'; units: Set<string> }>();
  for (const [k, id] of all) {
    for (const [reason, key] of [
      ['name', nameMatchKey(id.name)],
      ['email', emailMatchKey(id.email)],
    ] as const) {
      if (key === null) continue;
      const g = groups.get(`${reason}\n${key}`) ?? { reason, units: new Set<string>() };
      g.units.add(unitOf(k));
      groups.set(`${reason}\n${key}`, g);
    }
  }
  const unitLines = (u: string): number => {
    if (u.startsWith('i\n')) return lines.get(u.slice(2)) ?? 0;
    const p = doc.people[Number(u.slice(2))];
    return p ? p.identities.reduce((a, id) => a + (lines.get(identityKey(id)) ?? 0), 0) : 0;
  };
  const out = new Map<string, Suggestion & { lines: number }>();
  const names = nameTaker(doc);
  for (const g of groups.values()) {
    if (g.units.size < 2) continue;
    const units = [...g.units].sort((a, b) => unitLines(b) - unitLines(a) || a.localeCompare(b));
    const id = [...units].sort().join('\u0001');
    if (out.has(id)) continue;
    const people: string[] = [];
    const identities: IdentityRef[] = [];
    for (const u of units) {
      if (u.startsWith('p\n')) {
        const p = doc.people[Number(u.slice(2))];
        if (p) people.push(p.name);
      } else {
        const ref = all.get(u.slice(2));
        if (ref) identities.push(ref);
      }
    }
    // Loose identities only: their name, or a free one if a person already has it.
    const first = identities[0];
    const name = people[0] ?? (first ? freePersonName(names, first) : '');
    if (!name.trim()) continue;
    out.set(id, {
      id,
      reason: g.reason,
      people,
      identities,
      name,
      lines: units.reduce((a, u) => a + unitLines(u), 0),
    });
  }
  return [...out.values()]
    .sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ lines: _lines, ...s }) => s);
}

// ---------------------------------------------------------------------------------------------
// Read-time grouping

export const UNASSIGNED_TEAM = 'Unassigned';
/** Team key of people without a team and of identities in no person. */
export const UNASSIGNED_KEY = 'u';

/** Stable key shared by a team, its memberships and dashboard controls. */
export const teamKey = (name: string) => `t\n${foldName(name)}`;

export interface ResolvedIdentity {
  /** `p\n<folded person name>`, or `i\n<identity key>` for an identity in no person. */
  personKey: string;
  personName: string;
  /** Email of a loose identity, or how many identities a person has. */
  personDetail: string | null;
  /** `t\n<folded team name>` of the main team, or UNASSIGNED_KEY. */
  teamKey: string;
  teamName: string;
}

/** Maps a mailmapped identity to its person and main team under `doc`. */
export function peopleResolver(doc: PeopleDoc): (id: IdentityRef) => ResolvedIdentity {
  const byIdentity = new Map<string, PersonDoc>();
  for (const p of doc.people) for (const id of p.identities) byIdentity.set(identityKey(id), p);
  return (id) => {
    const p = byIdentity.get(identityKey(id));
    if (!p)
      return {
        personKey: `i\n${identityKey(id)}`,
        personName: id.name,
        personDetail: id.email,
        teamKey: UNASSIGNED_KEY,
        teamName: UNASSIGNED_TEAM,
      };
    const team = p.teams[0];
    return {
      personKey: `p\n${foldName(p.name)}`,
      personName: p.name,
      personDetail:
        p.identities.length === 1
          ? (p.identities[0]?.email ?? null)
          : `${String(p.identities.length)} identities`,
      teamKey: team === undefined ? UNASSIGNED_KEY : teamKey(team),
      teamName: team ?? UNASSIGNED_TEAM,
    };
  };
}

export interface IdentityGroups {
  /** People (identities in no person are their own), index = person key of `person`. */
  people: { key: string; name: string; detail: string | null }[];
  teams: { key: string; name: string }[];
  hierarchy: TeamDoc[];
  /** Per identity of the analysis (same order): index into `people` and into `teams`. */
  person: number[];
  team: number[];
}

/** Groups an analysis' identities into people and main teams (single-project dashboard). */
export function groupIdentities(
  identities: readonly IdentityRef[],
  doc: PeopleDoc,
): IdentityGroups {
  const resolve = peopleResolver(doc);
  const out: IdentityGroups = { people: [], teams: [], hierarchy: doc.teams, person: [], team: [] };
  const personIdx = new Map<string, number>();
  const teamIdx = new Map<string, number>();
  for (const id of identities) {
    const r = resolve(id);
    let p = personIdx.get(r.personKey);
    if (p === undefined) {
      p = out.people.length;
      personIdx.set(r.personKey, p);
      out.people.push({ key: r.personKey, name: r.personName, detail: r.personDetail });
    }
    let t = teamIdx.get(r.teamKey);
    if (t === undefined) {
      t = out.teams.length;
      teamIdx.set(r.teamKey, t);
      out.teams.push({ key: r.teamKey, name: r.teamName });
    }
    out.person.push(p);
    out.team.push(t);
  }
  return out;
}
