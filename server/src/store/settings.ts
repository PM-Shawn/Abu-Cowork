import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './store';

/** Keys the server itself keeps in `settings` (task brief §6.6). */
export type ServerSettingKey =
  | 'dataDirectoryId' | 'dataEpoch' | 'addressGeneration' | 'gateEndpointId' | 'relayUrl' | 'concurrency'
  | 'autoUpdate' | 'autoBackup' | 'backupRecipient' | 'backupIdentityFile' | 'eventsPrunedThrough' | 'addressRegistrationPending'
  | 'updateIssuedAt' | 'backupChanges' | 'lastRollback';

/** The highest backup setting change the computer of the key's suffix marked as told. */
export const BACKUP_CHANGES_SEEN_GLOB = 'backup:changes-seen:*';

/**
 * Settings a backup restore, its undo and an update rollback leave as they are on this server
 * (`keepThroughRestore`):
 * the computer automatic backups are saved to and the day's attempts, the changes of the backup
 * password and of that computer with what each computer was told of them, and the latest
 * rollback. What the computers were told stays true, and nothing they were told is told again.
 */
const KEPT_THROUGH_RESTORE = `key IN ('autoBackup','backupAutoAttemptDay','backupChanges','lastRollback') OR key GLOB '${BACKUP_CHANGES_SEEN_GLOB}'`;
const BACKUP_PASSWORD = "key IN ('backupRecipient','backupIdentityFile')";

function replaceSettings(current: DatabaseSync, restored: DatabaseSync, condition: string): void {
  restored.exec('DELETE FROM settings WHERE ' + condition);
  const insert = restored.prepare('INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)');
  for (const row of current.prepare('SELECT key,value,updated_at,updated_by_device_id FROM settings WHERE ' + condition).iterate()) {
    insert.run(row.key, row.value, row.updated_at, row.updated_by_device_id);
  }
}

const BACKUP_COLUMNS = 'id,kind,path,bytes,file_sha256,manifest_sha256,created_at';

/**
 * Puts what a restore, its undo and an update rollback keep of `current` in place of that of
 * `restored`: the settings above, and the records of the backups. Their files stay where they
 * are, so every backup on disk stays listed and can be restored, an automatic backup made after
 * a restore that is undone included. A server that has a backup password keeps it, so the
 * notices of its changes stay true; a server with none (a new one the backup of another is
 * restored onto) takes the backup's, and goes on backing up.
 */
export function keepThroughRestore(current: DatabaseSync, restored: DatabaseSync): void {
  replaceSettings(current, restored, KEPT_THROUGH_RESTORE);
  if (current.prepare("SELECT 1 FROM settings WHERE key='backupRecipient'").get()) replaceSettings(current, restored, BACKUP_PASSWORD);
  restored.exec('DELETE FROM backups');
  const insert = restored.prepare(`INSERT INTO backups(${BACKUP_COLUMNS}) VALUES(?,?,?,?,?,?,?)`);
  for (const row of current.prepare(`SELECT ${BACKUP_COLUMNS} FROM backups`).iterate()) {
    insert.run(row.id, row.kind, row.path, row.bytes, row.file_sha256, row.manifest_sha256, row.created_at);
  }
}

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
