import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import { autoCopyDevice, setAutoBackup } from '../daemon/storage';
import type { Store } from '../store/store';
import { backupEstimate, createBackup, listBackups, removeBackup, setBackupKey, type BackupOptions } from './create';
import { backupBusy, diskAvailable } from './format';

export { autoCopyDevice, setAutoBackup };

export function registerBackupSettings(router: MethodRouter, store: Store): void {
  router.register('backup.setKey', ({ recipient, identityFile }) => {
    setBackupKey(store, recipient, identityFile);
    return { ok: true };
  });
  router.register('backup.autoSet', (params, { device }) => {
    if (params.enabled && params.copyToDeviceId !== device.deviceId) throw new RpcFailure(RpcErrorCode.invalidParams, 'Select this computer for automatic backup copies');
    setAutoBackup(store, params.enabled ? device.deviceId : null);
    return { ok: true };
  });
  router.register('backup.list', (_params, { device }) => ({
    items: device.deviceId !== autoCopyDevice(store) ? [] : listBackups(store).map(({ id, createdAt, size, sha256 }) => ({ id, createdAt, size, sha256 })),
  }));
}

export interface AutoBackupOptions extends BackupOptions { timeZone: string; onLowSpace(bytes: number): void }
const active = new WeakSet<Store>();

export async function runAutoBackup(store: Store, options: AutoBackupOptions): Promise<void> {
  if (active.has(store) || backupBusy(store) || !autoCopyDevice(store)) return;
  const now = store.now();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: options.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const part = (name: string) => parts.find(p => p.type === name)!.value;
  const day = [part('year'), part('month'), part('day')].join('-');
  if (Number(part('hour')) < 3) return;
  const claimed = store.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('backupAutoAttemptDay',?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE value<>excluded.value`).run(day, now);
  if (claimed.changes === 0) return;
  active.add(store);
  try {
    const available = options.availableBytes ?? diskAvailable;
    const required = backupEstimate(store);
    let free = available(store.dataDir);
    if (free < required) {
      const oldest = listBackups(store).at(-1);
      if (oldest) removeBackup(store, oldest.id, 'auto');
      free = available(store.dataDir);
    }
    if (free < required) {
      options.onLowSpace(free);
      return;
    }
    await createBackup(store, 'auto', options);
    for (const old of listBackups(store).slice(7)) removeBackup(store, old.id, 'auto');
  } finally { active.delete(store); }
}
