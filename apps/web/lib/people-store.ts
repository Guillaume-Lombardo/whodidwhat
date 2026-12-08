import { type Db, peopleConfigs } from '@whodidwhat/core/db';
import { and, eq } from 'drizzle-orm';
import { emptyPeopleDoc, type PeopleDoc, parsePeopleDoc, serializePeopleDoc } from './people';

/**
 * Storage of each viewer's people & teams (PLAN §5): one row per (normalized instance, GitLab
 * user id), never purged. A group or project access token signs in as its bot user, so everyone
 * using that token shares the bot user's configuration.
 */

export interface PeopleOwner {
  instance: string;
  userId: number;
}

export interface StoredPeople {
  doc: PeopleDoc;
  /** 0 before the first change. */
  revision: number;
  /** Whether the last change can be undone. */
  canUndo: boolean;
}

/** The configuration changed since the viewer read it (another tab). */
export class StaleRevision extends Error {
  constructor(readonly current: StoredPeople) {
    super('The configuration changed in the meantime.');
    this.name = 'StaleRevision';
  }
}

const where = (owner: PeopleOwner) =>
  and(eq(peopleConfigs.instance, owner.instance), eq(peopleConfigs.userId, owner.userId));

export function readPeople(db: Db, owner: PeopleOwner): StoredPeople {
  const row = db.select().from(peopleConfigs).where(where(owner)).get();
  if (!row) return { doc: emptyPeopleDoc(), revision: 0, canUndo: false };
  return {
    doc: parsePeopleDoc(JSON.parse(row.data)),
    revision: row.revision,
    canUndo: row.previous !== null,
  };
}

function save(
  db: Db,
  owner: PeopleOwner,
  revision: number,
  doc: PeopleDoc,
  previous: PeopleDoc | null,
): StoredPeople {
  const data = serializePeopleDoc(doc);
  const values = {
    revision: revision + 1,
    data,
    previous: previous === null ? null : serializePeopleDoc(previous),
    updatedAt: Date.now(),
  };
  db.insert(peopleConfigs)
    .values({ instance: owner.instance, userId: owner.userId, ...values })
    .onConflictDoUpdate({
      target: [peopleConfigs.instance, peopleConfigs.userId],
      set: values,
    })
    .run();
  return { doc, revision: revision + 1, canUndo: previous !== null };
}

/**
 * Applies `change` to the configuration the viewer last read (`expected` revision), keeping the
 * previous document for one undo. One write transaction: two tabs never lose each other's change.
 */
export function changePeople(
  db: Db,
  owner: PeopleOwner,
  expected: number,
  change: (doc: PeopleDoc) => PeopleDoc,
): StoredPeople {
  return db.transaction(
    () => {
      const current = readPeople(db, owner);
      if (current.revision !== expected) throw new StaleRevision(current);
      const next = change(current.doc);
      // Nothing changed (the same import again, a repeated assignment): keep the undo state.
      if (JSON.stringify(next) === JSON.stringify(current.doc)) return current;
      return save(db, owner, current.revision, next, current.doc);
    },
    { behavior: 'immediate' },
  );
}

/** Restores the document before the last change (once: an undo cannot itself be undone). */
export function undoPeople(db: Db, owner: PeopleOwner, expected: number): StoredPeople {
  return db.transaction(
    () => {
      const current = readPeople(db, owner);
      if (current.revision !== expected) throw new StaleRevision(current);
      const row = db
        .select({ previous: peopleConfigs.previous })
        .from(peopleConfigs)
        .where(where(owner))
        .get();
      if (!row?.previous) return current;
      return save(db, owner, current.revision, parsePeopleDoc(JSON.parse(row.previous)), null);
    },
    { behavior: 'immediate' },
  );
}

/**
 * Deletes the viewer's whole configuration, the document kept for undo included: nothing of it
 * stays on the server, and the next read starts again from an empty document at revision 0.
 */
export function deletePeople(db: Db, owner: PeopleOwner): StoredPeople {
  db.delete(peopleConfigs).where(where(owner)).run();
  return { doc: emptyPeopleDoc(), revision: 0, canUndo: false };
}
