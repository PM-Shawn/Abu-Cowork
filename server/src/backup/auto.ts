import { RpcErrorCode } from '@abu/protocol';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { RpcFailure } from '../link/rpcFailure';
import type { MethodRouter } from '../link/session';
import { autoCopyDevice, setAutoBackup } from '../daemon/storage';
import type { Store } from '../store/store';
import { getSetting } from '../store/settings';
import { backupEstimate, createBackup, listBackups, removeBackup, setBackupKey, type BackupOptions } from './create';
import { backupBusy, diskAvailable, sha256 } from './format';

export { autoCopyDevice, setAutoBackup };

export function registerBackupSettings(router: MethodRouter, store: Store): void {
  type Challenge = { prior: string; priorEnvelope: string; destination: string; nonce: Buffer; expires: number };
  const challenges = new Map<string, Challenge>();
  router.registerPrepared('backup.setKey', async params => {
    const prior = getSetting(store, 'backupRecipient');
    if (!prior || !('stage' in params)) return;
    const priorEnvelope = getSetting(store, 'backupIdentityFile');
    if (!priorEnvelope) throw new Error('Missing encrypted backup identity');
    const { Encrypter } = await import('age-encryption');
    const encrypt = new Encrypter();
    encrypt.addRecipient(prior);
    const nonce = randomBytes(32);
    const challenge = Buffer.from(await encrypt.encrypt(nonce)).toString('base64');
    return { prior, priorEnvelope, nonce, challenge };
  }, (params, { device }, prepared) => {
    const { recipient, identityFile } = params;
    const prior = getSetting(store, 'backupRecipient');
    const priorEnvelope = getSetting(store, 'backupIdentityFile');
    const destination = sha256(JSON.stringify([recipient, identityFile]));
    if (prior && 'stage' in params) {
      if (!prepared || prepared.prior !== prior || prepared.priorEnvelope !== priorEnvelope) throw new RpcFailure(RpcErrorCode.requestConflict, 'Backup key changed');
      challenges.set(device.deviceId, { prior, priorEnvelope, destination, nonce: prepared.nonce, expires: store.now() + 300_000 });
      return { challenge: prepared.challenge, identityFile: priorEnvelope };
    }
    if (prior) {
      const pending = challenges.get(device.deviceId);
      challenges.delete(device.deviceId);
      const proof = Buffer.from(('proof' in params && params.proof) || '', 'base64');
      if (!pending || pending.prior !== prior || pending.priorEnvelope !== priorEnvelope || pending.destination !== destination ||
        pending.expires <= store.now() || proof.length !== pending.nonce.length || !timingSafeEqual(proof, pending.nonce)) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'Current backup password proof required');
      }
    }
    setBackupKey(store, recipient, identityFile);
    challenges.clear();
    return { ok: true as const };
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
