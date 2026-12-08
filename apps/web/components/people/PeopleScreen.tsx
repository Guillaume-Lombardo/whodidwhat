'use client';

import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { withBasePath } from '@/lib/base-path';
import {
  foldName,
  identityKey,
  type IdentityRef,
  type ImportReport,
  MAX_PEOPLE_BRANCHES,
  nameMatchKey,
  PEOPLE_LIMITS,
  type PeopleOp,
  peopleSuggestions,
  type PersonDoc,
  type Suggestion,
  type TeamDoc,
} from '@/lib/people';
import { teamHierarchy, teamPathLabel } from '@/lib/team-hierarchy';
import type { PeopleState, PeopleView, SeenIdentity } from '@/lib/people-api';
import { whole } from '../dashboard/common';
import { ApiError, apiFetch, isSessionEnded } from '../fetch-json';
import { Alert, Badge, Button, Card, Checkbox, cx, Spinner } from '../ui';

type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'session_ended' }
  | { state: 'loaded'; view: PeopleView };

/** One row of the list: a person (with their identities) or an identity in no person. */
type Entry =
  | {
      kind: 'person';
      key: string;
      person: PersonDoc;
      identities: (IdentityRef & { lines: number; projects: number; seen: boolean })[];
      lines: number;
    }
  | { kind: 'identity'; key: string; identity: SeenIdentity; lines: number; projects: number };

const personKey = (name: string) => `p\n${foldName(name)}`;
const looseKey = (id: IdentityRef) => `i\n${identityKey(id)}`;
const PAGE = 100;
const count = (n: number, one: string, many: string) =>
  `${whole.format(n)} ${n === 1 ? one : many}`;

/** Search ignoring accents and case, on names, emails and teams. */
function matches(entry: Entry, query: string): boolean {
  const words = (nameMatchKey(query) ?? query.toLowerCase()).split(' ').filter(Boolean);
  if (words.length === 0) return true;
  const hay =
    entry.kind === 'person'
      ? [
          entry.person.name,
          ...entry.person.teams,
          ...entry.identities.flatMap((i) => [i.name, i.email]),
        ]
      : [entry.identity.name, entry.identity.email];
  const text = hay
    .join(' ')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  return words.every((w) => text.includes(w));
}

function buildEntries(view: PeopleView): Entry[] {
  const seen = new Map(view.identities.map((i) => [identityKey(i), i]));
  const owned = new Set<string>();
  const people: Entry[] = view.doc.people.map((person) => {
    const identities = person.identities.map((id) => {
      const k = identityKey(id);
      owned.add(k);
      const s = seen.get(k);
      return { ...id, lines: s?.lines ?? 0, projects: s?.projects ?? 0, seen: s !== undefined };
    });
    return {
      kind: 'person',
      key: personKey(person.name),
      person,
      identities,
      lines: identities.reduce((a, i) => a + i.lines, 0),
    };
  });
  const loose: Entry[] = view.identities
    .filter((i) => !owned.has(identityKey(i)))
    .map((identity) => ({
      kind: 'identity',
      key: looseKey(identity),
      identity,
      lines: identity.lines,
      projects: identity.projects,
    }));
  return [...people, ...loose].sort(
    (a, b) => b.lines - a.lines || (a.kind === 'person' ? -1 : 1) - (b.kind === 'person' ? -1 : 1),
  );
}

/**
 * People & teams: the identities of the analyses the viewer may read, merged into people and
 * assigned to teams. Every change goes to the server (the viewer's own configuration) and can be
 * undone once; dashboards apply it when they read.
 */
export function PeopleScreen() {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'error' | 'info'; text: ReactNode } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const [action, setAction] = useState<'merge' | 'assign' | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiFetch<PeopleView>('/api/people')
      .then((view) => {
        if (cancelled) return;
        setLoad({ state: 'loaded', view });
        // A reload may show another owner (signed in again elsewhere): nothing chosen carries over.
        setSelected(new Set());
        setAction(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isSessionEnded(err)) setLoad({ state: 'session_ended' });
        else
          setLoad({
            state: 'error',
            message:
              err instanceof ApiError ? err.message : 'People and teams could not be loaded.',
          });
      });
    return () => {
      cancelled = true;
    };
  }, [round]);

  const view = load.state === 'loaded' ? load.view : null;
  const entries = useMemo(() => (view ? buildEntries(view) : []), [view]);
  const filtered = useMemo(() => entries.filter((e) => matches(e, query)), [entries, query]);
  const suggestions = useMemo(
    () => (view ? peopleSuggestions(view.doc, view.identities) : []),
    [view],
  );
  const byKey = useMemo(() => new Map(entries.map((e) => [e.key, e])), [entries]);
  const chosen = [...selected].flatMap((k) => byKey.get(k) ?? []);

  const apply = useCallback((state: PeopleState, text?: ReactNode) => {
    setLoad((l) => (l.state === 'loaded' ? { state: 'loaded', view: { ...l.view, ...state } } : l));
    setSelected(new Set());
    setAction(null);
    setNotice(text ? { tone: 'info', text } : null);
  }, []);

  const failed = useCallback((err: unknown) => {
    if (isSessionEnded(err)) setLoad({ state: 'session_ended' });
    else if (err instanceof ApiError && err.code === 'stale') {
      setNotice({ tone: 'error', text: err.message });
      setRound((r) => r + 1);
    } else
      setNotice({
        tone: 'error',
        text: err instanceof ApiError ? err.message : 'The change could not be saved.',
      });
  }, []);

  const send = useCallback(
    async (op: PeopleOp | { op: 'undo' }, done?: ReactNode) => {
      if (!view) return;
      setBusy(true);
      try {
        const state = await apiFetch<PeopleState>('/api/people', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ owner: view.owner, revision: view.revision, ...op }),
        });
        apply(state, done);
      } catch (err) {
        failed(err);
      } finally {
        setBusy(false);
      }
    },
    [view, apply, failed],
  );

  const erase = useCallback(async () => {
    if (!view) return;
    if (
      !window.confirm(
        'Delete all your people and teams on this instance? This cannot be undone: nothing of them stays on the server.',
      )
    )
      return;
    setBusy(true);
    try {
      const state = await apiFetch<PeopleState>('/api/people', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: view.owner }),
      });
      apply(state, 'Your people and teams were deleted.');
    } catch (err) {
      failed(err);
    } finally {
      setBusy(false);
    }
  }, [view, apply, failed]);

  const target = () => ({
    people: chosen.flatMap((e) => (e.kind === 'person' ? [e.person.name] : [])),
    identities: chosen.flatMap((e) =>
      e.kind === 'identity' ? [{ name: e.identity.name, email: e.identity.email }] : [],
    ),
  });

  if (load.state === 'loading')
    return (
      <Card className="flex h-64 items-center justify-center">
        <Spinner label="Checking which analyses your token can read" />
      </Card>
    );
  if (load.state === 'session_ended')
    return (
      <Alert>
        Your session has ended.{' '}
        <button className="font-medium underline" onClick={() => window.location.reload()}>
          Sign in again
        </button>
      </Alert>
    );
  if (load.state === 'error')
    return (
      <Alert>
        {load.message}{' '}
        <button className="font-medium underline" onClick={() => setRound((r) => r + 1)}>
          Try again
        </button>
      </Alert>
    );
  const v = load.view;
  const teams = v.doc.teams;
  const memberCounts = new Map<string, number>();
  for (const p of v.doc.people)
    for (const team of p.teams) memberCounts.set(team, (memberCounts.get(team) ?? 0) + 1);
  const looseSelected = chosen.filter((e) => e.kind === 'identity').length;
  const peopleSelected = chosen.length - looseSelected;

  return (
    // Keyed by owner: every open form (new team, rename, import) is dropped when the view reloads
    // for another user or instance.
    <div key={v.owner} className="space-y-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold tracking-tight">People &amp; teams</h1>
          <p className="mt-1 max-w-3xl text-sm text-zinc-600 dark:text-zinc-400">
            Merge git identities into people and put people in teams. Dashboards apply it when you
            read them (&ldquo;People&rdquo; and &ldquo;Teams&rdquo;); analyses never change. It is
            stored on the server for your GitLab user on this instance, and is not purged with the
            analyses.
          </p>
          <p className="mt-1 text-xs text-zinc-500" data-testid="coverage">
            Identities of {whole.format(v.coverage.readable)} analysed{' '}
            {v.coverage.readable === 1 ? 'branch' : 'branches'} your token can read
            {v.coverage.truncated &&
              `; only the ${String(MAX_PEOPLE_BRANCHES)} most recently analysed branches are looked at`}
            .
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => void send({ op: 'undo' }, 'The last change was undone.')}
            disabled={!v.canUndo || busy}
            title="Undo the last change (once)"
          >
            Undo last change
          </Button>
          <ExportButton />
          <Button
            onClick={() => void erase()}
            disabled={busy || (v.revision === 0 && !v.canUndo)}
            title="Deletes your whole configuration from the server, the copy kept for undo included"
          >
            Delete all
          </Button>
          <ImportForm
            owner={v.owner}
            revision={v.revision}
            onDone={(state, report) =>
              apply(
                state,
                <ImportSummary report={report} changed={state.revision !== v.revision} />,
              )
            }
            onError={failed}
          />
        </div>
      </div>

      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}

      {suggestions.length > 0 && (
        <Suggestions
          suggestions={suggestions}
          busy={busy}
          onAccept={(s) =>
            void send(
              { op: 'merge', people: s.people, identities: s.identities, name: s.name },
              <>Merged into &ldquo;{s.name}&rdquo;.</>,
            )
          }
        />
      )}

      <Teams
        key={v.revision}
        teams={teams}
        members={(team) => memberCounts.get(team) ?? 0}
        busy={busy}
        onCreate={(name, parent) => void send({ op: 'createTeam', name, parent })}
        onMove={(team, parent) => void send({ op: 'moveTeam', team, parent })}
        onRename={(team, name) => void send({ op: 'renameTeam', team, name })}
        onDelete={(team) =>
          void send({ op: 'deleteTeam', team }, <>Team &ldquo;{team}&rdquo; deleted.</>)
        }
      />

      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <Checkbox
            label="Select every listed row"
            checked={
              filtered.length > 0 && filtered.every((e) => selected.has(e.key))
                ? true
                : filtered.some((e) => selected.has(e.key))
                  ? 'indeterminate'
                  : false
            }
            onChange={(on) =>
              setSelected(on ? new Set(filtered.slice(0, shown).map((e) => e.key)) : new Set())
            }
          />
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(PAGE);
            }}
            placeholder="Search names, emails, teams"
            aria-label="Search people and identities"
            className="w-60 rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
          />
          <span className="text-xs text-zinc-500">
            {chosen.length > 0
              ? `${String(chosen.length)} selected`
              : `${count(v.doc.people.length, 'person', 'people')}, ${count(entries.length - v.doc.people.length, 'identity', 'identities')} in no person`}
          </span>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button
              variant={action === 'merge' ? 'primary' : 'secondary'}
              disabled={busy || chosen.length < 2}
              onClick={() => setAction(action === 'merge' ? null : 'merge')}
            >
              Merge into one person
            </Button>
            <Button
              variant={action === 'assign' ? 'primary' : 'secondary'}
              disabled={busy || chosen.length === 0}
              onClick={() => setAction(action === 'assign' ? null : 'assign')}
            >
              Assign to team…
            </Button>
            <Button
              disabled={busy || peopleSelected === 0}
              title="Delete the selected people (their identities stay, in no person)"
              onClick={() =>
                void send(
                  { op: 'deletePeople', people: target().people },
                  `${String(peopleSelected)} ${peopleSelected === 1 ? 'person' : 'people'} deleted.`,
                )
              }
            >
              Delete person
            </Button>
          </div>
        </div>
        {action === 'merge' && (
          <InlineForm
            label="Name of the person"
            initial={
              chosen.find((e) => e.kind === 'person')?.person.name ??
              (chosen[0]?.kind === 'identity' ? chosen[0].identity.name : '')
            }
            submit="Merge"
            onCancel={() => setAction(null)}
            onSubmit={(name) =>
              void send({ op: 'merge', ...target(), name }, <>Merged into &ldquo;{name}&rdquo;.</>)
            }
          />
        )}
        {action === 'assign' && (
          <AssignForm
            teams={teams.map((t) => t.name)}
            onCancel={() => setAction(null)}
            onSubmit={(team, main) =>
              void send(
                { op: 'assign', ...target(), team, main },
                <>
                  Assigned to &ldquo;{team}&rdquo;
                  {looseSelected > 0 &&
                    ` (${String(looseSelected)} ${looseSelected === 1 ? 'identity becomes a person' : 'identities become people'})`}
                  .
                </>,
              )
            }
          />
        )}
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800" data-testid="people-list">
          {filtered.slice(0, shown).map((e) => (
            <EntryRow
              key={e.key}
              entry={e}
              selected={selected.has(e.key)}
              busy={busy}
              onSelect={(on) =>
                setSelected((s) => {
                  const next = new Set(s);
                  if (on) next.add(e.key);
                  else next.delete(e.key);
                  return next;
                })
              }
              send={send}
            />
          ))}
          {filtered.length === 0 && (
            <li className="px-4 py-10 text-center text-sm text-zinc-500">
              {entries.length === 0
                ? 'No identities yet: analyse projects first, they appear here.'
                : 'Nothing matches this search.'}
            </li>
          )}
        </ul>
        {filtered.length > shown && (
          <div className="border-t border-zinc-200 px-4 py-2 text-xs dark:border-zinc-800">
            <button
              className="font-medium text-indigo-600 underline dark:text-indigo-400"
              onClick={() => setShown((n) => n + PAGE * 5)}
            >
              Show more ({whole.format(filtered.length - shown)} left)
            </button>
          </div>
        )}
      </Card>
    </div>
  );
}

function EntryRow({
  entry,
  selected,
  busy,
  onSelect,
  send,
}: {
  entry: Entry;
  selected: boolean;
  busy: boolean;
  onSelect: (on: boolean) => void;
  send: (op: PeopleOp, done?: ReactNode) => Promise<void>;
}) {
  const [renaming, setRenaming] = useState(false);
  const stats = (
    <span className="ml-auto shrink-0 text-right text-xs tabular-nums text-zinc-500">
      <span className="font-medium text-zinc-800 dark:text-zinc-200">
        {whole.format(entry.lines)}
      </span>{' '}
      lines ·{' '}
      {entry.kind === 'person'
        ? `${String(entry.identities.length)} ${entry.identities.length === 1 ? 'identity' : 'identities'}`
        : `${String(entry.projects)} ${entry.projects === 1 ? 'project' : 'projects'}`}
    </span>
  );
  if (entry.kind === 'identity') {
    const id = entry.identity;
    return (
      <li className="flex items-center gap-3 px-4 py-2">
        <Checkbox
          label={`Select ${id.name} <${id.email}>`}
          checked={selected}
          onChange={onSelect}
        />
        <span className="min-w-0 truncate text-sm">
          {id.name || <em className="text-zinc-500">(no name)</em>}{' '}
          <span className="text-zinc-500">&lt;{id.email}&gt;</span>
        </span>
        {stats}
      </li>
    );
  }
  const p = entry.person;
  return (
    <li className={cx('px-4 py-2', selected && 'bg-indigo-50/60 dark:bg-indigo-950/30')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Checkbox label={`Select person ${p.name}`} checked={selected} onChange={onSelect} />
        {renaming ? (
          <InlineForm
            bare
            label={`New name for ${p.name}`}
            initial={p.name}
            submit="Rename"
            onCancel={() => setRenaming(false)}
            onSubmit={(name) => {
              setRenaming(false);
              void send({ op: 'renamePerson', person: p.name, name });
            }}
          />
        ) : (
          <>
            <span className="text-sm font-semibold">{p.name}</span>
            <button
              className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
              onClick={() => setRenaming(true)}
              disabled={busy}
            >
              Rename
            </button>
          </>
        )}
        <span className="flex flex-wrap gap-1">
          {p.teams.map((t, i) => (
            <span
              key={t}
              className={cx(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs',
                i === 0
                  ? 'bg-indigo-50 font-medium text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300'
                  : 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300',
              )}
            >
              {i === 0 ? (
                <span title="Main team: the person is counted in it on dashboards">{t} · main</span>
              ) : (
                <button
                  title="Make it the main team"
                  disabled={busy}
                  onClick={() => void send({ op: 'mainTeam', person: p.name, team: t })}
                >
                  {t}
                </button>
              )}
              <button
                aria-label={`Remove ${p.name} from ${t}`}
                disabled={busy}
                className="opacity-60 hover:opacity-100"
                onClick={() => void send({ op: 'unassign', people: [p.name], team: t })}
              >
                ×
              </button>
            </span>
          ))}
          {p.teams.length === 0 && <Badge>no team</Badge>}
        </span>
        {stats}
      </div>
      <ul className="mt-1 space-y-0.5 pl-7">
        {entry.identities.map((id) => (
          <li
            key={identityKey(id)}
            className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400"
          >
            <span className="min-w-0 truncate">
              {id.name || <em>(no name)</em>} &lt;{id.email}&gt;
            </span>
            {!id.seen && (
              <Badge title="Not in an analysis your token can read right now">not seen</Badge>
            )}
            <span className="ml-auto shrink-0 tabular-nums">{whole.format(id.lines)}</span>
            <button
              className="shrink-0 text-indigo-600 hover:underline dark:text-indigo-400"
              disabled={busy}
              aria-label={`Detach ${id.name} <${id.email}> from ${p.name}`}
              onClick={() =>
                void send({ op: 'detach', identities: [{ name: id.name, email: id.email }] })
              }
            >
              Detach
            </button>
          </li>
        ))}
      </ul>
    </li>
  );
}

function InlineForm({
  label,
  initial,
  submit,
  onSubmit,
  onCancel,
  bare = false,
  children,
  maxLength = 200,
}: {
  label: string;
  initial: string;
  submit: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
  bare?: boolean;
  children?: ReactNode;
  maxLength?: number;
}) {
  const [value, setValue] = useState(initial);
  const go = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) onSubmit(value.trim());
  };
  return (
    <form
      onSubmit={go}
      className={cx(
        'flex flex-wrap items-center gap-2',
        !bare &&
          'border-b border-zinc-200 bg-zinc-50 px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950/40',
      )}
    >
      {!bare && <span className="text-sm">{label}</span>}
      <input
        autoFocus
        aria-label={label}
        value={value}
        maxLength={maxLength}
        onChange={(e) => setValue(e.target.value)}
        className="w-64 rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
      />
      {children}
      <Button type="submit" variant="primary" disabled={!value.trim()}>
        {submit}
      </Button>
      <Button variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

function AssignForm({
  teams,
  onSubmit,
  onCancel,
}: {
  teams: string[];
  onSubmit: (team: string, main: boolean) => void;
  onCancel: () => void;
}) {
  const [team, setTeam] = useState(teams[0] ?? '');
  const [main, setMain] = useState(true);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (team.trim()) onSubmit(team.trim(), main);
      }}
      className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-zinc-50 px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950/40"
    >
      <span className="text-sm">Team</span>
      <input
        autoFocus
        aria-label="Team (an existing one, or a new name)"
        list="wdw-teams"
        value={team}
        maxLength={100}
        onChange={(e) => setTeam(e.target.value)}
        className="w-56 rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
      />
      <datalist id="wdw-teams">
        {teams.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <label className="flex items-center gap-1.5 text-sm">
        <Checkbox label="Make it their main team" checked={main} onChange={setMain} />
        Main team
      </label>
      <Button type="submit" variant="primary" disabled={!team.trim()}>
        Assign
      </Button>
      <Button variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <span className="w-full text-xs text-zinc-500">
        A new name creates the team. Identities in no person become a person each. A person in
        several teams is counted in their main team only in the &ldquo;Teams&rdquo; view.
      </span>
    </form>
  );
}

function Suggestions({
  suggestions,
  busy,
  onAccept,
}: {
  suggestions: Suggestion[];
  busy: boolean;
  onAccept: (s: Suggestion) => void;
}) {
  const [all, setAll] = useState(false);
  const list = all ? suggestions : suggestions.slice(0, 5);
  return (
    <Card>
      <div className="flex items-baseline justify-between gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <h2 className="text-sm font-semibold">Suggestions</h2>
        <span className="text-xs text-zinc-500">
          Same name or same email local part, ignoring accents, case and punctuation
        </span>
      </div>
      <ul className="divide-y divide-zinc-100 dark:divide-zinc-800" data-testid="suggestions">
        {list.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
            <Badge tone="accent">{s.reason === 'name' ? 'same name' : 'same email'}</Badge>
            <span className="min-w-0 flex-1">
              {[
                ...s.people.map((p) => `${p} (person)`),
                ...s.identities.map((i) => `${i.name} <${i.email}>`),
              ].join(' · ')}
            </span>
            <Button
              disabled={busy}
              onClick={() => onAccept(s)}
              aria-label={`Merge into ${s.name}: ${[...s.people, ...s.identities.map((i) => i.email)].join(', ')}`}
            >
              Merge as &ldquo;{s.name}&rdquo;
            </Button>
          </li>
        ))}
      </ul>
      {suggestions.length > list.length && (
        <div className="border-t border-zinc-200 px-4 py-2 text-xs dark:border-zinc-800">
          <button
            className="font-medium text-indigo-600 underline dark:text-indigo-400"
            onClick={() => setAll(true)}
          >
            Show all {suggestions.length}
          </button>
        </div>
      )}
    </Card>
  );
}

function Teams({
  teams,
  members,
  busy,
  onCreate,
  onMove,
  onRename,
  onDelete,
}: {
  teams: TeamDoc[];
  members: (team: string) => number;
  busy: boolean;
  onCreate: (name: string, parent: string | null) => void;
  onMove: (team: string, parent: string | null) => void;
  onRename: (team: string, name: string) => void;
  onDelete: (team: string) => void;
}) {
  const [editing, setEditing] = useState<{
    kind: 'create' | 'rename' | 'move';
    team: string | null;
  } | null>(null);
  const [parent, setParent] = useState<string | null>(null);
  const options = [...teamHierarchy(teams).values()];
  const childrenOf = new Map<string | null, TeamDoc[]>();
  for (const team of teams) {
    const children = childrenOf.get(team.parent) ?? [];
    children.push(team);
    childrenOf.set(team.parent, children);
  }

  const create = (under: string | null) => {
    setParent(under);
    setEditing({ kind: 'create', team: under });
  };
  const cancel = () => setEditing(null);
  const parentField = (label: string, team?: string) => (
    <select
      aria-label={label}
      className="max-w-64 rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
      value={parent ?? ''}
      onChange={(e) => setParent(e.target.value || null)}
    >
      <option value="">Top level</option>
      {options
        .filter((t) => t.name !== team)
        .map((t) => (
          <option key={t.key} value={t.name}>
            {teamPathLabel(t.path)}
          </option>
        ))}
    </select>
  );
  const renderTeams = (under: string | null): ReactNode =>
    (childrenOf.get(under) ?? []).map((t) => {
      const current = editing?.team === t.name ? editing.kind : null;
      const n = members(t.name);
      return (
        <li key={t.name}>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 px-2.5 py-1 text-sm dark:border-zinc-700">
            <span className="font-medium">{t.name}</span>
            <span className="mr-auto text-xs text-zinc-500">{count(n, 'person', 'people')}</span>
            <Button
              variant="ghost"
              disabled={busy}
              aria-label={`Add sub-team to ${t.name}`}
              onClick={() => create(t.name)}
            >
              Add sub-team
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              aria-label={`Move team ${t.name}`}
              onClick={() => {
                setParent(t.parent);
                setEditing({ kind: 'move', team: t.name });
              }}
            >
              Move
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              aria-label={`Rename team ${t.name}`}
              onClick={() => setEditing({ kind: 'rename', team: t.name })}
            >
              Rename
            </Button>
            <button
              className="text-xs text-red-600 hover:underline dark:text-red-400"
              disabled={busy}
              aria-label={`Delete team ${t.name}`}
              onClick={() => {
                cancel();
                onDelete(t.name);
              }}
            >
              Delete
            </button>
          </div>
          {current === 'rename' && (
            <InlineForm
              bare
              label={`New name for team ${t.name}`}
              initial={t.name}
              maxLength={PEOPLE_LIMITS.teamName}
              submit="Save name"
              onCancel={cancel}
              onSubmit={(name) => {
                cancel();
                onRename(t.name, name);
              }}
            />
          )}
          {current === 'move' && (
            <form
              className="flex flex-wrap items-center gap-2 py-1"
              onSubmit={(e) => {
                e.preventDefault();
                cancel();
                onMove(t.name, parent);
              }}
            >
              {parentField(`New parent for ${t.name}`, t.name)}
              <Button type="submit" variant="primary" disabled={busy || parent === t.parent}>
                Move team
              </Button>
              <Button variant="ghost" onClick={cancel}>
                Cancel
              </Button>
            </form>
          )}
          {childrenOf.has(t.name) && (
            <ul className="ml-3 mt-1 space-y-1 border-l border-zinc-200 pl-3 sm:ml-5 dark:border-zinc-700">
              {renderTeams(t.name)}
            </ul>
          )}
        </li>
      );
    });
  return (
    <Card>
      <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <h2 className="text-sm font-semibold">Teams</h2>
        {teams.length > 0 && (
          <span className="mr-auto text-xs text-zinc-500">Direct memberships</span>
        )}
        <Button variant="ghost" disabled={busy} onClick={() => create(null)}>
          New team
        </Button>
      </div>
      {editing?.kind === 'create' && (
        <InlineForm
          label="Team name"
          initial=""
          maxLength={PEOPLE_LIMITS.teamName}
          submit="Create"
          onCancel={cancel}
          onSubmit={(name) => {
            cancel();
            onCreate(name, parent);
          }}
        >
          {parentField('Parent team')}
        </InlineForm>
      )}
      <ul className="space-y-1 px-4 py-3" data-testid="teams">
        {renderTeams(null)}
        {teams.length === 0 && (
          <li className="text-sm text-zinc-500">
            No teams yet. Select people or identities below and choose &ldquo;Assign to
            team…&rdquo;.
          </li>
        )}
      </ul>
    </Card>
  );
}

function ExportButton() {
  return (
    <a
      href={withBasePath('/api/people/export')}
      download
      title="Downloads your people and teams as JSON. The file holds git names and email addresses: personal data, share it only with people allowed to see them."
      className="inline-flex items-center rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
    >
      Export JSON
    </a>
  );
}

/** As the server: the stored limit plus the export's stamps. */
const MAX_IMPORT_BYTES = PEOPLE_LIMITS.bytes + 1024;

function ImportForm({
  owner,
  revision,
  onDone,
  onError,
}: {
  owner: string;
  revision: number;
  onDone: (state: PeopleState, report: ImportReport) => void;
  onError: (err: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [busy, setBusy] = useState(false);
  if (!open)
    return (
      <Button onClick={() => setOpen(true)} aria-expanded={false}>
        Import JSON…
      </Button>
    );
  const go = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      onError(new ApiError(413, 'too_large', 'The file exceeds the import size limit.'));
      return;
    }
    setBusy(true);
    try {
      const result = await apiFetch<PeopleState & { report: ImportReport }>(
        `/api/people/import?mode=${mode}&owner=${encodeURIComponent(owner)}&revision=${String(revision)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: await file.text(),
        },
      );
      setOpen(false);
      setFile(null);
      onDone(result, result.report);
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => void go(e)}
      className="flex w-full flex-wrap items-center gap-3 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900"
    >
      <input
        type="file"
        accept="application/json,.json"
        aria-label="JSON file to import"
        onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        className="text-xs"
      />
      <fieldset className="flex items-center gap-3">
        <legend className="sr-only">Import mode</legend>
        {(['merge', 'replace'] as const).map((m) => (
          <label key={m} className="flex items-center gap-1">
            <input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} />
            {m === 'merge' ? 'Merge with mine' : 'Replace mine'}
          </label>
        ))}
      </fieldset>
      <Button type="submit" variant="primary" disabled={!file || busy}>
        {busy ? 'Importing…' : 'Import'}
      </Button>
      <Button variant="ghost" onClick={() => setOpen(false)}>
        Cancel
      </Button>
    </form>
  );
}

function ImportSummary({ report, changed }: { report: ImportReport; changed: boolean }) {
  const conflicts = report.conflicts.length + report.moreConflicts;
  const parentConflicts = report.parentConflicts.length + report.moreParentConflicts;
  return (
    <span data-testid="import-report">
      {report.mode === 'replace' ? 'Replaced' : 'Imported'}: {report.teamsAdded} teams added,{' '}
      {report.peopleAdded} people added, {report.peopleUpdated} updated, {report.identitiesAdded}{' '}
      identities.
      {conflicts > 0 && (
        <>
          {' '}
          {conflicts} {conflicts === 1 ? 'identity was' : 'identities were'} already someone
          else&rsquo;s and stayed there:{' '}
          {report.conflicts
            .slice(0, 5)
            .map((c) => `${c.identity.email} (kept in ${c.keptIn}, not ${c.ignoredFrom})`)
            .join('; ')}
          {conflicts > 5 && '…'}
        </>
      )}
      {parentConflicts > 0 && (
        <>
          {' '}
          Kept existing parents for {count(parentConflicts, 'team', 'teams')}.{' '}
          {report.parentConflicts
            .slice(0, 5)
            .map(
              (c) =>
                `${c.team} (kept ${c.keptParent ?? 'top level'}, imported ${c.ignoredParent ?? 'top level'})`,
            )
            .join('; ')}
          {parentConflicts > 5 && '…'}
        </>
      )}
      {report.peopleSkipped > 0 &&
        ` ${String(report.peopleSkipped)} people left out (no identity left).`}{' '}
      {changed ? <>&ldquo;Undo last change&rdquo; reverts the import.</> : 'Nothing changed.'}
    </span>
  );
}
