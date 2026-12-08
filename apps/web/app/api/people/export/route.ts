import { configErrorResponse, errorResponse, sessionFromRequest } from '@/lib/api';
import { type AppConfig, getConfig } from '@/lib/config';
import { exportPeopleDoc } from '@/lib/people';
import { ownerOf, peopleDatabase } from '@/lib/people-api';
import { readPeople } from '@/lib/people-store';

export const dynamic = 'force-dynamic';

/**
 * `GET`: the viewer's people & teams as a JSON file (`whodidwhat-people` version 1). It holds git
 * names and emails, which are personal data: the browser only downloads it on an explicit click.
 */
export async function GET(request: Request): Promise<Response> {
  let config: AppConfig;
  try {
    config = getConfig();
  } catch {
    return configErrorResponse();
  }
  const session = await sessionFromRequest(request, config);
  if (!session) return errorResponse(401, 'no_session', 'You are not signed in.');
  let doc;
  try {
    doc = readPeople(peopleDatabase(), ownerOf(session)).doc;
  } catch {
    return errorResponse(503, 'storage_unavailable', 'People and teams are not available yet.');
  }
  const host = new URL(session.instance).host.replace(/[^A-Za-z0-9.-]/g, '_');
  const day = new Date().toISOString().slice(0, 10);
  return new Response(`${JSON.stringify(exportPeopleDoc(doc, session.instance), null, 2)}\n`, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="whodidwhat-people-${host}-${day}.json"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
