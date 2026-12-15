import type { DatabaseSync } from 'node:sqlite';
import { removeDevices } from '../store/devices';

const columnsOf = (db: DatabaseSync) =>
  db.prepare("SELECT name FROM pragma_table_info('devices')").all().map(row => String(row.name));

/**
 * Combine paired device IDs while retaining removal decisions made in either database. A device
 * only `live` has is copied with the columns both schemas have: an update's snapshot can come
 * from an older release.
 */
export function mergeSnapshotDevices(live: DatabaseSync, snapshot: DatabaseSync): void {
  const snapshotColumns = new Set(columnsOf(snapshot));
  const columns = columnsOf(live).filter(name => snapshotColumns.has(name));
  const rows = live.prepare(`SELECT ${columns.join(',')} FROM devices`).iterate();
  const existing = snapshot.prepare('SELECT removed_at FROM devices WHERE id=?');
  const activeWithKey = snapshot.prepare('SELECT id FROM devices WHERE public_key=? AND id<>? AND removed_at IS NULL');
  const renameKey = snapshot.prepare("UPDATE devices SET public_key='removed/' || id WHERE public_key=? AND id<>?");
  const insert = snapshot.prepare(`INSERT INTO devices(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
  const removeAt = (ids: string[], at: number) => {
    if (ids.length) removeDevices({ db: snapshot, now: () => at, transaction: fn => fn() }, ids);
  };
  for (const row of rows) {
    // A new pairing can reuse a public key under a different device ID.
    const superseded = (activeWithKey.all(row.public_key, row.id) as Array<{ id: string }>).map(entry => entry.id);
    removeAt(superseded, Number(row.paired_at));
    renameKey.run(row.public_key, row.id);
    const prior = existing.get(row.id) as { removed_at: number | null } | undefined;
    if (prior) {
      if (prior.removed_at === null && row.removed_at !== null) removeAt([String(row.id)], Number(row.removed_at));
    } else {
      insert.run(...columns.map(column => row[column]));
    }
  }
}
