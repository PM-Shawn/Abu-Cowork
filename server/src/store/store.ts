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
import goalArmingSql from '../../migrations/0009_goal_arming.sql?raw';
import dockerOwnershipSql from '../../migrations/0010_docker_ownership.sql?raw';
import taskEnvironmentsSql from '../../migrations/0011_task_environments.sql?raw';
import environmentOperationsSql from '../../migrations/0012_environment_operations.sql?raw';
import environmentChangesSql from '../../migrations/0013_environment_changes.sql?raw';
import revisionsSql from '../../migrations/0014_revisions.sql?raw';
import backupLifecycleSql from '../../migrations/0015_backup_lifecycle.sql?raw';
import taskCreateRequestsSql from '../../migrations/0016_task_create_requests.sql?raw';
import runModelSql from '../../migrations/0017_run_model.sql?raw';
import contextUsageSql from '../../migrations/0018_context_usage.sql?raw';
import runCompactionSql from '../../migrations/0019_run_compaction.sql?raw';
import imageEditsSql from '../../migrations/0020_image_edits.sql?raw';
import libraryCommitsSql from '../../migrations/0021_library_commits.sql?raw';
import todoProposalsSql from '../../migrations/0022_todo_proposals.sql?raw';
import teamsSql from '../../migrations/0023_teams.sql?raw';
import commandsSql from '../../migrations/0024_commands.sql?raw';
import inputsSql from '../../migrations/0025_inputs.sql?raw';
import rerunSql from '../../migrations/0026_rerun.sql?raw';
import rerunRestoresSql from '../../migrations/0027_rerun_restores.sql?raw';
import stoppedExpertsSql from '../../migrations/0028_stopped_experts.sql?raw';
import { createSecretBox, type SecretBox } from './secrets';

export const SCHEMA_VERSION = 28;
const MIGRATIONS: readonly string[] = [
  initSql, automationsSql, externalOpsRemindedAtSql, cloudTransfersSql, handoffStorageSql,
  locationEpochSql, conversationFilesDeletedSql, attachmentMessagesSql, goalArmingSql, dockerOwnershipSql,
  taskEnvironmentsSql, environmentOperationsSql, environmentChangesSql, revisionsSql, backupLifecycleSql,
  taskCreateRequestsSql, runModelSql, contextUsageSql, runCompactionSql, imageEditsSql,
  libraryCommitsSql, todoProposalsSql, teamsSql, commandsSql, inputsSql, rerunSql,
  rerunRestoresSql, stoppedExpertsSql,
];
/** The version whose migration adds `conversations.location_epoch`. */
const LOCATION_EPOCH_VERSION = MIGRATIONS.indexOf(locationEpochSql) + 1;

export type Clock = () => number;

export class StorageFailure extends AggregateError {
  override readonly name = 'StorageFailure';

  constructor(message: string, cause: unknown, errors: unknown[] = [cause]) {
    super(errors, message, { cause });
  }
}

export class SQLiteFailure extends StorageFailure {}
class CommittedStorageFailure extends StorageFailure {}

export function storageFailure(operation: string, cause: unknown, Failure = StorageFailure): StorageFailure {
  if (cause instanceof StorageFailure) return cause;
  return new Failure(`${operation}: ${cause instanceof Error ? cause.message : String(cause)}`, cause);
}

/** Only the I/O itself belongs here. Validation, serialization and observers run outside. */
export function storageOperation<T>(operation: string, work: () => T, Failure = StorageFailure): T {
  try {
    return work();
  } catch (cause) {
    throw storageFailure(operation, cause, Failure);
  }
}

function sqlite<T>(operation: string, work: () => T): T {
  return storageOperation(`SQLite ${operation}`, work, SQLiteFailure);
}

function sqliteMethod<T extends (...args: never[]) => unknown>(method: T, receiver: object): T {
  return new Proxy(method, {
    apply: (target, _, args) => sqlite(method.name, () => Reflect.apply(target, receiver, args)),
  });
}

class StoreDatabase extends DatabaseSync {
  override exec(sql: string): void {
    sqlite('exec', () => super.exec(sql));
  }

  override prepare(...args: Parameters<DatabaseSync['prepare']>) {
    const statement = sqlite('prepare', () => super.prepare(...args));
    statement.run = sqliteMethod(statement.run, statement);
    statement.get = sqliteMethod(statement.get, statement);
    statement.all = sqliteMethod(statement.all, statement);
    const iterate = statement.iterate;
    statement.iterate = new Proxy(iterate, {
      apply(target, _, params) {
        const rows = sqlite('iterate', () => Reflect.apply(target, statement, params));
        rows.next = sqliteMethod(rows.next, rows);
        return rows;
      },
    });
    return statement;
  }
}

function findStorageFailure(errors: unknown[]): StorageFailure | undefined {
  for (const error of errors) {
    if (error instanceof StorageFailure) return error;
    if (error instanceof AggregateError) {
      const failure = findStorageFailure(error.errors);
      if (failure) return failure;
    }
  }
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

function runCommitted(writes: CommitWork[], publish: CommitWork[], deliveries: CommitWork[] = [], detached = false): void {
  const errors: unknown[] = [];
  for (const group of [writes, publish, deliveries]) {
    for (const work of group) {
      try {
        synchronous(() => work(errors.length > 0));
      } catch (error) {
        if (detached && group === deliveries && !findStorageFailure([error])) {
          console.error('[store] Detached observer failed:', error);
        } else errors.push(error);
      }
    }
  }
  reportFailures(errors);
}

function reportFailures(errors: unknown[]): void {
  if (!errors.length) return;
  const storage = findStorageFailure(errors);
  if (errors.length === 1 && errors[0] instanceof AggregateError && (!storage || errors[0] instanceof CommittedStorageFailure)) {
    throw errors[0];
  }
  const cause = storage ?? errors[0];
  const detail = cause instanceof Error ? cause.message : String(cause);
  if (storage) throw new CommittedStorageFailure(`Failed to persist files or events after SQLite commit: ${detail}`, storage.cause, errors);
  throw new AggregateError(errors, `Callback failed after SQLite commit: ${detail}`, { cause });
}

async function finishRequest(pending: Promise<void>[], errors: unknown[] = []): Promise<void> {
  for (const result of await Promise.allSettled(pending)) {
    if (result.status === 'rejected') errors.push(result.reason);
  }
  reportFailures(errors);
}

export interface Store {
  readonly db: DatabaseSync;
  /** Directory holding `abu.db`; the rest of the server data lives beside it (tech plan §3.4). */
  readonly dataDir: string;
  readonly now: Clock;
  readonly secrets: SecretBox;
  /** Keep the mutation synchronous and await its committed cleanup before replying. */
  request<T>(work: () => T): T | Promise<T>;
  deferReply(): PromiseWithResolvers<void> | undefined;
  /** Synchronous work with no caller to receive observer failures, e.g. a timer. */
  detached<T>(work: () => T): T;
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
  storageOperation('Create database directory', () => mkdirSync(dataDir, { recursive: true, mode: 0o700 }));
  const db = storageOperation('Open SQLite database', () => new StoreDatabase(path));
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
  let detached = false;
  let requestWork: Promise<void>[] | undefined;
  const dispatch = (writes: CommitWork[], publish: CommitWork[]) => {
    if (dispatching) return runCommitted(writes, publish);
    dispatching = true;
    try {
      runCommitted(writes, publish, deliveries, detached);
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
      // A failed request that rolled back still uses its RPC-specific refusal handler.
      const failure = requestWork && !dispatching && error instanceof SQLiteFailure ? error.cause : error;
      if (failure instanceof StorageFailure) throw failure;
      if (onRollback) return synchronous(() => onRollback(failure));
      throw failure;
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
    detached: work => {
      const previous = detached;
      detached = true;
      try { return synchronous(work); } finally { detached = previous; }
    },
    request: <T>(work: () => T) => {
      const previous = requestWork;
      const pending: Promise<void>[] = [];
      requestWork = pending;
      let result: T;
      try {
        result = synchronous(work);
      } catch (error) {
        if (!pending.length) throw error;
        return finishRequest(pending, [error]).then(() => { throw error; });
      } finally {
        requestWork = previous;
      }
      return pending.length ? finishRequest(pending).then(() => result) : result;
    },
    deferReply: () => {
      if (!requestWork) return;
      const reply = Promise.withResolvers<void>();
      requestWork.push(reply.promise);
      return reply;
    },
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
    close: () => storageOperation('Close SQLite database', () => db.close()),
  };
}
