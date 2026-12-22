'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { selectionSearch } from '@/lib/selection';
import type { AnalysisStatus } from '@/lib/types';
import { ApiError, apiFetch } from '../fetch-json';
import { Alert, Button } from '../ui';

/** Only a confirmed click on one branch can send force. Selection launches stay ordinary. */
export function ForceRefresh({
  instance,
  projectId,
  name,
  branch,
  disabled,
  onStarted,
}: {
  instance: string;
  projectId: number;
  name: string;
  branch: string;
  disabled?: boolean;
  onStarted?: (status: AnalysisStatus) => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function refresh() {
    if (!window.confirm(`Rebuild the full analysis of ${name} (${branch}) from GitLab?`)) return;
    setPending(true);
    setError('');
    try {
      const status = await apiFetch<AnalysisStatus>('/api/analyses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ instance, projectId, branch, force: true }),
      });
      if (onStarted) onStarted(status);
      else router.push(`/dashboard${selectionSearch('', [{ id: projectId, branch }], instance)}`);
    } catch (err) {
      // Drop the previous view if the viewer lost access or switched instances.
      if (err instanceof ApiError && [401, 403, 404, 409].includes(err.status)) {
        window.location.reload();
        return;
      }
      setError(err instanceof ApiError ? err.message : 'The refresh could not be started.');
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        disabled={pending || disabled}
        onClick={() => void refresh()}
        aria-label={`Force refresh for ${name} (${branch})`}
      >
        {pending ? 'Starting…' : 'Force refresh'}
      </Button>
      {error && <Alert>{error}</Alert>}
    </div>
  );
}
