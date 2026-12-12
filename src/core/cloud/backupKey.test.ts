import { describe, expect, it, vi } from 'vitest';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient, type Stanza } from 'age-encryption';
import { createBackupKey, unlockBackupIdentity } from './backupKey';
import { base64ToUint8Array } from '@/utils/base64';
import { open } from '@tauri-apps/plugin-dialog';
import { restoreBackupFromComputer } from './backupCopy';

// scrypt at the shipped work factor (2^18) runs in JavaScript and takes seconds, many times more
// under coverage. createBackupKey runs it once in this file; the other identity files are written
// the same way at 2^10, which unlockBackupIdentity reads from the file like any other.
async function identityFileAt2To10(password: string): Promise<{ identity: string; identityFile: Uint8Array }> {
  const identity = await generateX25519Identity();
  const encrypter = new Encrypter();
  encrypter.setPassphrase(password);
  encrypter.setScryptWorkFactor(10);
  return { identity, identityFile: await encrypter.encrypt(identity) };
}

async function stanzasOf(file: Uint8Array): Promise<Stanza[]> {
  let seen: Stanza[] = [];
  const reader = new Decrypter();
  reader.addIdentity({ unwrapFileKey: stanzas => { seen = stanzas; return null; } });
  await expect(reader.decrypt(file)).rejects.toThrow();
  return seen;
}

describe('backup passwords', () => {
  it('requires at least twelve characters when setting a password', async () => {
    await expect(createBackupKey('1234567890😀')).rejects.toThrow(/12/);
  });

  it('stores a fresh identity under the password alone, at scrypt work factor 2^18', async () => {
    const key = await createBackupKey('original password');
    expect(Object.keys(key).sort()).toEqual(['identityFile', 'recipient']);
    const stanzas = await stanzasOf(base64ToUint8Array(key.identityFile));
    expect(stanzas.map(stanza => [stanza.args[0], stanza.args[2]])).toEqual([['scrypt', '18']]);
  }, 60000);

  it('keeps each generation readable with its own password', async () => {
    const first = await identityFileAt2To10('original password');
    const second = await identityFileAt2To10('replacement password');
    await expect(unlockBackupIdentity(first.identityFile, 'replacement password')).rejects.toThrow();
    await expect(unlockBackupIdentity(second.identityFile, 'original password')).rejects.toThrow();
    const identity = await unlockBackupIdentity(first.identityFile, 'original password');
    expect(identity).toBe(first.identity);
    await expect(unlockBackupIdentity(second.identityFile, 'replacement password')).resolves.toBe(second.identity);
    const writer = new Encrypter();
    writer.addRecipient(await identityToRecipient(identity));
    const reader = new Decrypter();
    reader.addIdentity(identity);
    await expect(reader.decrypt(await writer.encrypt('saved work'), 'text')).resolves.toBe('saved work');
  });

  it('rejects the wrong password before sending any restore request or file data', async () => {
    const key = await identityFileAt2To10('original backup password');
    const file = {
      size: 4096, read: vi.fn(), format: {
        version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 12, serverId: 'source', originalSize: 4500, entryCount: 1,
      },
      encryptedIdentity: key.identityFile, upload: vi.fn(), close: vi.fn(),
    };
    vi.mocked(open).mockResolvedValueOnce('/selected.abubackup');
    const call = vi.fn();
    await expect(restoreBackupFromComputer({ call }, async () => file, async () => 'wrong password')).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    expect(file.upload).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
  });
});
