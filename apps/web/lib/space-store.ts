import { randomUUID } from 'node:crypto';
import { type Db, personalSpaces } from '@whodidwhat/core/db';
import { and, eq } from 'drizzle-orm';
import { BUCKET_CHOICES, GROUP_BYS } from './aggregate';
import { BadRequest, RequestError } from './api';
import { PEOPLE_LIMITS } from './people';
import type { PeopleOwner } from './people-store';
import { fitsInUrl, isValidBranchName, MAX_SELECTION, selectionSearch } from './selection';
import type { Branch, SavedView, Settings, Space } from './space';

function invalid(): never {
  throw new BadRequest('Check the selection, filters and name (1–80 characters).');
}

function tooLarge(): never {
  throw new RequestError(
    413,
    'too_large',
    'Personal space limit reached. Reduce the selection or remove saved items.',
  );
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown, max = 255): string {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}

function branch(value: unknown): Branch {
  const { id, branch } = record(value);
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof branch !== 'string' ||
    !isValidBranchName(branch) ||
    /[\ud800-\udfff]/u.test(branch)
  )
    invalid();
  return { id, branch };
}

function settingsFor(value: unknown, entries: Branch[], instance: string): Settings {
  const { by, top, teamLevel, teamFilter, bucket, axis, filters } = record(value);
  const grouping = GROUP_BYS.find((g) => g === by);
  const size = BUCKET_CHOICES.find((b) => b === bucket);
  const single = entries.length === 1 && record(value).combined !== true;
  if (
    !grouping ||
    !size ||
    (top !== 3 && top !== 5 && top !== 8) ||
    (axis !== 'time' && axis !== 'commit') ||
    (!single && axis === 'commit') ||
    (single && (grouping === 'group' || grouping === 'project'))
  )
    invalid();
  const params = new URLSearchParams(selectionSearch('', entries, instance));
  const values = (key: string) => {
    const list = record(filters)[key];
    if (!Array.isArray(list) || list.length > MAX_SELECTION) invalid();
    return list.map((v: unknown) => {
      const s = text(v);
      if (key === 'component' && (!s || s.length > 64 || /[\\/\p{Cc}\p{Cs}]/u.test(s))) invalid();
      if (key === 'project' && !entries.some((e) => String(e.id) === s)) invalid();
      params.append(key, s);
      return s;
    });
  };
  const result = {
    ...(record(filters).component !== undefined ? { component: values('component') } : {}),
    lang: values('lang'),
    project: values('project'),
    group: values('group'),
  };
  if (single && (result.project.length || result.group.length)) invalid();
  const level = text(teamLevel);
  const team = text(teamFilter);
  params.set('teamLevel', JSON.stringify(level));
  params.set('team', JSON.stringify(team));
  if (
    params.toString().length > 12000 ||
    JSON.stringify(level).length > 6 * PEOPLE_LIMITS.teamName + 16 ||
    JSON.stringify(team).length > 6 * PEOPLE_LIMITS.teamName + 16
  )
    tooLarge();
  return {
    combined: !single,
    by: grouping,
    top,
    bucket: size,
    axis,
    teamLevel: level,
    teamFilter: team,
    filters: result,
  };
}

function change(items: SavedView[], body: Record<string, unknown>, instance: string) {
  const { op, id } = body;
  const current = items.find((item) => item.id === id);
  if (op === 'pin') {
    const entry = branch(body.entry);
    if (!fitsInUrl([entry], instance)) tooLarge();
    if (
      items.some(
        (i) =>
          i.name === null && i.entries[0]?.id === entry.id && i.entries[0].branch === entry.branch,
      )
    )
      invalid();
    items.push({ id: randomUUID(), name: null, settings: null, entries: [entry] });
  } else if (op === 'remove' && current) {
    items.splice(items.indexOf(current), 1);
  } else {
    const name = text(body.name, 80).trim();
    if (
      !name ||
      /[\p{Cc}\p{Cs}]/u.test(name) ||
      items.some((i) => i.name === name && i !== current)
    )
      invalid();
    if (op === 'rename' && current?.name) current.name = name;
    else if (op === 'save' && (id === undefined || current?.name)) {
      if (!Array.isArray(body.entries) || !body.entries.length) invalid();
      if (body.entries.length > MAX_SELECTION) tooLarge();
      const entries = body.entries.map(branch);
      if (new Set(entries.map((e) => e.id)).size !== entries.length) invalid();
      if (!fitsInUrl(entries, instance)) tooLarge();
      const settings = settingsFor(body.settings, entries, instance);
      const item = { id: current?.id ?? randomUUID(), name, entries, settings };
      if (current) items[items.indexOf(current)] = item;
      else items.push(item);
    } else invalid();
  }
  const pins = items.filter((i) => i.name === null).length;
  if (pins > 200 || items.length - pins > 50) tooLarge();
}

const where = (owner: PeopleOwner) =>
  and(eq(personalSpaces.instance, owner.instance), eq(personalSpaces.userId, owner.userId));

export function readSpace(db: Db, owner: PeopleOwner): Space {
  const row = db.select().from(personalSpaces).where(where(owner)).get();
  return {
    revision: row?.revision ?? null,
    items: row ? (JSON.parse(row.data) as SavedView[]) : [],
  };
}

export function changeSpace(db: Db, owner: PeopleOwner, input: unknown, erase: boolean): Space {
  const body = record(input);
  return db.transaction(
    () => {
      const current = readSpace(db, owner);
      if (current.revision !== body.revision)
        throw new RequestError(409, 'stale', 'Your personal space changed. Reload before editing.');
      if (!erase) change(current.items, body, owner.instance);
      if (erase || current.items.length === 0) {
        db.delete(personalSpaces).where(where(owner)).run();
        return { revision: null, items: [] };
      }
      const data = JSON.stringify(current.items);
      if (Buffer.byteLength(data) > 512 * 1024) tooLarge();
      // A deleted and recreated space must never accept edits from a tab with an old revision.
      const revision = randomUUID();
      db.insert(personalSpaces)
        .values({ ...owner, revision, data })
        .onConflictDoUpdate({
          target: [personalSpaces.instance, personalSpaces.userId],
          set: { revision, data },
        })
        .run();
      return { revision, items: current.items };
    },
    { behavior: 'immediate' },
  );
}
