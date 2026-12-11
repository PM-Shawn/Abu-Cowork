import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import initSql from '../../migrations/0001_init.sql?raw';
import automationsSql from '../../migrations/0002_automations.sql?raw';
import externalOpsRemindedAtSql from '../../migrations/0003_external_ops_reminded_at.sql?raw';
import conversationFilesDeletedSql from '../../migrations/0004_conversation_files_deleted.sql?raw';
import { createSecretBox, type SecretBox } from './secrets';

export const SCHEMA_VERSION = 4;
const MIGRATIONS: readonly string[] = [initSql, automationsSql, externalOpsRemindedAtSql, conversationFilesDeletedSql];

export type Clock = () => number;

export interface Store {
  readonly db: DatabaseSync;
  /** Directory holding `abu.db`; the rest of the server data lives beside it (tech plan §3.4). */
  readonly dataDir: string;
  readonly now: Clock;
  readonly secrets: SecretBox;
  transaction<T>(fn: () => T, onRollback?: (error: unknown) => T): T;
  close(): void;
}

function migrate(db: DatabaseSync): void {
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (current > SCHEMA_VERSION) {
    throw new Error(`Database has schema version ${current}; this server supports up to ${SCHEMA_VERSION}`);
  }
  for (let version = current + 1; version <= SCHEMA_VERSION; version++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[version - 1]);
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function openStore(path: string, now: Clock = Date.now): Store {
  const dataDir = dirname(path);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);

  let depth = 0;
  const transaction = <T>(fn: () => T, onRollback?: (error: unknown) => T): T => {
    if (depth > 0 && !onRollback) return fn();
    const savepoint = depth > 0 ? `nested_${depth}` : null;
    db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    depth++;
    try {
      const result = fn();
      db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      if (savepoint) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else db.exec('ROLLBACK');
      if (onRollback) return onRollback(error);
      throw error;
    } finally {
      depth--;
    }
  };

  return {
    db,
    dataDir,
    now,
    secrets: createSecretBox(db, dataDir, now),
    transaction,
    close: () => db.close(),
  };
}
