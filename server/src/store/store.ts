import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import initSql from '../../migrations/0001_init.sql?raw';
import automationsSql from '../../migrations/0002_automations.sql?raw';
import externalOpsRemindedAtSql from '../../migrations/0003_external_ops_reminded_at.sql?raw';
import cloudTransfersSql from '../../migrations/0004_cloud_transfers.sql?raw';
import handoffStorageSql from '../../migrations/0005_handoff_storage.sql?raw';
import goalArmingSql from '../../migrations/0006_goal_arming.sql?raw';
import { createSecretBox, type SecretBox } from './secrets';

export const SCHEMA_VERSION = 6;
const MIGRATIONS: readonly string[] = [initSql, automationsSql, externalOpsRemindedAtSql, cloudTransfersSql, handoffStorageSql, goalArmingSql];

export type Clock = () => number;

export class StorageFailure extends Error {
  override readonly name = 'StorageFailure';

  constructor(message: string, cause: unknown) {
    super(message, { cause });
  }
}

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
   * Storage work precedes all other callbacks. Its failure after commit ends the daemon.
   */
  afterCommit(work: () => void, phase?: 'storage'): void;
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
  let storage: Array<() => void> = [];
  let committed: Array<() => void> = [];
  let rolledBack: Array<() => void> = [];
  const transaction = <T>(fn: () => T, onRollback?: (error: unknown) => T): T => {
    if (depth > 0 && !onRollback) return fn();
    const savepoint = depth > 0 ? `nested_${depth}` : null;
    const registered = committed.length;
    const staged = storage.length;
    const undoable = rolledBack.length;
    db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    depth++;
    let result: T;
    let persisted = false;
    let publish: Array<() => void> = [];
    try {
      result = fn();
      db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      depth--;
      if (!savepoint) {
        persisted = true;
        rolledBack = [];
        publish = committed;
        committed = [];
        // A publication can start any queued run. All its files must already exist.
        const writes = storage;
        storage = [];
        for (const write of writes) write();
      }
    } catch (error) {
      if (persisted) throw new StorageFailure('Failed to persist files after SQLite commit', error);
      depth--;
      if (savepoint && db.isTransaction) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else if (db.isTransaction) db.exec('ROLLBACK');
      committed.length = savepoint ? registered : 0;
      storage.length = staged;
      for (const work of rolledBack.splice(undoable)) work();
      if (onRollback) return onRollback(error);
      throw error;
    }
    for (const item of publish) item();
    return result;
  };

  return {
    db,
    dataDir,
    now,
    secrets: createSecretBox(db, dataDir, now),
    transaction,
    afterCommit: (work, phase) => {
      if (depth > 0) (phase === 'storage' ? storage : committed).push(work);
      else work();
    },
    afterRollback: (work) => {
      if (depth > 0) rolledBack.push(work);
    },
    close: () => db.close(),
  };
}
