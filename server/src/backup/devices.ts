import type { DatabaseSync } from 'node:sqlite';

/** Combine paired device IDs while retaining removal decisions made in either database. */
export function mergeSnapshotDevices(live: DatabaseSync, snapshot: DatabaseSync): void {
  const rows = live.prepare(`SELECT id, public_key, name, type, model, platform, app_version,
    protocol_version, paired_at, last_seen_at, removed_at FROM devices`).iterate();
  const insert = snapshot.prepare(`INSERT INTO devices(id,public_key,name,type,model,platform,app_version,protocol_version,paired_at,last_seen_at,removed_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET removed_at=COALESCE(devices.removed_at,excluded.removed_at)`);
  const retire = snapshot.prepare("UPDATE devices SET public_key='removed/' || id, removed_at=COALESCE(removed_at,?) WHERE public_key=? AND id<>?");
  for (const row of rows) {
    // A new pairing can reuse a public key under a different device ID.
    retire.run(row.paired_at, row.public_key, row.id);
    insert.run(row.id, row.public_key, row.name, row.type, row.model, row.platform, row.app_version,
      row.protocol_version, row.paired_at, row.last_seen_at, row.removed_at);
  }
}
