'use client';

import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import { withBasePath } from '@/lib/base-path';
import {
  type Branch,
  type OpenView,
  type Settings,
  type Space,
  type SpaceChange,
  spaceOwner,
} from '@/lib/space';
import { ApiError, apiFetch } from './fetch-json';
import { Alert, Button, Spinner } from './ui';

const Context = createContext<{
  space: Space | null;
  opened: OpenView | null;
  busy: boolean;
  change: (op: SpaceChange) => Promise<boolean>;
} | null>(null);

export function useSpace() {
  const value = useContext(Context);
  if (!value) throw new Error('Missing personal space');
  return value;
}

const field =
  'min-w-0 max-w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950';
const link = 'font-medium text-indigo-600 underline dark:text-indigo-400';

export function PersonalSpace({
  instance,
  userId,
  open,
  children,
}: {
  instance: string;
  userId: number;
  open?: string;
  children: ReactNode;
}) {
  const owner = spaceOwner(instance, userId);
  const [space, setSpace] = useState<Space | null>(null);
  const [opened, setOpened] = useState<OpenView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const url = open ? '/api/space?open=' + encodeURIComponent(open) : '/api/space';
    void apiFetch<Space | OpenView>(url, {
      signal: controller.signal,
      headers: { 'x-space-owner': owner },
    }).then(
      (result) => {
        if (controller.signal.aborted) return;
        if ('space' in result) {
          setOpened(result);
          setSpace(result.space);
        } else setSpace(result);
      },
      (err: ApiError) => {
        if (!controller.signal.aborted) setError(err.message);
      },
    );
    return () => controller.abort();
  }, [owner, open]);

  async function change(op: SpaceChange) {
    if (!space || busy) return false;
    setBusy(true);
    setError('');
    setConflict(false);
    try {
      const updated = await apiFetch<Space>('/api/space', {
        method: op.op === 'clear' ? 'DELETE' : 'POST',
        headers: { 'x-space-owner': owner, 'content-type': 'application/json' },
        body: JSON.stringify({ ...op, revision: space.revision }),
      });
      setSpace(updated);
      return true;
    } catch (err) {
      // Never replay a stale write. Refresh the list without losing the dashboard or draft.
      if (err instanceof ApiError && err.code === 'stale') {
        const latest = await apiFetch<Space>('/api/space', {
          headers: { 'x-space-owner': owner },
        }).catch(() => null);
        if (latest) {
          setSpace(latest);
          setConflict(true);
          return false;
        }
      }
      setError(err instanceof ApiError ? err.message : 'Could not save your changes.');
      return false;
    } finally {
      setBusy(false);
    }
  }
  return (
    <Context.Provider value={{ space, opened, busy, change }}>
      {conflict && (
        <Alert tone="warning">
          Your personal space changed elsewhere. Check the updated list and try again.
        </Alert>
      )}
      {error && (
        <div className="mb-3">
          <Alert>
            {error}{' '}
            <button className={link} onClick={() => window.location.reload()}>
              Reload
            </button>
          </Alert>
        </div>
      )}
      {open && !opened ? !error && <Spinner label="Checking saved branches" /> : children}
    </Context.Provider>
  );
}

export function SpaceList() {
  const { space, busy, change } = useSpace();
  const [editing, setEditing] = useState('');
  const [name, setName] = useState('');
  if (!space || !space.items.length) return null;
  return (
    <section aria-label="Personal space" className="mb-6 space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Personal space</h2>
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            className={link}
            onClick={() => {
              const blob = new Blob([JSON.stringify(space.items, null, 2)], {
                type: 'application/json',
              });
              const url = URL.createObjectURL(blob);
              const download = document.createElement('a');
              download.href = url;
              download.download = 'personal-space.json';
              download.click();
              setTimeout(() => URL.revokeObjectURL(url), 0);
            }}
          >
            Export personal data
          </button>
          <button
            className={link}
            disabled={busy}
            onClick={() => {
              if (window.confirm('Permanently delete all saved selections and favourites?'))
                void change({ op: 'clear' });
            }}
          >
            Delete personal space
          </button>
        </div>
      </div>
      <ul className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 px-3 dark:divide-zinc-800 dark:border-zinc-800">
        {space.items.map((item) => {
          const first = item.entries[0];
          const title = item.name ?? `★ #${String(first?.id)} · ${first?.branch ?? ''}`;
          return (
            <li key={item.id} className="flex flex-wrap items-center gap-2 py-2">
              {editing === item.id ? (
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void change({ op: 'rename', id: item.id, name }).then((ok) => {
                      if (ok) setEditing('');
                    });
                  }}
                >
                  <input
                    autoFocus
                    aria-label="New name"
                    className={field}
                    required
                    maxLength={80}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <Button type="submit" disabled={busy}>
                    Apply name
                  </Button>
                  <Button onClick={() => setEditing('')}>Cancel</Button>
                </form>
              ) : (
                <>
                  <a
                    className={link + ' wrap-anywhere'}
                    href={withBasePath('/dashboard?saved=' + item.id)}
                  >
                    {title}
                  </a>
                  <span className="text-xs text-zinc-500">
                    {item.name ? `${String(item.entries.length)} selected` : 'Favourite'}
                  </span>
                  <div className="ml-auto flex gap-1">
                    {item.name && (
                      <Button
                        variant="ghost"
                        onClick={() => {
                          setEditing(item.id);
                          setName(title);
                        }}
                      >
                        Rename
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        if (!item.name || window.confirm('Delete this saved selection?'))
                          void change({ op: 'remove', id: item.id });
                      }}
                    >
                      {item.name ? 'Delete' : 'Unpin'}
                    </Button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function SaveView({ entries, settings }: { entries: Branch[]; settings: Settings }) {
  const { space, opened, busy, change } = useSpace();
  const [selected, setTarget] = useState(opened?.item.name ? opened.item.id : '');
  const [name, setName] = useState(opened?.item.name ?? '');
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  if (!space) return null;
  const views = space.items.filter((i) => i.name);
  const target = views.some((v) => v.id === selected) ? selected : '';
  const entry = entries.length === 1 ? entries[0] : undefined;
  const pin =
    entry &&
    space.items.find(
      (i) => !i.name && i.entries[0]?.id === entry.id && i.entries[0].branch === entry.branch,
    );
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {entry && (
        <Button
          disabled={busy}
          aria-pressed={!!pin}
          onClick={() => void change(pin ? { op: 'remove', id: pin.id } : { op: 'pin', entry })}
        >
          {pin ? '★ Unpin branch' : '☆ Pin branch'}
        </Button>
      )}
      {!editing ? (
        <Button
          onClick={() => {
            setEditing(true);
            setSaved(false);
          }}
        >
          Save selection
        </Button>
      ) : (
        <form
          className="flex min-w-0 flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (
              target &&
              !window.confirm(
                'Replace this selection and its display settings with the current view?',
              )
            )
              return;
            void change({ op: 'save', id: target || undefined, name, entries, settings }).then(
              (ok) => {
                if (ok) {
                  setEditing(false);
                  setSaved(true);
                  setName('');
                  setTarget('');
                }
              },
            );
          }}
        >
          {!!views.length && (
            <select
              aria-label="Selection to update"
              className={field}
              value={target}
              onChange={(e) => {
                setTarget(e.target.value);
                setName(views.find((v) => v.id === e.target.value)?.name ?? '');
              }}
            >
              <option value="">New selection</option>
              {views.map((v) => (
                <option key={v.id} value={v.id}>
                  Replace · {v.name}
                </option>
              ))}
            </select>
          )}
          <input
            autoFocus
            className={field}
            required
            maxLength={80}
            placeholder="Selection name"
            aria-label="Selection name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Button type="submit" variant="primary" disabled={busy}>
            {target ? 'Update' : 'Save'}
          </Button>
          <Button onClick={() => setEditing(false)}>Cancel</Button>
        </form>
      )}
      {saved && <span role="status">Saved to your personal space</span>}
    </div>
  );
}
