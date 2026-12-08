import { cookies } from 'next/headers';
import { Header } from '@/components/Header';
import { LoginForm } from '@/components/LoginForm';
import { Picker } from '@/components/picker/Picker';
import { getConfig } from '@/lib/config';
import { MAX_SELECTION } from '@/lib/gitlab/api';
import { parseSelection, SELECTION_PARAM } from '@/lib/selection';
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
  const raw = (await searchParams)[SELECTION_PARAM];
  const selection = parseSelection(
    raw === undefined ? [] : Array.isArray(raw) ? raw : [raw],
    MAX_SELECTION,
  );

  return (
    <>
      <Header session={signedIn ? toPublicSession(session) : null} />
      <main className="mx-auto max-w-6xl px-4 py-8">
        {signedIn ? (
          <Picker initialSelection={selection} maxSelection={MAX_SELECTION} />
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
              defaultInstance={config.defaultInstance}
            />
          </>
        )}
      </main>
    </>
  );
}
