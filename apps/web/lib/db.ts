import { join } from 'node:path';
import { DB_FILE, openDatabase, type Db } from '@whodidwhat/core/db';

/**
 * Read-only connection to the database the worker owns (same volume, WAL, busy_timeout). Opened
 * lazily: the worker creates and migrates it before the web app starts.
 */
let db: Db | undefined;
let openedFor: string | undefined;

export function getDb(dataDir: string): Db {
  const file = join(dataDir, DB_FILE);
  if (!db || openedFor !== file) {
    db?.$client.close();
    db = openDatabase(file, { readonly: true });
    openedFor = file;
  }
  return db;
}

/** Tests only. */
export function closeDb(): void {
  db?.$client.close();
  db = undefined;
  openedFor = undefined;
}
