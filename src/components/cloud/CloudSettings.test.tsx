// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { getI18n, setLanguage } from '@/i18n';
import { CloudConnection, type BrowserLoginItem, type CloudSnapshot, type DeviceItem } from '@/core/cloud/connection';
import { createBackupKey } from '@/core/cloud/backupKey';
import { useRemoteControlStore } from '@/core/cloud/remoteControl';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { passSettleInterval } from '@/test/dsWindows';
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
    'browserLogins.list': { items: [] },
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

const T = 1_796_860_800_000;

function createConnection(initialLogins: BrowserLoginItem[]) {
  let logins = initialLogins;
  const devices: DeviceItem[] = [
    { deviceId: 'office', name: '办公室电脑', type: 'desktop', pairedAt: T, lastSeenAt: T, rollbackAtPairing: 0 },
  ];
  const snapshot: CloudSnapshot = {
    status: 'connected',
    server: {
      deviceId: 'office',
      serverId: 'server-1',
      serverName: '公司服务器',
      serverEndpointId: 'ep-1',
    },
    revision: 1,
  };
  return {
    subscribe: vi.fn(() => () => {}),
    getSnapshot: vi.fn(() => snapshot),
    start: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    listDevices: vi.fn(async () => devices),
    renameDevice: vi.fn(async () => {}),
    removeDevice: vi.fn(async () => {}),
    removeOtherDevices: vi.fn(async () => {}),
    // The server management and cloud folders sections of the same page read these.
    onEvent: vi.fn(() => () => {}),
    call: vi.fn(async (method: string) => {
      const replies: Record<string, unknown> = {
        'settings.get': settings.result,
        'storage.usage': storage.result,
        'update.status': { state: 'idle' },
        'cloudFolders.list': { items: [] },
      };
      if (!(method in replies)) throw new Error(method);
      return replies[method];
    }),
    listBrowserLogins: vi.fn(async () => logins),
    deleteBrowserLogin: vi.fn(async (site: string) => {
      logins = logins.filter((item) => item.site !== site);
    }),
  };
}

function renderSettings(connection: ReturnType<typeof createConnection>) {
  return render(
    <DesignSystemProvider>
      <CloudConnectionContext.Provider value={connection as unknown as CloudConnection}>
        <CloudSettings />
      </CloudConnectionContext.Provider>
    </DesignSystemProvider>,
  );
}

describe('CloudSettings saved browser logins', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date(T));
    setLanguage('zh-CN');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    setLanguage('system');
  });

  it('lists saved sites with saved time and clears a site after confirmation', async () => {
    const connection = createConnection([
      { site: 'shop.example', updatedAt: T - 300_000 },
      { site: 'bank.example', updatedAt: T - 1_800_000, invalidAt: T - 60_000 },
    ]);
    renderSettings(connection);

    const table = await screen.findByRole('table', { name: '云端浏览器保存的登录' });
    const rows = within(table).getAllByRole('row');
    expect(rows[0]).toHaveTextContent(/网站.*保存时间/);
    expect(rows[1]).toHaveTextContent('shop.example');
    expect(rows[1]).toHaveTextContent('5 分钟前');
    // A sign-in the site no longer accepts shows the same row as any other: site, time, 「清除」.
    expect(within(rows[2]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['bank.example', '30 分钟前', '清除']);

    fireEvent.click(within(rows[1]).getByRole('button', { name: '清除' }));
    const question = await screen.findByRole('alertdialog', { name: '清除云端浏览器保存的登录？' });
    expect(question).toHaveTextContent('shop.example');
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '清除' }));

    await waitFor(() => expect(connection.deleteBrowserLogin).toHaveBeenCalledWith('shop.example'));
    await waitFor(() => expect(within(table).queryByText('shop.example')).toBeNull());
    expect(within(table).getByText('bank.example')).toBeInTheDocument();
  });

  it('shows the heading alone when no sign-in is saved, and hands it the focus after the last one is cleared', async () => {
    const connection = createConnection([{ site: 'shop.example', updatedAt: T - 300_000 }]);
    renderSettings(connection);

    const section = await screen.findByTestId('cloud-browser-logins');
    const clear = await within(section).findByRole('button', { name: '清除' });
    clear.focus();
    fireEvent.click(clear);
    const question = await screen.findByRole('alertdialog', { name: '清除云端浏览器保存的登录？' });
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '清除' }));

    await waitFor(() => expect(within(section).queryByRole('table')).toBeNull());
    expect(section.textContent).toBe('云端浏览器保存的登录');
    await waitFor(() => expect(within(section).getByRole('heading', { name: '云端浏览器保存的登录' })).toHaveFocus());
  });
});
