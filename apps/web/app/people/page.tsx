import { cookies } from 'next/headers';
import { Header } from '@/components/Header';
import { LoginForm } from '@/components/LoginForm';
import { PeopleScreen } from '@/components/people/PeopleScreen';
import { getConfig } from '@/lib/config';
import { SESSION_COOKIE, toPublicSession, unsealSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

/** People & teams of the signed-in GitLab user (PLAN §5). */
export default async function PeoplePage() {
  const config = getConfig();
  const store = await cookies();
  const session = await unsealSession(store.get(SESSION_COOKIE)?.value, config.sessionKey);
  const signedIn = session !== null && config.allowedInstances.includes(session.instance);
  return (
    <>
      <Header session={signedIn ? toPublicSession(session) : null} />
      <main className="mx-auto max-w-6xl px-4 py-8">
        {signedIn ? (
          <PeopleScreen />
        ) : (
          <>
            <p className="mx-auto mb-4 max-w-md text-center text-sm text-zinc-600 dark:text-zinc-400">
              Sign in to edit your people and teams.
            </p>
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
