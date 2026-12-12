import type { Store } from './store';

/** Keys the server itself keeps in `settings` (task brief §6.6). */
export type ServerSettingKey =
  | 'dataDirectoryId' | 'dataEpoch' | 'addressGeneration' | 'gateEndpointId' | 'relayUrl' | 'concurrency'
  | 'autoUpdate' | 'autoBackup' | 'backupRecipient' | 'backupIdentityFile' | 'eventsPrunedThrough' | 'addressRegistrationPending'
  | 'restoreEnvironmentCleanup' | 'updateIssuedAt';

/**
 * The server's current `dataEpoch` as an SQL expression. Each change of a conversation's
 * location writes it into `conversations.location_epoch`, so a restored server (a new epoch)
 * tells the locations its backup held from the ones set since.
 */
export const DATA_EPOCH_SQL = "(SELECT value FROM settings WHERE key='dataEpoch')";

/** The `settings` key of a conversation's location revision, which each change of its location increases. */
export const locationRevisionKey = (id: string) => 'handoff:revision:' + id;

export function getSetting(store: Store, key: ServerSettingKey): string | undefined {
  const row = store.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(store: Store, key: ServerSettingKey, value: string, deviceId: string | null = null): void {
  store.db.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by_device_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
      updated_by_device_id = excluded.updated_by_device_id
  `).run(key, value, store.now(), deviceId);
}

export function deleteSetting(store: Store, key: ServerSettingKey): void {
  store.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}
