import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { base64ToUint8Array, uint8ArrayToBase64 } from '@/utils/base64';
import type { CloudClient } from './client';

export async function createBackupKey(password: string, scryptWorkFactor?: number) {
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

export async function unlockBackupIdentity(encryptedIdentity: Uint8Array, password: string): Promise<string> {
  const decrypter = new Decrypter();
  decrypter.addPassphrase(password);
  const identity = await decrypter.decrypt(encryptedIdentity, 'text');
  if (!identity.startsWith('AGE-SECRET-KEY-1')) throw new Error('Expected an age X25519 identity');
  await identityToRecipient(identity);
  return identity;
}

export async function setComputerBackupPassword(
  connection: Pick<CloudClient, 'call'>, password: string, requestOldPassword: () => Promise<string | null>,
): Promise<boolean> {
  const key = await createBackupKey(password);
  const offer = await connection.call('backup.setKey', { ...key, stage: 'challenge', clientRequestId: crypto.randomUUID() });
  if ('ok' in offer) return true;
  const old = await requestOldPassword();
  if (old === null) return false;
  const identity = await unlockBackupIdentity(base64ToUint8Array(offer.identityFile), old);
  const decrypt = new Decrypter();
  decrypt.addIdentity(identity);
  const nonce = await decrypt.decrypt(base64ToUint8Array(offer.challenge));
  if (nonce.length !== 32) throw new Error('Invalid backup key challenge');
  const result = await connection.call('backup.setKey', { ...key, proof: uint8ArrayToBase64(nonce), clientRequestId: crypto.randomUUID() });
  if (!('ok' in result)) throw new Error('Missing backup key confirmation');
  return true;
}
