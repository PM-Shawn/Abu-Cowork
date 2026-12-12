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

export class StorageFailure extends AggregateError {
  override readonly name = 'StorageFailure';

  constructor(message: string, cause: unknown, errors: unknown[] = [cause]) {
    super(errors, message, { cause });
  }
}

export function isStorageError(error: unknown): boolean {
  if (error instanceof StorageFailure) return true;
  if (error instanceof AggregateError) return error.errors.some(isStorageError);
  if (!(error instanceof Error)) return false;
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  if (typeof code !== 'string') return false;
  if (code.startsWith('ERR_SQLITE_') || code.startsWith('SQLITE_') || code.startsWith('ERR_FS_')) return true;
  // Descriptor operations can fail without a path. Socket reads and writes also have a syscall.
  if (['ENOSPC', 'EIO', 'EISDIR', 'EFBIG', 'EROFS', 'EDQUOT'].includes(code)) return true;
  return syscall !== undefined && (path !== undefined || ['open', 'fsync', 'fdatasync', 'fstat', 'ftruncate'].includes(syscall));
}

/** Detached daemon work has no RPC caller. Surface its failure on the main event loop. */
export function fatal(error: unknown): void {
  process.nextTick(() => { throw error; });
}

function synchronous<T>(work: () => T): T {
  const value = work();
  if (value instanceof Promise) {
    value.then(undefined, fatal);
    throw new TypeError('SQLite transaction work must be synchronous');
  }
  return value;
}

type CommitWork = (previousFailure: boolean) => void;

function runCommitted(...groups: CommitWork[][]): void {
  const errors: unknown[] = [];
  for (const group of groups) {
    for (const work of group) {
      try {
        synchronous(() => work(errors.length > 0));
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (!errors.length) return;
  const storage = errors.find(isStorageError);
  if (errors.length === 1 && errors[0] instanceof AggregateError && (!storage || storage instanceof StorageFailure)) {
    throw errors[0];
  }
  const cause = storage ?? errors[0];
  const detail = cause instanceof Error ? cause.message : String(cause);
  if (storage) throw new StorageFailure(`Failed to persist files or events after SQLite commit: ${detail}`, cause, errors);
  throw new AggregateError(errors, `Callback failed after SQLite commit: ${detail}`, { cause });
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
   * Every callback runs, storage first. Dependent work can leave its record for recovery
   * when a prerequisite failed. All failures reach the caller together.
   */
  afterCommit(work: CommitWork, phase?: 'storage' | 'event'): void;
  /**
   * Runs `work` when the savepoint or transaction around this call rolls back, inside the
   * transaction around that one, or right after a rolled back transaction. Once the
   * transaction commits, `work` never runs.
   */
  afterRollback(work: () => void): void;
  close(): void;
}

/** A committed action stays in settings until its file or event has been persisted. */
export function recordWork(store: Store, key: string, value: unknown): void {
  store.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
    .run(key, JSON.stringify(value), store.now());
}

export function pendingWork(store: Store, prefix: string): string[] {
  return store.db.prepare('SELECT key FROM settings WHERE substr(key,1,?)=? ORDER BY rowid')
    .all(prefix.length, prefix).map(row => String(row.key).slice(prefix.length));
}

export function finishWork(store: Store, key: string): void {
  store.db.prepare('DELETE FROM settings WHERE key=?').run(key);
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
  let storage: CommitWork[] = [];
  let committed: CommitWork[] = [];
  let rolledBack: Array<() => void> = [];
  // A publication or listener can commit another transaction. Its events join the
  // same list in insert order, drained only by the outermost commit.
  const deliveries: CommitWork[] = [];
  let dispatching = false;
  const dispatch = (writes: CommitWork[], publish: CommitWork[]) => {
    if (dispatching) return runCommitted(writes, publish);
    dispatching = true;
    try {
      runCommitted(writes, publish, deliveries);
    } finally {
      deliveries.length = 0;
      dispatching = false;
    }
  };
  const transaction = <T>(fn: () => T, onRollback?: (error: unknown) => T): T => {
    if (depth > 0 && !onRollback) return synchronous(fn);
    const savepoint = depth > 0 ? `nested_${depth}` : null;
    const registered = committed.length;
    const staged = storage.length;
    const recorded = deliveries.length;
    const undoable = rolledBack.length;
    db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    depth++;
    let result: T;
    try {
      result = synchronous(fn);
      db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
    } catch (error) {
      depth--;
      if (savepoint && db.isTransaction) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else if (db.isTransaction) db.exec('ROLLBACK');
      committed.length = savepoint ? registered : 0;
      storage.length = staged;
      deliveries.length = recorded;
      for (const work of rolledBack.splice(undoable)) work();
      if (error instanceof StorageFailure) throw error;
      if (onRollback) return synchronous(() => onRollback(error));
      throw error;
    }
    depth--;
    if (!savepoint) {
      const writes = storage;
      const publish = committed;
      rolledBack = [];
      committed = [];
      storage = [];
      dispatch(writes, publish);
    }
    return result;
  };

  return {
    db,
    dataDir,
    now,
    secrets: createSecretBox(db, dataDir, now),
    transaction,
    afterCommit: (work, phase) => {
      if (phase === 'event') {
        deliveries.push(work);
        if (!depth && !dispatching) dispatch([], []);
      } else if (depth > 0) (phase === 'storage' ? storage : committed).push(work);
      else dispatch([], [work]);
    },
    afterRollback: (work) => {
      if (depth > 0) rolledBack.push(work);
    },
    close: () => db.close(),
  };
}
