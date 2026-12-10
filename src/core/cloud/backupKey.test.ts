import { describe, expect, it, vi } from 'vitest';
import { Decrypter, Encrypter } from 'age-encryption';
import { createBackupKey, unlockBackupIdentity } from './backupKey';
import { base64ToUint8Array } from '@/utils/base64';
import { open } from '@tauri-apps/plugin-dialog';
import { restoreBackupFromComputer } from './backupCopy';

describe('backup passwords', () => {
  it('keeps each generation readable with its own password', async () => {
    const first = await createBackupKey('original password');
    const second = await createBackupKey('replacement password');
    expect(Object.keys(first).sort()).toEqual(['identityFile', 'recipient']);
    expect(second.recipient).not.toBe(first.recipient);
    const encryptedIdentity = base64ToUint8Array(first.identityFile);
    await expect(unlockBackupIdentity(encryptedIdentity, 'replacement password')).rejects.toThrow();
    const identity = await unlockBackupIdentity(encryptedIdentity, 'original password');
    const writer = new Encrypter();
    writer.addRecipient(first.recipient);
    const reader = new Decrypter();
    reader.addIdentity(identity);
    await expect(reader.decrypt(await writer.encrypt('saved work'), 'text')).resolves.toBe('saved work');
  }, 60000);

  it('rejects the wrong password before sending any restore request or file data', async () => {
    const key = await createBackupKey('original backup password');
    const file = {
      size: 4096, format: { version: 1, createdAt: 12, serverId: 'source', originalSize: 250 },
      encryptedIdentity: base64ToUint8Array(key.identityFile), upload: vi.fn(), close: vi.fn(),
    };
    vi.mocked(open).mockResolvedValueOnce('/selected.abubackup');
    const call = vi.fn();
    await expect(restoreBackupFromComputer({ call }, async () => file, async () => 'wrong password')).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    expect(file.upload).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
  }, 60000);
});
