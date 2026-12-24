// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useToastStore } from '@/stores/toastStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcErrorCode } from '@abu/protocol';
import { CloudRpcError } from '@/core/cloud/client';
import { CloudHostError } from '@/core/cloud/bridge';
import offer from '../../../protocol/fixtures/v1/backup.setKey.response.json';
import { DesignSystemProvider } from '@/components/ds/provider';
import type { CloudConnection } from '@/core/cloud/connection';
import { getI18n, setLanguage } from '@/i18n';
import CloudManagement from './CloudManagement';
import { createBackupKey } from '@/core/cloud/backupKey';
import { base64ToUint8Array } from '@/utils/base64';
import { BackupKeyWorker, installBackupKeyWorker } from '@/test/backupKeyWorker';
import { boundRequests } from '@/test/cloudRequests';

installBackupKeyWorker();

// The page derives its key for real, at scrypt work factor 2^10: the shipped 2^18 takes 0.65 s, and
// 10 s under coverage. `core/cloud/backupKey.test.ts` holds the shipped factor and runs it.
vi.mock('age-encryption', async importOriginal => {
  const age = await importOriginal<typeof import('age-encryption')>();
  return { ...age, Encrypter: class extends age.Encrypter {
    constructor() { super(); this.setScryptWorkFactor(10); }
  } };
});

beforeEach(() => { useSettingsStore.getState().openSystemSettings('cloud'); });
afterEach(() => {
  cleanup();
  useSettingsStore.getState().closeSystemSettings();
  for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id);
  setLanguage('system');
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function holdWorker(kind: 'create' | 'unlock' = 'create') {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = vi.fn();
  let taskDone: Promise<void>;
  vi.stubGlobal('Worker', class extends BackupKeyWorker {
    override async postMessage(task: Parameters<BackupKeyWorker['postMessage']>[0]) {
      if (task.kind !== kind) return super.postMessage(task);
      started();
      taskDone = gate.then(() => super.postMessage(task));
      await taskDone;
    }
  });
  return {
    started,
    wait: () => vi.waitFor(() => expect(started).toHaveBeenCalledOnce()),
    finish: () => act(async () => { release(); await taskDone; }),
  };
}

function mockBackupLocks() {
  const lock = vi.fn(async (_name: string, action: () => Promise<unknown>) => action());
  const request = async (name: string, action: () => Promise<unknown>) =>
    name.startsWith('abu-backup-copy:') ? lock(name, action) : action();
  vi.spyOn(navigator, 'locks', 'get').mockReturnValue({ request } as unknown as LockManager);
  return lock;
}

/** The page's view of the connection: `call` answers its requests. */
function connectionOf(
  call: Parameters<typeof boundRequests>[1],
  getSnapshot: () => { status: string; revision: number; server: { serverId: string; deviceId: string }; dataEpoch: string },
  extra: object = {},
) {
  return { ...boundRequests(getSnapshot, call), getSnapshot, onEvent: () => () => {}, ...extra } as unknown as CloudConnection;
}

const connectedTo = (serverId: string, deviceId: string) =>
  () => ({ status: 'connected', revision: 1, server: { serverId, deviceId }, dataEpoch: 'epoch-1' });

async function openManagement(keySet = false) {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  const server = { serverId: 'server', deviceId: 'computer', serverName: 'Home' };
  const snapshot = { status: 'connected', server, revision: 1, dataEpoch: 'epoch-1' };
  const submit = vi.fn(async (params: { stage?: string }) => {
    if (params.stage && keySet) return offer.result;
    return { ok: true };
  });
  const call = vi.fn(async (method: string, params: { stage?: string }): Promise<unknown> => {
    switch (method) {
      case 'settings.get': return { concurrency: 2, autoBackup: false, autoUpdate: false, backupKeySet: keySet, undoRestoreAt: 1000 };
      case 'storage.usage': return { conversations: [], backups: 0, cloudFolders: 0, freeBytes: 100 };
      case 'update.status': return { state: 'available', toVersion: '1.1' };
      case 'backup.setKey': return submit(params);
      case 'backup.create': return { id: 'manual', sha256: 'a'.repeat(64) };
      case 'backup.saved': case 'backup.autoSet': case 'backup.undoRestore': return { ok: true };
      case 'backup.list': return { items: [] };
      default: throw new Error('Unexpected request ' + method);
    }
  });
  const connection = connectionOf(call, () => snapshot);
  const cloud = vi.fn(async (action: string): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }> =>
    ({ ok: true, value: action === 'backup.receive' ? { name: 'archive', path: '/chosen' } : null }));
  vi.stubGlobal('__ABU_SHELL__', { cloud });
  const lock = mockBackupLocks();
  const view = render(<DesignSystemProvider>{null}</DesignSystemProvider>);
  const show = async () => {
    await act(async () => {
      useSettingsStore.getState().openSystemSettings('cloud');
      view.rerender(<DesignSystemProvider><CloudManagement connection={connection} server={snapshot.server}
        connected={snapshot.status === 'connected'} revision={snapshot.revision} /></DesignSystemProvider>);
    });
  };
  const close = () => {
    act(() => { useSettingsStore.getState().closeSystemSettings(); });
    view.rerender(<DesignSystemProvider>{null}</DesignSystemProvider>);
  };
  await show();
  const m = getI18n().cloud.management;
  const save = () => {
    const field = screen.getByLabelText(m.password);
    fireEvent.change(field, { target: { value: 'replacement password' } });
    fireEvent.submit(field.closest('form')!);
  };
  const start = (kind: 'manual' | 'automatic') => {
    fireEvent.click(kind === 'manual' ? screen.getByRole('button', { name: m.createBackup }) : screen.getByRole('switch', { name: m.autoBackup }));
    if (!keySet) answerPassword('replacement password');
  };
  return { submit, cloud, call, snapshot, close, show, save, start, lock, m };
}

function answerPassword(value: string) {
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText(getI18n().cloud.management.password), { target: { value } });
  fireEvent.submit(dialog.querySelector('form')!);
}

describe('backup operations across settings windows', () => {
  const choice = { ok: true, value: { path: '/chosen', token: 'destination' } } as const;
  it.each([2, 3])('finishes a manual backup when local write %i fails', async position => {
    const { cloud, start, call } = await openManagement(true);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const write = localStorage.setItem.bind(localStorage);
    let index = 0;
    cloud.mockResolvedValueOnce(choice).mockImplementationOnce(async () => {
      vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (++index === position) throw new DOMException('/private/client/secret.abubackup', 'QuotaExceededError');
        write(key, value);
      });
      return { ok: true, value: { name: 'secret.abubackup', path: '/private/client/secret.abubackup' } };
    });
    await act(async () => { start('manual'); });
    expect(call).toHaveBeenCalledWith('backup.saved', { id: 'manual' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(JSON.stringify(log.mock.calls)).toContain('QuotaExceededError');
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|client|secret|abu-backup/);
  });

  it('checks the connection after creating the manual archive', async () => {
    const { call, cloud, start, snapshot } = await openManagement(true);
    cloud.mockResolvedValueOnce(choice);
    call.mockImplementationOnce(async () => { snapshot.revision++; return { id: 'manual', sha256: 'a'.repeat(64) }; });
    await act(async () => { start('manual'); });
    expect(cloud).not.toHaveBeenCalledWith('backup.receive', expect.anything());
    expect(screen.getByRole('alert')).toBeVisible();
  });

  it.each([
    ['ENOSPC', '空间不足'], ['ENOENT', '关闭再打开「自动备份」'],['EACCES', '权限'], ['closed', '自动再试'],
  ])('keeps the automatic setting and explains a failed local copy offline for %s', async (code, reason) => {
    setLanguage('zh-CN');
    const { call, cloud, start, m, close, show, snapshot } = await openManagement(true);
    if (code === 'ENOSPC') localStorage.setItem('abu-backup-copy:server:computer', JSON.stringify({
      directory: '/chosen', token: 'old', enabled: false, copy: { id: 'old', sequence: 1, createdAt: 1, size: 3,
        name: 'Abu-00000000-0000-4000-8000-000000000001.abubackup', sha256: 'a'.repeat(64) },
    }));
    cloud.mockResolvedValueOnce(choice);
    call.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new CloudHostError(code, '/private/secret'));
    await act(async () => { start('automatic'); });
    expect(screen.getByRole('switch', { name: m.autoBackup })).toBeChecked();
    expect(screen.queryByText(m.autoBackupSettingFailed)).toBeNull();
    expect(screen.getByText(/未能取回新备份/)).toHaveTextContent(reason);
    if (code === 'ENOSPC') expect(screen.getByText(/这台电脑上的备份/)).toBeVisible();
    close();
    snapshot.status = 'offline';
    await show();
    expect(screen.getByText(/未能取回新备份/)).toHaveTextContent(reason);
    expect(document.body.textContent).not.toContain('secret');
    snapshot.status = 'connected';
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.queryByText(/未能取回新备份/)).toBeNull();
  });
  describe.each(['manual', 'automatic'] as const)('%s backup', kind => {
    it('chooses the destination before calculation and clears the visible draft on success', async () => {
      const { cloud, start, submit, call, m } = await openManagement();
      const worker = holdWorker();
      const field = screen.getByLabelText(m.password);
      fireEvent.change(field, { target: { value: 'visible draft' } });
      fireEvent.click(screen.getByRole('button', { name: m.showPassword }));
      expect(field).toHaveAttribute('type', 'text');
      cloud.mockResolvedValueOnce(choice);
      start(kind);
      await worker.wait();
      expect.soft(cloud).toHaveBeenCalledWith('backup.choose', expect.anything());
      expect(submit).not.toHaveBeenCalled();
      await worker.finish();
      expect(call.mock.calls.map(([method]) => method).filter(method => method.startsWith('backup.'))).toEqual([
        'backup.setKey', ...(kind === 'manual' ? ['backup.create', 'backup.saved'] : ['backup.autoSet', 'backup.list']),
      ]);
      expect.soft(screen.getByLabelText(m.password)).toHaveValue('');
      expect(screen.getByLabelText(m.password)).toHaveAttribute('type', 'password');
    });

    it.each([true, false])('discards a choice after closing and reopening settings (key set: %s)', async keySet => {
      const { cloud, start, submit, close, show, call, m } = await openManagement(keySet);
      let finish!: () => void;
      cloud.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(choice); }));
      start(kind);
      await vi.waitFor(() => expect(cloud).toHaveBeenCalledOnce());
      close();
      await show();
      await act(async () => { finish(); });
      expect.soft(submit).not.toHaveBeenCalled();
      expect.soft(call.mock.calls.filter(([method]) => method.startsWith('backup.'))).toEqual([]);
      expect(useToastStore.getState().toasts.map(t => t.title)).toEqual(keySet ? [] : [m.passwordSetupCancelled]);
    });

    it.each(['revision', 'device', 'server'] as const)('checks the %s when the picker returns', async change => {
      const { cloud, start, snapshot, call, m } = await openManagement(true);
      cloud.mockImplementationOnce(async () => {
        if (change === 'revision') snapshot.revision++;
        if (change === 'device') snapshot.server = { ...snapshot.server, deviceId: 'second' };
        if (change === 'server') snapshot.server = { ...snapshot.server, serverId: 'second' };
        return choice;
      });
      await act(async () => { start(kind); });
      expect(call.mock.calls.filter(([method]) => method.startsWith('backup.'))).toEqual([]);
      expect(screen.getByRole('alert')).toHaveTextContent(kind === 'manual' ? m.backupFailed : m.autoBackupSettingFailed);
    });

    it('reports cancellation of the location after password confirmation once', async () => {
      const { cloud, start, submit, m } = await openManagement();
      start(kind);
      await vi.waitFor(() => expect(cloud).toHaveBeenCalledOnce());
      expect.soft(submit).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toMatchObject([{ title: m.passwordSetupCancelled }]);
    });
  });

  it.each([true, false])('checks the connection inside the automatic backup lock (key set: %s)', async keySet => {
    const { cloud, lock, snapshot, start, call } = await openManagement(keySet);
    cloud.mockResolvedValueOnce(choice);
    lock.mockImplementationOnce(async (_name, action) => { snapshot.revision++; return action(); });
    start('automatic');
    await vi.waitFor(() => expect(lock).toHaveBeenCalledWith('abu-backup-copy:server:computer', expect.any(Function)));
    expect(call.mock.calls.filter(([method]) => method.startsWith('backup.'))).toEqual([]);
    expect(localStorage.getItem('abu-backup-copy:server:computer')).toBeNull();
  });

  it('discards a choice when settings close while waiting for the automatic backup lock', async () => {
    const { cloud, lock, start, close, call, m } = await openManagement();
    cloud.mockResolvedValueOnce(choice);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    lock.mockImplementationOnce(async (_name, action) => { await gate; return action(); });
    start('automatic');
    await vi.waitFor(() => expect(lock).toHaveBeenCalledOnce());
    close();
    await act(async () => { release(); });
    expect.soft(call.mock.calls.filter(([method]) => method.startsWith('backup.'))).toEqual([]);
    expect(useToastStore.getState().toasts).toMatchObject([{ title: m.passwordSetupCancelled }]);
  });

  it('rechecks the connection between key installation and backup creation', async () => {
    const { cloud, submit, start, snapshot, call, m } = await openManagement();
    cloud.mockResolvedValueOnce(choice);
    submit.mockImplementationOnce(async () => { snapshot.revision++; return { ok: true }; });
    start('manual');
    await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(m.backupFailed));
    expect(call).not.toHaveBeenCalledWith('backup.create', expect.anything());
  });

  it.each(['closed', 'reconnected', 'paired elsewhere'] as const)('counts a backup whose file is in place as made (%s)', async change => {
    const { cloud, start, snapshot, close, call } = await openManagement(true);
    cloud.mockResolvedValueOnce(choice).mockImplementationOnce(async () => {
      if (change === 'closed') close();
      else snapshot.revision++;
      if (change === 'paired elsewhere') snapshot.server = { ...snapshot.server, serverId: 'second' };
      return { ok: true, value: { name: 'archive', path: '/chosen' } };
    });
    await act(async () => { start('manual'); });
    expect(cloud).toHaveBeenCalledWith('backup.receive', expect.anything());
    // The report goes to the server that made the backup; with another one paired it waits for that server.
    expect(call.mock.calls.filter(([method]) => method === 'backup.saved')).toHaveLength(change === 'paired elsewhere' ? 0 : 1);
    expect(localStorage.getItem('abu-backup-saved-pending:server:computer')).toBe(change === 'paired elsewhere' ? '["manual"]' : null);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('checks the connection after confirmation before undoing a restore', async () => {
    const { call, snapshot, m } = await openManagement(true);
    fireEvent.click(screen.getByRole('button', { name: m.undoRestore }));
    snapshot.revision++;
    await act(async () => {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: m.undoRestore }));
    });
    expect(call).not.toHaveBeenCalledWith('backup.undoRestore', expect.anything());
    expect(screen.getByRole('alert')).toHaveTextContent(m.restoreFailed);
  });

  it('ends a change on close and accepts another save if settings reopen during the fade', async () => {
    const { submit, show, save, m } = await openManagement(true);
    const worker = holdWorker();
    save();
    await worker.wait();
    act(() => { useSettingsStore.getState().closeSystemSettings(); });
    await show();
    await worker.finish();
    expect(submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useToastStore.getState().toasts).toMatchObject([{ title: m.passwordChangeCancelled }]);
    vi.stubGlobal('Worker', BackupKeyWorker);
    save();
    await vi.waitFor(() => expect(screen.getByRole('dialog', { name: m.currentPassword })).toBeVisible());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().common.cancel })); });
    expect(submit).toHaveBeenCalledOnce();
  });

  it('keeps Restore busy across windows and blocks a second backup operation', async () => {
    const { cloud, submit, close, show, save, m } = await openManagement();
    let finish!: () => void;
    cloud.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true, value: null }); }));
    fireEvent.click(screen.getByRole('button', { name: m.restore }));
    await vi.waitFor(() => expect(cloud).toHaveBeenCalledOnce());
    close();
    await show();
    const restore = screen.getByRole('button', { name: m.restore });
    expect(restore).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(restore);
    expect(screen.getByLabelText(m.password)).toBeDisabled();
    save();
    await act(async () => { finish(); });
    expect(cloud).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(restore).not.toHaveAttribute('aria-disabled');
  });

  it('names the original server when a save succeeds after pairing a different device', async () => {
    const { submit, snapshot, show, save, m } = await openManagement();
    let finish!: () => void;
    submit.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true }); }));
    save();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    snapshot.server = { ...snapshot.server, deviceId: 'replacement' };
    await show();
    await act(async () => { finish(); });
    expect(screen.queryByText(m.passwordSet)).toBeNull();
    expect(useToastStore.getState().toasts).toMatchObject([{ title: m.passwordSaved, message: 'Home' }]);
  });

  it('finishes one direct save across reopening and updates the new window', async () => {
    const { submit, cloud, close, show, save, m } = await openManagement();
    const worker = holdWorker();
    save();
    await worker.wait();
    close();
    await show();
    const form = screen.getByLabelText(m.password).closest('form')!;
    const button = within(form).getByRole('button', { name: getI18n().common.save });
    expect.soft(button).toHaveAttribute('aria-disabled', 'true');
    expect.soft(screen.getByRole('button', { name: m.restore })).toBeDisabled();
    save();
    fireEvent.click(screen.getByRole('button', { name: m.restore }));
    await worker.finish();
    expect(cloud).not.toHaveBeenCalled();
    expect(worker.started).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    expect(screen.getByText(m.passwordSet)).toBeVisible();
    expect(useToastStore.getState().toasts).toMatchObject([{ title: m.passwordSaved }]);
  });

  it.each(['change', 'manual', 'automatic'] as const)('stops %s before the first request when settings close during calculation', async kind => {
    setLanguage('zh-CN');
    const { submit, cloud, close, m, save } = await openManagement(kind === 'change');
    const worker = holdWorker();
    const toast = vi.fn();
    const unsubscribe = useToastStore.subscribe(toast);
    if (kind === 'change') save();
    else {
      cloud.mockResolvedValueOnce(choice);
      fireEvent.click(kind === 'manual' ? screen.getByRole('button', { name: m.createBackup }) : screen.getByRole('switch', { name: m.autoBackup }));
      answerPassword('replacement password');
    }
    await worker.wait();
    close();
    await worker.finish();
    unsubscribe();
    expect.soft(submit).not.toHaveBeenCalled();
    expect.soft(cloud).toHaveBeenCalledTimes(kind === 'change' ? 0 : 1);
    expect(toast).toHaveBeenCalledOnce();
    expect(useToastStore.getState().toasts[0].title).toBe(kind === 'change'
      ? '备份密码没有更改，可以在「设置 → 云端」里重新更改。'
      : '备份密码没有设置，可以在「设置 → 云端」里重新设置。');
  });

  it('reports closing at the current password prompt once and leaves cancellation silent', async () => {
    const { submit, close, save, m } = await openManagement(true);
    const toast = vi.fn();
    const unsubscribe = useToastStore.subscribe(toast);
    save();
    await vi.waitFor(() => expect(screen.getByRole('dialog', { name: m.currentPassword })).toBeVisible());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().common.cancel })); });
    expect(toast).not.toHaveBeenCalled();
    save();
    await vi.waitFor(() => expect(screen.getByRole('dialog', { name: m.currentPassword })).toBeVisible());
    await act(async () => { close(); });
    unsubscribe();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledOnce();
    expect(useToastStore.getState().toasts[0].title).toBe('The backup password was not changed. Try again in Settings → Cloud.');
  });

  it('reports closing settings at the first password prompt and leaves explicit cancellation silent', async () => {
    const { submit, close, m } = await openManagement();
    fireEvent.click(screen.getByRole('switch', { name: m.autoBackup }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().common.cancel })); });
    expect(useToastStore.getState().toasts).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: m.createBackup }));
    await act(async () => { close(); });
    expect(submit).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toMatchObject([{ title: m.passwordSetupCancelled }]);
  });

  it.each(['offline', 'reconnected', 'paired elsewhere'] as const)('refuses a save after the connection changed during calculation (%s)', async change => {
    setLanguage('zh-CN');
    const { submit, snapshot, save, show, m } = await openManagement();
    const worker = holdWorker();
    save();
    await worker.wait();
    if (change === 'offline') snapshot.status = 'offline';
    if (change === 'reconnected') {
      snapshot.status = 'offline';
      await show();
      snapshot.status = 'connected';
      snapshot.revision++;
    }
    if (change === 'paired elsewhere') snapshot.server = { serverId: 'other', deviceId: 'computer', serverName: 'Office' };    await show();
    if (change === 'reconnected') expect.soft(screen.getByRole('button', { name: m.createBackup })).toBeDisabled();
    await worker.finish();
    expect.soft(submit).not.toHaveBeenCalled();
    if (change === 'paired elsewhere') {
      expect.soft(screen.queryByRole('alert')).toBeNull();
      expect(useToastStore.getState().toasts).toMatchObject([{ title: m.passwordSaveFailed, message: 'Home' }]);
      return;
    }
    expect(screen.queryByRole('alert')?.textContent).toBe('备份密码没有保存，请重试。');
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it.each([false, true])('checks the connection before sending proof after closing settings (reconnected: %s)', async reconnect => {
    const { submit, close, snapshot, save, m } = await openManagement(true);
    const worker = holdWorker('unlock');
    save();
    await vi.waitFor(() => expect(screen.getByRole('dialog')).toBeVisible());
    answerPassword('old fixture password');
    await worker.wait();
    close();
    if (reconnect) snapshot.revision++;
    await worker.finish();
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([{
      title: reconnect ? 'The backup password could not be changed. Try again.' : m.passwordSaved,
      message: 'Home',
    }]));
    expect(submit).toHaveBeenCalledTimes(reconnect ? 1 : 2);
  });
});

describe('backup password diagnostics', () => {
  it('keeps the host error code and excludes both paths from the renderer diagnostic', async () => {
    const { cloud, start, m } = await openManagement(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = '/Users/private-user/client-records/staging.partial';
    const dest = '/Users/other-user/archive/sensitive.abubackup';
    const dispatch = async () => { throw Object.assign(new Error(`rename '${path}' -> '${dest}'`), { path, dest, code: 'EIO' }); };
    const { cloudReply } = await vi.importActual<{
      cloudReply(host: { dispatch: typeof dispatch }, payload: { action: string }): ReturnType<typeof cloud>;
    }>('../../../electron/cloud/linkHost.cjs');
    cloud.mockResolvedValueOnce({ ok: true, value: { token: 'destination', path: dest } });
    cloud.mockResolvedValueOnce(await cloudReply({ dispatch }, { action: 'backup.receive' }));
    await act(async () => { start('manual'); });
    expect(screen.getByRole('alert')).toHaveTextContent(m.backupFailed);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('EIO'));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-user|other-user|client-records|archive|staging|sensitive/);
  });

  it.each(['zh-CN', 'en-US'] as const)('distinguishes local file errors from server space in %s', async locale => {
    setLanguage(locale);
    const { cloud, start, m, call } = await openManagement(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = getI18n().diagnostic.errMap;
    for (const [code, message] of [['ENOSPC', errors.permDiskFull], ['EACCES', errors.permOSDenied], ['EPERM', errors.permOSDenied]]) {
      cloud.mockResolvedValueOnce({ ok: false, error: { code, message: 'Host diagnostic' } });
      await act(async () => { start('manual'); });
      expect.soft(screen.getByRole('alert').textContent).toBe(message);
    }
    cloud.mockResolvedValueOnce({ ok: true, value: { token: 'destination', path: '/chosen' } });
    call.mockRejectedValueOnce(new CloudRpcError(RpcErrorCode.invalidParams, '服务器剩余空间不足'));
    await act(async () => { start('manual'); });
    expect(screen.getByRole('alert')).toHaveTextContent(m.backupSpaceInsufficient);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['zh-CN', '任务正在修改文件夹，请稍后重试'],
    ['en-US', 'A task is changing the folder. Try again later.'],
  ] as const)('preserves the folder conflict explanation for manual backup in %s', async (locale, message) => {
    setLanguage(locale);
    const { cloud, call, m } = await openManagement(true);
    cloud.mockResolvedValueOnce({ ok: true, value: { path: '/backup', token: 'folder' } });
    call.mockRejectedValueOnce(new CloudRpcError(RpcErrorCode.requestConflict, '任务正在修改文件夹，请稍后重试'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: m.createBackup })); });
    expect(screen.getByRole('alert').textContent).toBe(message);
  });

  it.each([
    ['zh-CN', RpcErrorCode.invalidParams, '验证已经过期，请重新更改备份密码。'],
    ['en-US', RpcErrorCode.invalidParams, 'Verification expired. Try changing the backup password again.'],
    ['zh-CN', RpcErrorCode.requestConflict, '备份密码刚刚在另一台设备上更改过。请重新更改，并输入最新的备份密码。'],
    ['en-US', RpcErrorCode.requestConflict, 'Another device just changed the backup password. Try again using the latest backup password.'],
  ] as const)('explains a late password proof in %s by code %s', async (locale, code, message) => {
    setLanguage(locale);
    const { submit, save } = await openManagement(true);
    submit.mockResolvedValueOnce(offer.result).mockRejectedValueOnce(new CloudRpcError(code, 'Internal proof diagnostic'));
    save();
    await vi.waitFor(() => expect(screen.getByRole('dialog')).toBeVisible());
    if (code === RpcErrorCode.invalidParams) await act(() => vi.advanceTimersByTimeAsync(300_001));
    answerPassword('old fixture password');
    await vi.waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('keeps a damaged current identity out of the page and console', async () => {
    const { submit, save, m } = await openManagement(true);
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    submit.mockResolvedValueOnce({ ...offer.result, identityFile: btoa('private identity fragment\n') });
    save();
    await vi.waitFor(() => expect(screen.getByRole('dialog')).toBeVisible());
    answerPassword('old fixture password');
    await vi.waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
    expect(screen.getByRole('alert')).toHaveTextContent(m.backupDecryptionFailed);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledOnce();
  });

  it.each([
    ['settings', '云端设置没有保存，请重试。'], ['update', '云端更新失败，请重试。'],
    ['password', '备份密码没有更改，请重试。'], ['manual', '备份失败，请重试。'],
    ['automatic', '自动备份设置失败，请重试。'], ['restore', '恢复备份失败，请重试。'],
  ] as const)('names the failed %s operation and redacts the diagnostic', async (kind, message) => {
    setLanguage('zh-CN');
    const { cloud, call, save, m } = await openManagement(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = new Error('Internal failure https://example.test/?token=private-value');
    if (kind === 'settings' || kind === 'update' || kind === 'password') call.mockRejectedValueOnce(failure);
    else cloud.mockRejectedValueOnce(failure);
    if (kind === 'password') save();
    if (kind === 'settings') {
      const count = screen.getByRole('spinbutton');
      fireEvent.change(count, { target: { value: '3' } });
      fireEvent.submit(count.closest('form')!);
    }
    if (kind === 'update') fireEvent.click(screen.getByRole('button', { name: m.startUpdate }));
    if (kind === 'automatic') fireEvent.click(screen.getByRole('switch', { name: m.autoBackup }));
    if (kind === 'manual') fireEvent.click(screen.getByRole('button', { name: m.createBackup }));
    if (kind === 'restore') fireEvent.click(screen.getByRole('button', { name: m.restore }));
    await vi.waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('Internal failure'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-value');
  });
});

describe('cloud management settings', () => {
  it('shows the local backup date offline even before the first server read', () => {
    setLanguage('zh-CN');
    const createdAt = 1_800_000_000_000;
    localStorage.setItem('abu-backup-copy:s:d', JSON.stringify({ directory: '/chosen', token: 'token', enabled: true,
      copy: { id: 'copy', name: 'Abu-00000000-0000-4000-8000-000000000001.abubackup', sha256: 'a'.repeat(64),
        createdAt, sequence: 1, size: 1000 } }));
    const call = vi.fn();
    const connection = connectionOf(call, connectedTo('s', 'd'));
    render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 's', deviceId: 'd', serverName: 'Home' }}
      revision={1} connected={false} /></DesignSystemProvider>);
    const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' }).format(createdAt);
    expect(screen.getByText(/这台电脑上的备份/)).toHaveTextContent(date);
    expect(call).not.toHaveBeenCalled();
  });

  it('confirms a concurrency change for two seconds and saves a verifiable backup password', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    setLanguage('zh-CN');
    const settings = { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: false };
    const call = vi.fn(async (method: string) => {
      switch (method) {
        case 'settings.get': return settings;
        case 'settings.patch': return { ...settings, concurrency: 3 };
        case 'storage.usage': return { conversations: [], backups: 0, cloudFolders: 0, freeBytes: 100 };
        case 'update.status': return { state: 'idle' };
        case 'backup.setKey': return { ok: true };
        default: throw new Error(method);
      }
    });
    const connection = connectionOf(call, connectedTo('s', 'd'));
    await act(async () => {
      render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 's', deviceId: 'd', serverName: 'Home' }} revision={1} /></DesignSystemProvider>);
    });
    expect(screen.getByText('超过这个数量的新任务会自动排队。建议每 2 核 4 GB 内存设为 1。')).toBeVisible();
    const count = screen.getByRole('spinbutton');
    fireEvent.change(count, { target: { value: '3' } });
    await act(async () => { fireEvent.submit(count.closest('form')!); });
    expect(screen.getByText('已保存')).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.queryByText('已保存')).toBeNull();
    const password = screen.getByLabelText('备份密码');
    expect(screen.getByText(/至少 12 个字符。恢复时需要这个密码/)).toBeVisible();
    fireEvent.change(password, { target: { value: '123456789🧭' } });
    expect(screen.getByText('还差 2 个字符（至少 12 个字符）')).toBeVisible();
    const save = within(password.closest('form')!).getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '显示密码' }));
    expect(password).toHaveAttribute('type', 'text');
    fireEvent.change(password, { target: { value: '123456789🧭ab' } });
    expect(screen.queryByText(/还差/)).toBeNull();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = vi.fn();
    vi.stubGlobal('Worker', class extends BackupKeyWorker {
      override async postMessage(task: Parameters<BackupKeyWorker['postMessage']>[0]) {
        started();
        await waiting;
        await super.postMessage(task);
      }
    });
    save.focus();
    fireEvent.click(save);
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).toBeEnabled();
    expect(save).toHaveFocus();
    expect(screen.getByLabelText('备份密码')).toBeDisabled();
    expect(screen.getByRole('button', { name: '立即备份' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: '自动备份' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '从备份恢复' })).toBeDisabled();
    fireEvent.click(save);
    fireEvent.submit(save.closest('form')!);
    await act(async () => {
      release();
      await vi.waitFor(() => expect(useToastStore.getState().toasts.at(-1)?.title).toBe('备份密码已保存'), { timeout: 5000 });
    });
    expect(started).toHaveBeenCalledOnce();
    expect(call.mock.calls.filter(([method]) => method === 'backup.setKey')).toHaveLength(1);
    expect(save).not.toHaveAttribute('aria-disabled');
    expect(screen.getByLabelText('备份密码')).toBeEnabled();
    expect(screen.getByRole('button', { name: '立即备份' })).toBeEnabled();
    expect(screen.getByText('已设置')).toBeVisible();
    expect(screen.getByRole('button', { name: '更改密码' })).toBeDisabled();
    expect(screen.getByLabelText('备份密码')).toHaveAttribute('type', 'password');
    useToastStore.getState().removeToast(useToastStore.getState().toasts.at(-1)!.id);
  });

  it('releases Save and hides worker loading diagnostics', async () => {
    vi.useFakeTimers();
    const t = getI18n();
    vi.stubGlobal('Worker', class {
      constructor() { throw new DOMException('Worker script URL blocked', 'SecurityError'); }
    });
    await act(async () => { renderRestore(new Uint8Array()); });
    const password = screen.getByLabelText(t.cloud.management.password);
    fireEvent.change(password, { target: { value: 'replacement password' } });
    const save = within(password.closest('form')!).getByRole('button', { name: t.common.save });
    await act(async () => { fireEvent.click(save); });
    await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toBe(t.errorBoundary.appError));
    expect(save).not.toHaveAttribute('aria-disabled');
    const cleared = screen.getByLabelText(t.cloud.management.password);
    expect(cleared).toHaveValue('');
    fireEvent.change(cleared, { target: { value: 'replacement password' } });
    expect(save).toBeEnabled();
  });

  it('keeps the change button busy and explains a wrong current password', async () => {
    vi.useFakeTimers();
    const m = getI18n().cloud.management;
    const key = await createBackupKey('original password', 10);
    const call = vi.fn(async (method: string) => {
      switch (method) {
        case 'settings.get': return { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: true };
        case 'storage.usage': return { conversations: [], backups: 0, cloudFolders: 0, freeBytes: 100 };
        case 'update.status': return { state: 'idle' };
        case 'backup.setKey': return { identityFile: key.identityFile };
        default: throw new Error(method);
      }
    });
    const connection = connectionOf(call, connectedTo('s', 'd'));
    await act(async () => {
      render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 's', deviceId: 'd', serverName: 'Home' }} revision={1} /></DesignSystemProvider>);
    });
    fireEvent.change(screen.getByLabelText(m.password), { target: { value: 'replacement password' } });
    const change = screen.getByRole('button', { name: m.changePassword });
    fireEvent.click(change);
    expect(change).toHaveAttribute('aria-disabled', 'true');
    expect(change).toBeEnabled();
    await vi.waitFor(() => expect(screen.getByRole('dialog', { name: m.currentPassword })).toBeVisible());
    const dialog = screen.getByRole('dialog', { name: m.currentPassword });
    fireEvent.change(within(dialog).getByLabelText(m.password), { target: { value: 'wrong password' } });
    fireEvent.submit(dialog.querySelector('form')!);
    await vi.waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(m.wrongPassword));
    expect(change).not.toHaveAttribute('aria-disabled');
    expect(screen.getByLabelText(m.password)).toHaveValue('');
    expect(call.mock.calls.filter(([method]) => method === 'backup.setKey')).toHaveLength(1);
  });

  function renderRestore(encryptedIdentity: Uint8Array, receiptEpoch?: string, disconnectAfterReply = false) {
    const server = { serverId: 'server', deviceId: 'device', serverName: 'Home' };
    const snapshot = { status: 'connected', revision: 1, server, dataEpoch: 'current' };
    const cloud = vi.fn(async (action: string) => ({ ok: true, value: action === 'backup.open' ? {
      token: 'restore-token', clientRequestId: '00000000-0000-4000-8000-000000000002', path: '/chosen.abubackup', sha256: 'a'.repeat(64), size: 1024,
      commitRequestId: '00000000-0000-4000-8000-000000000003',
      format: { version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 0, serverId: 'source', originalSize: 4096, entryCount: 1 },
      encryptedIdentity,
    } : null }));
    vi.stubGlobal('__ABU_SHELL__', { cloud });
    let reason = '';
    let connected = true;
    const call = vi.fn(async (method: string, params?: { stage?: string }) => {
      if (method === 'backup.restore') {
        if (disconnectAfterReply) connected = false;
        if (receiptEpoch) return { stage: 'commit', verified: true, restored: true, dataEpoch: receiptEpoch };
        if (params?.stage === 'prepare') return { stage: 'prepare', kind: 'restore', transferId: 'upload', offset: 0 };
        throw new Error(reason);
      }
      if (method === 'settings.get') return { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: false };
      if (method === 'storage.usage') return { conversations: [], backups: 0, cloudFolders: 0, freeBytes: 100 };
      if (method === 'update.status') return { state: 'idle' };
      throw new Error(method);
    });
    const connection = connectionOf(call, () => snapshot, {
      connectionClock: () => connected ? { hello: { dataEpoch: 'current' } } : null,
    });
    render(<DesignSystemProvider><CloudManagement connection={connection} server={server} revision={1} /></DesignSystemProvider>);
    return { cloud, call, snapshot, refuse: (message: string) => { reason = message; } };
  }

  it.each(['unlock', 'upload'] as const)('stops a restore if the connection changes during %s', async stage => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const key = await createBackupKey('original password', 10);
    const { cloud, call, snapshot } = await act(async () => renderRestore(base64ToUint8Array(key.identityFile)));
    const m = getI18n().cloud.management;
    const worker = holdWorker('unlock');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: m.restore })); });
    answerPassword('original password');
    await worker.wait();
    if (stage === 'unlock') snapshot.revision++;
    else cloud.mockImplementationOnce(async () => { snapshot.revision++; return { ok: true, value: null }; });
    await worker.finish();
    expect(cloud).toHaveBeenCalledWith('backup.close', expect.anything());
    expect(call.mock.calls.filter(([name]) => name === 'backup.restore').map(([, params]) => params?.stage))
      .toEqual(stage === 'unlock' ? [] : ['prepare']);
    expect(screen.getByRole('alert')).toHaveTextContent(m.restoreFailed);
  });

  it.each(['unlock', 'upload'] as const)('finishes a restore whose password was given when settings close during %s', async stage => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const key = await createBackupKey('original password', 10);
    const { cloud, call } = await act(async () => renderRestore(base64ToUint8Array(key.identityFile)));
    const worker = holdWorker('unlock');
    const close = () => { act(() => { useSettingsStore.getState().closeSystemSettings(); }); };
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().cloud.management.restore })); });
    answerPassword('original password');
    await worker.wait();
    if (stage === 'unlock') close();
    else cloud.mockImplementationOnce(async () => { close(); return { ok: true, value: null }; });
    await worker.finish();
    expect(call.mock.calls.filter(([name]) => name === 'backup.restore').map(([, params]) => params?.stage)).toEqual(['prepare', 'commit']);
  });

  it.each([
    ['zh-CN', false, '云端数据已更改，无法确认这次恢复是否成功。请重新选择备份并重试。'],
    ['en-US', false, 'The cloud data has changed. This restore could not be confirmed. Select the backup again and retry.'],
    ['zh-CN', true, '无法确认这次恢复是否成功。请重新连接后再试。'],
    ['en-US', true, 'This restore could not be confirmed. Reconnect and try again.'],
  ] as const)('explains an unconfirmed restore in %s (disconnected: %s)', async (locale, disconnected, message) => {
    setLanguage(locale);
    const m = getI18n().cloud.management;
    const password = 'original backup password';
    const key = await createBackupKey(password, 10);
    const { cloud } = renderRestore(base64ToUint8Array(key.identityFile), disconnected ? 'current' : 'earlier', disconnected);
    const restore = screen.getByRole('button', { name: m.restore });
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(restore);
    const prompt = await screen.findByRole('dialog', { name: m.password });
    fireEvent.change(within(prompt).getByLabelText(m.password), { target: { value: password } });
    fireEvent.click(within(prompt).getByRole('button', { name: m.restore }));
    await waitFor(() => expect(cloud).toHaveBeenCalledWith('backup.close', expect.objectContaining({ restored: false })));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(cloud.mock.calls.map(([action]) => action)).toEqual(['backup.open', 'backup.close']);
  });

  it.each([
    ['zh-CN', 'tag'], ['en-US', 'tag'], ['zh-CN', 'header'], ['en-US', 'header'], ['zh-CN', 'encoding'], ['en-US', 'encoding'],
  ] as const)('explains a damaged identity.age locally in %s (%s)', async (locale, damage) => {
    setLanguage(locale);
    const m = getI18n().cloud.management;
    const password = 'original backup password';
    const key = await createBackupKey(password, 10);
    const encryptedIdentity = base64ToUint8Array(key.identityFile);
    // An exclamation mark in the encoded scrypt stanza is outside the base64 alphabet.
    if (damage === 'encoding') encryptedIdentity[64] = '!'.charCodeAt(0);
    else encryptedIdentity[damage === 'tag' ? encryptedIdentity.length - 1 : 0] ^= 1;
    const { cloud, call } = renderRestore(encryptedIdentity);
    const restore = screen.getByRole('button', { name: m.restore });
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(restore);
    const prompt = await screen.findByRole('dialog', { name: m.password });
    fireEvent.change(within(prompt).getByLabelText(m.password), { target: { value: password } });
    fireEvent.click(within(prompt).getByRole('button', { name: m.restore }));
    expect(await screen.findByRole('alert')).toHaveTextContent(m.backupDecryptionFailed);
    expect(cloud.mock.calls.map(([action]) => action)).toEqual(['backup.open', 'backup.close']);
    expect(call.mock.calls.map(([method]) => method)).not.toContain('backup.restore');
  });

  it('reports an empty identity.age before asking for a password', async () => {
    setLanguage('zh-CN');
    const m = getI18n().cloud.management;
    const { cloud, call } = renderRestore(new Uint8Array());
    const restore = screen.getByRole('button', { name: m.restore });
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(restore);
    expect(await screen.findByRole('alert')).toHaveTextContent(m.backupDecryptionFailed);
    expect(screen.queryByRole('dialog', { name: m.password })).not.toBeInTheDocument();
    expect(cloud.mock.calls.map(([action]) => action)).toEqual(['backup.open', 'backup.close']);
    expect(call.mock.calls.map(([method]) => method)).not.toContain('backup.restore');
  });

  it('guides the first backup, rejects a wrong password locally and explains server verification failures', async () => {
    setLanguage('zh-CN');
    const key = await createBackupKey('original backup password', 10);
    const { cloud, call, refuse } = renderRestore(base64ToUint8Array(key.identityFile));
    const manual = screen.getByRole('button', { name: '立即备份' });
    await waitFor(() => expect(manual).toBeEnabled());
    fireEvent.click(manual);
    expect(manual).toHaveAttribute('aria-disabled', 'true');
    expect(manual).toBeEnabled();
    const first = await screen.findByRole('dialog', { name: '备份密码' });
    expect(first).toHaveAccessibleDescription(/至少 12 个字符.*恢复时需要这个密码/);
    expect(within(first).getByRole('button', { name: '取消' })).toBeEnabled();
    expect(within(first).getByRole('button', { name: '保存' })).toHaveAttribute('form', first.querySelector('form')!.id);
    fireEvent.click(within(first).getByRole('button', { name: '显示密码' }));
    expect(within(first).getByLabelText('备份密码')).toHaveAttribute('type', 'text');
    expect(cloud).not.toHaveBeenCalled();
    fireEvent.keyDown(within(first).getByLabelText('备份密码'), { key: 'Escape' });
    const automatic = screen.getByRole('switch', { name: '自动备份' });
    await waitFor(() => expect(automatic).toBeEnabled());
    fireEvent.click(automatic);
    expect(automatic).toHaveAttribute('aria-disabled', 'true');
    expect(automatic).toBeEnabled();
    const setup = await screen.findByRole('dialog', { name: '备份密码' });
    fireEvent.click(within(setup).getByRole('button', { name: '取消' }));
    const restore = screen.getByRole('button', { name: '从备份恢复' });
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(restore);
    expect(restore).toHaveAttribute('aria-disabled', 'true');
    expect(restore).toBeEnabled();
    const prompt = await screen.findByRole('dialog', { name: '备份密码' });
    fireEvent.change(within(prompt).getByLabelText('备份密码'), { target: { value: 'wrong password' } });
    fireEvent.click(within(prompt).getByRole('button', { name: '从备份恢复' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('备份密码不对');
    expect(cloud.mock.calls.map(([action]) => action)).toEqual(['backup.open', 'backup.close']);
    expect(call.mock.calls.map(([method]) => method)).not.toContain('backup.restore');
    for (const [message, expected] of [
      ['Invalid backup archive', '备份文件格式错误或内容损坏'],
      ['Backup decryption failed', '备份中的加密内容未通过校验'],
      ['服务器剩余空间不足', '服务器剩余空间不足，请释放空间后重试。'],
      ['Backup archive SHA-256 mismatch', '备份文件的 SHA-256 校验失败'],
      ['Unsupported database schema version', '备份中的数据库版本较新'],
      ['Database integrity_check failed', '备份中的数据库完整性检查失败'],
    ]) {
      refuse(message);
      await waitFor(() => expect(restore).toBeEnabled());
      fireEvent.click(restore);
      const retry = await screen.findByRole('dialog', { name: '备份密码' });
      fireEvent.change(within(retry).getByLabelText('备份密码'), { target: { value: 'original backup password' } });
      fireEvent.click(within(retry).getByRole('button', { name: '从备份恢复' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(expected);
    }
  }, 30_000);
  it('shows conversation usage and requests the selected update mode', async () => {
    setLanguage('zh-CN');
    const call = vi.fn(async (method: string, params: { mode?: string }) => {
      switch (method) {
        case 'storage.usage': return { conversations: [{ conversationId: 'a', title: '整理周报', bytes: 1024 }], backups: 300, cloudFolders: 200, freeBytes: 400, totalBytes: 2000, capacityKind: 'disk' };
        case 'settings.get': return { concurrency: 2, autoUpdate: false, autoBackup: false, allowRemoteControl: false };
        case 'update.status': return { state: 'available', toVersion: '1.1' };
        case 'update.start': return { state: params.mode === 'whenIdle' ? 'waitingForTasks' : 'downloading' };
        default: throw new Error(method);
      }
    });
    const connection = connectionOf(call, connectedTo('server', 'device'));
    render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device', serverName: 'Home' }} revision={1} /></DesignSystemProvider>);
    expect(await screen.findByText('整理周报')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '从备份恢复' })).toBeInTheDocument();
    const start = await screen.findByRole('button', { name: '更新云端' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    expect(await screen.findByText('等任务做完后更新')).toBeInTheDocument();
    const now = screen.getByRole('button', { name: '现在更新' });
    await waitFor(() => expect(now).toBeEnabled());
    fireEvent.click(now);
    await waitFor(() => expect(call).toHaveBeenCalledWith('update.start', expect.objectContaining({ mode: 'now' })));
  });

  it('asks before undoing a restore, naming when the data it returns to was taken, and offers no undo without one', async () => {
    setLanguage('zh-CN');
    const undoRestoreAt = Date.UTC(2026, 11, 10, 3);
    let undoable = true;
    const call = vi.fn(async (method: string) => {
      switch (method) {
        case 'settings.get': return { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: true, allowRemoteControl: false, ...(undoable ? { undoRestoreAt } : {}) };
        case 'storage.usage': return { conversations: [], cloudFolders: 0, backups: 0, freeBytes: 1000, totalBytes: 2000, capacityKind: 'disk' };
        case 'update.status': return { state: 'idle' };
        case 'backup.undoRestore': return { restored: true, dataEpoch: 'epoch' };
        default: throw new Error(method);
      }
    });
    const server = { serverId: 'server', deviceId: 'device', serverName: 'Home' };
    const connection = connectionOf(call, connectedTo('server', 'device'));
    const view = render(<DesignSystemProvider><CloudManagement connection={connection} server={server} revision={1} /></DesignSystemProvider>);
    const undo = await screen.findByRole('button', { name: '撤销恢复' });
    await waitFor(() => expect(undo).toBeEnabled());
    fireEvent.click(undo);
    const question = await screen.findByRole('alertdialog', { name: '撤销恢复？' });
    const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' }).format(undoRestoreAt);
    expect(question).toHaveTextContent(`服务器上的数据会回到 ${date} 恢复之前的样子。`);
    expect(question).toHaveTextContent('现在的数据不会另外保存，撤销后无法再回到现在的样子。');
    fireEvent.click(within(question).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(call).not.toHaveBeenCalledWith('backup.undoRestore', expect.anything());
    await waitFor(() => expect(undo).toBeEnabled());
    fireEvent.click(undo);
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: '撤销恢复？' })).getByRole('button', { name: '撤销恢复' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('backup.undoRestore', { clientRequestId: expect.any(String) }));
    undoable = false;
    await act(async () => {
      view.rerender(<DesignSystemProvider><CloudManagement connection={connection} server={server} revision={2} /></DesignSystemProvider>);
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: '撤销恢复' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '从备份恢复' })).toBeInTheDocument();
  });

  it('words an update failure and an unconfirmed release check in the update row', async () => {
    setLanguage('zh-CN');
    let update: object = { state: 'available', fromVersion: '1.0', toVersion: '1.1', error: 'downloadFailed', stale: true };
    const call = vi.fn(async (method: string) => {
      switch (method) {
        case 'settings.get': return { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: true, allowRemoteControl: false };
        case 'storage.usage': return { conversations: [], cloudFolders: 0, backups: 0, freeBytes: 1000, totalBytes: 2000, capacityKind: 'disk' };
        case 'update.status': return update;
        default: throw new Error(method);
      }
    });
    const connection = connectionOf(call, connectedTo('server', 'device'));
    const server = { serverId: 'server', deviceId: 'device', serverName: 'Home' };
    const view = render(<DesignSystemProvider><CloudManagement connection={connection} server={server} revision={1} /></DesignSystemProvider>);
    expect(await screen.findByText('云端有新版本')).toBeInTheDocument();
    expect(screen.getByText('新版本没有下载完成，请稍后再试。 无法确认是否有新版本')).toBeInTheDocument();
    update = { state: 'idle', stale: true };
    await act(async () => {
      view.rerender(<DesignSystemProvider><CloudManagement connection={connection} server={server} revision={2} /></DesignSystemProvider>);
    });
    expect(await screen.findByText('无法确认是否有新版本')).toBeInTheDocument();
    expect(screen.queryByText('云端有新版本')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '更新云端' })).not.toBeInTheDocument();
  });

  it('records the chosen backup directory on this device and enables automatic backups on the server', async () => {
    setLanguage('en-US');
    mockBackupLocks();
    const server = { serverId: 'server', deviceId: 'computer', serverName: 'Home' };
    const cloud = vi.fn(async (_action: string, params: { mode: string }) =>
      ({ ok: true, value: params.mode === 'auto' ? { token: 'selected', path: '/chosen' } : null }));
    vi.stubGlobal('__ABU_SHELL__', { cloud });
    const call = vi.fn(async (method: string) => {
      switch (method) {
        case 'settings.get': return { concurrency: 3, autoBackup: false, autoUpdate: false, backupKeySet: true };
        case 'storage.usage': return { conversations: [], cloudFolders: 0, backups: 0, freeBytes: 1000 };
        case 'conversations.list': case 'backup.list': return { items: [] };
        case 'update.status': return { state: 'idle' };
        case 'backup.autoSet': return { ok: true };
        default: throw new Error(method);
      }
    });
    const connection = connectionOf(call, connectedTo('server', 'computer'));
    render(<DesignSystemProvider><CloudManagement connection={connection} server={server} revision={1} /></DesignSystemProvider>);
    const automatic = await screen.findByRole('switch', { name: 'Automatic backups' });
    await waitFor(() => expect(automatic).toBeEnabled());
    fireEvent.click(automatic);
    await waitFor(() => expect(automatic).toBeChecked());
    expect(call).toHaveBeenCalledWith('backup.autoSet', { clientRequestId: expect.any(String), enabled: true, copyToDeviceId: 'computer' });
    expect(call).toHaveBeenCalledWith('backup.list', {});
    expect(localStorage.getItem('abu-backup-copy:server:computer')).toContain('/chosen');
    const manual = screen.getByRole('button', { name: 'Back up now' });
    await waitFor(() => expect(manual).toBeEnabled());
    fireEvent.click(manual);
    await waitFor(() => expect(cloud).toHaveBeenCalledWith('backup.choose', expect.objectContaining({ mode: 'manual' })));
    expect(call).not.toHaveBeenCalledWith('backup.create', expect.anything());
  });
});
