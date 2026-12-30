import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import changes from '../../../protocol/fixtures/v1/backup.changes.list.response.json';
import listRequest from '../../../protocol/fixtures/v1/backup.changes.list.request.json';
import seenRequest from '../../../protocol/fixtures/v1/backup.changes.seen.request.json';
import seenResponse from '../../../protocol/fixtures/v1/backup.changes.seen.response.json';
import devices from '../../../protocol/fixtures/v1/devices.list.response.json';
import rolledBack from '../../../protocol/fixtures/v1/update.status.event.json';
import { registerCoreMethods } from '../link/coreMethods';
import { MethodRouter, SessionRegistry } from '../link/session';
import { TransferRegistry } from '../link/transfers';
import { openFileSession } from '../daemon/testing/fileServer';
import { setSetting } from '../store/settings';
import { manualClock, testStore } from '../testing/fixtures';
import { markPendingUpdate, restoreUpdateSnapshot, updateSnapshot } from '../update/install';
import { registerBackupSettings } from './auto';
import { recordBackupChange } from './changes';

// The server writes the v1 samples of the management notices the desktop reads, and reads the
// sample the desktop sends.

afterEach(() => { vi.useRealTimers(); });

it('lists the v1 backup setting changes, takes the v1 mark as told and lists the v1 device', async () => {
  const [first, second] = changes.result.items;
  const { store, clock, dispose } = testStore(manualClock(devices.result.items[0].pairedAt));
  const router = new MethodRouter();
  registerBackupSettings(router, store);
  registerCoreMethods(router, { store, registry: new SessionRegistry(), transfers: new TransferRegistry(clock), gate: () => undefined });
  const desktop = devices.result.items[0];
  store.db.prepare(`INSERT INTO devices (id, public_key, name, type, app_version, protocol_version, paired_at, last_seen_at)
    VALUES (?, 'office-key', ?, ?, '1', 1, ?, ?)`).run(desktop.deviceId, desktop.name, desktop.type, desktop.pairedAt, desktop.lastSeenAt);
  store.db.prepare(`INSERT INTO devices (id, public_key, name, type, app_version, protocol_version, paired_at)
    VALUES (?, 'home-key', ?, 'desktop', '1', 1, ?)`).run(first.deviceId, first.deviceName, clock());
  // The changes this computer paired after, numbered before the two it is told of.
  setSetting(store, 'backupChanges', JSON.stringify({ lastId: first.id - 1, changes: [] }));
  const session = await openFileSession(store, { router });
  try {
    for (const change of [first, second]) {
      clock.advance(change.changedAt - clock());
      recordBackupChange(store, change.kind as 'passphrase' | 'autoBackupLocation', change.deviceId);
    }
    expect(await session.client.call('backup.changes.list', listRequest.params)).toEqual(changes.result);
    expect(await session.client.call('backup.changes.seen', seenRequest.params)).toEqual(seenResponse.result);
    expect(await session.client.call('backup.changes.list', listRequest.params)).toEqual({ items: [] });
    expect((await session.client.call('devices.list', {})).items).toContainEqual(desktop);
  } finally {
    await session.close();
    dispose();
  }
});

it('writes the v1 rollback event when a new version did not start', () => {
  const { fromVersion: from, toVersion: to, at, seq } = rolledBack.params.payload.lastRollback;
  const { dir, store } = testStore();
  const install = join(dir.path, 'opt');
  let closed = false;
  try {
    mkdirSync(join(install, 'versions', from), { recursive: true });
    symlinkSync('versions/' + from, join(install, 'current'));
    updateSnapshot(store, from, to);
    markPendingUpdate(store.dataDir, from, to);
    store.close();
    closed = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
    restoreUpdateSnapshot(install, dir.path);
    const db = new DatabaseSync(join(dir.path, 'abu.db'));
    try {
      expect(seq).toBe(1);
      expect(JSON.parse(String(db.prepare("SELECT payload FROM events WHERE type='update.status'").get()?.payload)))
        .toEqual(rolledBack.params.payload);
    } finally { db.close(); }
  } finally {
    if (!closed) store.close();
    dir.remove();
  }
});
