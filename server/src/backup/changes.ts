import { methods } from '@abu/protocol';
import { z } from 'zod';
import { getDevice, listDevices, type Device } from '../store/devices';
import { getSetting, setSetting } from '../store/settings';
import type { Store } from '../store/store';

type BackupChange = z.output<typeof methods['backup.changes.list']['result']>['items'][number];

/** At most this many changes are kept; the oldest go first. */
export const KEPT_BACKUP_CHANGES = 50;

/**
 * `backupChanges`: the changes kept, oldest first, and the id of the latest change ever recorded,
 * so ids keep growing after older changes are dropped.
 */
const recorded = z.strictObject({ lastId: z.int().nonnegative(), changes: methods['backup.changes.list'].result.shape.items });
type Recorded = z.output<typeof recorded>;

/** The highest change id the computer `deviceId` marked as told (`BACKUP_CHANGES_SEEN_GLOB`). */
const seenKey = (deviceId: string) => 'backup:changes-seen:' + deviceId;

function read(store: Store): Recorded {
  const value = getSetting(store, 'backupChanges');
  return value === undefined ? { lastId: 0, changes: [] } : recorded.parse(JSON.parse(value));
}

/**
 * The highest change id the computer `deviceId` need not be told of: the latest when it paired,
 * or a later one it marked as seen. Ids grow with each change, whatever the server's clock says.
 */
function toldThrough(store: Store, device: Device): number {
  const row = store.db.prepare('SELECT value FROM settings WHERE key=?').get(seenKey(device.deviceId));
  const seen = row === undefined ? 0 : z.coerce.number().int().nonnegative().parse(row.value);
  return Math.max(seen, device.backupChangeAtPairing);
}

/**
 * Keeps the changes some paired computer has still to be told of: one made on another computer
 * after it paired and after the last change it marked as seen. Of those, the 50 latest.
 */
function write(store: Store, { lastId, changes }: Recorded, deviceId: string): void {
  const computers = listDevices(store).filter(device => device.type === 'desktop')
    .map(device => ({ deviceId: device.deviceId, told: toldThrough(store, device) }));
  const pending = changes.filter(change => computers.some(computer => computer.deviceId !== change.deviceId && computer.told < change.id));
  setSetting(store, 'backupChanges', JSON.stringify({ lastId, changes: pending.slice(-KEPT_BACKUP_CHANGES) }), deviceId);
}

/** Records that the computer `deviceId` changed the backup password or the computer automatic backups are saved to. */
export function recordBackupChange(store: Store, kind: BackupChange['kind'], deviceId: string): void {
  const device = getDevice(store, deviceId);
  if (!device) throw new Error('Unknown device ' + deviceId);
  const { lastId, changes } = read(store);
  const change = { id: lastId + 1, kind, deviceId, deviceName: device.name, changedAt: store.now() };
  write(store, { lastId: change.id, changes: [...changes, change] }, deviceId);
}

/**
 * The changes the computer `deviceId` has not been told of: made on another computer after it
 * paired and after the last change it marked as seen. A computer still paired is named as the
 * device list names it now.
 */
export function unseenBackupChanges(store: Store, deviceId: string): BackupChange[] {
  const device = getDevice(store, deviceId);
  if (!device) throw new Error('Unknown device ' + deviceId);
  const told = toldThrough(store, device);
  return read(store).changes
    .filter(change => change.id > told && change.deviceId !== deviceId)
    .map(change => ({ ...change, deviceName: getDevice(store, change.deviceId)?.name ?? change.deviceName }));
}

export function markBackupChangesSeen(store: Store, deviceId: string, through: number): void {
  const device = getDevice(store, deviceId);
  if (!device) throw new Error('Unknown device ' + deviceId);
  const seen = Math.max(toldThrough(store, device), through);
  store.db.prepare(`INSERT INTO settings(key,value,updated_at,updated_by_device_id) VALUES(?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by_device_id=excluded.updated_by_device_id`)
    .run(seenKey(deviceId), String(seen), store.now(), deviceId);
  write(store, read(store), deviceId);
}
