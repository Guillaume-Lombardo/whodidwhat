import { withGitLab } from '@/lib/api';
import { database } from '@/lib/analysis-api';
import { withOriginCheck } from '@/lib/origin';
import { applyPeopleOp, parsePeopleOp } from '@/lib/people';
import {
  checkOwner,
  ownerOf,
  peopleChange,
  peopleDatabase,
  type PeopleState,
  type PeopleView,
  readJsonBody,
  revisionParam,
  seenIdentities,
  takeChange,
  toState,
} from '@/lib/people-api';
import { changePeople, deletePeople, readPeople, undoPeople } from '@/lib/people-store';

export const dynamic = 'force-dynamic';

/** A change names at most a few thousand identities. */
const MAX_CHANGE_BYTES = 512 * 1024;

/**
 * `GET`: the viewer's people & teams (keyed by instance and GitLab user id) and the identities
 * of the analyses their token may read, with their lines.
 */
export function GET(request: Request): Promise<Response> {
  return withGitLab(request, async (client, session): Promise<PeopleView> => {
    const owner = ownerOf(session);
    const state = toState(readPeople(peopleDatabase(), owner), owner);
    const seen = await seenIdentities(client, session, database());
    return { ...state, ...seen };
  });
}

/**
 * `POST {owner, revision, op, ...}`: one change (see `PeopleOp`), or `{revision, op: "undo"}`. Refused
 * with 409 when the configuration changed since `revision` was read.
 */
export const POST = withOriginCheck((request: Request): Promise<Response> =>
  withGitLab(request, async (_client, session): Promise<PeopleState> => {
    const owner = ownerOf(session);
    takeChange(owner);
    const body = await readJsonBody(request, MAX_CHANGE_BYTES);
    checkOwner(owner, (body as { owner?: unknown } | null)?.owner);
    const revision = revisionParam((body as { revision?: unknown }).revision);
    const db = peopleDatabase();
    if ((body as { op?: unknown }).op === 'undo')
      return toState(
        peopleChange(() => undoPeople(db, owner, revision)),
        owner,
      );
    const op = peopleChange(() => parsePeopleOp(body));
    return toState(
      peopleChange(() => changePeople(db, owner, revision, (doc) => applyPeopleOp(doc, op))),
      owner,
    );
  }),
);

/**
 * `DELETE {owner}`: erases the viewer's people & teams, the copy kept for undo included (it
 * cannot be undone). Refused with 409 from a page of another user or instance.
 */
export const DELETE = withOriginCheck((request: Request): Promise<Response> =>
  withGitLab(request, async (_client, session): Promise<PeopleState> => {
    const owner = ownerOf(session);
    takeChange(owner);
    const body = await readJsonBody(request, 4 * 1024);
    checkOwner(owner, (body as { owner?: unknown } | null)?.owner);
    return toState(deletePeople(peopleDatabase(), owner), owner);
  }),
);
