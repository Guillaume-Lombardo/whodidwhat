import { pageParam, searchParam, withGitLab } from '@/lib/api';
import { listGroups } from '@/lib/gitlab/api';

export const dynamic = 'force-dynamic';

/** Top-level groups, or groups matching `search` at any depth. */
export function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  return withGitLab(request, (client) =>
    listGroups(client, {
      search: searchParam(url),
      page: pageParam(url),
      all: url.searchParams.get('all') === '1',
    }),
  );
}
