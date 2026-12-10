import { chmodSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore } from './store';
import { getSetting, setSetting } from './settings';
import { manualClock, testDir, testStore, type TestDir } from '../testing/fixtures';

const TABLES = [
  'server_identity', 'devices', 'pairing_codes', 'settings', 'secrets', 'conversations',
  'conversation_mirrors', 'runs', 'run_queue', 'approvals', 'questions', 'external_ops',
  'goal_state', 'uploads', 'upload_chunks', 'file_manifests', 'cloud_folders', 'schedules',
  'schedule_runs', 'triggers', 'trigger_runs', 'notifications', 'push_registrations',
  'library_entries', 'browser_logins', 'connectors', 'device_connectors', 'shares', 'storage_usage', 'updates',
  'backups', 'events',
];

describe('store', () => {
  let dirs: TestDir[] = [];
  afterEach(() => { for (const dir of dirs) dir.remove(); dirs = []; });

  describe('migration', () => {
    it('creates the 32 tables of schema version 1 on an empty database', () => {
      const dir = testDir();
      dirs.push(dir);
      const store = openStore(join(dir.path, 'abu.db'), manualClock());
      const version = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
      const names = (store.db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all() as { name: string }[]).map((row) => row.name);
      expect(version.user_version).toBe(1);
      expect(names).toEqual([...TABLES].sort());
      expect(names).toHaveLength(32);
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

    it('refuses a database written by a newer schema', () => {
      const dir = testDir();
      dirs.push(dir);
      const path = join(dir.path, 'abu.db');
      const store = openStore(path, manualClock());
      store.db.exec('PRAGMA user_version = 2');
      store.close();
      expect(() => openStore(path, manualClock())).toThrow(/schema version 2/);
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
