import { positiveInt, searchParam, withGitLab } from '@/lib/api';
import { listBranches } from '@/lib/gitlab/api';

export const dynamic = 'force-dynamic';

/** Branches of a project (GitLab server-side `search`). */
export function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const url = new URL(request.url);
  return withGitLab(request, async (client) =>
    listBranches(client, positiveInt((await ctx.params).id, 'id'), searchParam(url)),
  );
}
