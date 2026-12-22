import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALGO_VERSION,
  analyses,
  churnDay,
  commits,
  DB_FILE,
  type Db,
  identities,
  openDatabase,
  ownershipDelta,
  peopleConfigs,
  rulesHash,
} from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spaceOwner, type Space } from '../lib/space';
import { resetAccessCache } from '../lib/access';
import type { AggregateData } from '../lib/aggregate';
import { resetConfig } from '../lib/config';
import { closeDb } from '../lib/db';
import { type ImportReport, type PeopleDoc, teamKey } from '../lib/people';
import type { PeopleState, PeopleView } from '../lib/people-api';
import { readPeople } from '../lib/people-store';
import { PEOPLE_PER_USER_LIMIT, resetRateLimits, SPACE_OPENS_PER_USER } from '../lib/rate-limit';
import type { AggregateView, DashboardData } from '../lib/types';
import {
  type FakeGitLab,
  setBranchHead,
  renameProject,
  setProjectAccess,
  startFakeGitLab,
  TOKENS,
} from './support/fake-gitlab';

/**
 * People & teams routes (PLAN §5): per-user and per-instance configuration, identities limited to
 * the analyses the viewer may read, Origin check and size limits on every change, strict import,
 * and read-time grouping in both dashboards (totals unchanged).
 */
const APP = 'http://app.test:3000';
const ORIGIN = { host: 'app.test:3000', origin: APP };
const GOOD = 'glpat-good-token-0001'; // user 1
const OTHER = 'glpat-api-token-00001'; // user 1, another token
const BOT = 'glpat-project-bot-tok'; // user 2 (a project access token's bot)
const S1 = 'a'.repeat(40);
const S2 = 'b'.repeat(40);

let fake: FakeGitLab;
let second: FakeGitLab;
let dir: string;
let db: Db;
let r: {
  space: typeof import('../app/api/space/route');
  session: typeof import('../app/api/session/route');
  people: typeof import('../app/api/people/route');
  importRoute: typeof import('../app/api/people/import/route');
  exportRoute: typeof import('../app/api/people/export/route');
  data: typeof import('../app/api/analyses/data/route');
  aggregate: typeof import('../app/api/analyses/aggregate/route');
};

beforeAll(async () => {
  fake = await startFakeGitLab();
  second = await startFakeGitLab();
  dir = await mkdtemp(join(tmpdir(), 'wdw-web-people-'));
  db = openDatabase(join(dir, DB_FILE));
  migrateDatabase(db);
  r = {
    space: await import('../app/api/space/route'),
    session: await import('../app/api/session/route'),
    people: await import('../app/api/people/route'),
    importRoute: await import('../app/api/people/import/route'),
    exportRoute: await import('../app/api/people/export/route'),
    data: await import('../app/api/analyses/data/route'),
    aggregate: await import('../app/api/analyses/aggregate/route'),
  };
});
afterAll(async () => {
  closeDb();
  db.$client.close();
  await fake.close();
  await second.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('SESSION_SECRET', 's'.repeat(48));
  vi.stubEnv('GITLAB_DEFAULT_URL', fake.url);
  vi.stubEnv('GITLAB_ALLOWED_HOSTS', `${fake.url} ${second.url}`);
  vi.stubEnv('WDW_ALLOW_HTTP_GITLAB', 'true');
  vi.stubEnv('WDW_INSECURE_COOKIE', 'true');
  vi.stubEnv('WDW_DATA_DIR', dir);
  resetConfig();
  resetRateLimits();
  resetAccessCache();
  db.$client.exec('delete from analyses; delete from people_configs; delete from personal_spaces;');
  for (const id of [101, 111]) {
    for (const token of [GOOD, OTHER, BOT]) setProjectAccess(token, id, true);
  }
  setBranchHead(101, 'main', S1);
  setBranchHead(111, 'main', S2);
});

async function cookieFor(token: string, instance = fake.url): Promise<string> {
  const res = await r.session.POST(
    new Request(`${APP}/whodidwhat/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ORIGIN },
      body: JSON.stringify({ instance, token }),
    }),
    {},
  );
  expect(res.status).toBe(200);
  const set = res.headers.get('set-cookie') ?? '';
  return set.slice(0, set.indexOf(';'));
}

type Person = { name: string; email: string; lines: number; language?: string; component?: string };

/** A published analysis whose identities own `lines` each (one commit, one churn day each). */
function publish(
  projectId: number,
  sha: string,
  people: Person[],
  instance = fake.url,
  branch = 'main',
): void {
  const id = db
    .insert(analyses)
    .values({
      instance,
      projectId,
      branch,
      sha,
      algoVersion: ALGO_VERSION,
      rulesHash: rulesHash(),
      state: 'ready',
      gitVersion: 'test',
      firstParentCommits: people.length,
      createdAt: Date.now() - 1000,
      publishedAt: Date.now(),
      projectPath: projectId === 101 ? 'platform/api' : 'platform/tools/cli',
    })
    .returning({ id: analyses.id })
    .get().id;
  people.forEach((p, i) => {
    const day = `2024-01-${String(i + 1).padStart(2, '0')}`;
    db.insert(identities).values({ analysisId: id, id: i, name: p.name, email: p.email }).run();
    db.insert(commits)
      .values({
        analysisId: id,
        idx: i,
        sha: `${String(i)}${sha.slice(1)}`,
        authorDate: `${day}T00:00:00Z`,
        committerDate: `${day}T00:00:00Z`,
        axisDate: `${day}T00:00:00Z`,
        identityId: i,
        isMerge: false,
      })
      .run();
    db.insert(ownershipDelta)
      .values({
        analysisId: id,
        commitIdx: i,
        identityId: i,
        language: p.language ?? 'TypeScript',
        component: p.component,
        excluded: false,
        delta: p.lines,
      })
      .run();
    db.insert(churnDay)
      .values({
        analysisId: id,
        dayUtc: day,
        identityId: i,
        language: p.language ?? 'TypeScript',
        component: p.component,
        excluded: false,
        added: p.lines,
        removed: 1,
      })
      .run();
  });
}

const ALICE = { name: 'Alice Martin', email: 'alice@example.com', lines: 30 };
const ALICE2 = { name: 'alice', email: 'Alice.Martin@corp.example', lines: 20 };
const BOB = { name: 'Bob', email: 'bob@example.com', lines: 10 };
const SECRET = { name: 'Secret Person', email: 'secret@hidden.example', lines: 7 };
const ref = ({ name, email }: Person) => ({ name, email });

async function view(cookie: string): Promise<{ status: number; body: PeopleView }> {
  const res = await r.people.GET(
    new Request(`${APP}/whodidwhat/api/people`, { headers: { cookie } }),
  );
  return { status: res.status, body: (await res.json()) as PeopleView };
}

/** The owner a page of this session shows (sent back with every change, like the browser). */
async function ownerFor(cookie: string): Promise<string> {
  return (await view(cookie)).body.owner;
}

async function change(
  cookie: string,
  body: unknown,
  headers: Record<string, string> = ORIGIN,
): Promise<{ status: number; body: PeopleState & { error?: { code: string; message: string } } }> {
  if (typeof body === 'object' && body !== null && !('owner' in body))
    body = { owner: await ownerFor(cookie), ...body };
  const res = await r.people.POST(
    new Request(`${APP}/whodidwhat/api/people`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    {},
  );
  return { status: res.status, body: (await res.json()) as never };
}

async function importDoc(
  cookie: string,
  query: string,
  body: string,
  headers: Record<string, string> = ORIGIN,
): Promise<{
  status: number;
  body: PeopleState & { report: ImportReport; error?: { code: string; message: string } };
}> {
  if (!query.includes('owner=') && headers === ORIGIN)
    query += `&owner=${encodeURIComponent(await ownerFor(cookie))}`;
  const res = await r.importRoute.POST(
    new Request(`${APP}/whodidwhat/api/people/import?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, ...headers },
      body,
    }),
    {},
  );
  return { status: res.status, body: (await res.json()) as never };
}

describe('people & teams routes', () => {
  it.each([false, true])(
    'counts sparse file classes per identity (components: %s)',
    async (enabled) => {
      publish(101, S1, [
        { ...ALICE, ...(enabled ? { component: 'API' } : {}) },
        { ...BOB, language: 'Go', ...(enabled ? { component: 'Tools' } : {}) },
      ]);
      const { body } = await view(await cookieFor(GOOD));
      expect(body.identities.map(({ name, lines }) => [name, lines])).toEqual([
        ['Alice Martin', 30],
        ['Bob', 10],
      ]);
    },
  );

  it('needs a session, and an Origin on every change', async () => {
    expect((await view('wdw_session=garbage')).status).toBe(401);
    const cookie = await cookieFor(GOOD);
    const op = { revision: 0, op: 'createTeam', name: 'Core' };
    expect((await change(cookie, op, {})).status).toBe(403);
    expect(
      (await change(cookie, op, { host: 'app.test:3000', origin: 'http://evil.test' })).status,
    ).toBe(403);
    expect(
      (
        await importDoc(cookie, 'mode=merge&revision=0', '{}', {
          host: 'app.test:3000',
          origin: 'http://evil.test',
        })
      ).status,
    ).toBe(403);
    expect((await change(cookie, op)).status).toBe(200);
  });

  it('lists only identities of analyses the viewer may read, with their lines', async () => {
    publish(101, S1, [ALICE, BOB]);
    publish(111, S2, [ALICE2, SECRET, { ...BOB, email: 'BOB@example.com', lines: 5 }]);
    // Another instance's analysis is never looked at.
    publish(101, S1, [{ name: 'Elsewhere', email: 'x@else.example', lines: 1 }], second.url);
    const cookie = await cookieFor(GOOD);
    const all = await view(cookie);
    expect(all.status).toBe(200);
    expect(all.body.coverage).toEqual({ readable: 2, truncated: false });
    expect(all.body.identities.map((i) => [i.name, i.lines, i.projects])).toEqual([
      ['Alice Martin', 30, 1],
      ['alice', 20, 1],
      ['Bob', 15, 2], // same name, email without case: one identity across projects
      ['Secret Person', 7, 1],
    ]);
    expect(JSON.stringify(all.body)).not.toContain('Elsewhere');

    setProjectAccess(GOOD, 111, false);
    resetAccessCache();
    const limited = await view(cookie);
    expect(limited.body.coverage).toEqual({ readable: 1, truncated: false });
    expect(limited.body.identities.map((i) => [i.name, i.lines])).toEqual([
      ['Alice Martin', 30],
      ['Bob', 10],
    ]);
    expect(JSON.stringify(limited.body)).not.toContain('secret@hidden.example');
    expect(JSON.stringify(limited.body)).not.toContain('Alice.Martin@corp.example');
  });

  it('asks GitLab about each analysed branch once per 5 minutes, refused ones included', async () => {
    publish(101, S1, [ALICE]);
    publish(111, S2, [SECRET]);
    setProjectAccess(GOOD, 111, false);
    const cookie = await cookieFor(GOOD);
    const branchChecks = () =>
      fake.requests.filter((q) => q.path.includes('/repository/branches/')).length;
    let before = branchChecks();
    const first = await view(cookie);
    expect(first.body.coverage).toEqual({ readable: 1, truncated: false });
    expect(branchChecks() - before).toBe(2);
    // Second load: the grant comes from the access cache, the refusal is remembered.
    before = branchChecks();
    const again = await view(cookie);
    expect(again.body.identities.map((i) => i.name)).toEqual(['Alice Martin']);
    expect(branchChecks() - before).toBe(0);
    // A refusal only hides: once a dashboard read is granted, the listing shows the branch.
    setProjectAccess(GOOD, 111, true);
    const data = await r.data.GET(
      new Request(`${APP}/whodidwhat/api/analyses/data?p=111:main`, { headers: { cookie } }),
    );
    expect(data.status).toBe(200);
    before = branchChecks();
    expect((await view(cookie)).body.coverage.readable).toBe(2);
    expect(branchChecks() - before).toBe(0);
    // Signing out forgets grants and refusals.
    setProjectAccess(GOOD, 111, false);
    await r.session.DELETE(
      new Request(`${APP}/whodidwhat/api/session`, {
        method: 'DELETE',
        headers: { cookie, ...ORIGIN },
      }),
      {},
    );
    const fresh = await cookieFor(GOOD);
    before = branchChecks();
    expect((await view(fresh)).body.coverage.readable).toBe(1);
    expect(branchChecks() - before).toBe(2);
  });

  it('counts the projects of an identity, not its branches, and ends a rejected session', async () => {
    publish(101, S1, [ALICE]);
    setBranchHead(101, 'develop', S2);
    publish(101, S2, [ALICE], fake.url, 'develop');
    const cookie = await cookieFor(OTHER);
    expect((await view(cookie)).body.identities.map((i) => [i.name, i.projects])).toEqual([
      ['Alice Martin', 1],
    ]);
    resetAccessCache();
    const token = TOKENS[OTHER];
    if (!token) throw new Error('no token');
    token.active = false; // revoked after sign-in: the access checks get 401
    try {
      const res = await r.people.GET(
        new Request(`${APP}/whodidwhat/api/people`, { headers: { cookie } }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    } finally {
      token.active = undefined;
    }
  });

  it('keeps one configuration per GitLab user and instance', async () => {
    const good = await cookieFor(GOOD);
    const merged = await change(good, {
      revision: 0,
      op: 'merge',
      identities: [ref(ALICE), ref(ALICE2)],
      people: [],
      name: 'Alice',
    });
    expect(merged.status).toBe(200);
    expect(merged.body).toMatchObject({ revision: 1, canUndo: true });
    // Same user, another token: same configuration.
    const other = await view(await cookieFor(OTHER));
    expect(other.body.doc.people.map((p) => p.name)).toEqual(['Alice']);
    // Another user (a project token's bot): its own, empty configuration.
    const bot = await cookieFor(BOT);
    expect((await view(bot)).body).toMatchObject({ revision: 0, doc: { people: [] } });
    expect((await change(bot, { revision: 0, op: 'createTeam', name: 'Bots' })).status).toBe(200);
    // Same user id on another instance: its own configuration too.
    const elsewhere = await cookieFor(GOOD, second.url);
    expect((await view(elsewhere)).body).toMatchObject({
      revision: 0,
      doc: { people: [], teams: [] },
    });
    expect(
      (await change(elsewhere, { revision: 0, op: 'createTeam', name: 'Second instance' })).status,
    ).toBe(200);
    expect(readPeople(db, { instance: fake.url, userId: 1 }).doc.teams).toEqual([]);
    expect(readPeople(db, { instance: fake.url, userId: 2 }).doc.teams).toEqual([
      { name: 'Bots', parent: null },
    ]);
    expect(readPeople(db, { instance: second.url, userId: 1 }).doc.teams).toEqual([
      { name: 'Second instance', parent: null },
    ]);
    expect(db.select().from(peopleConfigs).all()).toHaveLength(3);
  });

  it('refuses a change from a page of another user or instance (signed in again elsewhere)', async () => {
    const goodPage = await ownerFor(await cookieFor(GOOD));
    const bot = await cookieFor(BOT);
    const elsewhere = await cookieFor(GOOD, second.url);
    expect(goodPage).toBe(`${fake.url} 1`);
    for (const cookie of [bot, elsewhere]) {
      const merged = await change(cookie, {
        owner: goodPage,
        revision: 0,
        op: 'merge',
        identities: [ref(ALICE), ref(ALICE2)],
        people: [],
      });
      expect(merged.status).toBe(409);
      expect(merged.body.error?.code).toBe('stale');
      const file = JSON.stringify({
        format: 'whodidwhat-people',
        version: 1,
        teams: [],
        people: [],
      });
      const q = `mode=replace&revision=0&owner=${encodeURIComponent(goodPage)}`;
      expect((await importDoc(cookie, q, file)).status).toBe(409);
      expect((await change(cookie, { owner: undefined, revision: 0, op: 'undo' })).status).toBe(
        409,
      );
    }
    expect(db.select().from(peopleConfigs).all()).toHaveLength(0);
  });

  it('refuses a stale revision, bad changes and oversized bodies; undoes once', async () => {
    const cookie = await cookieFor(GOOD);
    expect((await change(cookie, { revision: 0, op: 'createTeam', name: 'Core' })).status).toBe(
      200,
    );
    const stale = await change(cookie, { revision: 0, op: 'createTeam', name: 'Web' });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'stale']);
    for (const [body, status] of [
      [{ revision: 1, op: 'createTeam', name: 'core' }, 409],
      [{ revision: 1, op: 'deleteTeam', team: 'Nope' }, 404],
      [{ revision: 1, op: 'nope' }, 400],
      [{ revision: -1, op: 'createTeam', name: 'X' }, 400],
      [{ op: 'createTeam', name: 'X' }, 400],
      ['not json', 400],
      [{ revision: 1, op: 'createTeam', name: 'x'.repeat(600_000) }, 413],
    ] as const) {
      expect((await change(cookie, body)).status, JSON.stringify(body).slice(0, 60)).toBe(status);
    }
    // A change that changes nothing keeps the revision and the undo state.
    expect((await change(cookie, { revision: 1, op: 'createTeam', name: 'Core' })).status).toBe(
      409,
    ); // name taken
    const same = await change(cookie, {
      revision: 1,
      op: 'renameTeam',
      team: 'Core',
      name: 'Core',
    });
    expect(same.body).toMatchObject({ revision: 1, canUndo: true });
    const undone = await change(cookie, { revision: 1, op: 'undo' });
    expect(undone.body).toMatchObject({ revision: 2, canUndo: false, doc: { teams: [] } });
    // Nothing left to undo: unchanged.
    expect((await change(cookie, { revision: 2, op: 'undo' })).body).toMatchObject({ revision: 2 });
  });

  it('deletes the whole configuration, undo copy included, for its owner only', async () => {
    const good = await cookieFor(GOOD);
    const bot = await cookieFor(BOT);
    expect((await change(good, { revision: 0, op: 'createTeam', name: 'Core' })).status).toBe(200);
    expect((await change(bot, { revision: 0, op: 'createTeam', name: 'Bots' })).status).toBe(200);
    const erase = async (
      cookie: string,
      owner: string,
      headers: Record<string, string> = ORIGIN,
    ) => {
      const res = await r.people.DELETE(
        new Request(`${APP}/whodidwhat/api/people`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json', cookie, ...headers },
          body: JSON.stringify({ owner }),
        }),
        {},
      );
      return { status: res.status, body: (await res.json()) as PeopleState };
    };
    const goodOwner = await ownerFor(good);
    // No Origin, or a page of another user: refused, nothing deleted.
    expect((await erase(good, goodOwner, {})).status).toBe(403);
    expect((await erase(bot, goodOwner)).status).toBe(409);
    expect(db.select().from(peopleConfigs).all()).toHaveLength(2);
    const done = await erase(good, goodOwner);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      revision: 0,
      canUndo: false,
      doc: { people: [], teams: [] },
    });
    // The row is gone (no undo copy left); the bot user's configuration is untouched.
    expect(db.select().from(peopleConfigs).all()).toHaveLength(1);
    expect(readPeople(db, { instance: fake.url, userId: 2 }).doc.teams).toEqual([
      { name: 'Bots', parent: null },
    ]);
    expect((await change(good, { revision: 0, op: 'undo' })).body).toMatchObject({
      revision: 0,
      doc: { teams: [] },
    });
  });

  it('limits changes per GitLab user, whatever the token; import and delete share the budget', async () => {
    const good = await cookieFor(GOOD);
    const other = await cookieFor(OTHER); // same GitLab user, another token
    const bot = await cookieFor(BOT);
    const owner = await ownerFor(good);
    for (let i = 0; i < PEOPLE_PER_USER_LIMIT; i++) {
      // Refused changes count too: each one is read and checked.
      const res = await change(i % 2 ? good : other, { owner, revision: 99, op: 'undo' });
      expect(res.status).toBe(409);
    }
    const res = await r.people.POST(
      new Request(`${APP}/whodidwhat/api/people`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: good, ...ORIGIN },
        body: JSON.stringify({ owner, revision: 0, op: 'createTeam', name: 'Core' }),
      }),
      {},
    );
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    expect((await importDoc(good, 'mode=merge&revision=0', '{}')).status).toBe(429);
    const erase = await r.people.DELETE(
      new Request(`${APP}/whodidwhat/api/people`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', cookie: other, ...ORIGIN },
        body: JSON.stringify({ owner }),
      }),
      {},
    );
    expect(erase.status).toBe(429);
    expect(readPeople(db, { instance: fake.url, userId: 1 }).doc.teams).toEqual([]);
    // Reading is not limited, and another GitLab user has their own budget.
    expect((await view(good)).status).toBe(200);
    expect((await change(bot, { revision: 0, op: 'createTeam', name: 'Bots' })).status).toBe(200);
  });

  it('loads v1 documents in place and can undo the first hierarchy change', async () => {
    const legacy = {
      format: 'whodidwhat-people',
      version: 1,
      teams: [{ name: 'Core' }],
      people: [],
    };
    db.insert(peopleConfigs)
      .values({
        instance: fake.url,
        userId: 1,
        revision: 1,
        data: JSON.stringify(legacy),
        previous: null,
        updatedAt: 0,
      })
      .run();
    const cookie = await cookieFor(GOOD);
    const get = await view(cookie);
    expect(get.body.doc).toEqual({
      ...legacy,
      version: 2,
      teams: [{ name: 'Core', parent: null }],
    });
    const child = await change(cookie, {
      revision: 1,
      op: 'createTeam',
      name: 'API',
      parent: 'Core',
    });
    expect(child.body.doc.teams).toContainEqual({ name: 'API', parent: 'Core' });
    const undone = await change(cookie, { revision: 2, op: 'undo' });
    expect(undone.body.doc).toEqual(get.body.doc);
    expect(undone.body.canUndo).toBe(false);
  });

  it('exports and imports (merge or replace) with strict validation and a report', async () => {
    const cookie = await cookieFor(GOOD);
    await change(cookie, {
      revision: 0,
      op: 'assign',
      identities: [ref(ALICE), ref(BOB)],
      people: [],
      team: 'Core',
    });
    await change(cookie, { revision: 1, op: 'createTeam', name: 'API', parent: 'Core' });
    const exported = await r.exportRoute.GET(
      new Request(`${APP}/whodidwhat/api/people/export`, { headers: { cookie } }),
    );
    expect(exported.status).toBe(200);
    expect(exported.headers.get('content-disposition')).toMatch(
      /^attachment; filename="whodidwhat-people-127\.0\.0\.1_\d+-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    const file = await exported.text();
    const parsed = JSON.parse(file) as PeopleDoc & { instance: string };
    expect(parsed).toMatchObject({ format: 'whodidwhat-people', version: 2, instance: fake.url });
    expect(parsed.teams).toEqual([
      { name: 'Core', parent: null },
      { name: 'API', parent: 'Core' },
    ]);
    expect(parsed.people.map((p) => [p.name, p.teams])).toEqual([
      ['Alice Martin', ['Core']],
      ['Bob', ['Core']],
    ]);
    expect(
      (await r.exportRoute.GET(new Request(`${APP}/whodidwhat/api/people/export`))).status,
    ).toBe(401);

    // Round trip: the bot user imports the file and gets the same configuration.
    const bot = await cookieFor(BOT);
    const replaced = await importDoc(bot, 'mode=replace&revision=0', file);
    expect(replaced.status).toBe(200);
    expect(replaced.body.doc.people).toEqual(parsed.people);
    expect(replaced.body.doc.teams).toEqual(parsed.teams);
    expect(replaced.body.report).toMatchObject({
      mode: 'replace',
      peopleAdded: 2,
      identitiesAdded: 2,
    });

    // Merge: a person claiming an identity already in another person is a reported conflict.
    const incoming = {
      format: 'whodidwhat-people',
      version: 1,
      teams: [{ name: 'Web' }],
      people: [
        { name: 'Robert', teams: ['Web'], identities: [ref(BOB), ref(SECRET)] },
        { name: 'alice martin', teams: ['Web'], identities: [ref(ALICE2)] },
      ],
    };
    const merged = await importDoc(cookie, 'mode=merge&revision=2', JSON.stringify(incoming));
    expect(merged.status).toBe(200);
    expect(merged.body.report).toMatchObject({
      teamsAdded: 1,
      peopleAdded: 1,
      peopleUpdated: 1,
      identitiesAdded: 2,
      conflicts: [{ identity: ref(BOB), keptIn: 'Bob', ignoredFrom: 'Robert' }],
    });
    expect(merged.body.doc.people.map((p) => [p.name, p.teams, p.identities.length])).toEqual([
      ['Alice Martin', ['Core', 'Web'], 2],
      ['Bob', ['Core'], 1],
      ['Robert', ['Web'], 1],
    ]);
    expect(merged.body.canUndo).toBe(true);

    // Refusals: nothing changes.
    for (const [query, body, status, message] of [
      ['mode=merge&revision=3', JSON.stringify({ ...incoming, version: 3 }), 400, /version/],
      ['mode=merge&revision=3', JSON.stringify({ ...incoming, extra: true }), 400, /unknown field/],
      [
        'mode=merge&revision=3',
        JSON.stringify({ ...incoming, version: 2, teams: [{ name: 'Web', parent: 'Web' }] }),
        400,
        /cycle/,
      ],
      [
        'mode=merge&revision=3',
        JSON.stringify({ ...incoming, version: 2, teams: [{ name: 'Web', parent: 'Missing' }] }),
        400,
        /unknown parent/,
      ],
      ['mode=merge&revision=3', '{"format":', 400, /not valid JSON/],
      ['mode=merge&revision=3', 'x'.repeat(1_100_000), 413, /larger than/],
      ['mode=upsert&revision=3', JSON.stringify(incoming), 400, /mode/],
      ['mode=merge', JSON.stringify(incoming), 400, /revision/],
      ['mode=merge&revision=2', JSON.stringify(incoming), 409, /another tab/],
    ] as const) {
      const res = await importDoc(cookie, query, body);
      expect([res.status, res.body.error?.message]).toEqual([
        status,
        expect.stringMatching(message),
      ]);
    }
    expect(readPeople(db, { instance: fake.url, userId: 1 }).revision).toBe(3);
  });

  it('applies the storage limit after resolving merge conflicts', async () => {
    const cookie = await cookieFor(GOOD);
    const identities = Array.from({ length: 350 }, (_, i) => ({
      name: `Committer ${String(i)}`,
      email: `${String(i)}@example.com`,
    }));
    db.insert(peopleConfigs)
      .values({
        instance: fake.url,
        userId: 1,
        revision: 1,
        data: JSON.stringify({
          format: 'whodidwhat-people',
          version: 1,
          teams: [],
          people: [{ name: 'Existing', teams: [], identities }],
        }),
        previous: null,
        updatedAt: 0,
      })
      .run();
    const teams = Array.from({ length: 10 }, (_, i) => ({
      name: `${'\u1100\u1161'.repeat(48)} ${String(i)}`,
    }));
    const references = teams.map((t) => t.name.normalize('NFC'));
    const incoming = JSON.stringify({
      format: 'whodidwhat-people',
      version: 1,
      teams,
      people: identities.map((id) => ({ name: id.name, teams: references, identities: [id] })),
    });
    const merged = await importDoc(cookie, 'mode=merge&revision=1', incoming);
    expect(merged.status).toBe(200);
    expect(merged.body.report).toMatchObject({ teamsAdded: 10, peopleSkipped: 350 });
  });
});

describe('dashboards group by person and team at read time', () => {
  async function aggregated(cookie: string, by: string, team: Record<string, string> = {}) {
    const params = new URLSearchParams(
      Object.entries(team).map(([k, v]) => [k, JSON.stringify(v)]),
    );
    const res = await r.aggregate.GET(
      new Request(
        `${APP}/whodidwhat/api/analyses/aggregate?p=101:main&p=111:main&by=${by}&${params.toString()}`,
        {
          headers: { cookie },
        },
      ),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as AggregateView).data as AggregateData;
  }

  it('merges people and counts each one in their main team; totals unchanged', async () => {
    publish(101, S1, [ALICE, BOB]);
    publish(111, S2, [ALICE2, SECRET]);
    const cookie = await cookieFor(GOOD);
    const before = await aggregated(cookie, 'person');
    expect(before.rows.map((x) => [x.name, x.lines])).toEqual([
      ['Alice Martin', 30],
      ['alice', 20],
      ['Bob', 10],
      ['Secret Person', 7],
    ]);
    await change(cookie, {
      revision: 0,
      op: 'merge',
      identities: [ref(ALICE), ref(ALICE2)],
      people: [],
      name: 'Alice',
    });
    await change(cookie, {
      revision: 1,
      op: 'assign',
      identities: [],
      people: ['Alice'],
      team: 'Web',
    });
    await change(cookie, {
      revision: 2,
      op: 'assign',
      identities: [ref(BOB)],
      people: ['Alice'],
      team: 'Core',
      main: false,
    });
    const sum = (d: AggregateData) => d.rows.reduce((a, x) => a + x.lines, 0);
    const person = await aggregated(cookie, 'person');
    expect(person.rows.map((x) => [x.name, x.detail, x.lines, x.added])).toEqual([
      ['Alice', '2 identities', 50, 50],
      ['Bob', 'bob@example.com', 10, 10],
      ['Secret Person', 'secret@hidden.example', 7, 7],
    ]);
    const team = await aggregated(cookie, 'team');
    // Alice is in Web (main) and Core: counted in Web only.
    expect(team.rows.map((x) => [x.name, x.lines, x.added, x.removed])).toEqual([
      ['Web', 50, 50, 2],
      ['Core', 10, 10, 1],
      ['Unassigned', 7, 7, 1],
    ]);
    const identity = await aggregated(cookie, 'identity');
    expect(identity.rows).toHaveLength(4);
    for (const d of [person, team, identity, before]) {
      expect(sum(d)).toBe(67);
      expect(d.totalLines).toBe(67);
      expect(d.series.reduce((a, s) => a + (s.values.at(-1) ?? 0), 0)).toBe(67);
    }
    // Another viewer's configuration never applies.
    const bot = await aggregated(await cookieFor(BOT), 'team');
    expect(bot.rows.map((x) => [x.name, x.lines])).toEqual([['Unassigned', 67]]);

    // Single-project dashboard: the same grouping for its identities.
    const res = await r.data.GET(
      new Request(`${APP}/whodidwhat/api/analyses/data?p=101:main`, { headers: { cookie } }),
    );
    const data = ((await res.json()) as { data: DashboardData }).data;
    expect(data.groups).toEqual({
      people: [
        { key: 'p\nalice', name: 'Alice', detail: '2 identities' },
        { key: 'p\nbob', name: 'Bob', detail: 'bob@example.com' },
      ],
      teams: [
        { key: 't\nweb', name: 'Web' },
        { key: 't\ncore', name: 'Core' },
      ],
      hierarchy: [
        { name: 'Web', parent: null },
        { name: 'Core', parent: null },
      ],
      person: [0, 1],
      team: [0, 1],
    });
  });

  it.each(['\ufb2c'.repeat(100), 'Special \ud800'])(
    'preserves lossless team keys in aggregate queries',
    async (name) => {
      publish(101, S1, [ALICE, BOB]);
      const cookie = await cookieFor(GOOD);
      const doc = {
        format: 'whodidwhat-people',
        version: 2,
        teams: [
          { name, parent: null },
          { name: 'Child', parent: name },
        ],
        people: [{ name: 'Alice', teams: ['Child'], identities: [ref(ALICE)] }],
      };
      expect((await importDoc(cookie, 'mode=replace&revision=0', JSON.stringify(doc))).status).toBe(
        200,
      );
      const result = await aggregated(cookie, 'team', {
        team: teamKey(name),
        teamLevel: teamKey(name),
      });
      expect(result.rows.map((r) => [r.name, r.lines])).toEqual([['Child', 30]]);
    },
  );

  it('keeps a team subtree private and persists moves, deletion and undo', async () => {
    publish(101, S1, [ALICE, BOB]);
    publish(111, S2, [ALICE2, SECRET]);
    const cookie = await cookieFor(GOOD);
    const v2 = {
      format: 'whodidwhat-people',
      version: 2,
      teams: [
        { name: 'Engineering', parent: null },
        { name: 'Backend', parent: 'Engineering' },
        { name: 'API', parent: 'Backend' },
        { name: 'Frontend', parent: 'Engineering' },
      ],
      people: [
        { name: 'Alice', teams: ['API'], identities: [ref(ALICE)] },
        { name: 'Bob', teams: ['Backend'], identities: [ref(BOB)] },
        { name: 'Alice 2', teams: ['Engineering'], identities: [ref(ALICE2)] },
        { name: 'Other', teams: ['Frontend'], identities: [ref(SECRET)] },
      ],
    };
    expect((await importDoc(cookie, 'mode=replace&revision=0', JSON.stringify(v2))).status).toBe(
      200,
    );
    const top = await aggregated(cookie, 'team');
    expect(top.rows.map((r) => [r.name, r.lines])).toEqual([['Engineering', 67]]);
    const inside = await aggregated(cookie, 'team', { teamLevel: teamKey('Backend') });
    expect(inside.rows.map((r) => [r.name, r.lines])).toEqual([
      ['API', 30],
      ['Engineering (direct)', 20],
      ['Backend (direct)', 10],
      ['Frontend', 7],
    ]);
    expect(inside.totalLines).toBe(top.totalLines);
    expect(inside.series.reduce((sum, series) => sum + (series.values.at(-1) ?? 0), 0)).toBe(67);
    const filtered = await aggregated(cookie, 'language', { team: teamKey('Backend') });
    expect(filtered.totalLines).toBe(40);
    expect(filtered.facets.projects.map((p) => p.lines)).toEqual([40, 0]);

    const bot = await aggregated(await cookieFor(BOT), 'team', { teamLevel: teamKey('Backend') });
    expect(bot.teams).toEqual([]);
    expect(bot.rows.map((r) => [r.name, r.lines])).toEqual([['Unassigned', 67]]);
    const cycle = await change(cookie, {
      revision: 1,
      op: 'moveTeam',
      team: 'Engineering',
      parent: 'API',
    });
    expect(cycle.status).toBe(400);
    expect(cycle.body.error?.message).toMatch(/cycle/);
    expect(
      (await change(cookie, { revision: 1, op: 'moveTeam', team: 'Backend', parent: null })).status,
    ).toBe(200);
    expect((await change(cookie, { revision: 2, op: 'undo' })).body.doc.teams).toEqual(v2.teams);
    const deleted = await change(cookie, { revision: 3, op: 'deleteTeam', team: 'Backend' });
    expect(deleted.body.doc.teams).toContainEqual({ name: 'API', parent: 'Engineering' });
    expect(deleted.body.doc.people).toContainEqual({
      name: 'Bob',
      teams: [],
      identities: [ref(BOB)],
    });
    expect((await change(cookie, { revision: 4, op: 'undo' })).body.doc.teams).toEqual(v2.teams);
  });
});

describe('personal space', () => {
  const name = 'Équipe 🌊 <img src=x onerror=alert(1)>';
  const entries = [
    { id: 101, branch: 'main' },
    { id: 111, branch: 'main' },
  ];
  const settings = {
    by: 'team',
    teamLevel: 't\nweb',
    teamFilter: '',
    top: 3,
    bucket: 'month',
    axis: 'time',
    filters: { lang: ['Go'], group: [], project: ['101'] },
  };
  const save = { revision: null, op: 'save', name, entries, settings };
  function request(
    cookie: string,
    method = 'GET',
    body?: unknown,
    id = '',
    owner = spaceOwner(fake.url, 1),
    origin = APP,
  ) {
    const req = new Request(APP + '/api/space' + (id ? '?open=' + id : ''), {
      method,
      headers: { cookie, ...ORIGIN, origin, 'x-space-owner': owner },
      body: JSON.stringify(body),
    });
    return method === 'POST'
      ? r.space.POST(req, {})
      : method === 'DELETE'
        ? r.space.DELETE(req, {})
        : r.space.GET(req);
  }
  it('scopes reads, opens, edits and erasure to the signed-in user and instance, including after a restart', async () => {
    const mine = await cookieFor(GOOD);
    const saved = await request(mine, 'POST', save);
    expect(saved.status).toBe(200);
    const { items, revision } = (await saved.json()) as Space;
    const id = items[0]?.id;
    expect(items[0]).toMatchObject({ name, entries, settings });
    closeDb();
    expect(await (await request(await cookieFor(OTHER))).json()).toEqual({ items, revision });
    expect((await request('')).status).toBe(401);
    for (const [cookie, owner] of [
      [await cookieFor(BOT), spaceOwner(fake.url, 2)],
      [await cookieFor(GOOD, second.url), spaceOwner(second.url, 1)],
    ] as const) {
      expect(await (await request(cookie, 'GET', undefined, '', owner)).json()).toEqual({
        items: [],
        revision: null,
      });
      for (const [response, status] of [
        [await request(cookie, 'GET', undefined, id, owner), 404],
        [await request(cookie, 'GET', undefined, id), 409],
        [await request(cookie, 'POST', { op: 'remove', id, revision: null }, '', owner), 400],
        [await request(cookie, 'DELETE', { revision }), 409],
      ] as const) {
        expect(response.status).toBe(status);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.text()).not.toContain(name);
      }
    }
    expect(await (await request(mine)).json()).toEqual({ items, revision });
    expect((await request(mine, 'DELETE', { revision })).status).toBe(200);
    expect(db.$client.prepare('select * from personal_spaces').all()).toEqual([]);
    await request(mine, 'POST', save);
    expect((await request(mine, 'DELETE', { revision })).status).toBe(409);
  });

  it('refuses reads and writes with a revoked token even for a valid sealed cookie', async () => {
    const cookie = await cookieFor(OTHER);
    const token = TOKENS[OTHER];
    if (!token) throw new Error('Missing fixture');
    token.active = false;
    try {
      expect((await request(cookie)).status).toBe(401);
      expect((await request(cookie, 'POST', save)).status).toBe(401);
    } finally {
      token.active = undefined;
    }
  });

  it('limits fresh checks per user across tokens without blocking edits or listing', async () => {
    const mine = await cookieFor(GOOD);
    const other = await cookieFor(OTHER);
    const { items, revision } = (await (
      await request(mine, 'POST', { op: 'pin', entry: entries[0], revision: null })
    ).json()) as Space;
    for (let i = 0; i < SPACE_OPENS_PER_USER; i++)
      expect((await request(mine, 'GET', undefined, items[0]?.id)).status).toBe(200);
    const limited = await request(other, 'GET', undefined, items[0]?.id);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await request(other)).status).toBe(200);
    expect((await request(other, 'DELETE', { revision })).status).toBe(200);
  });

  it('checks branches afresh on every open, even with a warm grant or a different token', async () => {
    const mine = await cookieFor(GOOD);
    const other = await cookieFor(OTHER);
    const refs = [
      ...entries,
      { id: 201, branch: 'gone' },
      { id: 999, branch: 'main' },
      { id: 511, branch: 'main' },
    ];
    const saved = (await (await request(mine, 'POST', { ...save, entries: refs })).json()) as Space;
    const open = async (cookie: string) =>
      (await request(cookie, 'GET', undefined, saved.items[0]?.id)).json() as Promise<unknown>;
    expect(await open(mine)).toMatchObject({
      labels: ['Platform / api', 'Platform / Tools / cli', null, null, null],
    });
    setProjectAccess(GOOD, 101, false);
    setProjectAccess(OTHER, 111, false);
    renameProject(111, 'Renamed');
    try {
      const result = await open(mine);
      expect(result).toMatchObject({
        labels: [null, 'Platform / Tools / Renamed', null, null, null],
        item: { entries: refs },
      });
      expect(JSON.stringify(result)).not.toContain('Platform / api');
      expect(await open(other)).toMatchObject({
        labels: ['Platform / api', null, null, null, null],
      });
      expect(await (await request(mine)).json()).toEqual(saved);
    } finally {
      renameProject(111, 'cli');
    }
  });

  it('enforces origin, revision, request and item limits, and rejects malformed settings', async () => {
    const cookie = await cookieFor(GOOD);
    for (const method of ['POST', 'DELETE'])
      expect(
        (await request(cookie, method, save, '', spaceOwner(fake.url, 1), 'https://other.example'))
          .status,
      ).toBe(403);
    const post = (body: unknown) => request(cookie, 'POST', body);
    for (const patch of [
      { name: 'x'.repeat(81) },
      { name: '\u0000' },
      { entries: [entries[0], entries[0]] },
      { entries: [{ id: 1, branch: '../bad' }] },
      { settings: { ...settings, by: 'constructor' } },
    ])
      expect((await post({ ...save, ...patch })).status).toBe(400);
    expect((await post({ ...save, name: '😀'.repeat(17000) })).status).toBe(413);
    expect(
      (
        await post({
          ...save,
          entries: Array.from({ length: 201 }, (_, i) => ({ id: i + 1, branch: 'a' })),
        })
      ).status,
    ).toBe(413);
    expect((await post(save)).status).toBe(200);
    expect((await post(save)).status).toBe(409);
    expect((await request(cookie, 'DELETE', { revision: null })).status).toBe(409);
    for (let i = 0; i < PEOPLE_PER_USER_LIMIT; i++) await post(save);
    const limited = await post(save);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await request(await cookieFor(OTHER), 'POST', save)).status).toBe(429);
  });
});
