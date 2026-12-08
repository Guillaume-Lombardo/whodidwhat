import { join } from 'node:path';
import { DB_FILE, openDatabase, type Db } from '@whodidwhat/core/db';

/**
 * Connections to the database the worker owns (same volume, WAL, busy_timeout), opened lazily:
 * the worker creates and migrates it before the web app starts. Analyses are read through a
 * read-only connection; the only table the web app writes, `people_configs` (each viewer's people
 * & teams), goes through a second, writable one that never creates the file.
 */
let db: Db | undefined;
let writeDb: Db | undefined;
let openedFor: string | undefined;

function reopenIfMoved(file: string): void {
  if (openedFor === file) return;
  closeDb();
  openedFor = file;
}

export function getDb(dataDir: string): Db {
  const file = join(dataDir, DB_FILE);
  reopenIfMoved(file);
  db ??= openDatabase(file, { readonly: true });
  return db;
}

/** Writable connection, for `people_configs` only. */
export function getWriteDb(dataDir: string): Db {
  const file = join(dataDir, DB_FILE);
  reopenIfMoved(file);
  writeDb ??= openDatabase(file, { mustExist: true });
  return writeDb;
}

/** Tests only. */
export function closeDb(): void {
  db?.$client.close();
  writeDb?.$client.close();
  db = undefined;
  writeDb = undefined;
  openedFor = undefined;
}
