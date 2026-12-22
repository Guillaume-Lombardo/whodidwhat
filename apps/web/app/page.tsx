import { cookies } from 'next/headers';
import { PersonalSpace, SpaceList } from '@/components/PersonalSpace';
import { Header } from '@/components/Header';
import { LoginForm } from '@/components/LoginForm';
import { ProjectsHome } from '@/components/picker/ProjectsHome';
import { getConfig } from '@/lib/config';
import { MAX_SELECTION } from '@/lib/gitlab/api';
import { InstanceError, normalizeInstanceUrl } from '@/lib/instance';
import { INSTANCE_PARAM, parseSelection, SELECTION_PARAM } from '@/lib/selection';
import { SESSION_COOKIE, toPublicSession, unsealSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const config = getConfig();
  const store = await cookies();
  const session = await unsealSession(store.get(SESSION_COOKIE)?.value, config.sessionKey);
  const signedIn = session !== null && config.allowedInstances.includes(session.instance);
  const params = await searchParams;
  const raw = params[SELECTION_PARAM];
  const shared = parseSelection(
    raw === undefined ? [] : Array.isArray(raw) ? raw : [raw],
    MAX_SELECTION,
  );
  // Project ids are local to an instance: a link names the instance it was made on.
  // The first `i`, like URLSearchParams.get in the lookup route.
  const rawInstance = [params[INSTANCE_PARAM]].flat()[0];
  const linkInstance = rawInstance === undefined ? null : normalizeOrNull(rawInstance);
  const linkAllowed = linkInstance !== null && config.allowedInstances.includes(linkInstance);
  const foreignInstance =
    signedIn && shared.length > 0 && rawInstance !== undefined && linkInstance !== session.instance
      ? linkAllowed
        ? linkInstance
        : '' // not an allowed instance: never echoed
      : null;
  const selection = foreignInstance === null ? shared : [];

  return (
    <>
      <Header session={signedIn ? toPublicSession(session) : null} />
      <main className="mx-auto max-w-6xl px-4 py-8">
        {signedIn ? (
          <PersonalSpace
            instance={session.instance}
            userId={session.user.id}
            key={JSON.stringify([session.instance, session.user.id])}
          >
            <SpaceList />
            <ProjectsHome
              instance={session.instance}
              initialSelection={selection}
              foreignInstance={foreignInstance}
              maxSelection={MAX_SELECTION}
            />
          </PersonalSpace>
        ) : (
          <>
            {selection.length > 0 && (
              <p className="mx-auto mb-4 max-w-md text-center text-sm text-zinc-600 dark:text-zinc-400">
                Sign in to open the shared selection of {selection.length}{' '}
                {selection.length === 1 ? 'project' : 'projects'}.
              </p>
            )}
            <LoginForm
              instances={config.allowedInstances}
              defaultInstance={linkAllowed ? linkInstance : config.defaultInstance}
            />
          </>
        )}
      </main>
    </>
  );
}

/** A link's instance, normalized; null when it is not a valid instance URL. */
function normalizeOrNull(value: string): string | null {
  try {
    return normalizeInstanceUrl(value, true);
  } catch (err) {
    if (err instanceof InstanceError) return null;
    throw err;
  }
}
