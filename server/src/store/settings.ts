import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './store';

/** Keys the server itself keeps in `settings` (task brief §6.6). */
export type ServerSettingKey =
  | 'dataDirectoryId' | 'dataEpoch' | 'addressGeneration' | 'gateEndpointId' | 'relayUrl' | 'concurrency'
  | 'autoUpdate' | 'autoBackup' | 'backupRecipient' | 'backupIdentityFile' | 'eventsPrunedThrough' | 'addressRegistrationPending'
  | 'updateIssuedAt' | 'backupChanges' | 'lastRollback' | 'backupSequence' | 'projectMigrationPaths' | 'soulIntroduced';

/** The highest backup setting change the computer of the key's suffix marked as told. */
export const BACKUP_CHANGES_SEEN_GLOB = 'backup:changes-seen:*';

/**
 * Settings a backup restore, its undo and an update rollback leave as they are on this server
 * (`keepThroughRestore`):
 * the computer automatic backups are saved to and the day's attempts, the changes of the backup
 * password and of that computer with what each computer was told of them, the latest rollback
 * and the number the next backup takes. What the computers were told stays true, nothing they
 * were told is told again, and a backup made later still has the highest number.
 */
const KEPT_THROUGH_RESTORE = `key IN ('autoBackup','backupAutoAttemptDay','backupChanges','lastRollback','backupSequence') OR key GLOB '${BACKUP_CHANGES_SEEN_GLOB}'`;
const BACKUP_PASSWORD = "key IN ('backupRecipient','backupIdentityFile')";

function replaceSettings(current: DatabaseSync, restored: DatabaseSync, condition: string): void {
  restored.exec('DELETE FROM settings WHERE ' + condition);
  const insert = restored.prepare('INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)');
  for (const row of current.prepare('SELECT key,value,updated_at,updated_by_device_id FROM settings WHERE ' + condition).iterate()) {
    insert.run(row.key, row.value, row.updated_at, row.updated_by_device_id);
  }
}

const tableColumns = (db: DatabaseSync, table: string) =>
  (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map(row => row.name);

/**
 * Puts what a restore, its undo and an update rollback keep of `current` in place of that of
 * `restored`: the settings above, and the records of the backups. Their files stay where they
 * are, so every backup on disk stays listed and can be restored, an automatic backup made after
 * a restore that is undone included. A server that has a backup password keeps it, so the
 * notices of its changes stay true; a server with none (a new one the backup of another is
 * restored onto) takes the backup's, and goes on backing up. An update rollback writes into the
 * database of the earlier version, whose table can have fewer columns: those it has are copied.
 */
export function keepThroughRestore(current: DatabaseSync, restored: DatabaseSync): void {
  replaceSettings(current, restored, KEPT_THROUGH_RESTORE);
  if (current.prepare("SELECT 1 FROM settings WHERE key='backupRecipient'").get()) replaceSettings(current, restored, BACKUP_PASSWORD);
  restored.exec('DELETE FROM backups');
  const kept = new Set(tableColumns(current, 'backups'));
  const columns = tableColumns(restored, 'backups').filter(column => kept.has(column));
  const insert = restored.prepare(`INSERT INTO backups(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
  for (const row of current.prepare(`SELECT ${columns.join(',')} FROM backups`).iterate()) {
    insert.run(...columns.map(column => row[column] as string | number | null));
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
