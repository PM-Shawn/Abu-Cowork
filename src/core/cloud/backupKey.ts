import { Decrypter } from 'age-encryption';
import { base64ToUint8Array, uint8ArrayToBase64 } from '@/utils/base64';
import type { BackupKey, BackupKeyReply, BackupKeyTask } from './backupKeyTask';
import type { CloudClient } from './client';

function runTask(task: Extract<BackupKeyTask, { kind: 'create' }>): Promise<BackupKey>;
function runTask(task: Extract<BackupKeyTask, { kind: 'unlock' }>): Promise<string>;
async function runTask(task: BackupKeyTask): Promise<BackupKey | string> {
  const worker = new Worker(new URL('./backupKey.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<BackupKey | string>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<BackupKeyReply>) => {
      if ('error' in data) reject(new Error(data.error));
      else resolve(data.result);
    };
    worker.onerror = worker.onmessageerror = () => reject(new Error('Backup key worker failed'));
    worker.postMessage(task);
  }).finally(() => worker.terminate());
}

export function createBackupKey(password: string, scryptWorkFactor?: number) {
  return runTask({ kind: 'create', password, scryptWorkFactor });
}

export function unlockBackupIdentity(encryptedIdentity: Uint8Array, password: string) {
  return runTask({ kind: 'unlock', encryptedIdentity, password });
}

export async function setComputerBackupPassword(
  connection: Pick<CloudClient, 'call'>, password: string, requestOldPassword: () => Promise<string | null>,
  steps?: {
    beforeRequest(stage: 'challenge' | 'proof'): boolean;
    onIdentityCheck(active: boolean): void;
  },
): Promise<boolean> {
  const key = await createBackupKey(password);
  // The first request installs the key when the server has none.
  if (steps && !steps.beforeRequest('challenge')) return false;
  const offer = await connection.call('backup.setKey', { ...key, stage: 'challenge', clientRequestId: crypto.randomUUID() });
  if ('ok' in offer) return true;
  const old = await requestOldPassword();
  if (old === null) return false;
  steps?.onIdentityCheck(true);
  const identity = await unlockBackupIdentity(base64ToUint8Array(offer.identityFile), old);
  const decrypt = new Decrypter();
  decrypt.addIdentity(identity);
  const nonce = await decrypt.decrypt(base64ToUint8Array(offer.challenge));
  if (nonce.length !== 32) throw new Error('Invalid backup key challenge');
  steps?.onIdentityCheck(false);
  if (steps && !steps.beforeRequest('proof')) return false;
  const result = await connection.call('backup.setKey', { ...key, proof: uint8ArrayToBase64(nonce), clientRequestId: crypto.randomUUID() });
  if (!('ok' in result)) throw new Error('Missing backup key confirmation');
  return true;
}
