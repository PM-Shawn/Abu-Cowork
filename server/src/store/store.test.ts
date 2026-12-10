import { chmodSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, SCHEMA_VERSION } from './store';
import { getSetting, setSetting } from './settings';
import { enqueueRun } from './queue';
import { createPairingCode, finishPairingCode, PAIRING_CODE_TTL_MS } from './pairingCodes';
import { getDevice, registerDevice, touchDevice } from './devices';
import { manualClock, testDir, testStore, type TestDir } from '../testing/fixtures';

const TABLES = [
  'server_identity', 'devices', 'pairing_codes', 'settings', 'secrets', 'conversations',
  'conversation_mirrors', 'runs', 'run_queue', 'approvals', 'questions', 'external_ops',
  'background_jobs', 'goal_state', 'uploads', 'upload_chunks', 'file_manifests', 'cloud_folders', 'schedules',
  'schedule_runs', 'triggers', 'trigger_runs', 'notifications', 'push_registrations',
  'library_entries', 'browser_logins', 'connectors', 'device_connectors', 'shares', 'storage_usage', 'updates',
  'backups', 'events', 'gate_operations', 'request_results', 'handoff_packages',
];

describe('store', () => {
  let dirs: TestDir[] = [];
  afterEach(() => { for (const dir of dirs) dir.remove(); dirs = []; });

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

    it('preserves a version 1 pending package and reduces its saved event to a notification', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const old = new DatabaseSync(path);
      old.exec(readFileSync(new URL('../../migrations/0001_init.sql', import.meta.url), 'utf8'));
      old.exec('PRAGMA user_version = 1');
      old.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('notes','Notes','cloud','stopped',1,1)");
      const identity = { conversationId: 'notes', deviceId: 'desktop', requestId: 'request' };
      const payload = JSON.stringify({ ...identity, package: { title: '报告' } });
      old.prepare('INSERT INTO settings VALUES (?,?,?,?)').run('handoff:ready:notes', payload, 1, identity.deviceId);
      old.prepare('INSERT INTO events(type,conversation_id,payload,created_at) VALUES (?,?,?,?)').run('handoff.ready', 'notes', payload, 1);
      old.close();
      const store = openStore(path, manualClock());
      try {
        expect(store.db.prepare('SELECT value FROM settings WHERE key=?').get('handoff:ready:notes')).toEqual({ value: 'ready' });
        const chunk = store.db.prepare('SELECT data FROM handoff_packages WHERE conversation_id=? AND offset=0').get('notes');
        expect(Buffer.from(chunk?.data as Uint8Array).toString()).toBe(payload);
        expect(store.db.prepare('SELECT type,payload FROM events').get()).toEqual({ type: 'handoff.pendingChanged', payload: JSON.stringify(identity) });
      } finally {
        store.close();
      }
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
