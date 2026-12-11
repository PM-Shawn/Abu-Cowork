import type { DatabaseSync } from 'node:sqlite';
import { removeDevices } from '../store/devices';

/** Combine paired device IDs while retaining removal decisions made in either database. */
export function mergeSnapshotDevices(live: DatabaseSync, snapshot: DatabaseSync): void {
  const rows = live.prepare(`SELECT id, public_key, name, type, model, platform, app_version,
    protocol_version, paired_at, last_seen_at, removed_at FROM devices`).iterate();
  const existing = snapshot.prepare('SELECT removed_at FROM devices WHERE id=?');
  const activeWithKey = snapshot.prepare('SELECT id FROM devices WHERE public_key=? AND id<>? AND removed_at IS NULL');
  const renameKey = snapshot.prepare("UPDATE devices SET public_key='removed/' || id WHERE public_key=? AND id<>?");
  const insert = snapshot.prepare(`INSERT INTO devices(id,public_key,name,type,model,platform,app_version,protocol_version,paired_at,last_seen_at,removed_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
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
      insert.run(row.id, row.public_key, row.name, row.type, row.model, row.platform, row.app_version,
        row.protocol_version, row.paired_at, row.last_seen_at, row.removed_at);
    }
  }
}
