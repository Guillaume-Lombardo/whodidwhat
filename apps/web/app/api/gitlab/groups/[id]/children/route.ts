import { pageParam, positiveInt, withGitLab } from '@/lib/api';
import { listGroupChildren } from '@/lib/gitlab/api';

export const dynamic = 'force-dynamic';

/** Direct subgroups and projects of a group. */
export function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const url = new URL(request.url);
  return withGitLab(request, async (client) =>
    listGroupChildren(client, positiveInt((await ctx.params).id, 'id'), pageParam(url)),
  );
}
