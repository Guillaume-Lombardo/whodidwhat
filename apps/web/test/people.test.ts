import { describe, expect, it } from 'vitest';
import {
  applyPeopleOp,
  emailMatchKey,
  emptyPeopleDoc,
  exportPeopleDoc,
  importPeopleDoc,
  nameMatchKey,
  PEOPLE_LIMITS,
  type PeopleDoc,
  type PeopleOp,
  parsePeopleDoc,
  parsePeopleOp,
  peopleResolver,
  peopleSuggestions,
  serializePeopleDoc,
} from '../lib/people';

const alice = { name: 'Alice Martin', email: 'alice@example.com' };
const alice2 = { name: 'alice', email: 'Alice.Martin@corp.example' };
const bob = { name: 'Bob', email: 'bob@example.com' };
const carol = { name: 'Carol', email: 'carol@example.com' };

function doc(people: PeopleDoc['people'] = [], teams: string[] = []): PeopleDoc {
  return { ...emptyPeopleDoc(), teams: teams.map((name) => ({ name, parent: null })), people };
}

const apply = (d: PeopleDoc, op: PeopleOp) => applyPeopleOp(d, parsePeopleOp(op));

describe('document validation (stored, imported)', () => {
  it('accepts a valid document and the stamps of an export', () => {
    const d = doc([{ name: 'Alice', teams: ['Core'], identities: [alice, alice2] }], ['Core']);
    const exported = JSON.parse(
      JSON.stringify(exportPeopleDoc(d, 'https://gitlab.example.com')),
    ) as unknown;
    expect(parsePeopleDoc(exported)).toEqual(d);
    // Team references are matched without case and stored with the team's own spelling.
    expect(
      parsePeopleDoc({ ...d, people: [{ name: ' Alice ', teams: ['core'], identities: [alice] }] })
        .people[0],
    ).toEqual({ name: 'Alice', teams: ['Core'], identities: [alice] });
  });

  it.each([
    ['not an object', [], /must be a JSON object/],
    ['wrong format', { ...doc(), format: 'other' }, /format: must be/],
    ['unsupported version', { ...doc(), version: 3 }, /version: must be 1 or 2/],
    ['unknown field', { ...doc(), extra: 1 }, /unknown field "extra"/],
    ['missing field', { format: 'whodidwhat-people', version: 1, teams: [] }, /missing field/],
    ['duplicate team (case)', doc([], ['Core', 'core']), /duplicate team/],
    [
      'duplicate person (case)',
      doc([
        { name: 'Alice', teams: [], identities: [alice] },
        { name: 'ALICE', teams: [], identities: [bob] },
      ]),
      /duplicate person/,
    ],
    [
      'identity in two people (email case)',
      doc([
        { name: 'A', teams: [], identities: [alice] },
        { name: 'B', teams: [], identities: [{ ...alice, email: 'ALICE@example.com' }] },
      ]),
      /already belongs to "A"/,
    ],
    ['unknown team', doc([{ name: 'A', teams: ['Nope'], identities: [alice] }]), /names no team/],
    ['person without identity', doc([{ name: 'A', teams: [], identities: [] }]), /at least one/],
    [
      'control character',
      doc([{ name: 'A', teams: [], identities: [{ name: 'a\nb', email: 'x@y' }] }]),
      /control characters/,
    ],
    [
      'unknown identity field',
      doc([{ name: 'A', teams: [], identities: [{ ...alice, id: 1 } as never] }]),
      /unknown field "id"/,
    ],
    ['wrong type', { ...doc(), people: {} }, /people: must be an array/],
    [
      'too long name',
      doc([{ name: 'x'.repeat(PEOPLE_LIMITS.personName + 1), teams: [], identities: [alice] }]),
      /at most 200 characters/,
    ],
    [
      'too many teams',
      doc(
        [],
        Array.from({ length: PEOPLE_LIMITS.teams + 1 }, (_, i) => `T${String(i)}`),
      ),
      /at most 500 entries/,
    ],
  ])('refuses %s', (_label, value, message) => {
    expect(() => parsePeopleDoc(value)).toThrow(message);
  });

  it('refuses more identities than the limit and a document over 1 MB', () => {
    const people = Array.from({ length: 41 }, (_, p) => ({
      name: `P${String(p)}`,
      teams: [],
      identities: Array.from({ length: 500 }, (_, i) => ({
        name: `n${String(p)}-${String(i)}`,
        email: `e${String(i)}@x`,
      })),
    }));
    expect(() => parsePeopleDoc(doc(people))).toThrow(/at most 20000 identities/);
    const big = doc(
      Array.from({ length: 3000 }, (_, p) => ({
        name: `Person ${String(p)}`,
        teams: [],
        identities: [{ name: 'n'.repeat(250), email: `${String(p)}${'e'.repeat(80)}@x` }],
      })),
    );
    expect(() => serializePeopleDoc(parsePeopleDoc(big))).toThrow(/exceed 1007000 bytes/);
  });
});

describe('team hierarchy', () => {
  const forest = parsePeopleDoc({
    ...doc(),
    teams: [
      { name: 'Backend', parent: 'ENG' },
      { name: 'Eng', parent: null },
      { name: 'API', parent: 'Backend' },
    ],
  });

  it('upgrades v1 teams to roots and round-trips v2 references', () => {
    const old = { ...doc(), version: 1, teams: [{ name: 'Eng' }] };
    expect(parsePeopleDoc(old)).toEqual(doc([], ['Eng']));
    expect(parsePeopleDoc(exportPeopleDoc(forest, 'https://gitlab.example.com'))).toEqual(forest);
    expect(forest.teams[0]).toEqual({ name: 'Backend', parent: 'Eng' });
    expect(() => parsePeopleDoc({ ...old, teams: forest.teams })).toThrow(/unknown field "parent"/);
  });

  it.each([
    [{ name: 'Eng' }, /missing field "parent"/],
    [{ name: 'Eng', parent: 10 }, /must be a string/],
    [{ name: 'Eng', parent: 'Missing' }, /unknown parent "Missing"/],
    [{ name: 'Eng', parent: 'eng' }, /parent cycle/],
  ])('refuses an invalid parent: %j', (team, error) => {
    expect(() => parsePeopleDoc({ ...doc(), teams: [team] })).toThrow(error);
  });

  it('creates, moves, renames and deletes teams without breaking memberships', () => {
    let d = apply(forest, { op: 'createTeam', name: 'Web', parent: 'eng' });
    d = apply(d, { op: 'assign', team: 'backend', identities: [alice], people: [] });
    d = apply(d, { op: 'renameTeam', team: 'Backend', name: 'Platform' });
    expect(d.teams.find((t) => t.name === 'API')?.parent).toBe('Platform');
    expect(d.people[0]?.teams).toEqual(['Platform']);
    d = apply(d, { op: 'moveTeam', team: 'Platform', parent: null });
    expect(d.teams[0]?.parent).toBeNull();
    d = apply(d, { op: 'moveTeam', team: 'Platform', parent: 'web' });
    expect(d.teams[0]?.parent).toBe('Web');
    d = apply(d, { op: 'deleteTeam', team: 'Platform' });
    expect(d.teams.find((t) => t.name === 'API')?.parent).toBe('Web');
    expect(d.people[0]?.teams).toEqual([]);
    d = apply(d, { op: 'deleteTeam', team: 'Eng' });
    expect(d.teams.find((t) => t.name === 'Web')?.parent).toBeNull();
  });

  it('refuses cycles and tests the depth of a moved subtree', () => {
    expect(() => apply(forest, { op: 'moveTeam', team: 'Eng', parent: 'API' })).toThrow(
      /parent cycle/,
    );
    expect(() => apply(forest, { op: 'createTeam', name: 'New', parent: 'Unknown' })).toThrow(
      /No team named/,
    );
    let d = forest;
    for (const [name, parent] of [
      ['S1', null],
      ['S2', 'S1'],
      ['S3', 'S2'],
    ] as const)
      d = apply(d, { op: 'createTeam', name, parent });
    const five = apply(d, { op: 'moveTeam', team: 'Eng', parent: 'S2' });
    expect(() => apply(five, { op: 'createTeam', name: 'New', parent: 'API' })).toThrow(
      /maximum team depth of 5/,
    );
    expect(() => apply(d, { op: 'moveTeam', team: 'Eng', parent: 'S3' })).toThrow(
      /maximum team depth of 5/,
    );
    expect(() =>
      parsePeopleDoc({
        ...d,
        teams: d.teams.map((t) => (t.name === 'Eng' ? { ...t, parent: 'S3' } : t)),
      }),
    ).toThrow(/maximum team depth of 5/);
    const incoming = parsePeopleDoc({
      ...doc(),
      teams: [
        { name: 'API', parent: null },
        { name: 'New', parent: 'API' },
      ],
    });
    expect(() => importPeopleDoc(five, incoming, 'merge')).toThrow(/maximum team depth of 5/);
  });

  it('merges new teams by canonical names and reports differing parents', () => {
    const incoming = parsePeopleDoc({
      ...doc(),
      teams: [
        { name: 'eng', parent: 'Web' },
        { name: 'BACKEND', parent: null },
        { name: 'Tools', parent: 'ENG' },
        { name: 'Web', parent: null },
      ],
    });
    const { doc: merged, report } = importPeopleDoc(forest, incoming, 'merge');
    expect(merged.teams).toEqual([
      ...forest.teams,
      { name: 'Tools', parent: 'Eng' },
      { name: 'Web', parent: null },
    ]);
    expect(report.parentConflicts).toEqual([
      { team: 'Eng', keptParent: null, ignoredParent: 'Web' },
      { team: 'Backend', keptParent: 'Eng', ignoredParent: null },
    ]);
  });

  it('caps the list of parent conflicts without losing their total', () => {
    const current = doc(
      [],
      ['Parent', ...Array.from({ length: 102 }, (_, i) => `Team ${String(i)}`)],
    );
    const incoming = {
      ...current,
      teams: current.teams.map((team) =>
        team.name === 'Parent' ? team : { ...team, parent: 'Parent' },
      ),
    };
    const merged = importPeopleDoc(current, incoming, 'merge');
    expect(merged.doc).toEqual(current);
    expect(merged.report.parentConflicts).toHaveLength(100);
    expect(merged.report.moreParentConflicts).toBe(2);
  });
});

describe('changes', () => {
  it('merges identities and people into one person, keeping teams (main first)', () => {
    let d = apply(doc(), { op: 'merge', identities: [alice, alice2], people: [], name: 'Alice' });
    expect(d.people).toEqual([{ name: 'Alice', teams: [], identities: [alice, alice2] }]);
    d = apply(d, { op: 'assign', identities: [bob], people: [], team: 'Web' });
    expect(d.people[1]).toEqual({ name: 'Bob', teams: ['Web'], identities: [bob] });
    d = apply(d, { op: 'assign', identities: [], people: ['alice'], team: 'Core' });
    // Merging people: the first one's name and main team by default.
    d = apply(d, { op: 'merge', identities: [], people: ['Alice', 'Bob'] });
    expect(d.people).toEqual([
      { name: 'Alice', teams: ['Core', 'Web'], identities: [alice, alice2, bob] },
    ]);
    expect(d.teams.map((t) => t.name)).toEqual(['Web', 'Core']);
  });

  it('refuses a merge of one item or onto another person name', () => {
    expect(() => apply(doc(), { op: 'merge', identities: [alice], people: [] })).toThrow(
      /at least two/,
    );
    const d = doc([{ name: 'Bob', teams: [], identities: [bob] }]);
    expect(() =>
      apply(d, { op: 'merge', identities: [alice, carol], people: [], name: 'bob' }),
    ).toThrow(expect.objectContaining({ code: 'name_taken' }));
  });

  it('assigns: new team, loose identities become people, main team or not', () => {
    const d0 = doc([{ name: 'Bob', teams: [], identities: [{ name: 'Robert', email: 'r@x' }] }]);
    let d = apply(d0, { op: 'assign', identities: [bob, alice], people: [], team: 'Core' });
    // "Bob" is taken: the identity's person is named with its email.
    expect(d.people.map((p) => [p.name, p.teams])).toEqual([
      ['Bob', []],
      ['Bob <bob@example.com>', ['Core']],
      ['Alice Martin', ['Core']],
    ]);
    d = apply(d, { op: 'assign', identities: [alice], people: [], team: 'Web', main: false });
    expect(d.people[2]?.teams).toEqual(['Core', 'Web']);
    d = apply(d, { op: 'mainTeam', person: 'Alice Martin', team: 'web' });
    expect(d.people[2]?.teams).toEqual(['Web', 'Core']);
    d = apply(d, { op: 'assign', identities: [alice], people: [], team: 'Core' });
    expect(d.people[2]?.teams).toEqual(['Core', 'Web']);
    d = apply(d, { op: 'unassign', people: ['Alice Martin'], team: 'Core' });
    expect(d.people[2]?.teams).toEqual(['Web']);
  });

  it('detaches identities (an emptied person goes), renames, deletes', () => {
    let d = doc(
      [
        { name: 'Alice', teams: ['Core'], identities: [alice, alice2] },
        { name: 'Bob', teams: ['Core'], identities: [bob] },
      ],
      ['Core'],
    );
    d = apply(d, { op: 'detach', identities: [{ ...alice2, email: 'alice.martin@CORP.example' }] });
    expect(d.people[0]?.identities).toEqual([alice]);
    d = apply(d, { op: 'detach', identities: [bob] });
    expect(d.people.map((p) => p.name)).toEqual(['Alice']);
    d = apply(d, { op: 'renameTeam', team: 'core', name: 'Platform' });
    expect(d.people[0]?.teams).toEqual(['Platform']);
    expect(() => apply(d, { op: 'createTeam', name: 'platform' })).toThrow(/already named/);
    d = apply(d, { op: 'renamePerson', person: 'Alice', name: 'Alice M.' });
    d = apply(d, { op: 'deleteTeam', team: 'Platform' });
    expect(d).toEqual(doc([{ name: 'Alice M.', teams: [], identities: [alice] }]));
    d = apply(d, { op: 'deletePeople', people: ['alice m.'] });
    expect(d).toEqual(doc());
    expect(() => apply(d, { op: 'deletePeople', people: ['Nobody'] })).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    );
  });

  it('validates change requests strictly', () => {
    expect(() => parsePeopleOp({ op: 'drop' })).toThrow(/Unknown change/);
    expect(() => parsePeopleOp({ op: 'constructor' })).toThrow(/Unknown change/);
    expect(() => parsePeopleOp({ op: 'detach', identities: [], extra: 1 })).toThrow(
      /unknown field/,
    );
    expect(() => parsePeopleOp({ op: 'renameTeam', team: 'a', name: '' })).toThrow(/empty/);
    expect(() =>
      parsePeopleOp({ op: 'assign', identities: [], people: [], team: 'T', main: 1 }),
    ).toThrow(/boolean/);
    expect(() =>
      parsePeopleOp({ op: 'detach', identities: Array.from({ length: 2001 }, () => alice) }),
    ).toThrow(/at most 2000/);
    expect(parsePeopleOp({ op: 'detach', identities: [alice], revision: 3 })).toEqual({
      op: 'detach',
      identities: [alice],
    });
  });
});

describe('limits and cost of changes', () => {
  it('refuses a merge whose people are in more teams together than a person may be', () => {
    const teams = Array.from({ length: 22 }, (_, i) => `T${String(i)}`);
    const d = doc(
      [
        { name: 'A', teams: teams.slice(0, 11), identities: [alice] },
        { name: 'B', teams: teams.slice(11), identities: [bob] },
      ],
      teams,
    );
    expect(() => apply(d, { op: 'merge', people: ['A', 'B'], identities: [] })).toThrow(/22 teams/);
  });

  it('names thousands of identities with one name quickly (numbered once each)', () => {
    // Long names and emails: "name <email>" cut at 200 characters collides too.
    const many = Array.from({ length: 2000 }, (_, i) => ({
      name: 'N'.repeat(150),
      email: `${'e'.repeat(60)}${String(i)}@example.com`,
    }));
    const t = performance.now();
    const out = apply(doc(), { op: 'assign', identities: many, people: [], team: 'T' });
    expect(performance.now() - t).toBeLessThan(2000);
    const names = out.people.map((p) => p.name.toLowerCase());
    expect(new Set(names).size).toBe(2000);
    expect(names).toContain(`${'n'.repeat(150)} (2)`);
  });

  it('merges an import with many teams per person quickly, and refuses too many teams first', () => {
    const teams = Array.from({ length: 500 }, (_, i) => `T${String(i)}`);
    const incoming = doc(
      Array.from({ length: 3000 }, (_, i) => ({
        name: `P${String(i)}`,
        teams: teams.slice(i % 480, (i % 480) + 20),
        identities: [{ name: `p${String(i)}`, email: `p${String(i)}@example.com` }],
      })),
      teams,
    );
    let t = performance.now();
    expect(importPeopleDoc(doc(), incoming, 'merge').report.peopleAdded).toBe(3000);
    expect(performance.now() - t).toBeLessThan(3000);
    const full = doc(
      [],
      teams.map((x) => `Other ${x}`),
    );
    t = performance.now();
    expect(() => importPeopleDoc(full, incoming, 'merge')).toThrow(/1000 teams; at most 500/);
    expect(performance.now() - t).toBeLessThan(200);
  });

  it('names a loose identity without a trailing space where its name is cut', () => {
    const name = `${'a'.repeat(149)} b`;
    const out = apply(doc([{ name: 'a'.repeat(149), teams: [], identities: [bob] }]), {
      op: 'assign',
      identities: [{ name, email: 'x@example.com' }],
      people: [],
      team: 'T',
    });
    expect(out.people.map((p) => p.name)).toEqual([
      'a'.repeat(149),
      `${'a'.repeat(149)} <x@example.com>`,
    ]);
  });

  it('merges a large import quickly', () => {
    const big = (prefix: string) =>
      doc(
        Array.from({ length: 4000 }, (_, i) => ({
          name: `${prefix} ${String(i)}`,
          teams: [],
          identities: [{ name: `p${String(i)}`, email: `p${String(i)}@example.com` }],
        })),
      );
    const t = performance.now();
    const { report } = importPeopleDoc(big('Person'), big('Person'), 'merge');
    const { report: other } = importPeopleDoc(big('Person'), big('Other'), 'merge');
    expect(performance.now() - t).toBeLessThan(3000);
    expect(report).toMatchObject({ peopleAdded: 0, peopleUpdated: 0, identitiesAdded: 0 });
    expect(other.conflicts.length + other.moreConflicts).toBe(4000);
  });
});

describe('import', () => {
  const mine = doc(
    [
      { name: 'Alice', teams: ['Core'], identities: [alice] },
      { name: 'Bob', teams: [], identities: [bob] },
    ],
    ['Core'],
  );

  it('round-trips through export', () => {
    const file = JSON.parse(JSON.stringify(exportPeopleDoc(mine, 'https://g.example'))) as unknown;
    const { doc: out, report } = importPeopleDoc(doc(), parsePeopleDoc(file), 'replace');
    expect(out).toEqual(mine);
    expect(report).toMatchObject({ teamsAdded: 1, peopleAdded: 2, identitiesAdded: 2 });
    expect(importPeopleDoc(mine, parsePeopleDoc(file), 'merge').doc).toEqual(mine);
  });

  it('merges by name and reports conflicts (identities stay with their person)', () => {
    const incoming = doc(
      [
        { name: 'alice', teams: ['Web', 'core'], identities: [alice2] },
        { name: 'Robert', teams: ['Web'], identities: [bob, carol] },
        { name: 'Bobby', teams: [], identities: [alice] },
      ],
      ['Web', 'CORE'],
    );
    const { doc: out, report } = importPeopleDoc(mine, parsePeopleDoc(incoming), 'merge');
    expect(out.teams.map((t) => t.name)).toEqual(['Core', 'Web']);
    expect(out.people).toEqual([
      { name: 'Alice', teams: ['Core', 'Web'], identities: [alice, alice2] },
      { name: 'Bob', teams: [], identities: [bob] },
      { name: 'Robert', teams: ['Web'], identities: [carol] },
    ]);
    expect(report).toMatchObject({
      mode: 'merge',
      teamsAdded: 1,
      peopleAdded: 1,
      peopleUpdated: 1,
      identitiesAdded: 2,
      peopleSkipped: 1,
      moreConflicts: 0,
    });
    expect(report.conflicts).toEqual([
      { identity: bob, keptIn: 'Bob', ignoredFrom: 'Robert' },
      { identity: alice, keptIn: 'Alice', ignoredFrom: 'Bobby' },
    ]);
  });

  it('refuses an import that would exceed the limits', () => {
    const many = (prefix: string) =>
      doc(
        Array.from({ length: 3000 }, (_, i) => ({
          name: `${prefix}${String(i)}`,
          teams: [],
          identities: [{ name: `${prefix}${String(i)}`, email: `${prefix}${String(i)}@x` }],
        })),
      );
    expect(() => importPeopleDoc(many('a'), many('b'), 'merge')).toThrow(/at most 5000 entries/);
  });
});

describe('suggestions', () => {
  it('normalizes names (accents, case, punctuation, word order) and email local parts', () => {
    expect(nameMatchKey('Élodie MARTIN')).toBe(nameMatchKey('martin, elodie'));
    expect(nameMatchKey('Jo')).toBeNull();
    expect(emailMatchKey('J.Doe+ci@corp.example')).toBe('jdoe');
    expect(emailMatchKey('jdoe@example.com')).toBe('jdoe');
    expect(emailMatchKey('12345+JDoe@users.noreply.github.com')).toBe('jdoe');
    expect(emailMatchKey('josé@x')).toBe('jose');
    expect(emailMatchKey('noreply@github.com')).toBeNull();
    expect(emailMatchKey('root@localhost')).toBeNull();
    expect(emailMatchKey('no-at-sign')).toBeNull();
  });

  it('suggests identities and people that look like one person, biggest first', () => {
    const seen = [
      { name: 'Élodie Martin', email: 'em@a.example', lines: 10 },
      { name: 'elodie martin', email: 'elodie@b.example', lines: 50 },
      { name: 'Bob', email: 'bob.smith@a.example', lines: 5 },
      { name: 'Robert Smith', email: 'BobSmith@b.example', lines: 7 },
      { name: 'CI', email: 'root@a.example', lines: 1 },
      { name: 'Deploy', email: 'root@b.example', lines: 1 },
    ];
    const s = peopleSuggestions(doc(), seen);
    expect(s.map((x) => [x.reason, x.name, x.identities.map((i) => i.email)])).toEqual([
      ['name', 'elodie martin', ['elodie@b.example', 'em@a.example']],
      ['email', 'Robert Smith', ['BobSmith@b.example', 'bob.smith@a.example']],
    ]);
    // Once merged, no suggestion; a person and a loose identity are suggested together.
    const merged = doc([
      {
        name: 'Élodie',
        teams: [],
        identities: [seen[0]!, seen[1]!].map(({ name, email }) => ({ name, email })),
      },
    ]);
    const after = peopleSuggestions(merged, [
      ...seen,
      { name: 'ELODIE MARTIN', email: 'x@c', lines: 1 },
    ]);
    expect(after[0]).toMatchObject({
      people: ['Élodie'],
      identities: [{ name: 'ELODIE MARTIN', email: 'x@c' }],
      name: 'Élodie',
    });
    expect(after).toHaveLength(2);
  });

  it('names a suggestion of loose identities freely when a person already has the name', () => {
    const d = doc([{ name: 'Alex Martin', teams: [], identities: [carol] }]);
    const s = peopleSuggestions(d, [
      { name: 'Alex Martin', email: 'alex@a.example', lines: 3 },
      { name: 'alex martin', email: 'am@b.example', lines: 2 },
    ]);
    expect(s.map((x) => x.name)).toEqual(['Alex Martin <alex@a.example>']);
    const [first] = s;
    if (!first) throw new Error('no suggestion');
    expect(
      apply(d, {
        op: 'merge',
        people: first.people,
        identities: first.identities,
        name: first.name,
      }).people,
    ).toHaveLength(2);
  });
});

describe('read-time resolution', () => {
  it('maps identities to people and main teams; others are unassigned and shown as is', () => {
    const resolve = peopleResolver(
      doc(
        [
          { name: 'Alice', teams: ['Web', 'Core'], identities: [alice, alice2] },
          { name: 'Bob', teams: [], identities: [bob] },
        ],
        ['Core', 'Web'],
      ),
    );
    expect(resolve({ ...alice2, email: 'ALICE.MARTIN@corp.example' })).toEqual({
      personKey: 'p\nalice',
      personName: 'Alice',
      personDetail: '2 identities',
      teamKey: 't\nweb',
      teamName: 'Web',
    });
    expect(resolve(bob)).toMatchObject({ personDetail: bob.email, teamName: 'Unassigned' });
    expect(resolve(carol)).toEqual({
      personKey: `i\nCarol\ncarol@example.com`,
      personName: 'Carol',
      personDetail: carol.email,
      teamKey: 'u',
      teamName: 'Unassigned',
    });
  });
});
