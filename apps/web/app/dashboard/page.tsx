import { cookies } from 'next/headers';
import Link from 'next/link';
import { Dashboard } from '@/components/dashboard/Dashboard';
import { GroupDashboard } from '@/components/dashboard/GroupDashboard';
import { PersonalSpace } from '@/components/PersonalSpace';
import { SavedDashboard } from '@/components/dashboard/SavedDashboard';
import { comparisonDates } from '@/lib/aggregate';
import { Header } from '@/components/Header';
import { LoginForm } from '@/components/LoginForm';
import { getConfig } from '@/lib/config';
import { MAX_SELECTION } from '@/lib/gitlab/api';
import { InstanceError, normalizeInstanceUrl } from '@/lib/instance';
import { INSTANCE_PARAM, parseSelection, SELECTION_PARAM } from '@/lib/selection';
import { SESSION_COOKIE, toPublicSession, unsealSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

/**
 * Dashboard of a selection, `?i=<instance>&p=<project id>:<branch>&p=...`: one project gets the
 * single-project dashboard (with its per-commit axis), several the combined one.
 */
export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const config = getConfig();
  const store = await cookies();
  const session = await unsealSession(store.get(SESSION_COOKIE)?.value, config.sessionKey);
  const signedIn = session !== null && config.allowedInstances.includes(session.instance);
  const params = await searchParams;
  const raw = [params[SELECTION_PARAM] ?? []].flat();
  const entries = parseSelection(raw, MAX_SELECTION);
  const [entry] = entries;
  const named = entries.flatMap((e) => (e.branch === null ? [] : [{ id: e.id, branch: e.branch }]));
  const rawInstance = [params[INSTANCE_PARAM]].flat()[0];
  let linkInstance: string | null = null;
  let badInstance = false;
  try {
    linkInstance = rawInstance === undefined ? null : normalizeInstanceUrl(rawInstance, true);
  } catch (err) {
    if (!(err instanceof InstanceError)) throw err;
    badInstance = true;
  }

  const saved = typeof params.saved === 'string' ? params.saved : undefined;
  const initialDates = comparisonDates(params.a, params.b);
  let problem: string | null = null;
  if ((params.a !== undefined || params.b !== undefined) && !initialDates)
    problem = 'Choose valid dates with A before B.';
  else if (raw.length > MAX_SELECTION)
    problem = `This link names more than ${String(MAX_SELECTION)} projects.`;
  else if (!saved && named.length === 0) problem = 'This link does not name a project and branch.';
  else if (badInstance) problem = 'This link names an invalid GitLab instance.';
  else if (signedIn && linkInstance !== null && linkInstance !== session.instance)
    problem = config.allowedInstances.includes(linkInstance)
      ? `This dashboard belongs to ${linkInstance}, but you are signed in to ${session.instance}.`
      : 'This dashboard belongs to a GitLab instance this server does not allow.';

  return (
    <>
      <Header session={signedIn ? toPublicSession(session) : null} />
      <main className="mx-auto max-w-6xl px-4 py-8">
        {!signedIn ? (
          <>
            <p className="mx-auto mb-4 max-w-md text-center text-sm text-zinc-600 dark:text-zinc-400">
              Sign in to open this dashboard.
            </p>
            <LoginForm
              instances={config.allowedInstances}
              defaultInstance={
                linkInstance !== null && config.allowedInstances.includes(linkInstance)
                  ? linkInstance
                  : config.defaultInstance
              }
            />
          </>
        ) : problem !== null ? (
          <div className="mx-auto max-w-md space-y-3 text-center text-sm">
            <p className="text-zinc-700 dark:text-zinc-300">{problem}</p>
            <Link href="/" className="font-medium text-indigo-600 underline dark:text-indigo-400">
              Choose projects
            </Link>
          </div>
        ) : (
          <PersonalSpace
            key={JSON.stringify([session.instance, session.user.id, saved, named, initialDates])}
            instance={session.instance}
            userId={session.user.id}
            open={saved}
          >
            {saved ? (
              <SavedDashboard instance={session.instance} initialDates={initialDates} />
            ) : entries.length === 1 && entry && entry.branch !== null ? (
              <Dashboard
                key={JSON.stringify([session.instance, entry.id, entry.branch])}
                initialDates={initialDates}
                instance={session.instance}
                projectId={entry.id}
                branch={entry.branch}
              />
            ) : (
              <GroupDashboard
                initialDates={initialDates}
                instance={session.instance}
                entries={named}
                ignored={entries.length - named.length}
              />
            )}
          </PersonalSpace>
        )}
      </main>
    </>
  );
}
