// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { open, save } from '@tauri-apps/plugin-dialog';
import { DesignSystemProvider } from '@/components/ds/provider';
import type { CloudConnection } from '@/core/cloud/connection';
import { setLanguage } from '@/i18n';
import CloudManagement from './CloudManagement';

afterEach(() => { cleanup(); setLanguage('system'); localStorage.clear(); vi.unstubAllGlobals(); });

describe('cloud management settings', () => {
  it('shows conversation usage and requests the selected update mode', async () => {
    setLanguage('zh-CN');
    const call = vi.fn(async (method: string, params: { mode?: string }) => {
      switch (method) {
        case 'storage.usage': return { conversations: [{ conversationId: 'a', bytes: 1024 }], backups: 300, cloudFolders: 200, freeBytes: 400, totalBytes: 2000, capacityKind: 'disk' };
        case 'conversations.list': return { items: [{ id: 'a', title: '整理周报' }] };
        case 'settings.get': return { concurrency: 2, autoUpdate: false, autoBackup: false, allowRemoteControl: false };
        case 'update.status': return { state: 'available', toVersion: '1.1' };
        case 'update.start': return { state: params.mode === 'whenIdle' ? 'waitingForTasks' : 'downloading' };
        default: throw new Error(method);
      }
    });
    const connection = { call, onEvent: () => () => {} } as unknown as CloudConnection;
    render(<DesignSystemProvider><CloudManagement connection={connection} server={{ serverId: 'server', deviceId: 'device' }} revision={1} /></DesignSystemProvider>);
    expect(await screen.findByText('整理周报')).toBeInTheDocument();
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
    vi.mocked(open).mockResolvedValueOnce('/chosen');
    const call = vi.fn(async (method: string) => {
      switch (method) {
        case 'settings.get': return { concurrency: 3, autoBackup: false, autoUpdate: false };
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
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(call).not.toHaveBeenCalledWith('backup.create', expect.anything());
  });
});
