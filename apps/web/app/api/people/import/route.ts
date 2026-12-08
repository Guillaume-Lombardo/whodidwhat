import { RequestError, withGitLab } from '@/lib/api';
import { withOriginCheck } from '@/lib/origin';
import {
  type ImportMode,
  type ImportReport,
  importPeopleDoc,
  PEOPLE_LIMITS,
  parsePeopleDoc,
} from '@/lib/people';
import {
  checkOwner,
  ownerOf,
  peopleChange,
  peopleDatabase,
  type PeopleState,
  readJsonBody,
  revisionParam,
  takeChange,
  toState,
} from '@/lib/people-api';
import { changePeople } from '@/lib/people-store';

export const dynamic = 'force-dynamic';

/**
 * `POST ?mode=merge|replace&owner=<owner>&revision=<n>` with an exported document as the body (at most 1 MB):
 * validated strictly, then merged into the viewer's configuration or replacing it. The answer
 * reports what was added and the conflicts (identities already in another person stay there).
 * Undoable like any change.
 */
export const POST = withOriginCheck((request: Request): Promise<Response> =>
  withGitLab(request, async (_client, session): Promise<PeopleState & { report: ImportReport }> => {
    const q = new URL(request.url).searchParams;
    const mode = q.get('mode') as ImportMode;
    if (mode !== 'merge' && mode !== 'replace')
      throw new RequestError(400, 'bad_request', 'mode must be "merge" or "replace".');
    const owner = ownerOf(session);
    takeChange(owner);
    checkOwner(owner, q.get('owner'));
    const rawRevision = q.get('revision');
    const revision = revisionParam(
      rawRevision !== null && /^\d{1,15}$/.test(rawRevision) ? Number(rawRevision) : null,
    );
    // The stamps of an export (`exportedAt`, `instance`) come on top of the stored document.
    const body = await readJsonBody(request, PEOPLE_LIMITS.bytes + 1024);
    const incoming = peopleChange(() => parsePeopleDoc(body));
    let report: ImportReport | undefined;
    const state = peopleChange(() =>
      changePeople(peopleDatabase(), owner, revision, (doc) => {
        const result = importPeopleDoc(doc, incoming, mode);
        report = result.report;
        return result.doc;
      }),
    );
    if (!report) throw new Error('import report missing');
    return { ...toState(state, owner), report };
  }),
);
