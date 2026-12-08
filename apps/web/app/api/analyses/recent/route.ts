import { withGitLab } from '@/lib/api';
import { database } from '@/lib/analysis-api';
import { recentAnalyses } from '@/lib/recent-analyses';

export const dynamic = 'force-dynamic';

export function GET(request: Request): Promise<Response> {
  return withGitLab(request, (_client, session) => recentAnalyses(session, database()));
}
