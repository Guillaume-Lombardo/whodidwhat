import { cookies } from 'next/headers';
import { Header } from '@/components/Header';
import { LoginForm } from '@/components/LoginForm';
import { Picker } from '@/components/picker/Picker';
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
  const rawInstance = params[INSTANCE_PARAM];
  const linkInstance = typeof rawInstance === 'string' ? normalizeOrRaw(rawInstance) : null;
  const linkAllowed = linkInstance !== null && config.allowedInstances.includes(linkInstance);
  const foreignInstance =
    signedIn && shared.length > 0 && linkInstance !== null && linkInstance !== session.instance
      ? linkInstance
      : null;
  const selection = foreignInstance === null ? shared : [];

  return (
    <>
      <Header session={signedIn ? toPublicSession(session) : null} />
      <main className="mx-auto max-w-6xl px-4 py-8">
        {signedIn ? (
          <Picker
            instance={session.instance}
            initialSelection={selection}
            foreignInstance={foreignInstance}
            maxSelection={MAX_SELECTION}
          />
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

/** A link's instance, normalized when possible (shown as is otherwise, never fetched). */
function normalizeOrRaw(value: string): string {
  try {
    return normalizeInstanceUrl(value, true);
  } catch (err) {
    if (err instanceof InstanceError) return value.slice(0, 200);
    throw err;
  }
}
