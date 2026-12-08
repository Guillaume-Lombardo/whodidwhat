'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useState } from 'react';
import { ApiError, apiFetch } from './fetch-json';
import { Alert, Button, Card } from './ui';

function tokenPageUrl(instance: string): string {
  return `${instance}/-/user_settings/personal_access_tokens?name=whodidwhat&scopes=read_api,read_repository`;
}

const displayInstance = (url: string) => url.replace(/^https?:\/\//, '');

export function LoginForm({
  instances,
  defaultInstance,
}: {
  instances: string[];
  defaultInstance: string;
}) {
  const router = useRouter();
  const [instance, setInstance] = useState(defaultInstance);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Until hydrated, a native submit would bypass the handler: keep the button disabled.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      await apiFetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance, token }),
      });
      setToken('');
      router.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed.');
      setPending(false);
    }
  }

  return (
    <Card className="mx-auto w-full max-w-md p-6 sm:p-8">
      <h1 className="text-xl font-semibold tracking-tight">Sign in with a GitLab token</h1>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        See who wrote what in your GitLab groups and projects.
      </p>
      <form method="post" className="mt-6 space-y-5" onSubmit={(e) => void onSubmit(e)}>
        <div className="space-y-1.5">
          <label htmlFor="instance" className="block text-sm font-medium">
            GitLab instance
          </label>
          {instances.length > 1 ? (
            <select
              id="instance"
              value={instance}
              onChange={(e) => setInstance(e.target.value)}
              className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
            >
              {instances.map((url) => (
                <option key={url} value={url}>
                  {displayInstance(url)}
                </option>
              ))}
            </select>
          ) : (
            <p
              id="instance"
              className="rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300"
            >
              {displayInstance(instance)}
            </p>
          )}
        </div>
        <div className="space-y-1.5">
          <label htmlFor="token" className="block text-sm font-medium">
            Access token
          </label>
          <input
            id="token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            required
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="glpat-…"
            className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 font-mono text-sm placeholder:text-zinc-400 dark:border-zinc-700 dark:bg-zinc-950"
          />
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Personal, group or project access token with the <code>read_api</code> and{' '}
            <code>read_repository</code> scopes.{' '}
            <a
              href={tokenPageUrl(instance)}
              target="_blank"
              rel="noreferrer noopener"
              className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
            >
              Create one
            </a>
            .
          </p>
        </div>
        {error && <Alert>{error}</Alert>}
        <Button
          type="submit"
          variant="primary"
          className="w-full py-2"
          disabled={pending || !hydrated}
        >
          {pending ? 'Checking the token…' : 'Sign in'}
        </Button>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          The token is kept for 8 hours in an encrypted cookie of this browser only. It is never
          stored on the server or logged.
        </p>
      </form>
    </Card>
  );
}
