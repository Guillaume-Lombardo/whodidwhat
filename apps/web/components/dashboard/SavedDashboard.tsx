'use client';

import { useSpace } from '../PersonalSpace';
import { Alert } from '../ui';
import { Dashboard } from './Dashboard';
import { GroupDashboard } from './GroupDashboard';
import type { Dates } from '@/lib/aggregate';

export function SavedDashboard({
  instance,
  initialDates,
}: {
  instance: string;
  initialDates: Dates | null;
}) {
  const { opened } = useSpace();
  if (!opened) return null;
  const { item, labels } = opened;
  const entries = item.entries.filter((_, i) => labels[i] !== null);
  const unavailable = item.entries.filter((_, i) => labels[i] === null);
  const first = entries[0];
  return (
    <div className="space-y-3">
      <p className="wrap-anywhere text-sm font-medium">
        {item.name ?? 'Favourite'}
        {labels.some(Boolean) && ' · ' + labels.filter(Boolean).join(', ')}
      </p>
      {!!unavailable.length && (
        <Alert tone="warning">
          These branches are unavailable or could not be checked. Reload to try again. Your saved
          branches are unchanged.
          <ul className="wrap-anywhere">
            {unavailable.map((e) => (
              <li key={e.id}>
                #{e.id} · {e.branch}
              </li>
            ))}
          </ul>
        </Alert>
      )}
      {first &&
        (item.entries.length === 1 && !item.settings?.combined ? (
          <Dashboard
            instance={instance}
            projectId={first.id}
            branch={first.branch}
            initialDates={initialDates}
          />
        ) : (
          <GroupDashboard
            instance={instance}
            entries={entries}
            ignored={0}
            initialDates={initialDates}
          />
        ))}
    </div>
  );
}
