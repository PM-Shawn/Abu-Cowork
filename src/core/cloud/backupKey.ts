import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { uint8ArrayToBase64 } from '@/utils/base64';

export async function createBackupKey(password: string) {
  if (!password) throw new Error('A backup password is required');
  const identity = await generateX25519Identity();
  const encrypter = new Encrypter();
  encrypter.setPassphrase(password);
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
