import { withGitLab } from '@/lib/api';
import { database } from '@/lib/analysis-api';
import { withOriginCheck } from '@/lib/origin';
import { applyPeopleOp, parsePeopleOp } from '@/lib/people';
import {
  ownerOf,
  peopleChange,
  peopleDatabase,
  type PeopleState,
  type PeopleView,
  readJsonBody,
  revisionParam,
  seenIdentities,
  toState,
} from '@/lib/people-api';
import { changePeople, readPeople, undoPeople } from '@/lib/people-store';

export const dynamic = 'force-dynamic';

/** A change names at most a few thousand identities. */
const MAX_CHANGE_BYTES = 512 * 1024;

/**
 * `GET`: the viewer's people & teams (keyed by instance and GitLab user id) and the identities
 * of the analyses their token may read, with their lines.
 */
export function GET(request: Request): Promise<Response> {
  return withGitLab(request, async (client, session): Promise<PeopleView> => {
    const state = toState(readPeople(peopleDatabase(), ownerOf(session)));
    const seen = await seenIdentities(client, session, database());
    return { ...state, ...seen };
  });
}

/**
 * `POST {revision, op, ...}`: one change (see `PeopleOp`), or `{revision, op: "undo"}`. Refused
 * with 409 when the configuration changed since `revision` was read.
 */
export const POST = withOriginCheck((request: Request): Promise<Response> =>
  withGitLab(request, async (_client, session): Promise<PeopleState> => {
    const body = await readJsonBody(request, MAX_CHANGE_BYTES);
    const revision = revisionParam((body as { revision?: unknown } | null)?.revision);
    const db = peopleDatabase();
    const owner = ownerOf(session);
    if ((body as { op?: unknown }).op === 'undo')
      return toState(peopleChange(() => undoPeople(db, owner, revision)));
    const op = peopleChange(() => parsePeopleOp(body));
    return toState(
      peopleChange(() => changePeople(db, owner, revision, (doc) => applyPeopleOp(doc, op))),
    );
  }),
);
