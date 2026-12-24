import { RpcErrorCode } from '@abu/protocol';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { RpcFailure } from '../link/rpcFailure';
import { requireDesktop } from '../link/requireDesktop';
import type { MethodRouter } from '../link/session';
import { autoCopyDevice, setAutoBackup } from '../daemon/storage';
import type { Store } from '../store/store';
import { getSetting } from '../store/settings';
import {
  backupEstimate, createBackup, listBackups, pruneAutoBackups, removeBackup, setBackupKey, type BackupDownloads, type BackupOptions,
} from './create';
import { diskAvailable, sha256 } from './format';
import { backupBusy } from './operation';
import { markBackupChangesSeen, recordBackupChange, unseenBackupChanges } from './changes';
import { grantTaskFolders } from '../env/taskFolders';

export { autoCopyDevice, setAutoBackup };

export function registerBackupSettings(router: MethodRouter, store: Store): void {
  type Challenge = { prior: string; priorEnvelope: string; destination: string; nonce: Buffer; expires: number; replaced: boolean };
  const challenges = new Map<string, Challenge>();
  router.registerPrepared('backup.setKey', async (params, context) => {
    requireDesktop(context);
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
  }, (params, context, prepared) => {
    const device = requireDesktop(context);
    const { recipient, identityFile } = params;
    const prior = getSetting(store, 'backupRecipient');
    const priorEnvelope = getSetting(store, 'backupIdentityFile');
    const destination = sha256(JSON.stringify([recipient, identityFile]));
    const now = store.now();
    for (const [id, pending] of challenges) {
      if (pending.expires <= now) challenges.delete(id);
    }
    if (prior && 'stage' in params) {
      if (!prepared || prepared.prior !== prior || prepared.priorEnvelope !== priorEnvelope) throw new RpcFailure(RpcErrorCode.requestConflict, 'Backup key changed');
      challenges.set(device, { prior, priorEnvelope, destination, nonce: prepared.nonce, expires: now + 300_000, replaced: false });
      return { challenge: prepared.challenge, identityFile: priorEnvelope };
    }
    if (prior || 'proof' in params) {
      const pending = challenges.get(device);
      challenges.delete(device);
      const proof = Buffer.from(('proof' in params && params.proof) || '', 'base64');
      if (!pending || pending.destination !== destination || proof.length !== pending.nonce.length || !timingSafeEqual(proof, pending.nonce)) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'Current backup password proof required');
      }
      if (pending.replaced || pending.prior !== prior || pending.priorEnvelope !== priorEnvelope) {
        throw new RpcFailure(RpcErrorCode.requestConflict, 'Backup key changed');
      }
    }
    setBackupKey(store, recipient, identityFile);
    // The other computers are told once that later backups use the new password.
    if (prior) recordBackupChange(store, 'passphrase', device);
    // A valid outstanding proof can explain the conflict, even if the original key returns.
    for (const pending of challenges.values()) pending.replaced = true;
    return { ok: true as const };
  });
  router.register('backup.autoSet', (params, context) => {
    const device = requireDesktop(context);
    if (params.enabled && params.copyToDeviceId !== device) throw new RpcFailure(RpcErrorCode.invalidParams, 'Select this computer for automatic backup copies');
    setAutoBackup(store, params.enabled ? device : null);
    return { ok: true };
  });
  router.register('backup.changes.list', (_params, context) => ({ items: unseenBackupChanges(store, requireDesktop(context)) }));
  router.register('backup.changes.seen', ({ through }, context) => {
    markBackupChangesSeen(store, requireDesktop(context), through);
    return { ok: true };
  });
  router.register('backup.list', (_params, context) => ({
    items: requireDesktop(context) !== autoCopyDevice(store) ? [] : listBackups(store).map(({ id, createdAt, sequence, size, sha256 }) => ({ id, createdAt, sequence, size, sha256 })),
  }));
}

export interface AutoBackupOptions extends BackupOptions {
  timeZone: string;
  /** The downloads of stored archives: an archive one of them holds is not removed. */
  downloads: BackupDownloads;
  onLowSpace(bytes: number): void;
  /** The day's last attempt failed; no further attempt is made that day. */
  onFailed(): void;
}
const active = new WeakSet<Store>();
const attemptsPerDay = 3;
const retryAfterMs = 3_600_000;
// `backupAutoAttemptDay` holds the attempts of the latest day with one; `done` once a backup was written.
const attemptDay = z.strictObject({ day: z.string(), attempts: z.int().min(1).max(attemptsPerDay), lastAttemptAt: z.int(), done: z.boolean() });

export async function runAutoBackup(store: Store, options: AutoBackupOptions): Promise<void> {
  if (active.has(store) || backupBusy(store) || !autoCopyDevice(store)) return;
  const now = store.now();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: options.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const part = (name: string) => parts.find(p => p.type === name)!.value;
  const day = [part('year'), part('month'), part('day')].join('-');
  if (Number(part('hour')) < 3) return;
  const read = () => {
    const stored = store.db.prepare("SELECT value FROM settings WHERE key='backupAutoAttemptDay'").get()?.value;
    const state = typeof stored === 'string' ? attemptDay.parse(JSON.parse(stored)) : undefined;
    return state?.day === day ? state : undefined;
  };
  const write = (state: z.infer<typeof attemptDay>) => store.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('backupAutoAttemptDay',?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(JSON.stringify(state), now);
  const today = read();
  if (today && (today.done || today.attempts >= attemptsPerDay || now - today.lastAttemptAt < retryAfterMs)) return;
  // The attempt is counted before it starts, so one that ends the process also counts.
  const attempt = { day, attempts: (today?.attempts ?? 0) + 1, lastAttemptAt: now, done: false };
  write(attempt);
  active.add(store);
  let written = false;
  try {
    const available = options.availableBytes ?? diskAvailable;
    await grantTaskFolders(store.dataDir);
    const required = backupEstimate(store);
    let free = available(store.dataDir);
    // Only the day's first attempt makes room, so retries never remove more than one old backup;
    // an archive a computer may still download is passed over.
    if (free < required && attempt.attempts === 1) {
      const oldest = listBackups(store).reverse().find(backup => !options.downloads.storedInUse(backup.id));
      if (oldest) removeBackup(store, oldest.id, 'auto');
      free = available(store.dataDir);
    }
    if (free < required) {
      options.onLowSpace(free);
      return;
    }
    await createBackup(store, 'auto', options);
    pruneAutoBackups(store, options.downloads);
    write({ ...attempt, done: true });
    written = true;
  } finally {
    active.delete(store);
    if (!written && attempt.attempts === attemptsPerDay) options.onFailed();
  }
}
