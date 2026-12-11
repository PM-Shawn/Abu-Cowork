import { describe, expect, it, vi } from 'vitest';
import { Decrypter, Encrypter } from 'age-encryption';
import { createBackupKey, unlockBackupIdentity } from './backupKey';
import { base64ToUint8Array } from '@/utils/base64';
import { open } from '@tauri-apps/plugin-dialog';
import { restoreBackupFromComputer } from './backupCopy';

describe('backup passwords', () => {
  it('requires at least twelve characters when setting a password', async () => {
    await expect(createBackupKey('1234567890😀')).rejects.toThrow(/12/);
  });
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
    // Four scrypt runs at the product work factor in pure JS: 4.5 s alone, over 60 s
    // inside a full verify that shares the CPU with other suites.
  }, 180000);

  it('rejects the wrong password before sending any restore request or file data', async () => {
    const key = await createBackupKey('original backup password');
    const file = {
      size: 4096, read: vi.fn(), format: {
        version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 12, serverId: 'source', originalSize: 4500, entryCount: 1,
      },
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
