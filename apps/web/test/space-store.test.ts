import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, peopleConfigs } from '@whodidwhat/core/db';
import { migrateDatabase, MIGRATIONS_DIR } from '@whodidwhat/core/db/migrate';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it } from 'vitest';
import { changeSpace, readSpace } from '../lib/space-store';

const settings = {
  by: 'person',
  top: 3,
  axis: 'time',
  bucket: 'auto',
  teamLevel: '',
  teamFilter: '',
  filters: { lang: [], group: [], project: [] },
};

it('upgrades a populated 0004 database and enforces the favourite cap atomically', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'space-'));
  const file = join(folder, 'upgrade.sqlite');
  let db = openDatabase(file);
  const owner = { instance: 'https://example.org', userId: 1 };
  try {
    await mkdir(join(folder, 'meta'));
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string }[] };
    journal.entries = journal.entries.slice(0, 5);
    for (const { tag } of journal.entries)
      await copyFile(join(MIGRATIONS_DIR, tag + '.sql'), join(folder, tag + '.sql'));
    await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify(journal));
    migrate(db, { migrationsFolder: folder });
    db.insert(peopleConfigs)
      .values({ ...owner, revision: 7, data: '{}', updatedAt: 123 })
      .run();
    migrateDatabase(db);
    expect(db.select().from(peopleConfigs).get()).toMatchObject({
      ...owner,
      revision: 7,
      data: '{}',
    });
    let space = readSpace(db, owner);
    const pin = (id: number) =>
      changeSpace(
        db,
        owner,
        { revision: space.revision, op: 'pin', entry: { id, branch: 'main' } },
        false,
      );
    for (let i = 1; i <= 200; i++) space = pin(i);
    expect(() => pin(201)).toThrow(/limit/);
    space = changeSpace(
      db,
      owner,
      {
        revision: space.revision,
        op: 'save',
        name: 'Release',
        settings,
        entries: [{ id: 1, branch: 'main' }],
      },
      false,
    );
    db.$client.close();
    db = openDatabase(file);
    migrateDatabase(db);
    expect(readSpace(db, owner)).toEqual(space);
  } finally {
    db.$client.close();
    await rm(folder, { recursive: true, force: true });
  }
});

it('bounds named selections and the serialized document, leaving the last good revision intact', () => {
  const db = openDatabase(':memory:');
  const owner = { instance: 'https://example.org', userId: 1 };
  try {
    migrateDatabase(db);
    let space = readSpace(db, owner);
    const save = (n: number) =>
      changeSpace(
        db,
        owner,
        {
          revision: space.revision,
          op: 'save',
          name: String(space.items.length),
          settings,
          entries: Array.from({ length: n }, (_, i) => ({ id: i + 1, branch: 'x'.repeat(30) })),
        },
        false,
      );
    for (let i = 0; i < 50; i++) space = save(1);
    expect(() => save(1)).toThrow(/limit/);
    space = changeSpace(db, owner, { revision: space.revision }, true);
    space = save(200);
    expect(() => {
      while (space.items.length < 50) space = save(200);
    }).toThrow(/limit/);
    expect(readSpace(db, owner)).toEqual(space);
  } finally {
    db.$client.close();
  }
});
