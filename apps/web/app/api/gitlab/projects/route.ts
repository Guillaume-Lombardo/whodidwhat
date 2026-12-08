import { pageParam, searchParam, withGitLab } from '@/lib/api';
import { listMemberProjects } from '@/lib/gitlab/api';

export const dynamic = 'force-dynamic';

/** Projects the user is a member of, optionally filtered by `search`. */
export function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  return withGitLab(request, (client) =>
    listMemberProjects(client, { search: searchParam(url), page: pageParam(url) }),
  );
}
