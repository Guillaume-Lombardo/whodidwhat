import { pageParam, positiveInt, searchParam, withGitLab } from '@/lib/api';
import { listGroupChildren } from '@/lib/gitlab/api';

export const dynamic = 'force-dynamic';

/** Direct subgroups and projects of a group. A zero cursor skips an exhausted list. */
export function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const url = new URL(request.url);
  const cursor = (key: string) => (url.searchParams.get(key) === '0' ? null : pageParam(url, key));
  return withGitLab(request, async (client) =>
    listGroupChildren(client, positiveInt((await ctx.params).id, 'id'), {
      groupPage: cursor('groups'),
      projectPage: cursor('projects'),
      search: searchParam(url),
    }),
  );
}
