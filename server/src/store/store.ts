import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import initSql from '../../migrations/0001_init.sql?raw';
import automationsSql from '../../migrations/0002_automations.sql?raw';
import externalOpsRemindedAtSql from '../../migrations/0003_external_ops_reminded_at.sql?raw';
import cloudTransfersSql from '../../migrations/0004_cloud_transfers.sql?raw';
import handoffStorageSql from '../../migrations/0005_handoff_storage.sql?raw';
import locationEpochSql from '../../migrations/0006_location_epoch.sql?raw';
import conversationFilesDeletedSql from '../../migrations/0007_conversation_files_deleted.sql?raw';
import attachmentMessagesSql from '../../migrations/0008_attachment_messages.sql?raw';
import { createSecretBox, type SecretBox } from './secrets';

export const SCHEMA_VERSION = 8;
const MIGRATIONS: readonly string[] = [
  initSql, automationsSql, externalOpsRemindedAtSql, cloudTransfersSql, handoffStorageSql,
  locationEpochSql, conversationFilesDeletedSql, attachmentMessagesSql,
];
/** The version whose migration adds `conversations.location_epoch`. */
const LOCATION_EPOCH_VERSION = MIGRATIONS.indexOf(locationEpochSql) + 1;

export type Clock = () => number;

export interface Store {
  readonly db: DatabaseSync;
  /** Directory holding `abu.db`; the rest of the server data lives beside it (tech plan §3.4). */
  readonly dataDir: string;
  readonly now: Clock;
  readonly secrets: SecretBox;
  transaction<T>(fn: () => T, onRollback?: (error: unknown) => T): T;
  /**
   * Runs `work` once the current transaction commits, or now outside a transaction. Work
   * registered inside a savepoint that rolls back, or a transaction that rolls back, never runs.
   */
  afterCommit(work: () => void): void;
  /**
   * Runs `work` when the savepoint or transaction around this call rolls back, inside the
   * transaction around that one, or right after a rolled back transaction. Once the
   * transaction commits, `work` never runs.
   */
  afterRollback(work: () => void): void;
  close(): void;
}

/** The triggers and views of a database, as `sqlite_schema` stores them. */
export function schemaObjects(db: DatabaseSync): string[] {
  return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE type IN ('trigger','view') ORDER BY type, name")
    .all().map((row) => JSON.stringify(row));
}

/** The triggers and views the migrations up to `version` create. */
export function migratedSchemaObjects(version: number): string[] {
  const db = new DatabaseSync(':memory:');
  try {
    for (const sql of MIGRATIONS.slice(0, version)) db.exec(sql);
    return schemaObjects(db);
  } finally { db.close(); }
}

function migrate(db: DatabaseSync): void {
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (current > SCHEMA_VERSION) {
    throw new Error(`Database has schema version ${current}; this server supports up to ${SCHEMA_VERSION}`);
  }
  for (let version = current + 1; version <= SCHEMA_VERSION; version++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // A database a test build migrated earlier holds `location_epoch` already, with the places it
      // recorded under each number: the `location_epoch` migration leaves it as it is.
      const migrated = version === LOCATION_EPOCH_VERSION &&
        db.prepare("SELECT 1 FROM pragma_table_info('conversations') WHERE name='location_epoch'").get();
      if (!migrated) db.exec(MIGRATIONS[version - 1]);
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
  let committed: Array<() => void> = [];
  let rolledBack: Array<() => void> = [];
  const transaction = <T>(fn: () => T, onRollback?: (error: unknown) => T): T => {
    if (depth > 0 && !onRollback) return fn();
    const savepoint = depth > 0 ? `nested_${depth}` : null;
    const registered = committed.length;
    const undoable = rolledBack.length;
    db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    depth++;
    let result: T;
    try {
      result = fn();
      db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
    } catch (error) {
      depth--;
      if (savepoint && db.isTransaction) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else if (db.isTransaction) db.exec('ROLLBACK');
      committed.length = savepoint ? registered : 0;
      for (const work of rolledBack.splice(undoable)) work();
      if (onRollback) return onRollback(error);
      throw error;
    }
    depth--;
    if (!savepoint) {
      rolledBack = [];
      const work = committed;
      committed = [];
      for (const item of work) item();
    }
    return result;
  };

  return {
    db,
    dataDir,
    now,
    secrets: createSecretBox(db, dataDir, now),
    transaction,
    afterCommit: (work) => {
      if (depth > 0) committed.push(work);
      else work();
    },
    afterRollback: (work) => {
      if (depth > 0) rolledBack.push(work);
    },
    close: () => db.close(),
  };
}
