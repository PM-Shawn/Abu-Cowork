import { describe, expect, it, vi } from 'vitest';
import { open } from '@tauri-apps/plugin-dialog';
import { backupCopyDate, copyLatestBackup, latestBackup, restoreBackupFromComputer, saveManualBackup, uploadUnlockedBackup, writeVerifiedBackup } from './backupCopy';
import type { CloudClient } from './client';

const bytes = new TextEncoder().encode('abc');
const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const backup = { id: 'backup', createdAt: 2, size: 3, sha256 };

function server(download = backup) {
  const call = vi.fn(async (method: string) => {
    if (method === 'backup.list') return { items: [backup] };
    if (method === 'backup.download') return { ...download, transferId: 'transfer', kind: 'backup', offset: 0, fileName: 'backup.abubackup' };
    throw new Error(method);
  });
  return { client: { call } as unknown as Pick<CloudClient, 'call'>, call };
}

function input() {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 1));
      controller.enqueue(bytes.slice(1));
      controller.close();
    },
  });
}

describe('desktop backup copies', () => {
  it('displays a date only for the selected server and device', () => {
    const read = vi.fn((key: string) => key === 'abu-backup-copy:server:device'
      ? JSON.stringify({ directory: '/chosen', enabled: true, copy: { ...backup, name: 'Abu-00000000-0000-4000-8000-000000000001.abubackup' } }) : null);
    expect(backupCopyDate({ serverId: 'server', deviceId: 'device' }, read)).toBe(backup.createdAt);
    expect(backupCopyDate({ serverId: 'other', deviceId: 'device' }, read)).toBeUndefined();
  });
  it('selects the newest server backup only when it is newer than the saved copy', () => {
    const older = { ...backup, id: 'previous', createdAt: 1 };
    expect(latestBackup([backup, older], older)).toEqual(backup);
    expect(latestBackup([backup, older], backup)).toBeUndefined();
  });

  it('commits the write after the size and digest have matched', async () => {
    const close = vi.fn();
    const sink = new WritableStream<Uint8Array>({ close });
    await writeVerifiedBackup(input(), sink, backup);
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([{ ...backup, sha256: '0'.repeat(64) }, { ...backup, size: 4 }])('aborts a corrupt or incomplete copy', async (file) => {
    const abort = vi.fn();
    const close = vi.fn();
    await expect(writeVerifiedBackup(input(), new WritableStream({ abort, close }), file)).rejects.toThrow();
    expect(abort).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps unrelated files and retires a previous copy only if unchanged (unchanged=%s)', async matching => {
    const previous = { ...backup, id: 'previous', createdAt: 1, name: 'last.abubackup' };
    const remove = vi.fn();
    const store = vi.fn();
    const files = {
      create: vi.fn(async () => ({ name: 'new.abubackup', destination: new WritableStream<Uint8Array>() })),
      read: vi.fn(async () => matching ? input() : new Blob(['edited']).stream()),
      remove,
    };
    const { client, call } = server();
    await copyLatestBackup(client, async () => input(), files, previous, store);
    expect(call).toHaveBeenCalledWith('backup.download', { id: 'backup' });
    expect(files.read).toHaveBeenCalledWith('last.abubackup');
    expect(remove.mock.calls).toEqual(matching ? [['last.abubackup']] : []);
    expect(store).toHaveBeenLastCalledWith({ ...backup, name: 'new.abubackup' });
  });

  it('finishes an interrupted rotation on reconnect without downloading twice', async () => {
    const previous = { ...backup, name: 'new.abubackup', pendingRemoval: { name: 'older.abubackup', sha256 } };
    const { client, call } = server();
    const files = { create: vi.fn(), read: async () => input(), remove: vi.fn() };
    const record = vi.fn();
    await copyLatestBackup(client, async () => input(), files, previous, record);
    expect(files.remove).toHaveBeenCalledWith('older.abubackup');
    expect(record).toHaveBeenLastCalledWith({ ...backup, name: 'new.abubackup' });
    expect(call.mock.calls).toEqual([['backup.list', {}]]);
  });

  it('rejects a changed transfer before creating a local file', async () => {
    const { client } = server({ ...backup, sha256: '0'.repeat(64) });
    const files = { create: vi.fn(), read: vi.fn(), remove: vi.fn() };
    const receive = vi.fn();
    await expect(copyLatestBackup(client, receive, files, undefined, vi.fn())).rejects.toThrow();
    expect(receive).not.toHaveBeenCalled();
    expect(files.create).not.toHaveBeenCalled();
  });

  it('publishes a manual backup only after verifying the advertised bytes', async () => {
    const transfer = { ...backup, transferId: 'manual', kind: 'backup', offset: 0, fileName: 'backup.abubackup' };
    const call = vi.fn(async () => transfer);
    const file = { save: vi.fn(), download: vi.fn(async () => bytes) };
    const client = { call } as unknown as Pick<CloudClient, 'call'>;
    await saveManualBackup(client, file);
    expect(call).toHaveBeenCalledWith('backup.create', { clientRequestId: expect.any(String) });
    expect(file.save).toHaveBeenCalledWith(bytes, { id: transfer.id, sha256 });
    file.save.mockClear();
    file.download.mockResolvedValue(new Uint8Array([1, 2, 3]));
    await expect(saveManualBackup(client, file)).rejects.toThrow('SHA-256');
    expect(file.save).not.toHaveBeenCalled();
  });
});

const restoreFormat = { version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 12, serverId: 'source', originalSize: 4500, entryCount: 1 };
const restored = { stage: 'commit', restored: true, verified: true, dataEpoch: 'next' };
const offer = { stage: 'prepare', kind: 'restore', transferId: 'upload-1', offset: 0 };

describe('restoring a selected backup', () => {
  it('checks the saved digest for this path before prompting for the password', async () => {
    const path = '/selected.abubackup';
    localStorage.setItem('abu-backup-sha256:' + path, '0'.repeat(64));
    try {
      vi.mocked(open).mockResolvedValueOnce(path);
      const file = { size: bytes.length, format: restoreFormat, read: input, encryptedIdentity: bytes, upload: vi.fn(), close: vi.fn() };
      const password = vi.fn(async () => null);
      await expect(restoreBackupFromComputer({ call: vi.fn() }, async () => file, password)).rejects.toThrow(/SHA-256/);
      expect(password).not.toHaveBeenCalled();
      expect(file.upload).not.toHaveBeenCalled();
    } finally { localStorage.removeItem('abu-backup-sha256:' + path); }
  });
  it('returns when file selection is cancelled without opening an archive or contacting the server', async () => {
    vi.mocked(open).mockResolvedValueOnce(null);
    const inspect = vi.fn(), password = vi.fn(), call = vi.fn();
    await expect(restoreBackupFromComputer({ call }, inspect, password)).resolves.toBeNull();
    expect(inspect).not.toHaveBeenCalled();
    expect(password).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('rejects a newer file format on the computer before requesting a password or starting an upload', async () => {
    vi.mocked(open).mockResolvedValueOnce('/selected.abubackup');
    const file = { size: 512, read: input, format: { ...restoreFormat, version: 3 }, encryptedIdentity: bytes, upload: vi.fn(), close: vi.fn() };
    const call = vi.fn(), password = vi.fn();
    await expect(restoreBackupFromComputer({ call }, async () => file, password)).rejects.toThrow();
    expect(password).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(file.upload).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
  });

  it('closes the selected file when the password dialog is cancelled', async () => {
    vi.mocked(open).mockResolvedValueOnce('/selected.abubackup');
    const file = { size: 512, read: input, format: restoreFormat, encryptedIdentity: bytes, upload: vi.fn(), close: vi.fn() };
    const call = vi.fn();
    await expect(restoreBackupFromComputer({ call }, async () => file, async () => null)).resolves.toBeNull();
    expect(call).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
  });

  it('requests space before uploading and sends the identity only after upload completion', async () => {
    const call = vi.fn().mockResolvedValueOnce(offer).mockResolvedValueOnce(restored);
    const upload = vi.fn().mockResolvedValue(undefined);
    await expect(uploadUnlockedBackup({ call }, { size: 512, originalSize: 250, upload }, 'identity')).resolves.toEqual(restored);
    expect(call.mock.calls[0]).toEqual(['backup.restore', { stage: 'prepare', size: 512, originalSize: 250, clientRequestId: expect.any(String) }]);
    expect(upload).toHaveBeenCalledWith({ kind: 'restore', transferId: 'upload-1', offset: 0 });
    expect(upload.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[1]);
    expect(call.mock.calls[1]).toEqual(['backup.restore', { stage: 'commit', transferId: 'upload-1', identity: 'identity', clientRequestId: expect.any(String) }]);
  });

  it('does not upload a rejected reservation or commit an interrupted upload', async () => {
    const call = vi.fn().mockRejectedValueOnce(new Error('insufficient space')).mockResolvedValueOnce(offer);
    const upload = vi.fn().mockRejectedValue(new Error('transfer interrupted'));
    await expect(uploadUnlockedBackup({ call }, { size: 512, originalSize: 250, upload }, 'identity')).rejects.toThrow('insufficient space');
    expect(upload).not.toHaveBeenCalled();
    await expect(uploadUnlockedBackup({ call }, { size: 512, originalSize: 250, upload }, 'identity')).rejects.toThrow('transfer interrupted');
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls.map(([, params]) => params.stage)).toEqual(['prepare', 'prepare']);
  });
});
