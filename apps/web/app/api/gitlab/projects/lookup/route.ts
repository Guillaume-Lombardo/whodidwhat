import { RequestError, withGitLab } from '@/lib/api';
import { getConfig } from '@/lib/config';
import { lookupSelection, MAX_SELECTION } from '@/lib/gitlab/api';
import { InstanceError, normalizeInstanceUrl } from '@/lib/instance';
import { INSTANCE_PARAM, parseSelection, SELECTION_PARAM } from '@/lib/selection';

export const dynamic = 'force-dynamic';

/**
 * Re-reads a (shared) selection with the viewer's token: `?i=<instance>&p=<id>:<branch>&p=...`.
 * Project ids are local to an instance: a selection made on another instance is refused.
 */
export function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const entries = parseSelection(url.searchParams.getAll(SELECTION_PARAM), MAX_SELECTION);
  const instance = url.searchParams.get(INSTANCE_PARAM);
  return withGitLab(request, (client) => {
    if (instance !== null && !sameInstance(instance, client.baseUrl)) {
      throw new RequestError(
        409,
        'instance_mismatch',
        'This selection was made on another GitLab instance than the one you are signed in to.',
      );
    }
    return lookupSelection(client, entries);
  });
}

function sameInstance(value: string, baseUrl: string): boolean {
  try {
    return normalizeInstanceUrl(value, getConfig().allowHttp) === baseUrl;
  } catch (err) {
    if (err instanceof InstanceError) return false;
    throw err;
  }
}
