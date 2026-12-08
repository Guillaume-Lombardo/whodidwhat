import { withGitLab } from '@/lib/api';
import { lookupSelection, MAX_SELECTION } from '@/lib/gitlab/api';
import { parseSelection, SELECTION_PARAM } from '@/lib/selection';

export const dynamic = 'force-dynamic';

/** Re-reads a (shared) selection with the viewer's token: `?p=<id>:<branch>&p=...`. */
export function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const entries = parseSelection(url.searchParams.getAll(SELECTION_PARAM), MAX_SELECTION);
  return withGitLab(request, (client) => lookupSelection(client, entries));
}
