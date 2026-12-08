import { positiveInt, withGitLab } from '@/lib/api';
import { listAllGroupProjects } from '@/lib/gitlab/api';

export const dynamic = 'force-dynamic';

/** All projects of a group and its subgroups (capped at the selection limit). */
export function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return withGitLab(request, async (client) =>
    listAllGroupProjects(client, positiveInt((await ctx.params).id, 'id')),
  );
}
