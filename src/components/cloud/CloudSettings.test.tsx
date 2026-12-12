// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { getI18n, setLanguage } from '@/i18n';
import { CloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { createBackupKey } from '@/core/cloud/backupKey';
import { useRemoteControlStore } from '@/core/cloud/remoteControl';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { base64ToUint8Array } from '@/utils/base64';
import hello from '../../../protocol/fixtures/v1/session.hello.response.json';
import storage from '../../../protocol/fixtures/v1/storage.usage.response.json';
import settings from '../../../protocol/fixtures/v1/settings.get.response.json';
import CloudSettings from './CloudSettings';

const SERVER = { deviceId: 'office', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' };

function fakeConnection(status: CloudSnapshot['status'], server: CloudSnapshot['server'] = null) {
  const snapshot: CloudSnapshot = { status, server, revision: 1 };
  return {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    start: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
  } as unknown as CloudConnection;
}

function disconnectAfterRestoreReceipt() {
  const replies: Record<string, unknown> = {
    'session.hello': { ...hello.result, capabilities: ['backup', 'devices'] },
    'events.subscribe': { currentSeq: 0 },
    'devices.list': { items: [] },
    'cloudFolders.list': { items: [] },
    'settings.get': settings.result,
    'storage.usage': storage.result,
    'update.status': { state: 'idle' },
    'backup.restore': { stage: 'commit', restored: true, verified: true, dataEpoch: hello.result.dataEpoch },
  };
  return new CloudConnection({
    loadServer: async () => ({ ...SERVER, serverId: hello.result.serverId }),
    register: async () => ({ kind: 'offline' }), forgetServer: async () => null,
    appVersion: '1', platform: () => 'darwin', zones: { cn: null, global: null },
    cursor: () => ({ load: () => null, save() {} }),
    newRequestId: () => { throw new Error('Unexpected request'); },
    transport: { open: async () => {
      const queue: string[][] = [];
      let ended = false;
      let wake: (() => void) | undefined;
      return {
        async send(line) {
          const { id, method } = JSON.parse(line);
          if (!(method in replies)) throw new Error(method);
          queue.push([JSON.stringify({ jsonrpc: '2.0', id, result: replies[method] })]);
          if (method === 'backup.restore') ended = true;
          wake?.();
        },
        async read() {
          if (!queue.length && !ended) await new Promise<void>(resolve => { wake = resolve; });
          return queue.shift() ?? { closeCode: null };
        },
        close() { ended = true; wake?.(); },
      };
    } },
  });
}

describe('CloudSettings', () => {
  beforeEach(() => setLanguage('zh-CN'));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    useRemoteControlStore.setState({ allowRemoteControl: false });
    setLanguage('system');
  });

  it.each([
    { locale: 'zh-CN', action: 'dismiss after reconnect' },
    { locale: 'en-US', action: 'start another restore' },
    { locale: 'en-US', action: 'dismiss offline' },
  ] as const)('keeps an unconfirmed restore visible until $action ($locale)', async ({ locale, action }) => {
    vi.useFakeTimers({ now: hello.result.serverTime, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    setLanguage(locale);
    const { cloud: t, common } = getI18n();
    const m = t.management;
    const password = 'backup test password';
    const key = await createBackupKey(password, 10);
    const file = {
      token: 'archive', clientRequestId: '00000000-0000-4000-8000-000000000002',
      commitRequestId: '00000000-0000-4000-8000-000000000003',
      path: '/chosen.abubackup', sha256: 'a'.repeat(64), size: 1024,
      format: { version: 2, backupId: '00000000-0000-4000-8000-000000000001', createdAt: 0, serverId: 'source', originalSize: 4096, entryCount: 1 },
      encryptedIdentity: base64ToUint8Array(key.identityFile),
    };
    let close!: () => void;
    const closed = new Promise<void>(resolve => { close = resolve; });
    const cloud = vi.fn(async (action: string) => {
      if (action === 'backup.open') return { ok: true, value: file };
      if (action !== 'backup.close') throw new Error(action);
      close();
      return { ok: true, value: null };
    });
    vi.stubGlobal('__ABU_SHELL__', { cloud });
    const connection = disconnectAfterRestoreReceipt();
    try {
      await connection.start();
      const clock = vi.spyOn(connection, 'connectionClock');
      await act(async () => {
        render(
          <DesignSystemProvider>
            <CloudConnectionContext.Provider value={connection}><CloudSettings /></CloudConnectionContext.Provider>
          </DesignSystemProvider>,
        );
      });
      const startRestore = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: m.restore })); });
      await startRestore();
      const prompt = within(screen.getByRole('dialog', { name: m.password }));
      fireEvent.change(prompt.getByLabelText(m.password), { target: { value: password } });
      await act(async () => {
        fireEvent.click(prompt.getByRole('button', { name: m.restore }));
        await closed;
      });
      expect(cloud).toHaveBeenCalledWith('backup.close', expect.objectContaining({ restored: false }));
      expect(clock).toHaveLastReturnedWith(null);
      expect(connection.getSnapshot().status).toBe('offline');
      expect(screen.getByText(t.serverOffline)).toBeVisible();
      expect(screen.getByText(m.restoreReconnect)).toBeVisible();
      const reconnect = screen.getByRole('button', { name: t.reconnect });
      const dismiss = () => fireEvent.click(screen.getByRole('button', { name: common.close }));
      if (action === 'dismiss offline') {
        dismiss();
        expect(reconnect).toHaveFocus();
        expect(screen.queryByText(m.restoreReconnect)).toBeNull();
      }
      await act(async () => { fireEvent.click(reconnect); });
      expect(connection.getSnapshot().status).toBe('connected');
      if (action !== 'dismiss offline') expect(screen.getByText(m.restoreReconnect)).toBeVisible();
      if (action === 'dismiss after reconnect') {
        dismiss();
        expect(screen.getByRole('button', { name: m.restore })).toHaveFocus();
      }
      if (action === 'start another restore') {
        await startRestore();
        expect(screen.getByRole('dialog', { name: m.password })).toBeVisible();
      }
      expect(screen.queryByText(m.restoreReconnect)).toBeNull();
    } finally {
      cleanup();
      connection.stop();
    }
  });

  it('offers no 允许远程控制这台电脑 before a server is paired', () => {
    render(
      <DesignSystemProvider>
        <CloudConnectionContext.Provider value={fakeConnection('unpaired')}>
          <CloudSettings />
        </CloudConnectionContext.Provider>
      </DesignSystemProvider>,
    );
    expect(screen.getByRole('button', { name: '连接服务器' })).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '允许远程控制这台电脑' })).toBeNull();
  });

  it('offers 允许远程控制这台电脑 while a server is paired, off until it is turned on, and writes the choice the remote requests read', () => {
    render(
      <DesignSystemProvider>
        <CloudConnectionContext.Provider value={fakeConnection('offline', SERVER)}>
          <CloudSettings />
        </CloudConnectionContext.Provider>
      </DesignSystemProvider>,
    );
    const toggle = screen.getByRole('switch', { name: '允许远程控制这台电脑' });
    expect(toggle).not.toBeChecked();
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(false);

    fireEvent.click(toggle);
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(true);
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(false);
  });
});
