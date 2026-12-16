// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CloudHostError,
  closeTakeoverStream,
  invokeCloud,
  isCloudAvailable,
  isConnectionLoss,
  localCursorStorage,
  openTakeoverStream,
  subscribeTakeoverEvents,
} from './bridge';
import { RpcErrorCode } from '@abu/protocol';
import { CloudDisconnectedError, CloudRpcError } from './client';
import { cloudReply } from '../../../electron/cloud/linkHost.cjs';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';

type Shell = { __ABU_SHELL__?: unknown };

afterEach(() => {
  delete (globalThis as Shell).__ABU_SHELL__;
  localStorage.clear();
});

describe('invokeCloud', () => {
  it.each(['file.send', 'upload.chunk'] as const)('explains a hard link in the interface language for %s', async (action) => {
    const dispatch = async () => { throw Object.assign(new Error('A file with another hard link cannot be sent to the cloud'), { code: 'hardLink' }); };
    const reply = await cloudReply({ dispatch }, { action });
    (globalThis as Shell).__ABU_SHELL__ = { cloud: async () => reply };
    await expect(invokeCloud(action)).rejects.toMatchObject({ code: 'hardLink', message: getI18n().cloud.uploadHardLink });
  });

  it('reports a full local disk in the interface language when a download cannot be written', async () => {
    const dispatch = async () => { throw Object.assign(new Error('ENOSPC: write'), { code: 'ENOSPC' }); };
    const reply = await cloudReply({ dispatch }, { action: 'writeBack.download' });
    (globalThis as Shell).__ABU_SHELL__ = { cloud: async () => reply };
    await expect(invokeCloud('writeBack.download')).rejects.toMatchObject({ code: 'ENOSPC', message: getI18n().diagnostic.errMap.permDiskFull });
  });

  it.each(['library.snapshot', 'library.apply', 'bulk.upload'] as const)('returns a fixed error for %s', async action => {
    const path = '/example/library/private.md';
    vi.useFakeTimers();
    const dispatch = async () => { throw Object.assign(new Error('Cannot access ' + path), { path, code: 'ENOENT' }); };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const reply = await cloudReply({ dispatch }, { action });
      expect(JSON.stringify(reply)).not.toContain(path);
      expect(reply.error.code).toBe('libraryFileError');
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain(path);
      (globalThis as Shell).__ABU_SHELL__ = { cloud: async () => reply };
      await expect(invokeCloud(action)).rejects.toMatchObject({ code: 'libraryFileError' });
      expect(useToastStore.getState().toasts.at(-1)?.title).toBe(getI18n().cloud.libraryFileError);
    } finally {
      for (const { id } of useToastStore.getState().toasts) useToastStore.getState().removeToast(id);
      vi.useRealTimers();
      log.mockRestore();
    }
  });
  it('is unavailable outside the desktop app', async () => {
    expect(isCloudAvailable()).toBe(false);
    await expect(invokeCloud('server.get')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('returns the host\'s value and turns a reported failure into an error with its code', async () => {
    const cloud = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { deviceId: 'd1' } })
      .mockResolvedValueOnce({ ok: false, error: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } });
    (globalThis as Shell).__ABU_SHELL__ = { cloud };
    expect(isCloudAvailable()).toBe(true);
    expect(await invokeCloud('server.get')).toEqual({ deviceId: 'd1' });
    const failure = await invokeCloud('link.open', { serverId: 'office' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudHostError);
    expect(failure).toMatchObject({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' });
    expect(cloud).toHaveBeenLastCalledWith('link.open', { serverId: 'office' });
  });

  it('forwards takeover stream open, close, and event subscription', async () => {
    const cloud = vi.fn(async (action: string) => ({ ok: true as const, value: action === 'takeover.open' ? { transferId: 't1' } : null }));
    const unsubscribe = vi.fn();
    const subscribeCloudTakeoverEvents = vi.fn(() => unsubscribe);
    (globalThis as Shell).__ABU_SHELL__ = { cloud, subscribeCloudTakeoverEvents };

    const header = { transferId: 't1', kind: 'screencast' as const, offset: 0 };
    expect(await openTakeoverStream('office', header)).toEqual({ transferId: 't1' });
    expect(cloud).toHaveBeenCalledWith('takeover.open', { serverId: 'office', header });
    expect(await closeTakeoverStream('t1')).toBeNull();
    expect(cloud).toHaveBeenCalledWith('takeover.close', { transferId: 't1' });

    const handler = vi.fn();
    const stop = subscribeTakeoverEvents(handler);
    expect(subscribeCloudTakeoverEvents).toHaveBeenCalledWith(handler);
    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('throws unavailable when subscribeTakeoverEvents is called outside Electron', () => {
    expect(() => subscribeTakeoverEvents(() => {})).toThrow(/desktop app/);
  });
});

describe('isConnectionLoss', () => {
  it('counts a server in maintenance with a connection that ended, and no other answer of the server', () => {
    expect(isConnectionLoss(new CloudDisconnectedError())).toBe(true);
    expect(isConnectionLoss(new CloudHostError('closed', 'closed'))).toBe(true);
    expect(isConnectionLoss(new CloudRpcError(RpcErrorCode.maintenance, 'Server maintenance in progress'))).toBe(true);
    expect(isConnectionLoss(new CloudRpcError(RpcErrorCode.requestConflict, 'Busy'))).toBe(false);
    expect(isConnectionLoss(new CloudRpcError(RpcErrorCode.invalidParams, 'Refused'))).toBe(false);
  });
});

describe('localCursorStorage', () => {
  it('keeps one event position per server', () => {
    const office = localCursorStorage('office');
    expect(office.load()).toBeNull();
    office.save({ dataEpoch: 'epoch-1', since: 42 });
    expect(localCursorStorage('office').load()).toEqual({ dataEpoch: 'epoch-1', since: 42 });
    expect(localCursorStorage('home').load()).toBeNull();
  });

  it('ignores a stored position of the wrong shape', () => {
    localStorage.setItem('abu-cloud-event-cursor:office', JSON.stringify({ dataEpoch: 7, since: 'x' }));
    expect(localCursorStorage('office').load()).toBeNull();
  });
});
