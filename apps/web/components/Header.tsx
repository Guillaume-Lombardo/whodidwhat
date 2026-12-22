import Link from 'next/link';
import type { PublicSession } from '@/lib/session';
import { SignOutButton } from './SignOutButton';
import { ThemeToggle } from './ThemeToggle';

function rightsLabel(session: PublicSession): string {
  const { rights } = session;
  const unverified = rights.readRepository === null ? ' (code download not verified)' : '';
  if (rights.source === 'token_self') return `${rights.scopes.join(', ')}${unverified}`;
  return unverified ? `API read access${unverified}` : 'API read access, code download';
}

export function Header({ session }: { session: PublicSession | null }) {
  return (
    <header className="border-b border-zinc-200 bg-white/80 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/80">
      <div className="mx-auto flex min-h-14 max-w-6xl flex-wrap items-center gap-3 px-4 py-2">
        <span className="flex items-center gap-2 font-semibold tracking-tight">
          <span
            aria-hidden="true"
            className="flex size-7 items-center justify-center rounded-md bg-indigo-600 text-xs font-bold text-white"
          >
            W
          </span>
          whodidwhat
        </span>
        {session && (
          <nav aria-label="Main" className="flex items-center gap-1 text-sm">
            <Link
              href="/"
              className="rounded-md px-2 py-1 text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              Projects
            </Link>
            <Link
              href="/people"
              className="rounded-md px-2 py-1 text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              People &amp; teams
            </Link>
          </nav>
        )}
        <div className="ml-auto flex items-center gap-2">
          {session && (
            <div className="hidden text-right text-xs leading-tight sm:block">
              <div className="font-medium text-zinc-800 dark:text-zinc-200">
                {session.user.name}{' '}
                <span className="font-normal text-zinc-500">@{session.user.username}</span>
              </div>
              <div className="text-zinc-500" title={`Token rights: ${rightsLabel(session)}`}>
                {session.instance.replace(/^https?:\/\//, '')} · {rightsLabel(session)}
              </div>
            </div>
          )}
          <ThemeToggle />
          {session && <SignOutButton />}
        </div>
      </div>
    </header>
  );
}
