import { randomUUID } from 'node:crypto';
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
    if (previous && previous.removed_at === null) throw new Error('Device is already paired');
    if (previous) store.db.prepare('DELETE FROM devices WHERE id = ?').run(previous.id);
    const id = randomUUID();
    store.db.prepare(`
      INSERT INTO devices (id, public_key, name, type, model, platform, app_version, protocol_version, paired_at, last_seen_at, removed_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL)
    `).run(id, device.publicKey, device.name, device.type, device.model ?? null, device.appVersion, device.protocolVersion, now);
    return getDevice(store, id)!;
  });
}

export function getDevice(store: Store, deviceId: string): Device | undefined {
  const row = store.db.prepare('SELECT * FROM devices WHERE id = ? AND removed_at IS NULL').get(deviceId) as DeviceRow | undefined;
  return row && fromRow(row);
}

export function deviceByPublicKey(store: Store, publicKey: string): Device | undefined {
  const row = store.db.prepare('SELECT * FROM devices WHERE public_key = ? AND removed_at IS NULL').get(publicKey) as DeviceRow | undefined;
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

/** Marks devices removed and returns their public keys. */
export function removeDevices(store: Store, deviceIds: string[]): Device[] {
  return store.transaction(() => {
    const removed: Device[] = [];
    for (const id of deviceIds) {
      const device = getDevice(store, id);
      if (!device) throw new UnknownDeviceError(id);
      store.db.prepare('UPDATE devices SET removed_at = ? WHERE id = ?').run(store.now(), id);
      removed.push(device);
    }
    return removed;
  });
}

export function recordDeviceSeen(store: Store, deviceId: string, platform: string | null, appVersion: string, protocolVersion: number): void {
  store.db.prepare(`
    UPDATE devices SET last_seen_at = ?, platform = COALESCE(?, platform), app_version = ?, protocol_version = ?
    WHERE id = ? AND removed_at IS NULL
  `).run(store.now(), platform, appVersion, protocolVersion, deviceId);
}

export function touchDevice(store: Store, deviceId: string): void {
  store.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ? AND removed_at IS NULL').run(store.now(), deviceId);
}

export class UnknownDeviceError extends Error {
  readonly deviceId: string;

  constructor(deviceId: string) {
    super(`Unknown device ${deviceId}`);
    this.name = 'UnknownDeviceError';
    this.deviceId = deviceId;
  }
}
