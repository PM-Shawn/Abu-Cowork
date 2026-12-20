import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { uint8ArrayToBase64 } from '@/utils/base64';

async function createBackupKey(password: string, scryptWorkFactor?: number) {
  if (Array.from(password).length < 12) throw new Error('A backup password requires at least 12 characters');
  const identity = await generateX25519Identity();
  const encrypter = new Encrypter();
  encrypter.setPassphrase(password);
  if (scryptWorkFactor !== undefined) encrypter.setScryptWorkFactor(scryptWorkFactor);
  return {
    recipient: await identityToRecipient(identity),
    identityFile: uint8ArrayToBase64(await encrypter.encrypt(identity)),
  };
}

async function unlockBackupIdentity(encryptedIdentity: Uint8Array, password: string): Promise<string> {
  const decrypter = new Decrypter();
  decrypter.addPassphrase(password);
  const identity = await decrypter.decrypt(encryptedIdentity, 'text');
  if (!identity.startsWith('AGE-SECRET-KEY-1')) throw new Error('Expected an age X25519 identity');
  await identityToRecipient(identity);
  return identity;
}

export type BackupKeyTask =
  | { kind: 'create'; password: string; scryptWorkFactor?: number }
  | { kind: 'unlock'; password: string; encryptedIdentity: Uint8Array };

export type BackupKey = Awaited<ReturnType<typeof createBackupKey>>;
export type BackupKeyReply = { result: BackupKey | string } | { error: string };

export function handleBackupKeyTask(task: BackupKeyTask): Promise<BackupKeyReply> {
  const calculation = task.kind === 'create'
    ? createBackupKey(task.password, task.scryptWorkFactor)
    : unlockBackupIdentity(task.encryptedIdentity, task.password);
  return calculation.then(result => ({ result }), (error: Error) => ({ error: error.message }));
}
