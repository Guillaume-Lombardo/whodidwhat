import { ALGO_VERSION, type Db } from '@whodidwhat/core/db';
import { cachedCube } from './aggregate';
import { recentlyDenied, rememberDenial } from './access';
import { checkProjects, viewerOf } from './analysis-api';
import { CURRENT_RULES_HASH, currentAnalysis } from './analyses';
import { BodyTooLarge, readLimitedText, RequestError } from './api';
import { getConfig } from './config';
import { getWriteDb } from './db';
import type { GitLabClient } from './gitlab/client';
import {
  identityKey,
  type IdentityRef,
  MAX_PEOPLE_BRANCHES,
  type PeopleDoc,
  PeopleError,
} from './people';
import { type PeopleOwner, StaleRevision, type StoredPeople } from './people-store';
import { takePeopleChange } from './rate-limit';
import type { SessionData } from './session';

/** Helpers of the people & teams routes. */

export function ownerOf(session: SessionData): PeopleOwner {
  return { instance: session.instance, userId: session.user.id };
}

/** The writable connection (people_configs only), or a 503 before the worker created the file. */
export function peopleDatabase(): Db {
  try {
    return getWriteDb(getConfig().dataDir);
  } catch {
    throw new RequestError(
      503,
      'storage_unavailable',
      'People and teams are not available yet: the worker has not started.',
    );
  }
}

/** What the browser gets after every read or change. */
export interface PeopleState {
  /** Whose configuration this is (instance and user id): sent back with every change. */
  owner: string;
  revision: number;
  canUndo: boolean;
  doc: PeopleDoc;
}

const ownerKey = (owner: PeopleOwner) => `${owner.instance} ${String(owner.userId)}`;

export const toState = (s: StoredPeople, owner: PeopleOwner): PeopleState => ({
  owner: ownerKey(owner),
  revision: s.revision,
  canUndo: s.canUndo,
  doc: s.doc,
});

/**
 * Counts one change (change, undo, delete all, import) of this GitLab user against the in-memory
 * limit; refused with 429 and `Retry-After` beyond it.
 */
export function takeChange(owner: PeopleOwner): void {
  const wait = takePeopleChange(ownerKey(owner));
  if (wait !== null)
    throw new RequestError(
      429,
      'rate_limited',
      `Too many changes to your people and teams. Try again in ${String(wait)} s.`,
      { 'Retry-After': String(wait) },
    );
}

/**
 * A change must come from a page showing this owner's configuration: after signing in as someone
 * else (or on another instance) in another tab, an old page's change is refused, not applied to
 * the new owner's configuration with identities the old one could see.
 */
export function checkOwner(owner: PeopleOwner, sent: unknown): void {
  if (sent !== ownerKey(owner))
    throw new RequestError(
      409,
      'stale',
      'You signed in as another user or on another instance. Your people and teams were reloaded.',
    );
}

/** An identity seen in an analysis the viewer may read, with its lines summed over them. */
export interface SeenIdentity extends IdentityRef {
  /** Surviving lines at the analysed heads (excluded files left out). */
  lines: number;
  /** Projects whose analysis has this identity. */
  projects: number;
}

export interface PeopleView extends PeopleState {
  identities: SeenIdentity[];
  coverage: {
    /** Branches whose current analysis the viewer's token can read. */
    readable: number;
    /** More analysed branches exist than were looked at (MAX_BRANCHES, most recent first). */
    truncated: boolean;
  };
}

/** Analysed branches looked at for the identity list (each one costs an access check). */
export const MAX_BRANCHES = MAX_PEOPLE_BRANCHES;

/** Branches of this instance with a published analysis (current algorithm and rules). */
function analysedBranches(db: Db, instance: string): { id: number; branch: string }[] {
  return db.$client
    .prepare(
      `select project_id id, branch from analyses
       where instance = ? and state = 'ready' and algo_version = ? and rules_hash = ?
       group by project_id, branch order by max(published_at) desc limit ?`,
    )
    .all(instance, ALGO_VERSION, CURRENT_RULES_HASH, MAX_BRANCHES + 1) as {
    id: number;
    branch: string;
  }[];
}

/**
 * Identities of every analysis the viewer may read: each analysed branch of the instance passes
 * the access check with the viewer's token (the same check as every dashboard read), and only the
 * current analysis of a granted branch is read. Identities of other projects never leave the
 * server. Grants come from the shared access cache; refusals (not found, forbidden) are remembered
 * for the same 5 minutes, so a reload does not check the refused branches again.
 */
export async function seenIdentities(
  client: GitLabClient,
  session: SessionData,
  db: Db,
): Promise<{ identities: SeenIdentity[]; coverage: PeopleView['coverage'] }> {
  const all = analysedBranches(db, session.instance);
  const named = all.slice(0, MAX_BRANCHES);
  const viewer = viewerOf(session);
  const checked = await checkProjects(
    client,
    session,
    db,
    named.filter((b) => !recentlyDenied(viewer, b.id, b.branch)),
  );
  for (const { id, branch, status } of checked) {
    if (
      status.state === 'denied' &&
      (status.reason === 'not_found' || status.reason === 'forbidden')
    )
      rememberDenial(viewer, id, branch);
  }
  return db.transaction(
    () => {
      const seen = new Map<string, SeenIdentity>();
      const projects = new Map<string, Set<number>>();
      let readable = 0;
      for (const { id, branch, status, headSha } of checked) {
        if (status.state !== 'ready' || headSha === null) continue;
        const analysis = currentAnalysis(
          db,
          { instance: session.instance, projectId: id, branch },
          headSha,
        );
        if (!analysis) continue;
        readable++;
        const cube = cachedCube(db, analysis);
        const width = cube.languages.length;
        cube.people.forEach((p, i) => {
          let lines = 0;
          for (let l = 0; l < width; l++) lines += cube.head[i * width + l] ?? 0;
          const key = identityKey(p);
          const entry = seen.get(key) ?? { name: p.name, email: p.email, lines: 0, projects: 0 };
          const ids = projects.get(key) ?? new Set<number>();
          ids.add(id); // two branches of one project count once
          projects.set(key, ids);
          entry.lines += lines;
          entry.projects = ids.size;
          seen.set(key, entry);
        });
      }
      return {
        identities: [...seen.values()].sort(
          (a, b) => b.lines - a.lines || a.name.localeCompare(b.name),
        ),
        coverage: { readable, truncated: all.length > named.length },
      };
    },
    { behavior: 'deferred' },
  );
}

/** Reads a JSON body of at most `max` bytes. */
export async function readJsonBody(request: Request, max: number): Promise<unknown> {
  let text: string;
  try {
    text = await readLimitedText(request, max);
  } catch (err) {
    if (err instanceof BodyTooLarge)
      throw new RequestError(
        413,
        'too_large',
        `The request is larger than ${String(Math.round(max / 1000))} kB.`,
      );
    throw err;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RequestError(400, 'bad_request', 'The request is not valid JSON.');
  }
}

/** The revision the viewer last read (sent with every change). */
export function revisionParam(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new RequestError(400, 'bad_request', 'revision must be a non-negative integer.');
  return value;
}

const PEOPLE_STATUS: Record<PeopleError['code'], number> = {
  invalid_document: 400,
  bad_request: 400,
  not_found: 404,
  name_taken: 409,
  too_large: 413,
};

/** Runs a change, turning model errors into request errors (their messages reach the browser). */
export function peopleChange<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof PeopleError)
      throw new RequestError(PEOPLE_STATUS[err.code], err.code, err.message);
    if (err instanceof StaleRevision)
      throw new RequestError(
        409,
        'stale',
        'Your people and teams changed in another tab or window. They were reloaded.',
      );
    throw err;
  }
}
