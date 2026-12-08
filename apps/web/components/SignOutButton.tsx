'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { apiFetch } from './fetch-json';
import { Button } from './ui';

export function SignOutButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  async function signOut() {
    setPending(true);
    try {
      await apiFetch('/api/session', { method: 'DELETE' });
    } finally {
      router.refresh();
      setPending(false);
    }
  }
  return (
    <Button onClick={() => void signOut()} disabled={pending}>
      Sign out
    </Button>
  );
}
