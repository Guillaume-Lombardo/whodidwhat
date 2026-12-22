import { access, AccessDenied } from '@/lib/analysis-api';
import { RequestError, withGitLab } from '@/lib/api';
import { mapLimit, toProject } from '@/lib/gitlab/api';
import { GitLabError, type GitLabClient } from '@/lib/gitlab/client';
import { withOriginCheck } from '@/lib/origin';
import { ownerOf, peopleDatabase, readJsonBody } from '@/lib/people-api';
import { takeSpaceChange, takeSpaceOpen } from '@/lib/rate-limit';
import type { SessionData } from '@/lib/session';
import { type OpenView, spaceOwner } from '@/lib/space';
import { changeSpace, readSpace } from '@/lib/space-store';

export const dynamic = 'force-dynamic';

function ownerFor(request: Request, session: SessionData) {
  const owner = ownerOf(session);
  if (request.headers.get('x-space-owner') !== spaceOwner(owner.instance, owner.userId))
    throw new RequestError(409, 'stale', 'Session changed. Reload the page.');
  return owner;
}

async function verifyUser(client: GitLabClient, id: number) {
  const user = await client.get('/user');
  if (!user || typeof user !== 'object' || !('id' in user) || user.id !== id)
    throw new GitLabError('unauthorized', 'Session changed.');
}

function checkLimit(wait: number | null) {
  if (wait !== null)
    throw new RequestError(
      429,
      'rate_limited',
      'Too many personal space requests. Try again later.',
      {
        'Retry-After': String(wait),
      },
    );
}

export function GET(request: Request) {
  return withGitLab(request, async (client, session) => {
    const owner = ownerFor(request, session);
    const id = new URL(request.url).searchParams.get('open');
    if (id !== null) checkLimit(takeSpaceOpen(spaceOwner(owner.instance, owner.userId)));
    await verifyUser(client, owner.userId);
    const space = readSpace(peopleDatabase(), owner);
    if (id === null) return space;
    const item = space.items.find((i) => i.id === id);
    if (!item) throw new RequestError(404, 'not_found', 'Saved item unavailable.');
    // Bypass even a warm grant. No GitLab metadata or analysis request for a refused branch.
    const labels = await mapLimit(item.entries, 6, async ({ id, branch }) => {
      try {
        await access(client, session, id, branch, true);
        const project = toProject(await client.get(`/projects/${String(id)}`));
        return project.id === id ? project.nameWithNamespace : null;
      } catch (err) {
        if (err instanceof AccessDenied && err.reason === 'unauthorized')
          throw new GitLabError('unauthorized', err.message);
        if (err instanceof GitLabError && err.code === 'unauthorized') throw err;
        if (err instanceof GitLabError || err instanceof AccessDenied) return null;
        throw err;
      }
    });
    return { space, item, labels } satisfies OpenView;
  });
}

const mutate = (erase: boolean) => (request: Request) =>
  withGitLab(request, async (client, session) => {
    const owner = ownerFor(request, session);
    checkLimit(takeSpaceChange(spaceOwner(owner.instance, owner.userId)));
    const input = await readJsonBody(request, erase ? 4096 : 64 * 1024);
    await verifyUser(client, owner.userId);
    return changeSpace(peopleDatabase(), owner, input, erase);
  });
export const POST = withOriginCheck(mutate(false));
export const DELETE = withOriginCheck(mutate(true));
