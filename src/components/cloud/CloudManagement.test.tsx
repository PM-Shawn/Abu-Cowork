// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesignSystemProvider } from '@/components/ds/provider';
import type { CloudConnection } from '@/core/cloud/connection';
import { setLanguage } from '@/i18n';
import CloudManagement from './CloudManagement';
import { createBackupKey } from '@/core/cloud/backupKey';
import { base64ToUint8Array } from '@/utils/base64';

afterEach(() => { cleanup(); setLanguage('system'); localStorage.clear(); vi.unstubAllGlobals(); });

describe('cloud management settings', () => {
  it('guides the first backup and shows a wrong restore password without uploading', async () => {
    setLanguage('zh-CN');
    const key = await createBackupKey('original backup password', 10);
    const cloud = vi.fn(async (action: string) => ({ ok: true, value: action === 'backup.open' ? {
      token: 'restore-token', path: '/chosen.abubackup', sha256: 'a'.repeat(64), size: 1024,
      format: { version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 0, serverId: 'source', originalSize: 4096, entryCount: 1 },
      encryptedIdentity: base64ToUint8Array(key.identityFile),
    } : null }));
    vi.stubGlobal('__ABU_SHELL__', { cloud });
    const call = vi.fn(async (method: string) => {
      if (method === 'settings.get') return { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: false };
      if (method === 'storage.usage') return { conversations: [], backups: 0, cloudFolders: 0, freeBytes: 100 };
      if (method === 'update.status') return { state: 'idle' };
      throw new Error(method);
    });
    const connection = { call, onEvent: () => () => {} } as unknown as CloudConnection;
    render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={1} /></DesignSystemProvider>);
    const manual = screen.getByRole('button', { name: '立即备份' });
    await waitFor(() => expect(manual).toBeEnabled());
    fireEvent.click(manual);
    const first = await screen.findByRole('dialog', { name: '备份密码' });
    expect(first).toHaveAccessibleDescription(/恢复时需要这个密码/);
    expect(cloud).not.toHaveBeenCalled();
    fireEvent.keyDown(within(first).getByLabelText('备份密码'), { key: 'Escape' });
    const restore = screen.getByRole('button', { name: '从备份恢复' });
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(restore);
    const prompt = await screen.findByRole('dialog', { name: '备份密码' });
    fireEvent.change(within(prompt).getByLabelText('备份密码'), { target: { value: 'wrong password' } });
    fireEvent.click(within(prompt).getByRole('button', { name: '从备份恢复' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('备份密码不对');
    expect(cloud.mock.calls.map(([action]) => action)).toEqual(['backup.open', 'backup.close']);
    expect(call.mock.calls.map(([method]) => method)).not.toContain('backup.restore');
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
