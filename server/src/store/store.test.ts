import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import initSql from '../../migrations/0001_init.sql?raw';
import automationsSql from '../../migrations/0002_automations.sql?raw';
import remindedAtSql from '../../migrations/0003_external_ops_reminded_at.sql?raw';
import cloudTransfersSql from '../../migrations/0004_cloud_transfers.sql?raw';
import handoffStorageSql from '../../migrations/0005_handoff_storage.sql?raw';
import locationEpochSql from '../../migrations/0006_location_epoch.sql?raw';
import filesDeletedSql from '../../migrations/0007_conversation_files_deleted.sql?raw';
import attachmentMessagesSql from '../../migrations/0008_attachment_messages.sql?raw';
import goalArmingSql from '../../migrations/0009_goal_arming.sql?raw';
import dockerOwnershipSql from '../../migrations/0010_docker_ownership.sql?raw';
import taskEnvironmentsSql from '../../migrations/0011_task_environments.sql?raw';
import environmentOperationsSql from '../../migrations/0012_environment_operations.sql?raw';
import environmentChangesSql from '../../migrations/0013_environment_changes.sql?raw';
import revisionsSql from '../../migrations/0014_revisions.sql?raw';
import { openStore, SCHEMA_VERSION, StorageFailure } from './store';
import { getSetting, keepThroughRestore, setSetting } from './settings';
import { enqueueRun } from './queue';
import { createPairingCode, finishPairingCode, PAIRING_CODE_TTL_MS } from './pairingCodes';
import { getDevice, registerDevice, touchDevice } from './devices';
import { manualClock, testDir, testStore, type TestDir } from '../testing/fixtures';

const TABLES = [
  'server_identity', 'devices', 'pairing_codes', 'settings', 'secrets', 'conversations',
  'conversation_mirrors', 'runs', 'run_queue', 'approvals', 'questions', 'external_ops',
  'background_jobs', 'goal_state', 'uploads', 'upload_chunks', 'file_manifests', 'cloud_folders', 'cloud_folder_puts', 'schedules',
  'schedule_runs', 'triggers', 'trigger_runs', 'notifications', 'push_registrations',
  'library_entries', 'browser_logins', 'connectors', 'device_connectors', 'shares', 'storage_usage', 'updates',
  'backups', 'events', 'gate_operations', 'request_results', 'handoff_packages', 'mirror_chunks', 'handoff_receipts',
  'handoff_file_ops', 'attachment_messages', 'aborted_uploads', 'task_environments', 'task_create_requests',
  'abandoned_task_creates', 'abandoned_uploads', 'image_edits', 'library_commits', 'todo_proposals', 'teams',
  'commands', 'conversation_heads', 'inputs', 'revocations', 'released_uploads', 'forgotten_turns', 'rerun_restores',
];

const migrationsThrough = (version: number) => [
  initSql, automationsSql, remindedAtSql, cloudTransfersSql, handoffStorageSql, locationEpochSql, filesDeletedSql,
  attachmentMessagesSql, goalArmingSql, dockerOwnershipSql, taskEnvironmentsSql, environmentOperationsSql,
  environmentChangesSql, revisionsSql,
].slice(0, version);

describe('store', () => {
  let dirs: TestDir[] = [];
  afterEach(() => { for (const dir of dirs) dir.remove(); dirs = []; });

  it('runs every committed callback in phase order and reports ordinary failures together', () => {
    const { store, dispose } = testStore();
    const calls: string[] = [];
    const first = new Error('write');
    const second = new Error('event');
    try {
      expect(() => store.transaction(() => {
        store.afterCommit(() => { calls.push('event'); throw second; });
        store.afterCommit(() => { calls.push('write'); throw first; }, 'storage');
        store.afterCommit(() => { calls.push('file'); }, 'storage');
        store.afterCommit(() => { calls.push('cleanup'); });
      })).toThrow(expect.objectContaining({ name: 'AggregateError', errors: [first, second] }));
      expect(calls).toEqual(['write', 'file', 'event', 'cleanup']);
      expect(store.db.isTransaction).toBe(false);
    } finally { dispose(); }
  });

  it('keeps a disconnected listener outside storage failure handling', () => {
    const { store, dispose } = testStore();
    const disconnect = Object.assign(new Error('connection reset'), { code: 'ECONNRESET', syscall: 'read' });
    try {
      expect(() => store.afterCommit(() => { throw disconnect; })).toThrow(expect.objectContaining({
        name: 'AggregateError', errors: [disconnect],
      }));
    } finally { dispose(); }
  });

  it('keeps a missing executable in an observer out of storage failures', () => {
    const { store, dispose } = testStore();
    try {
      const failure = spawnSync(join(store.dataDir, 'missing-program')).error;
      expect(failure).toMatchObject({ code: 'ENOENT' });
      expect(() => store.afterCommit(() => { throw failure; }, 'event')).toThrow(expect.objectContaining({
        name: 'AggregateError', errors: [failure],
      }));
    } finally { dispose(); }
  });

  it('preserves a listener aggregate and identifies storage errors inside mixed failures', () => {
    const { store, dispose } = testStore();
    const observer = new AggregateError([new TypeError('observer')], 'listener failed');
    const disk = new StorageFailure('write failed', new Error('disk full'));
    const mixed = new AggregateError([observer, disk], 'cleanup failed');
    try {
      expect(() => store.afterCommit(() => { throw observer; })).toThrow(expect.objectContaining({
        name: 'AggregateError', errors: observer.errors,
      }));
      expect(() => store.transaction(() => {
        store.afterCommit(() => { throw observer; });
        store.afterCommit(() => { throw mixed; });
      })).toThrow(expect.objectContaining({ name: 'StorageFailure', errors: [observer, mixed] }));
      expect(() => store.afterCommit(() => store.db.exec('SELECT * FROM missing_table'))).toThrow(StorageFailure);
    } finally { dispose(); }
  });

  it('rejects a promise returned by a nested SQLite transaction before commit', () => {
    const { store, dispose } = testStore();
    try {
      expect(() => store.transaction(() => {
        setSetting(store, 'concurrency', '3');
        store.transaction(() => Promise.resolve());
      })).toThrow(/synchronous/);
      expect(getSetting(store, 'concurrency')).toBeUndefined();
    } finally { dispose(); }
  });

  describe('migration', () => {
    it('coalesces activity across sessions and always records disconnect time', () => {
      const { store, clock, dispose } = testStore();
      try {
        const { deviceId } = registerDevice(store, { publicKey: 'device', type: 'desktop', name: 'Office', appVersion: '1', protocolVersion: 1 });
        touchDevice(store, deviceId);
        const first = clock();
        clock.advance(59_999);
        touchDevice(store, deviceId);
        expect(getDevice(store, deviceId)?.lastSeenAt).toBe(first);
        clock.advance(1);
        touchDevice(store, deviceId);
        expect(getDevice(store, deviceId)?.lastSeenAt).toBe(clock());
        clock.advance(1);
        touchDevice(store, deviceId, true);
        expect(getDevice(store, deviceId)?.lastSeenAt).toBe(clock());
      } finally { dispose(); }
    });
    it('enforces secret references and enumerated run and notification values', () => {
      const { store, dispose } = testStore();
      try {
        expect(store.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
        const refs = ['server_identity', 'pairing_codes', 'push_registrations', 'browser_logins', 'connectors']
          .flatMap(table => store.db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(table));
        expect(refs.filter(ref => ref.table === 'secrets' && ref.to === 'id')).toHaveLength(6);
        expect(() => store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES ('r','c','user','unknown')")).toThrow(/CHECK/);
        expect(() => store.db.exec("INSERT INTO notifications(id,kind,target,state,created_at) VALUES ('n','done','unknown','sent',1)")).toThrow(/CHECK/);
      } finally { dispose(); }
    });

    it('allocates increasing queue positions even after the queue empties', () => {
      const { store, dispose } = testStore();
      try {
        expect(enqueueRun(store, 'one')).toBe(1);
        store.db.exec('DELETE FROM run_queue');
        expect(enqueueRun(store, 'two')).toBe(2);
      } finally { dispose(); }
    });

    it('refuses completion at the pairing deadline', () => {
      const { store, clock, dispose } = testStore();
      try {
        const { code } = createPairingCode(store, '0001', 'PASSWORD');
        clock.advance(PAIRING_CODE_TTL_MS);
        expect(() => finishPairingCode(store, code.id, 'paired')).toThrow(/expired/);
      } finally { dispose(); }
    });

    it('recovers the registered device for a verified public key', () => {
      const { store, dispose } = testStore();
      try {
        const params = { publicKey: 'device', type: 'desktop' as const, name: 'Office', appVersion: '1', protocolVersion: 1 };
        const original = registerDevice(store, params);
        expect(registerDevice(store, params)).toEqual(original);
      } finally { dispose(); }
    });
    it('creates the tables of the current schema on an empty database', () => {
      const dir = testDir();
      dirs.push(dir);
      const store = openStore(join(dir.path, 'abu.db'), manualClock());
      const version = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
      const names = (store.db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all() as { name: string }[]).map((row) => row.name);
      expect(version.user_version).toBe(SCHEMA_VERSION);
      expect(names).toEqual([...TABLES].sort());
      store.close();
    });

    it('migrates a schema version 1 database through each version, giving each operation an empty reminded_at and each conversation an empty files_deleted_at', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const old = new DatabaseSync(path);
      old.exec(initSql);
      old.exec('PRAGMA user_version = 1');
      old.prepare(`INSERT INTO external_ops (id, run_id, conversation_id, tool_use_id, tool_name, input_digest, state, revision, started_at)
        VALUES ('op', 'r', 'c', 't', 'http_fetch', 'd', 'uncertain', 0, 0)`).run();
      old.prepare("INSERT INTO conversations (id, title, location, status, created_at, updated_at, deleted_at) VALUES ('c', '', 'cloud', 'finished', 0, 0, 1)").run();
      old.close();
      const store = openStore(path, manualClock());
      expect(store.db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(store.db.prepare('SELECT id, reminded_at FROM external_ops').all()).toEqual([{ id: 'op', reminded_at: null }]);
      expect(store.db.prepare('SELECT id, files_deleted_at FROM conversations').all()).toEqual([{ id: 'c', files_deleted_at: null }]);
      expect(store.db.prepare('SELECT run_permission_ceiling FROM runs').all()).toEqual([]);
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM handoff_receipts').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT goal_id, goal_revision, goal_round_tool_calls FROM runs').all()).toEqual([]);
      expect(store.db.prepare('SELECT armed_revision FROM goal_state').all()).toEqual([]);
      store.close();
    });

    it('upgrades a schema version 5 database to the current version, giving its conversations the current data number as the number of their places, and none when there is no number', () => {
      const open = (epoch: string | null) => {
        const dir = testDir();
        dirs.push(dir);
        const path = join(dir.path, 'abu.db');
        const old = new DatabaseSync(path);
        for (const sql of [initSql, automationsSql, remindedAtSql, cloudTransfersSql, handoffStorageSql]) old.exec(sql);
        old.exec('PRAGMA user_version = 5');
        if (epoch) old.prepare("INSERT INTO settings(key,value,updated_at) VALUES('dataEpoch',?,1)").run(epoch);
        old.prepare("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES('cloud','Cloud','cloud','finished',1,2)").run();
        old.prepare("INSERT INTO conversations(id,title,location,device_id,status,created_at,updated_at) VALUES('desk','Desk','device','d','finished',1,2)").run();
        old.close();
        return openStore(path, manualClock());
      };
      const numbered = open('epoch-1');
      expect(numbered.db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(numbered.db.prepare('SELECT id,location_epoch FROM conversations ORDER BY id').all())
        .toEqual([{ id: 'cloud', location_epoch: 'epoch-1' }, { id: 'desk', location_epoch: 'epoch-1' }]);
      numbered.close();
      const unnumbered = open(null);
      expect(unnumbered.db.prepare('SELECT id,location_epoch FROM conversations ORDER BY id').all())
        .toEqual([{ id: 'cloud', location_epoch: null }, { id: 'desk', location_epoch: null }]);
      unnumbered.close();
    });

    it('upgrades a schema version 5 database that already has the numbers of the places, keeping each one', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const old = new DatabaseSync(path);
      for (const sql of [initSql, automationsSql, remindedAtSql, cloudTransfersSql, handoffStorageSql]) old.exec(sql);
      // A test build's earlier migration added the column.
      old.exec('ALTER TABLE conversations ADD COLUMN location_epoch TEXT');
      old.exec('PRAGMA user_version = 5');
      old.prepare("INSERT INTO settings(key,value,updated_at) VALUES('dataEpoch','epoch-2',1)").run();
      old.prepare("INSERT INTO conversations(id,title,location,location_epoch,status,created_at,updated_at) VALUES('cloud','Cloud','cloud','epoch-2','finished',1,2)").run();
      old.prepare("INSERT INTO conversations(id,title,location,location_epoch,device_id,status,created_at,updated_at) VALUES('desk','Desk','device','epoch-1','d','finished',1,2)").run();
      old.close();
      const store = openStore(path, manualClock());
      expect(store.db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(store.db.prepare('SELECT id,location_epoch FROM conversations ORDER BY id').all())
        .toEqual([{ id: 'cloud', location_epoch: 'epoch-2' }, { id: 'desk', location_epoch: 'epoch-1' }]);
      store.close();
    });

    it('numbers the backups of a version 14 database in the order they were made, after the numbers a rollback kept', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const old = new DatabaseSync(path);
      for (const sql of migrationsThrough(14)) old.exec(sql);
      old.exec(`
        PRAGMA user_version = 14;
        INSERT INTO settings(key,value,updated_at) VALUES ('backupSequence','9',1);
        INSERT INTO backups(id,kind,path,bytes,file_sha256,manifest_sha256,created_at)
          VALUES ('later','auto','/b/later',1,'a','b',200), ('earlier','auto','/b/earlier',1,'a','b',100), ('kept','manual','/b/kept',1,'a','b',150);
      `);
      old.close();
      const store = openStore(path, manualClock());
      expect(store.db.prepare('SELECT id, sequence, completed_at, saved_at FROM backups ORDER BY sequence').all()).toEqual([
        { id: 'earlier', sequence: 10, completed_at: 100, saved_at: null },
        { id: 'kept', sequence: 11, completed_at: 150, saved_at: null },
        { id: 'later', sequence: 12, completed_at: 200, saved_at: null },
      ]);
      expect(getSetting(store, 'backupSequence')).toBe('12');
      store.close();
    });

    it('keeps the backups through a rollback into the database of a version whose table has fewer columns', () => {
      const { store, dispose } = testStore();
      const older = new DatabaseSync(':memory:');
      try {
        for (const sql of migrationsThrough(14)) older.exec(sql);
        store.db.prepare(`INSERT INTO backups(id,kind,path,bytes,file_sha256,manifest_sha256,created_at,completed_at,sequence)
          VALUES ('made','auto','/b/made',1,'a','b',100,120,4)`).run();
        setSetting(store, 'backupSequence', '4');
        keepThroughRestore(store.db, older);
        expect(older.prepare('SELECT * FROM backups').all())
          .toEqual([{ id: 'made', kind: 'auto', path: '/b/made', bytes: 1, file_sha256: 'a', manifest_sha256: 'b', created_at: 100 }]);
        expect(older.prepare("SELECT value FROM settings WHERE key='backupSequence'").get()).toEqual({ value: '4' });
      } finally { older.close(); dispose(); }
    });

    it('keeps version 8 cleanup records and marks only pre-upgrade environments for their original names', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const old = new DatabaseSync(path);
      for (const sql of [initSql, automationsSql, remindedAtSql, cloudTransfersSql, handoffStorageSql,
        locationEpochSql, filesDeletedSql, attachmentMessagesSql]) old.exec(sql);
      old.exec(`
        PRAGMA user_version = 8;
        INSERT INTO conversations(id,title,location,status,created_at,updated_at)
          VALUES ('kept','Report','cloud','idle',0,0), ('empty','Notes','cloud','idle',0,0);
        UPDATE conversations SET deleted_at=1, files_deleted_at=2 WHERE id='empty';
        INSERT INTO runs(id,conversation_id,source,state,env_state)
          VALUES ('r','kept','user','finished','reclaimed'), ('s','empty','user','finished','none');
      `);
      old.close();
      const first = openStore(path, manualClock());
      const directory = getSetting(first, 'dataDirectoryId');
      expect(first.db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(first.db.prepare("SELECT files_deleted_at FROM conversations WHERE id='empty'").get()).toEqual({ files_deleted_at: 2 });
      expect(first.db.prepare("SELECT goal_id, goal_revision, goal_round_tool_calls FROM runs WHERE id='r'").get())
        .toEqual({ goal_id: null, goal_revision: null, goal_round_tool_calls: null });
      first.close();
      expect(directory).toMatch(/^[a-f0-9]{32}$/u);
      const second = openStore(path, manualClock());
      try {
        expect(getSetting(second, 'dataDirectoryId')).toBe(directory);
        expect(second.db.prepare('SELECT id FROM conversations WHERE docker_legacy_name=1').all()).toEqual([{ id: 'kept' }]);
      } finally { second.close(); }
    });

    it('keeps the parameters of a pending removal through the version 11 migration', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const old = new DatabaseSync(path);
      old.exec(initSql);
      old.exec(`PRAGMA user_version=1;
        INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES('task','','cloud','idle',1,1);
        INSERT INTO settings(key,value,updated_at) VALUES('restoreEnvironmentCleanup','task',1)`);
      const options = JSON.stringify({ workspace: { kind: 'upload', id: 'original' }, imageVersion: '1', imageKind: 'task',
        limits: { cpus: 2, pids: 1024, memoryBytes: 3 * 2 ** 30, upperBytes: 20 * 2 ** 30 } });
      old.prepare("INSERT INTO settings(key,value,updated_at) VALUES('run:remove-environment:task',?,1)").run(options);
      old.close();
      const store = openStore(path, manualClock());
      try {
        expect(store.db.prepare('SELECT * FROM task_environments').all())
          .toEqual([{ env_id: 'task', conversation_id: 'task', options, state: 'deleting', operation: null, last_status: null }]);
        expect(() => store.db.exec("UPDATE task_environments SET operation='invalid'")).toThrow();
        expect(store.db.prepare("SELECT key FROM settings WHERE key IN ('restoreEnvironmentCleanup','run:remove-environment:task')").all()).toEqual([]);
        expect(() => store.db.exec("UPDATE task_environments SET options='{}'")).toThrow();
        expect(() => store.db.exec("UPDATE task_environments SET state='ready'")).toThrow();
      } finally { store.close(); }
    });

    it('gives each run that has started the model of its conversation, and none to a run that has not', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const old = new DatabaseSync(path);
      old.exec(initSql);
      const model = JSON.stringify({ providerId: 'p', modelId: 'm' });
      old.prepare(`INSERT INTO conversations(id,title,location,status,model,created_at,updated_at)
        VALUES('task','','cloud','waiting',?,1,1)`).run(model);
      old.exec(`PRAGMA user_version=1;
        INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES('waiting','task','user','waiting',5);
        INSERT INTO runs(id,conversation_id,source,state) VALUES('queued','task','user','queued')`);
      old.close();
      const store = openStore(path, manualClock());
      try {
        expect(store.db.prepare('SELECT id, model FROM runs ORDER BY id').all()).toEqual([{ id: 'queued', model: null }, { id: 'waiting', model }]);
      } finally { store.close(); }
    });

    it('uses WAL with full synchronous writes and reopens without migrating again', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const first = openStore(path, manualClock());
      setSetting(first, 'concurrency', '2');
      expect(first.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
      expect(first.db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
      first.close();
      const second = openStore(path, manualClock());
      expect(getSetting(second, 'concurrency')).toBe('2');
      second.close();
    });

    it('refuses a database written by a newer schema', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const store = openStore(path, manualClock());
      store.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      store.close();
      expect(() => openStore(path, manualClock())).toThrow(`schema version ${SCHEMA_VERSION + 1}`);
    });
  });

  describe('transactions', () => {
    it('runs rollback work inside the transaction around a rolled back savepoint, and never after a commit', () => {
      const { store, dispose } = testStore();
      try {
        const ran: string[] = [];
        const write = (key: string) => store.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,'1',1)").run(key);
        const keys = () => store.db.prepare('SELECT key FROM settings ORDER BY key').all().map(row => row.key);
        const value = store.transaction(() => {
          const refused = store.transaction(() => {
            store.afterRollback(() => {
              write('cleanup');
              store.afterCommit(() => ran.push('cleanup after commit'));
            });
            write('change');
            throw new Error('refused');
          }, () => 'refused');
          store.afterRollback(() => ran.push('outer rollback'));
          return refused;
        });
        expect(value).toBe('refused');
        expect(keys()).toEqual(['cleanup', 'dataDirectoryId']);
        expect(ran).toEqual(['cleanup after commit']);
        expect(() => store.transaction(() => {
          store.afterRollback(() => ran.push('top-level rollback'));
          throw new Error('failed');
        })).toThrow('failed');
        expect(ran).toEqual(['cleanup after commit', 'top-level rollback']);
      } finally {
        dispose();
      }
    });
  });

  describe('secrets', () => {
    it('encrypts with AES-256-GCM under a 0600 master key and deletes on request', () => {
      const { store, dir, dispose } = testStore();
      try {
        const id = store.secrets.put('pairPassword', new TextEncoder().encode('K7M29QXA'));
        const row = store.db.prepare('SELECT kind, nonce, ciphertext FROM secrets WHERE id = ?').get(id) as {
          kind: string; nonce: Uint8Array; ciphertext: Uint8Array;
        };
        expect(row.kind).toBe('pairPassword');
        expect(row.nonce).toHaveLength(12);
        expect(Buffer.from(row.ciphertext).includes(Buffer.from('K7M29QXA'))).toBe(false);
        expect(new TextDecoder().decode(store.secrets.get(id))).toBe('K7M29QXA');

        const keyPath = join(dir.path, 'secrets', 'master.key');
        expect(statSync(keyPath).mode & 0o777).toBe(0o600);
        expect(readFileSync(keyPath)).toHaveLength(32);

        store.secrets.delete(id);
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM secrets').get()).toEqual({ n: 0 });
        expect(() => store.secrets.get(id)).toThrow(/Unknown secret/);
      } finally {
        dispose();
      }
    });

    it('rejects ciphertext moved to another secret row', () => {
      const { store, dispose } = testStore();
      try {
        const a = store.secrets.put('identity', new Uint8Array([1, 2, 3]));
        const b = store.secrets.put('identity', new Uint8Array([4, 5, 6]));
        store.db.prepare('UPDATE secrets SET nonce = (SELECT nonce FROM secrets WHERE id = ?), ciphertext = (SELECT ciphertext FROM secrets WHERE id = ?) WHERE id = ?')
          .run(a, a, b);
        expect(() => store.secrets.get(b)).toThrow();
      } finally {
        dispose();
      }
    });

    it('refuses a master key readable by other users', () => {
      const dir = testDir();
      dirs.push(dir);
      const store = openStore(join(dir.path, 'abu.db'), manualClock());
      store.secrets.put('identity', new Uint8Array([1]));
      store.close();
      chmodSync(join(dir.path, 'secrets', 'master.key'), 0o644);
      const reopened = openStore(join(dir.path, 'abu.db'), manualClock());
      expect(() => reopened.secrets.put('identity', new Uint8Array([2]))).toThrow(/permissions/);
      reopened.close();
    });
  });
});
