import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import { boundRequests } from '@/test/cloudRequests';
import {
  backupCopyDate, configureAutomaticBackup, confirmSavedBackups, copyLatestBackup, latestBackup, observeBackupConnection, restoreBackupFromComputer,
  saveBackupToComputer, uploadUnlockedBackup,
} from './backupCopy';
import { CloudHostError } from './bridge';
import { CloudDisconnectedError, CloudRpcError, type CloudClient } from './client';
import type { CloudConnection } from './connection';

const bytes = new TextEncoder().encode('abc');
const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const backup = { id: 'backup', createdAt: 2, sequence: 2, size: 3, sha256 };
const computer = { serverId: 'server', deviceId: 'device' };
const line = { ...computer, dataEpoch: 'epoch-1' };
/** Where the reports of saved backups the server has not answered yet are kept for `computer`. */
const pendingKey = 'abu-backup-saved-pending:server:device';
const savedOnDisk = async (action: string) => ({ ok: true, value: action === 'backup.choose'
  ? { token: 'chosen', path: '/chosen/Abu.abubackup' } : { name: 'Abu.abubackup', path: '/chosen/Abu.abubackup' } });
const forgetBackup = () => {
  localStorage.removeItem('abu-backup-id-sha256:backup');
  localStorage.removeItem('abu-backup-sha256:/chosen/Abu.abubackup');
};

function server(download = backup) {
  const call = vi.fn(async (method: string) => {
    if (method === 'backup.list') return { items: [backup] };
    if (method === 'backup.download') return { ...download, transferId: 'transfer', kind: 'backup', offset: 0, fileName: 'backup.abubackup' };
    throw new Error(method);
  });
  return { client: { call } as unknown as Pick<CloudClient, 'call'>, call };
}

describe('automatic copies on this computer', () => {
  const advance = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * 60_000);
  const steps = { prepare: async () => true, paired: () => true, check: () => {} };
  beforeEach(() => {
    vi.useFakeTimers({ now: 1000 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => Promise<unknown>) => run() } });
    localStorage.setItem('abu-backup-copy:server:device', JSON.stringify({ directory: '/chosen', token: 'auto', enabled: true }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useToastStore.setState({ toasts: [] });
  });

  function automatic() {
    const snapshot = { status: 'connected', revision: 1, server: { ...computer }, dataEpoch: line.dataEpoch };
    const listeners = new Set<() => void>();
    const list = vi.fn(async () => ({ items: [] as (typeof backup)[] }));
    const host = vi.fn(async (_action: string, request: { name?: string }) => ({ ok: true, value: {
      path: '/chosen', token: 'auto', name: request.name ?? 'Abu-00000000-0000-4000-8000-000000000001.abubackup',
    } }));
    vi.stubGlobal('__ABU_SHELL__', { cloud: host });
    const call = vi.fn(async (method: string) => {
      if (method === 'backup.list') return list();
      if (method === 'backup.autoSet') return { ok: true };
      return server().call(method);
    });
    const connection = { on: () => ({ call }), getSnapshot: () => snapshot, onEvent: () => () => {},
      subscribe: (listener: () => void) => listeners.add(listener) } as unknown as CloudConnection;
    const signal = () => { listeners.forEach(listener => listener()); };
    const start = async () => {
      observeBackupConnection(connection);
      observeBackupConnection(connection);
      expect(listeners.size).toBe(1);
      await advance(0);
    };
    return { snapshot, list, host, call, start, signal, connection };
  }

  it('checks hourly without overlapping and completes despite a failed second digest write', async () => {
    const { list, start, host } = automatic();
    const pending = Promise.withResolvers<{ items: (typeof backup)[] }>();
    list.mockReturnValueOnce(pending.promise);
    await start();
    await advance(120);
    expect(list).toHaveBeenCalledOnce();
    pending.resolve({ items: [] });
    await advance(0);
    list.mockResolvedValueOnce({ items: [backup] });
    const write = localStorage.setItem.bind(localStorage);
    let writes = 0;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('abu-backup-') && key.includes('sha256:') && ++writes === 2) {
        throw new DOMException('/private/client/secret.abubackup', 'QuotaExceededError');
      }
      write(key, value);
    });
    await advance(60);
    expect(list).toHaveBeenCalledTimes(2);
    expect(host).toHaveBeenCalledOnce();
    expect(backupCopyDate(computer)).toBe(2);
    const log = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(log).toContain('QuotaExceededError');
    expect(log).not.toMatch(/private|secret|client|chosen|abu-backup/);
  });

  it('finishes an immediate copy even if its second digest write fails', async () => {
    const { list, start } = automatic();
    list.mockResolvedValueOnce({ items: [backup] });
    const write = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('abu-backup-sha256:')) throw new DOMException('/private/client/secret.abubackup', 'QuotaExceededError');
      write(key, value);
    });
    await start();
    expect(backupCopyDate(computer)).toBe(2);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(/private|client|secret|chosen|abu-backup/);
  });

  it('retries at 1, 5 and 15 minutes, then returns to hourly after success', async () => {
    const { list, start } = automatic();
    for (const code of ['unreachable', 'closed', 'ENOSPC']) list.mockRejectedValueOnce(new CloudHostError(code, '/secret'));
    await start();
    let calls = 1;
    for (const minutes of [1, 5, 15, 60]) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(list).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(list).toHaveBeenCalledTimes(++calls);
    }
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('/secret');
  });

  it('notifies once through hourly failures and reconnects until a success', async () => {
    const { list, snapshot, start, signal } = automatic();
    const notify = vi.spyOn(useToastStore.getState(), 'addToast');
    list.mockRejectedValue(new CloudHostError('closed', 'secret'));
    await start();
    await advance(21);
    expect(notify).toHaveBeenCalledOnce();
    await advance(120);
    expect(list).toHaveBeenCalledTimes(6);
    snapshot.revision++;
    signal();
    await advance(21);
    expect(list).toHaveBeenCalledTimes(10);
    expect(notify).toHaveBeenCalledOnce();
    list.mockResolvedValueOnce({ items: [] });
    await advance(141);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it.each(['offline', 'server', 'device', 'disable'])('cancels waiting after %s', async kind => {
    const { list, snapshot, start, signal, connection } = automatic();
    await start();
    expect(vi.getTimerCount()).toBe(1);
    if (kind === 'offline') snapshot.status = 'offline';
    if (kind === 'device') snapshot.server.deviceId = 'different';
    if (kind === 'server') snapshot.server.serverId = 'different';
    if (kind === 'disable') await configureAutomaticBackup(connection, line, false, '', steps);
    signal();
    expect(vi.getTimerCount()).toBe(0);
    await advance(120);
    expect(list).toHaveBeenCalledOnce();
    snapshot.server = { ...computer };
    snapshot.status = 'connected';
    if (kind === 'disable') await configureAutomaticBackup(connection, line, true, '', steps);
    else signal();
    await advance(0);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('rechecks the active connection after waiting for the directory lock', async () => {
    const { list, snapshot, start } = automatic();
    const locked = Promise.withResolvers<void>();
    vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => Promise<unknown>) => {
      await locked.promise;
      return run();
    } } });
    await start();
    snapshot.server = { ...computer, deviceId: 'new' };
    locked.resolve();
    await advance(0);
    expect(list).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops replaying saved reports after the connection changes', async () => {
    const { snapshot, start, call } = automatic();
    localStorage.removeItem('abu-backup-copy:server:device');
    localStorage.setItem(pendingKey, JSON.stringify(['first', 'second']));
    call.mockImplementation(async () => { snapshot.revision++; return { ok: true }; });
    await start();
    expect(call).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual(['second']);
  });

  it('checks the revision when a list finishes', async () => {
    const { list, start, snapshot, call } = automatic();
    list.mockImplementationOnce(async () => { snapshot.revision++; return { items: [backup] }; });
    await start();
    expect(call).not.toHaveBeenCalledWith('backup.download', expect.anything());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('desktop backup copies', () => {
  it('displays a date only for the selected server and device', () => {
    const read = vi.fn((key: string) => key === 'abu-backup-copy:server:device'
      ? JSON.stringify({ directory: '/chosen', token: 'chosen', enabled: true, copy: { ...backup, name: 'Abu-00000000-0000-4000-8000-000000000001.abubackup' } }) : null);
    expect(backupCopyDate({ serverId: 'server', deviceId: 'device' }, read)).toBe(backup.createdAt);
    expect(backupCopyDate({ serverId: 'other', deviceId: 'device' }, read)).toBeUndefined();
  });
  it('selects the newest server backup only when it is newer than the saved copy', () => {
    const older = { ...backup, id: 'previous', createdAt: 1, sequence: 1 };
    expect(latestBackup([backup, older], older)).toEqual(backup);
    expect(latestBackup([backup, older], backup)).toBeUndefined();
  });

  it('takes a backup made after the server clock was set back, by its number', () => {
    // The copy was made on 15 December; the clock then read 8 December when the newer backup was made.
    const saved = { ...backup, id: 'saved', createdAt: 1_797_292_800_000, sequence: 7 };
    const made = { ...backup, id: 'made', createdAt: 1_796_688_000_000, sequence: 8 };
    expect(latestBackup([made], saved)).toEqual(made);
  });

  it('passes the previous copy and its digest to the host after receiving the newer copy', async () => {
    const previous = { ...backup, id: 'previous', createdAt: 1, sequence: 1, name: 'last.abubackup' };
    const remove = vi.fn();
    const store = vi.fn();
    const { client, call } = server();
    await copyLatestBackup(client, async () => ({ name: 'new.abubackup' }), remove, previous, store);
    expect(call).toHaveBeenCalledWith('backup.download', { id: 'backup' });
    expect(remove.mock.calls).toEqual([['last.abubackup', sha256]]);
    expect(store).toHaveBeenLastCalledWith({ ...backup, name: 'new.abubackup' });
  });

  it('finishes an interrupted rotation on reconnect without downloading twice', async () => {
    const previous = { ...backup, name: 'new.abubackup', pendingRemoval: { name: 'older.abubackup', sha256 } };
    const { client, call } = server();
    const remove = vi.fn();
    const record = vi.fn();
    await copyLatestBackup(client, vi.fn(), remove, previous, record);
    expect(remove).toHaveBeenCalledWith('older.abubackup', sha256);
    expect(record).toHaveBeenLastCalledWith({ ...backup, name: 'new.abubackup' });
    expect(call.mock.calls).toEqual([['backup.list', {}]]);
  });

  it('tells the server a backup is saved only once the file is in place', async () => {
    const transfer = { ...backup, transferId: 'transfer', kind: 'backup', offset: 0, fileName: 'backup.abubackup' };
    const call = vi.fn(async (method: string) => method === 'backup.create' ? transfer : { ok: true });
    const client = { call } as unknown as Pick<CloudClient, 'call'>;
    const host = vi.fn(async (action: string) => action === 'backup.choose'
      ? { ok: true, value: { token: 'chosen', path: '/chosen/Abu.abubackup' } }
      : { ok: false, error: { code: 'EIO', message: 'The disk refused the write' } });
    vi.stubGlobal('__ABU_SHELL__', { cloud: host });
    try {
      await expect(saveBackupToComputer(client, computer, 'Save')).rejects.toThrow('The disk refused the write');
      expect(call.mock.calls.map(([method]) => method)).toEqual(['backup.create']);
      expect(localStorage.getItem(pendingKey)).toBeNull();
      host.mockImplementation(savedOnDisk);
      await saveBackupToComputer(client, computer, 'Save');
      expect(call).toHaveBeenLastCalledWith('backup.saved', { id: 'backup' });
      expect(localStorage.getItem(pendingKey)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      forgetBackup();
    }
  });

  it('sends the report of a saved backup again on the next connection when the request or its answer was lost', async () => {
    const transfer = { ...backup, transferId: 'transfer', kind: 'backup', offset: 0, fileName: 'backup.abubackup' };
    let lost: Error | undefined = new CloudDisconnectedError();
    const call = vi.fn(async (method: string) => {
      if (method === 'backup.create') return transfer;
      if (lost) throw lost;
      return { ok: true };
    });
    const client = { call } as unknown as Pick<CloudClient, 'call'>;
    vi.stubGlobal('__ABU_SHELL__', { cloud: vi.fn(savedOnDisk) });
    try {
      // The file is in place: a report lost with the connection is no failure of the save.
      await saveBackupToComputer(client, computer, 'Save');
      expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual(['backup']);
      // The server took the report and its answer was lost: the next connection sends it again.
      lost = new CloudHostError('closed', 'The connection closed');
      await confirmSavedBackups(client, computer);
      expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual(['backup']);
      lost = undefined;
      const listeners: (() => void)[] = [];
      const getSnapshot = () => ({ status: 'connected', server: { ...computer, name: 'Server' }, dataEpoch: 'epoch-1' });
      const connection = {
        ...boundRequests(getSnapshot, call), subscribe: (listener: () => void) => { listeners.push(listener); return () => {}; },
        getSnapshot, onEvent: () => () => {},
      } as unknown as CloudConnection;
      observeBackupConnection(connection);
      await vi.waitFor(() => expect(localStorage.getItem(pendingKey)).toBeNull());
      expect(call.mock.calls.filter(([method]) => method === 'backup.saved')).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
      localStorage.removeItem(pendingKey);
      forgetBackup();
    }
  });

  it('keeps the report of a saved backup the server could not take during its maintenance, and sends it on the next connection', async () => {
    const transfer = { ...backup, transferId: 'transfer', kind: 'backup', offset: 0, fileName: 'backup.abubackup' };
    let maintenance = true;
    const call = vi.fn(async (method: string) => {
      if (method === 'backup.create') return transfer;
      if (maintenance) throw new CloudRpcError(RpcErrorCode.maintenance, 'Server maintenance in progress');
      return { ok: true };
    });
    const client = { call } as unknown as Pick<CloudClient, 'call'>;
    useToastStore.setState({ toasts: [] });
    vi.stubGlobal('__ABU_SHELL__', { cloud: vi.fn(savedOnDisk) });
    try {
      await saveBackupToComputer(client, computer, 'Save');
      expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual(['backup']);
      await confirmSavedBackups(client, computer);
      expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual(['backup']);
      expect(useToastStore.getState().toasts).toEqual([]);
      maintenance = false;
      await confirmSavedBackups(client, computer);
      expect(localStorage.getItem(pendingKey)).toBeNull();
      expect(call.mock.calls.filter(([method]) => method === 'backup.saved')).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
      localStorage.removeItem(pendingKey);
      forgetBackup();
    }
  });

  it('tells the user once when the server refuses a report sent again, and stops sending it', async () => {
    setLanguage('zh-CN');
    useToastStore.setState({ toasts: [] });
    localStorage.setItem(pendingKey, JSON.stringify(['backup']));
    const call = vi.fn(async () => { throw new CloudRpcError(RpcErrorCode.notFound, 'Unknown backup'); });
    try {
      await confirmSavedBackups({ call } as unknown as Pick<CloudClient, 'call'>, computer);
      expect(localStorage.getItem(pendingKey)).toBeNull();
      expect(useToastStore.getState().toasts.map(({ type, title }) => ({ type, title })))
        .toEqual([{ type: 'error', title: '备份已保存到电脑，但服务器没有接受这次保存的确认。服务器上的这份备份会在完成一天后删除。' }]);
    } finally {
      setLanguage('system');
      localStorage.removeItem(pendingKey);
    }
  });

  it('rejects a changed transfer before creating a local file', async () => {
    const { client } = server({ ...backup, sha256: '0'.repeat(64) });
    const receive = vi.fn();
    await expect(copyLatestBackup(client, receive, vi.fn(), undefined, vi.fn())).rejects.toThrow();
    expect(receive).not.toHaveBeenCalled();
  });
});

const restoreFormat = { version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 12, serverId: 'source', originalSize: 4500, entryCount: 1 };
const restored = { stage: 'commit', restored: true, verified: true, dataEpoch: 'next' };
const offer = { stage: 'prepare', kind: 'restore', transferId: 'upload-1', offset: 0 };
const clientRequestId = '00000000-0000-4000-8000-000000000002';
const commitRequestId = '00000000-0000-4000-8000-000000000003';
const requests = { clientRequestId, commitRequestId };

describe('restoring a selected backup', () => {
  it('checks the saved digest for this path before prompting for the password', async () => {
    const path = '/selected.abubackup';
    localStorage.setItem('abu-backup-sha256:' + path, '0'.repeat(64));
    try {
      const file = { ...requests, path, sha256, size: bytes.length, format: restoreFormat, encryptedIdentity: bytes, upload: vi.fn(), close: vi.fn() };
      const password = vi.fn(async () => null);
      await expect(restoreBackupFromComputer({ call: vi.fn(), hello: null }, async () => file, password)).rejects.toThrow(/SHA-256/);
      expect(password).not.toHaveBeenCalled();
      expect(file.upload).not.toHaveBeenCalled();
    } finally { localStorage.removeItem('abu-backup-sha256:' + path); }
  });
  it('returns when file selection is cancelled without opening an archive or contacting the server', async () => {
    const password = vi.fn(), call = vi.fn();
    await expect(restoreBackupFromComputer({ call, hello: null }, async () => null, password)).resolves.toBeNull();
    expect(password).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('rejects a newer file format on the computer before requesting a password or starting an upload', async () => {
    const file = { ...requests, path: '/selected.abubackup', sha256, size: 512, format: { ...restoreFormat, version: 3 }, encryptedIdentity: bytes, upload: vi.fn(), close: vi.fn() };
    const call = vi.fn(), password = vi.fn();
    await expect(restoreBackupFromComputer({ call, hello: null }, async () => file, password)).rejects.toThrow();
    expect(password).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(file.upload).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
  });

  it('closes the selected file when the password dialog is cancelled', async () => {
    const file = { ...requests, path: '/selected.abubackup', sha256, size: 512, format: restoreFormat, encryptedIdentity: bytes, upload: vi.fn(), close: vi.fn() };
    const call = vi.fn();
    await expect(restoreBackupFromComputer({ call, hello: null }, async () => file, async () => null)).resolves.toBeNull();
    expect(call).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledWith(null);
  });

  it('requests space before uploading and sends the identity only after upload completion', async () => {
    const call = vi.fn().mockResolvedValueOnce(offer).mockResolvedValueOnce(restored);
    const upload = vi.fn().mockResolvedValue(undefined);
    const client = { call, hello: { dataEpoch: 'before' } };
    await expect(uploadUnlockedBackup(client, { ...requests, size: 512, originalSize: 250, upload }, 'identity')).resolves.toEqual(restored);
    expect(call.mock.calls[0]).toEqual(['backup.restore', { stage: 'prepare', size: 512, originalSize: 250, clientRequestId }]);
    expect(upload).toHaveBeenCalledWith({ kind: 'restore', transferId: 'upload-1', offset: 0 });
    expect(upload.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[1]);
    expect(call.mock.calls[1]).toEqual(['backup.restore', { stage: 'commit', transferId: 'upload-1', identity: 'identity', clientRequestId: commitRequestId }]);
  });

  it('accepts the original receipt on retry without uploading or committing twice', async () => {
    const call = vi.fn().mockResolvedValueOnce(restored);
    const upload = vi.fn();
    const client = { call, hello: { dataEpoch: restored.dataEpoch } };
    await expect(uploadUnlockedBackup(client, { ...requests, size: 512, originalSize: 250, upload }, 'identity')).resolves.toEqual(restored);
    expect(call).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
  });

  it.each([
    [{ state: 'connected', hello: { dataEpoch: 'after-undo' } }, 'The cloud data has changed.'],
    [{ state: 'disconnected', hello: null }, 'Reconnect and try again.'],
    [{ state: 'disconnected', hello: { dataEpoch: restored.dataEpoch } }, 'Reconnect and try again.'],
  ] as const)('rejects a replayed receipt without a matching live session (%j)', async (session, message) => {
    const call = vi.fn().mockResolvedValueOnce(restored);
    const upload = vi.fn();
    await expect(uploadUnlockedBackup({ call, ...session }, { ...requests, size: 512, originalSize: 250, upload }, 'identity'))
      .rejects.toThrow(message);
    expect(call).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
  });

  it('does not upload a rejected reservation or commit an interrupted upload', async () => {
    const call = vi.fn().mockRejectedValueOnce(new Error('insufficient space')).mockResolvedValueOnce(offer);
    const client = { call, hello: { dataEpoch: 'before' } };
    const upload = vi.fn().mockRejectedValue(new Error('transfer interrupted'));
    await expect(uploadUnlockedBackup(client, { ...requests, size: 512, originalSize: 250, upload }, 'identity')).rejects.toThrow('insufficient space');
    expect(upload).not.toHaveBeenCalled();
    await expect(uploadUnlockedBackup(client, { ...requests, size: 512, originalSize: 250, upload }, 'identity')).rejects.toThrow('transfer interrupted');
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls.map(([, params]) => params.stage)).toEqual(['prepare', 'prepare']);
  });
});

describe('server backup notices', () => {
  it('tells the computer when the day\'s automatic backups failed', () => {
    setLanguage('zh-CN');
    useToastStore.setState({ toasts: [] });
    const listeners: ((event: { type: string; payload: unknown }) => void)[] = [];
    const connection = {
      subscribe: () => () => {}, getSnapshot: () => ({ status: 'connecting' }),
      onEvent: (listener: (event: { type: string; payload: unknown }) => void) => { listeners.push(listener); return () => {}; },
    } as unknown as CloudConnection;
    try {
      observeBackupConnection(connection);
      for (const listener of listeners) listener({ type: 'backup.autoFailed', payload: { failedAt: 1 } });
      expect(useToastStore.getState().toasts.map(({ type, title }) => ({ type, title })))
        .toEqual([{ type: 'error', title: '今天的自动备份试了 3 次都没有完成，明天会再试。' }]);
    } finally { setLanguage('system'); }
  });
});
