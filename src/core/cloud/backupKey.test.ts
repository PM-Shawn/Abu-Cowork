import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Decrypter, Encrypter, identityToRecipient, type Stanza } from 'age-encryption';
import { createBackupKey, unlockBackupIdentity } from './backupKey';
import { base64ToUint8Array } from '@/utils/base64';
import { restoreBackupFromComputer } from './backupCopy';
import { BackupKeyWorker } from '@/test/backupKeyWorker';

// scrypt at the shipped work factor (2^18) runs in JavaScript and takes seconds, many times more
// under coverage. createBackupKey runs it once in this file; the other identity files are written
// the same way at 2^10, which unlockBackupIdentity reads from the file like any other.
async function stanzasOf(file: Uint8Array): Promise<Stanza[]> {
  let seen: Stanza[] = [];
  const reader = new Decrypter();
  reader.addIdentity({ unwrapFileKey: stanzas => { seen = stanzas; return null; } });
  await expect(reader.decrypt(file)).rejects.toThrow();
  return seen;
}

const terminate = vi.fn();
beforeEach(() => {
  terminate.mockClear();
  vi.stubGlobal('Worker', class extends BackupKeyWorker { terminate = terminate; });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('backup passwords', () => {
  it.each(['error', 'messageerror'] as const)('terminates on %s without deriving a key locally', async event => {
    const encrypt = vi.spyOn(Encrypter.prototype, 'encrypt');
    vi.stubGlobal('Worker', class {
      terminate = terminate;
      onerror!: () => void;
      onmessageerror!: () => void;
      postMessage() { this[`on${event}`](); }
    });
    await expect(createBackupKey('original password', 10)).rejects.toThrow();
    expect(terminate).toHaveBeenCalledOnce();
    expect(encrypt).not.toHaveBeenCalled();
  });

  it('requires at least twelve characters when setting a password', async () => {
    await expect(createBackupKey('1234567890😀')).rejects.toThrow('A backup password requires at least 12 characters');
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('stores a fresh identity under the password alone, at scrypt work factor 2^18', async () => {
    const key = await createBackupKey('original password');
    expect(terminate).toHaveBeenCalledOnce();
    expect(Object.keys(key).sort()).toEqual(['identityFile', 'recipient']);
    const stanzas = await stanzasOf(base64ToUint8Array(key.identityFile));
    expect(stanzas.map(stanza => [stanza.args[0], stanza.args[2]])).toEqual([['scrypt', '18']]);
  }, 60000);

  it('keeps each generation readable with its own password', async () => {
    const first = await createBackupKey('original password', 10);
    const second = await createBackupKey('replacement password', 10);
    expect(Object.keys(first).sort()).toEqual(['identityFile', 'recipient']);
    expect(second.recipient).not.toBe(first.recipient);
    const encryptedIdentity = base64ToUint8Array(first.identityFile);
    expect((await stanzasOf(encryptedIdentity)).map(stanza => stanza.args[2])).toEqual(['10']);
    const replacement = base64ToUint8Array(second.identityFile);
    await expect(unlockBackupIdentity(replacement, 'original password')).rejects.toThrow("no identity matched any of the file's recipients");
    expect(terminate).toHaveBeenCalledTimes(3);
    expect(await identityToRecipient(await unlockBackupIdentity(replacement, 'replacement password'))).toBe(second.recipient);
    await expect(unlockBackupIdentity(encryptedIdentity, 'replacement password')).rejects.toThrow();
    const identity = await unlockBackupIdentity(encryptedIdentity, 'original password');
    expect(await identityToRecipient(identity)).toBe(first.recipient);
    const writer = new Encrypter();
    writer.addRecipient(await identityToRecipient(identity));
    const reader = new Decrypter();
    reader.addIdentity(identity);
    await expect(reader.decrypt(await writer.encrypt('saved work'), 'text')).resolves.toBe('saved work');
  });

  it('rejects the wrong password before sending any restore request or file data', async () => {
    const key = await createBackupKey('original backup password', 10);
    const file = {
      clientRequestId: '00000000-0000-4000-8000-000000000002',
      commitRequestId: '00000000-0000-4000-8000-000000000003',
      path: '/selected.abubackup', sha256: '0'.repeat(64), size: 4096, format: {
        version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 12, serverId: 'source', originalSize: 4500, entryCount: 1,
      },
      encryptedIdentity: base64ToUint8Array(key.identityFile), upload: vi.fn(), close: vi.fn(),
    };
    const call = vi.fn();
    await expect(restoreBackupFromComputer({ call, hello: null }, async () => file, async () => 'wrong password')).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    expect(file.upload).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
    expect(file.close).toHaveBeenCalledWith(null);
  });
});
