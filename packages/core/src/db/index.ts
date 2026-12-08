import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';

export * from './schema.js';
export { schema };

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

/** Name of the SQLite file inside WDW_DATA_DIR. */
export const DB_FILE = 'whodidwhat.sqlite';

/** How long a statement waits for a lock held by the other process before failing. */
export const BUSY_TIMEOUT_MS = 5000;

export interface OpenOptions {
  /** Web app: read-only connection (the worker is the only writer of the analysis tables). */
  readonly?: boolean;
  /** Fail instead of creating the file (the web app's connection for people & teams). */
  mustExist?: boolean;
}

/**
 * Opens the shared database: WAL (set by the writer), busy_timeout on both sides, foreign keys.
 * A read-only connection requires the file to exist (the worker creates it and migrates first).
 */
export function openDatabase(file: string, opts: OpenOptions = {}): Db {
  const client = new Database(file, {
    readonly: opts.readonly === true,
    fileMustExist: opts.readonly === true || opts.mustExist === true,
  });
  client.pragma(`busy_timeout = ${String(BUSY_TIMEOUT_MS)}`);
  if (!opts.readonly) {
    client.pragma('journal_mode = WAL');
    client.pragma('synchronous = NORMAL');
  }
  client.pragma('foreign_keys = ON');
  return drizzle({ client, schema });
}

export { ALGO_VERSION } from '../version.js';

/** rulesHash of the server's rules: part of every analysis key. */
export { rulesHash, DEFAULT_RULES } from '../rules.js';
