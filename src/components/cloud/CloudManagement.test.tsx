// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useToastStore } from '@/stores/toastStore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesignSystemProvider } from '@/components/ds/provider';
import type { CloudConnection } from '@/core/cloud/connection';
import { getI18n, setLanguage } from '@/i18n';
import CloudManagement from './CloudManagement';
import { createBackupKey } from '@/core/cloud/backupKey';
import { base64ToUint8Array } from '@/utils/base64';
import { BackupKeyWorker, installBackupKeyWorker } from '@/test/backupKeyWorker';

installBackupKeyWorker();

// The page derives its key for real, at scrypt work factor 2^10: the shipped 2^18 takes 0.65 s, and
// 10 s under coverage. `core/cloud/backupKey.test.ts` holds the shipped factor and runs it.
vi.mock('age-encryption', async importOriginal => {
  const age = await importOriginal<typeof import('age-encryption')>();
  return { ...age, Encrypter: class extends age.Encrypter {
    constructor() { super(); this.setScryptWorkFactor(10); }
  } };
});

afterEach(() => { cleanup(); setLanguage('system'); localStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('cloud management settings', () => {
  it('shows the local backup date offline even before the first server read', () => {
    setLanguage('zh-CN');
    const createdAt = 1_800_000_000_000;
    localStorage.setItem('abu-backup-copy:s:d', JSON.stringify({ directory: '/chosen', token: 'token', enabled: true,
      copy: { id: 'copy', name: 'Abu-00000000-0000-4000-8000-000000000001.abubackup', sha256: 'a'.repeat(64),
        createdAt, sequence: 1, size: 1000 } }));
    const call = vi.fn();
    const connection = { call } as unknown as CloudConnection;
    render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 's', deviceId: 'd' }}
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
    const connection = { call, onEvent: () => () => {} } as unknown as CloudConnection;
    await act(async () => {
      render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 's', deviceId: 'd' }} revision={1} /></DesignSystemProvider>);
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
    expect(save).toBeEnabled();
    expect(save).not.toHaveAttribute('aria-disabled');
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
    const connection = { call, onEvent: () => () => {} } as unknown as CloudConnection;
    await act(async () => {
      render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 's', deviceId: 'd' }} revision={1} /></DesignSystemProvider>);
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
    expect(call.mock.calls.filter(([method]) => method === 'backup.setKey')).toHaveLength(1);
  });

  function renderRestore(encryptedIdentity: Uint8Array, receiptEpoch?: string, disconnectAfterReply = false) {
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
    const connection = { call, onEvent: () => () => {},
      connectionClock: () => connected ? { hello: { dataEpoch: 'current' } } : null,
    } as unknown as CloudConnection;
    render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={1} /></DesignSystemProvider>);
    return { cloud, call, refuse: (message: string) => { reason = message; } };
  }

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
    const connection = { call, onEvent: () => () => {} } as unknown as CloudConnection;
    render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={1} /></DesignSystemProvider>);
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
    const connection = { call, onEvent: () => () => {} } as unknown as CloudConnection;
    const view = render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={1} /></DesignSystemProvider>);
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
    view.rerender(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={2} /></DesignSystemProvider>);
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
    const connection = { call, onEvent: () => () => {} } as unknown as CloudConnection;
    const view = render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={1} /></DesignSystemProvider>);
    expect(await screen.findByText('云端有新版本')).toBeInTheDocument();
    expect(screen.getByText('新版本没有下载完成，请稍后再试。 无法确认是否有新版本')).toBeInTheDocument();
    update = { state: 'idle', stale: true };
    view.rerender(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={2} /></DesignSystemProvider>);
    expect(await screen.findByText('无法确认是否有新版本')).toBeInTheDocument();
    expect(screen.queryByText('云端有新版本')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '更新云端' })).not.toBeInTheDocument();
  });

  it('records the chosen backup directory on this device and enables automatic backups on the server', async () => {
    setLanguage('en-US');
    vi.stubGlobal('navigator', Object.create(navigator, {
      locks: { value: { request: async (_name: string, action: () => Promise<void>) => action() } },
    }));
    const server = { serverId: 'server', deviceId: 'computer' };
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
    const connection = { call, onEvent: () => () => {}, getSnapshot: () => ({ server }) } as unknown as CloudConnection;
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
