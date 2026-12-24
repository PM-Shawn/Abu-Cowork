import { randomUUID } from 'node:crypto';
import { appendEvent } from '../daemon/conversationLog';
import { DATA_EPOCH_SQL, locationRevisionKey } from './settings';
import type { Store } from './store';

export type DeviceType = 'desktop' | 'mobile' | 'web';

export interface Device {
  deviceId: string;
  publicKey: string;
  name: string;
  type: DeviceType;
  model: string | null;
  platform: string | null;
  appVersion: string;
  protocolVersion: number;
  pairedAt: number;
  lastSeenAt: number | null;
  /** The id of the latest backup setting change when the device paired: it is told only of later ones. */
  backupChangeAtPairing: number;
  /** The `seq` of the latest update rollback when the device paired: it is told only of later ones. */
  rollbackAtPairing: number;
}

interface DeviceRow {
  id: string;
  public_key: string;
  name: string;
  type: DeviceType;
  model: string | null;
  platform: string | null;
  app_version: string;
  protocol_version: number;
  paired_at: number;
  last_seen_at: number | null;
  backup_change_at_pairing: number;
  rollback_at_pairing: number;
}

function fromRow(row: DeviceRow): Device {
  return {
    deviceId: row.id,
    publicKey: row.public_key,
    name: row.name,
    type: row.type,
    model: row.model,
    platform: row.platform,
    appVersion: row.app_version,
    protocolVersion: row.protocol_version,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
    backupChangeAtPairing: row.backup_change_at_pairing,
    rollbackAtPairing: row.rollback_at_pairing,
  };
}

export interface NewDevice {
  publicKey: string;
  name: string;
  type: DeviceType;
  model?: string;
  appVersion: string;
  protocolVersion: number;
}

/** Registers a device; a public key that was removed earlier is paired again as a new device. */
export function registerDevice(store: Store, device: NewDevice): Device {
  return store.transaction(() => {
    const now = store.now();
    const previous = store.db.prepare('SELECT id, removed_at FROM devices WHERE public_key = ?').get(device.publicKey) as
      { id: string; removed_at: number | null } | undefined;
    if (previous && previous.removed_at === null) return getDevice(store, previous.id)!;
    if (previous) store.db.prepare('DELETE FROM devices WHERE id = ?').run(previous.id);
    const id = randomUUID();
    // What came before the pairing is not told to the new device, by number and not by time.
    store.db.prepare(`
      INSERT INTO devices (id, public_key, name, type, model, platform, app_version, protocol_version, paired_at, last_seen_at, removed_at,
        backup_change_at_pairing, rollback_at_pairing)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL,
        COALESCE((SELECT json_extract(value, '$.lastId') FROM settings WHERE key = 'backupChanges'), 0),
        COALESCE((SELECT json_extract(value, '$.seq') FROM settings WHERE key = 'lastRollback'), 0))
    `).run(id, device.publicKey, device.name, device.type, device.model ?? null, device.appVersion, device.protocolVersion, now);
    return getDevice(store, id)!;
  });
}

export function getDevice(store: Pick<Store, 'db'>, deviceId: string): Device | undefined {
  const row = store.db.prepare('SELECT * FROM devices WHERE id = ? AND removed_at IS NULL').get(deviceId) as DeviceRow | undefined;
  return row && fromRow(row);
}

export function deviceByPublicKey(store: Store, publicKey: string): Device | undefined {
  const row = store.db.prepare(`SELECT * FROM devices WHERE public_key = ? AND removed_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM gate_operations WHERE device_id=devices.id AND action='add')`).get(publicKey) as DeviceRow | undefined;
  return row && fromRow(row);
}

export function listDevices(store: Store): Device[] {
  return (store.db.prepare('SELECT * FROM devices WHERE removed_at IS NULL ORDER BY paired_at, id').all() as unknown as DeviceRow[])
    .map(fromRow);
}

export function renameDevice(store: Store, deviceId: string, name: string): void {
  const result = store.db.prepare('UPDATE devices SET name = ? WHERE id = ? AND removed_at IS NULL').run(name, deviceId);
  if (result.changes !== 1) throw new UnknownDeviceError(deviceId);
}

/**
 * Gives a conversation that a restored backup shows on a computer back to the cloud, where it
 * waits with no run. Its place keeps the backup's `location_epoch`: a computer that holds a copy
 * to write takes it back with `handoff.reclaim`, until a message sent to it in the cloud sets the
 * place under the current number. The mirror cursor came with the backup and goes.
 */
export function releaseToCloud(store: Pick<Store, 'db' | 'now'>, conversationId: string, deviceId: string): void {
  store.db.prepare("UPDATE conversations SET location='cloud',device_id=NULL,status='finished' WHERE id=?").run(conversationId);
  store.db.prepare('DELETE FROM conversation_mirrors WHERE conversation_id=?').run(conversationId);
  store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,'1',?,?)
    ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT),updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
    .run(locationRevisionKey(conversationId), store.now(), deviceId);
}

/**
 * Marks devices removed and returns their public keys. The conversations a restored backup shows
 * on a removed computer go back to the cloud (`releaseToCloud`). A place set since the restore
 * loses its number: nobody writes there any more, and another computer takes it with `handoff.reclaim`.
 */
export function removeDevices(store: Pick<Store, 'db' | 'now' | 'transaction'>, deviceIds: string[]): Device[] {
  return store.transaction(() => {
    const removed: Device[] = [];
    for (const id of deviceIds) {
      const device = getDevice(store, id);
      if (!device) throw new UnknownDeviceError(id);
      store.db.prepare('UPDATE devices SET removed_at = ? WHERE id = ?').run(store.now(), id);
      const restored = store.db.prepare(`SELECT id FROM conversations WHERE location='device' AND device_id=? AND deleted_at IS NULL
        AND location_epoch IS NOT ${DATA_EPOCH_SQL}`).all(id) as Array<{ id: string }>;
      for (const { id: conversationId } of restored) {
        releaseToCloud(store, conversationId, id);
        appendEvent(store, conversationId, 'location.released', { deviceId: id });
      }
      store.db.prepare("UPDATE conversations SET location_epoch = NULL WHERE location = 'device' AND device_id = ?").run(id);
      removed.push(device);
    }
    return removed;
  });
}

export function recordDeviceSeen(store: Store, deviceId: string, platform: string | null, appVersion: string, protocolVersion: number): void {
  const now = store.now();
  store.db.prepare(`
    UPDATE devices SET last_seen_at = ?, platform = COALESCE(?, platform), app_version = ?, protocol_version = ?
    WHERE id = ? AND removed_at IS NULL
      AND (last_seen_at IS NULL OR last_seen_at <= ? OR platform IS NOT COALESCE(?, platform) OR app_version <> ? OR protocol_version <> ?)
  `).run(now, platform, appVersion, protocolVersion, deviceId, now - 60_000, platform, appVersion, protocolVersion);
}

export function touchDevice(store: Store, deviceId: string, disconnect = false): void {
  const now = store.now();
  store.db.prepare(`UPDATE devices SET last_seen_at=? WHERE id=? AND removed_at IS NULL
    AND (? OR last_seen_at IS NULL OR last_seen_at <= ?)`).run(now, deviceId, Number(disconnect), now - 60_000);
}

export class UnknownDeviceError extends Error {
  readonly deviceId: string;

  constructor(deviceId: string) {
    super(`Unknown device ${deviceId}`);
    this.name = 'UnknownDeviceError';
    this.deviceId = deviceId;
  }
}
