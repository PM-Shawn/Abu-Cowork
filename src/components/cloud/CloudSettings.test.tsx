// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { invoke } from '@tauri-apps/api/core';
import * as platform from '@/utils/platform';
import { getI18n, setLanguage } from '@/i18n';
import { CloudConnection, type BrowserLoginItem, type CloudSnapshot, type DeviceItem } from '@/core/cloud/connection';
import { createBackupKey } from '@/core/cloud/backupKey';
import { CloudHostError } from '@/core/cloud/bridge';
import type { DataLine } from '@/core/cloud/dataLine';
import { useRemoteControlStore } from '@/core/cloud/remoteControl';
import { closeCloudTakeover } from '@/core/cloud/takeover';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { passSettleInterval } from '@/test/dsWindows';
import { base64ToUint8Array } from '@/utils/base64';
import hello from '../../../protocol/fixtures/v2/session.hello.response.json';
import storage from '../../../protocol/fixtures/v1/storage.usage.response.json';
import settings from '../../../protocol/fixtures/v1/settings.get.response.json';
import CloudSettings from './CloudSettings';
import { installBackupKeyWorker } from '@/test/backupKeyWorker';
import { boundRequests } from '@/test/cloudRequests';

installBackupKeyWorker();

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
    'session.hello': { ...hello.result, capabilities: ['backup', 'devices', 'inputs'] },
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
      expect(screen.getByText(t.offlineSettings)).toBeVisible();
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
    expect(screen.getByText(/连接到你自己的阿布服务器后，任务在合上电脑后也能继续运行/)).toBeVisible();
    expect(screen.queryByRole('switch', { name: '允许远程控制这台电脑' })).toBeNull();
  });

  it('offers 允许远程控制这台电脑 while paired and checks macOS accessibility only when enabled', async () => {
    vi.spyOn(platform, 'isMacOS').mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValueOnce({ accessibility: false, screen_recording: true });
    render(
      <DesignSystemProvider>
        <CloudConnectionContext.Provider value={fakeConnection('offline', SERVER)}>
          <CloudSettings />
        </CloudConnectionContext.Provider>
      </DesignSystemProvider>,
    );
    const toggle = screen.getByRole('switch', { name: '允许远程控制这台电脑' });
    expect(screen.getByText(/其他设备可以接着在这台电脑的对话里发消息.*开着且没有睡眠/)).toBeVisible();
    expect(screen.queryByText(/辅助功能/)).toBeNull();
    expect(toggle).not.toBeChecked();
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(false);

    await act(async () => { fireEvent.click(toggle); });
    expect(screen.getByText(/系统设置.*隐私与安全性.*辅助功能/)).toBeVisible();
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(true);
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(false);
    expect(screen.queryByText(/辅助功能/)).toBeNull();
  });

  it('offers a retry after three seconds of connecting', async () => {
    vi.useFakeTimers({ now: T });
    const connection = createConnection([]);
    connection.getSnapshot.mockReturnValue({ ...connection.getSnapshot(), status: 'connecting' });
    renderSettings(connection);
    const spinner = screen.getByRole('status').querySelector('[data-ds-spinner]')!;
    expect(spinner.parentElement).toHaveClass('h-4', 'w-4', 'overflow-clip');
    await act(() => vi.advanceTimersByTimeAsync(2999));
    expect(screen.queryByText('重新连接')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText('未连接')).toBeVisible();
    expect(screen.getByText('公司服务器')).toBeVisible();
    expect(screen.getByRole('button', { name: '重新连接' })).toBeEnabled();
  });

  it('keeps the retry visible during an automatic attempt and honors a press without waiting for the next delay', async () => {
    vi.useFakeTimers({ now: T });
    let refuse!: () => void;
    const pending = new Promise<void>(resolve => { refuse = resolve; });
    const open = vi.fn(async (): Promise<never> => { throw new CloudHostError('unreachable', 'no route'); })
      .mockImplementationOnce(async () => { throw new CloudHostError('unreachable', 'no route'); })
      .mockImplementationOnce(async () => { await pending; throw new CloudHostError('unreachable', 'no route'); });
    const connection = new CloudConnection({
      loadServer: async () => SERVER, register: async () => ({ kind: 'offline' }), forgetServer: async () => null,
      appVersion: '1', platform: () => 'darwin', zones: { cn: null, global: null }, transport: { open },
      cursor: () => ({ load: () => null, save() {} }), newRequestId: () => { throw new Error('Unexpected request'); },
    });
    try {
      await connection.start();
      render(<DesignSystemProvider><CloudConnectionContext.Provider value={connection}>
        <CloudSettings />
      </CloudConnectionContext.Provider></DesignSystemProvider>);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(open).toHaveBeenCalledTimes(2);
      expect(screen.getByText('正在自动重试…')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
      await act(async () => { refuse(); });
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      connection.stop();
    }
  });

  it('preserves the device draft across an offline interval', async () => {
    vi.useFakeTimers({ now: T });
    const connection = createConnection([]);
    await act(async () => { renderSettings(connection); });
    fireEvent.click(screen.getByRole('button', { name: '修改名称' }));
    fireEvent.change(screen.getByRole('textbox', { name: '设备名称' }), { target: { value: '新名称' } });
    const paired = connection.getSnapshot();
    for (const status of ['offline', 'connected'] as const) {
      connection.getSnapshot.mockReturnValue({ ...paired, revision: 2, status });
      await act(async () => { for (const [listener] of connection.subscribe.mock.calls) listener(); });
      expect(screen.getByRole('textbox', { name: '设备名称' })).toHaveValue('新名称');
    }
    await act(async () => { fireEvent.click(within(screen.getByTestId('cloud-devices')).getByRole('button', { name: '保存' })); });
    expect(connection.renameDevice).toHaveBeenCalledOnce();
  });

  it('keeps successful reads read-only across reopening offline and isolates pairings', async () => {
    vi.useFakeTimers({ now: T });
    const connection = createConnection([{ site: 'shop.example', updatedAt: T }]);
    const read = connection.call.getMockImplementation()!;
    connection.call.mockImplementation(async method => method === 'cloudFolders.list'
      ? { items: [{ id: 'folder', name: '每周资料', createdAt: T }] } : read(method));
    await act(async () => { renderSettings(connection); });
    cleanup();
    connection.call.mockClear();
    const paired = connection.getSnapshot();
    connection.getSnapshot.mockReturnValue({ ...paired, status: 'offline' });
    await act(async () => { renderSettings(connection); });
    expect(screen.getByText('连不上服务器，下面显示的是上次连接时的信息。')).toBeVisible();
    for (const label of ['办公室电脑', 'shop.example', '每周资料', 'Report', '已设置']) expect(screen.getByText(label)).toBeVisible();
    for (const name of ['清除', '修改名称', '新建云端文件夹', '每周资料', '从备份恢复', '立即备份']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(screen.getByRole('spinbutton')).toBeDisabled();
    expect(screen.getByRole('switch', { name: '允许远程控制这台电脑' })).toBeEnabled();
    expect(connection.call).not.toHaveBeenCalled();
    expect(connection.listDevices).toHaveBeenCalledOnce();
    expect(connection.listBrowserLogins).toHaveBeenCalledOnce();
    cleanup();
    connection.getSnapshot.mockReturnValue({ ...paired, server: SERVER, status: 'failed', reason: 'raw diagnostic' });
    renderSettings(connection);
    expect(screen.queryByText(/shop.example|每周资料|办公室电脑|Report|raw diagnostic/)).toBeNull();
    expect(screen.getByText(/连不上服务器/)).toBeVisible();
  });

  it.each(['changed', 'missing', 'failed', 'refresh', 'reconnected', 'pending'])('checks the saved login on confirmation: %s', async change => {
    vi.useFakeTimers({ now: T });
    const items = [{ site: 'shop.example', updatedAt: T }, { site: 'bank.example', updatedAt: T, invalidAt: T }];
    const connection = createConnection(items);
    await act(async () => { renderSettings(connection); });
    const section = within(screen.getByTestId('cloud-browser-logins'));
    fireEvent.click(section.getAllByRole('button', { name: '清除' })[0]);
    passSettleInterval();
    if (change === 'missing') connection.listBrowserLogins.mockResolvedValueOnce([]);
    if (change === 'changed') connection.listBrowserLogins.mockResolvedValueOnce([{ ...items[0], updatedAt: T + 1 }]);
    if (change === 'failed' || change === 'refresh') connection.listBrowserLogins.mockRejectedValueOnce(new Error('read failed'));
    if (change === 'refresh') {
      const snapshot = connection.getSnapshot();
      connection.getSnapshot.mockReturnValue({ ...snapshot, server: { ...snapshot.server! } });
      await act(async () => { for (const [listener] of connection.subscribe.mock.calls) listener(); });
      expect(section.getByText(/无法读取云端浏览器保存的登录/)).toBeInTheDocument();
    }
    if (change === 'reconnected') connection.getSnapshot.mockReturnValue({ ...connection.getSnapshot(), revision: 2 });
    let finish!: (items: BrowserLoginItem[]) => void;
    if (change === 'pending') connection.listBrowserLogins.mockResolvedValueOnce(items)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '清除' })); });
    if (change === 'pending') {
      expect(connection.deleteBrowserLogin).toHaveBeenCalledOnce();
      for (const button of section.getAllByRole('button', { name: /^(清除|重新登录)$/ })) {
        if (button.hasAttribute('aria-disabled')) expect(button).toHaveAttribute('aria-disabled', 'true');
        else expect(button).toBeDisabled();
      }
      await act(async () => { finish(items.slice(1)); });
      expect(section.getByRole('button', { name: '清除' })).toBeEnabled();
    } else {
      expect(connection.deleteBrowserLogin).not.toHaveBeenCalled();
      if (change === 'missing') expect(section.queryByText('shop.example')).toBeNull();
      if (change === 'failed') expect(section.getByText(/无法读取云端浏览器保存的登录/)).toBeVisible();
    }
  });

  it('keeps stale logins read-only until a successful retry after clearing a site', async () => {
    vi.useFakeTimers({ now: T });
    const connection = createConnection([{ site: 'shop.example', updatedAt: T }, { site: 'bank.example', updatedAt: T, invalidAt: T }]);
    await act(async () => { renderSettings(connection); });
    const section = within(screen.getByTestId('cloud-browser-logins'));
    connection.listBrowserLogins.mockResolvedValueOnce([{ site: 'shop.example', updatedAt: T }, { site: 'bank.example', updatedAt: T, invalidAt: T }])
      .mockRejectedValueOnce(new Error('read failed'));
    fireEvent.click(section.getAllByRole('button', { name: '清除' })[0]);
    passSettleInterval();
    await act(async () => {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '清除' }));
    });
    expect(connection.deleteBrowserLogin).toHaveBeenCalledWith(LINE, 'shop.example');
    expect(section.getByText('shop.example')).toBeVisible();
    expect(section.getByText(/显示的是上次读取的内容/)).toBeVisible();
    const actions = section.getAllByRole('button', { name: /^(清除|重新登录)$/ });
    expect(actions).toHaveLength(3);
    for (const action of actions) expect(action).toBeDisabled();
    expect(screen.getByRole('button', { name: '修改名称' })).toBeEnabled();
    fireEvent.click(section.getByRole('button', { name: '重试' }));
    for (const action of actions) expect(action).toBeDisabled();
    await act(async () => {});
    expect(section.queryByText('shop.example')).toBeNull();
    expect(section.queryByText(/显示的是上次读取的内容/)).toBeNull();
    expect(section.getByRole('button', { name: '重新登录' })).toBeEnabled();
    expect(section.getByRole('button', { name: '清除' })).toBeEnabled();
  });

  it('shows loading, failure and independent retries for devices and logins', async () => {
    vi.useFakeTimers({ now: T });
    const connection = createConnection([]);
    connection.listDevices.mockRejectedValueOnce(new Error('raw diagnostic'));
    connection.listBrowserLogins.mockRejectedValueOnce(new Error('raw diagnostic'));
    renderSettings(connection);
    expect(screen.getAllByText(getI18n().common.loading).length).toBeGreaterThanOrEqual(2);
    await act(async () => {});
    expect(screen.queryByText(/raw diagnostic/)).toBeNull();
    const retry = screen.getAllByRole('button', { name: '重试' });
    expect(retry).toHaveLength(2);
    for (const button of retry) await act(async () => { fireEvent.click(button); });
    expect(screen.getByText('办公室电脑')).toBeVisible();
    expect(screen.getByText(/还没有保存的网站登录/)).toBeVisible();
  });
});

const T = 1_796_860_800_000;
const LINE: DataLine = { serverId: 'server-1', deviceId: 'office', dataEpoch: 'epoch-1' };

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
    dataEpoch: LINE.dataEpoch,
  };
  const getSnapshot = vi.fn(() => snapshot);
  const call = vi.fn(async (method: string) => {
    const replies: Record<string, unknown> = {
      'settings.get': settings.result,
      'storage.usage': storage.result,
      'update.status': { state: 'idle' },
      'cloudFolders.list': { items: [] },
    };
    if (!(method in replies)) throw new Error(method);
    return replies[method];
  });
  return {
    subscribe: vi.fn((_listener: () => void) => () => {}),
    getSnapshot,
    start: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    listDevices: vi.fn(async () => devices),
    renameDevice: vi.fn(async () => {}),
    removeDevice: vi.fn(async () => {}),
    removeOtherDevices: vi.fn(async () => {}),
    // The server management and cloud folders sections of the same page read these.
    onEvent: vi.fn(() => () => {}),
    call,
    ...boundRequests(getSnapshot, call),
    listBrowserLogins: vi.fn(async () => logins),
    deleteBrowserLogin: vi.fn(async (_line: DataLine, site: string) => {
      logins = logins.filter((item) => item.site !== site);
    }),
    // 「重新登录」: the server saves the new sign-in to the site's entry when the person presses 「完成了」.
    openBrowserRelogin: vi.fn(async () => ({ transferId: 'relogin-1', kind: 'screencast' as const, offset: 0 })),
    sendBrowserReloginInput: vi.fn(async () => {}),
    completeBrowserRelogin: vi.fn(async () => {
      logins = logins.map((item) => (item.site === 'bank.example' ? { site: item.site, updatedAt: T } : item));
    }),
    cancelBrowserTakeover: vi.fn(async () => {}),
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

  it('returns focus to remote control when pairing removes the opening button', async () => {
    const connection = createConnection([]);
    const paired = connection.getSnapshot();
    connection.getSnapshot.mockReturnValue({ status: 'unpaired', server: null, revision: 0 });
    const listeners = new Set<() => void>();
    Object.assign(connection, { subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }, pair: async () => {
      connection.getSnapshot.mockReturnValue(paired);
      for (const listener of listeners) listener();
      return { kind: 'paired' };
    } });
    renderSettings(connection);
    const trigger = screen.getByRole('button', { name: '连接服务器' });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    fireEvent.click(await screen.findByRole('button', { name: '完成' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '允许远程控制这台电脑' })).toHaveFocus());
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
    expect(within(rows[1]).getByTitle('shop.example')).toBeVisible();
    expect(rows[1]).toHaveTextContent('5 分钟前');
    expect(within(rows[1]).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['shop.example', '5 分钟前', '清除']);
    // A sign-in the site no longer accepts says so, with the time it stopped working, and offers 「重新登录」.
    expect(within(rows[2]).getAllByRole('cell').map((cell) => cell.textContent))
      .toEqual(['bank.example已失效，需要重新登录1 分钟前', '30 分钟前', '重新登录清除']);

    fireEvent.click(within(rows[1]).getByRole('button', { name: '清除' }));
    const question = await screen.findByRole('alertdialog', { name: '清除云端浏览器保存的登录？' });
    expect(question).toHaveTextContent('shop.example');
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '清除' }));

    await waitFor(() => expect(connection.deleteBrowserLogin).toHaveBeenCalledWith(LINE, 'shop.example'));
    await waitFor(() => expect(within(table).queryByText('shop.example')).toBeNull());
    expect(within(table).getByText('bank.example')).toBeInTheDocument();
  });

  describe('「重新登录」', () => {
    type TakeoverEvent = { type: 'frame'; transferId: string; header: Record<string, unknown>; jpeg: Uint8Array };
    type ShellGlobal = typeof globalThis & { __ABU_SHELL__?: Record<string, unknown> };
    let listeners: Set<(event: TakeoverEvent) => void>;
    let cloud: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      listeners = new Set();
      cloud = vi.fn(async (action: string) => (action === 'takeover.open'
        ? { ok: true, value: { transferId: 'relogin-1' } } : { ok: true, value: null }));
      (globalThis as ShellGlobal).__ABU_SHELL__ = {
        cloud,
        subscribeCloudTakeoverEvents: (listener: (event: TakeoverEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:relogin-frame');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    });

    afterEach(() => {
      act(() => closeCloudTakeover());
      vi.restoreAllMocks();
      delete (globalThis as ShellGlobal).__ABU_SHELL__;
    });

    async function openRelogin(connection: ReturnType<typeof createConnection>) {
      renderSettings(connection);
      const table = await screen.findByRole('table', { name: '云端浏览器保存的登录' });
      const row = within(table).getByText('bank.example').closest('tr')!;
      const relogin = within(row).getByRole('button', { name: '重新登录' });
      relogin.focus();
      fireEvent.click(relogin);
      const window = await screen.findByRole('dialog', { name: '重新登录' });
      await waitFor(() => expect(cloud).toHaveBeenCalledWith('takeover.open', {
        serverId: 'server-1', header: { transferId: 'relogin-1', kind: 'screencast', offset: 0 },
      }));
      act(() => {
        for (const listener of listeners) {
          listener({ type: 'frame', transferId: 'relogin-1', jpeg: new Uint8Array([0xff, 1]),
            header: { frameId: 1, size: 2, width: 800, height: 600, url: 'https://www.bank.example/login', focusOrigin: null } });
        }
      });
      fireEvent.load(await within(window).findByRole('img', { name: '云端浏览器画面' }));
      return { table, window };
    }

    it('stops relogin completion when the paired device changes', async () => {
      vi.useFakeTimers({ now: T });
      const connection = createConnection([{ site: 'bank.example', updatedAt: T - 1, invalidAt: T }]);
      await act(async () => { renderSettings(connection); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新登录' })); });
      const frame = (frameId: number) => {
        act(() => {
          for (const listener of listeners) listener({ type: 'frame', transferId: 'relogin-1', jpeg: new Uint8Array([1]),
            header: { frameId, size: 1, width: 800, height: 600, url: 'https://bank.example/', focusOrigin: null } });
        });
        fireEvent.load(screen.getByRole('img', { name: '云端浏览器画面' }));
      };
      frame(1);
      const snapshot = connection.getSnapshot();
      connection.getSnapshot.mockReturnValue({ ...snapshot, server: { ...snapshot.server!, deviceId: 'other' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '完成了' })); });
      expect(connection.completeBrowserRelogin).not.toHaveBeenCalled();
      expect(connection.cancelBrowserTakeover).not.toHaveBeenCalled();
    });

    it('drops a relogin offer that arrives on another connection', async () => {
      vi.useFakeTimers({ now: T });
      const connection = createConnection([{ site: 'bank.example', updatedAt: T - 1, invalidAt: T }]);
      await act(async () => { renderSettings(connection); });
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const open = connection.openBrowserRelogin.getMockImplementation()!;
      connection.openBrowserRelogin.mockImplementationOnce(async () => { await pending; return open(); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新登录' })); });
      expect(connection.openBrowserRelogin).toHaveBeenCalledOnce();
      connection.getSnapshot.mockReturnValue({ ...connection.getSnapshot(), revision: 2 });
      await act(async () => { release(); });
      expect(cloud).not.toHaveBeenCalledWith('takeover.open', expect.anything());
      expect(connection.cancelBrowserTakeover).not.toHaveBeenCalled();
    });

    it('opens the cloud browser on the site, and after 「完成了」 the row is a saved sign-in again', async () => {
      const connection = createConnection([
        { site: 'bank.example', updatedAt: T - 1_800_000, invalidAt: T - 60_000 },
        { site: 'shop.example', updatedAt: T - 300_000 },
      ]);
      const { table, window } = await openRelogin(connection);
      expect(connection.openBrowserRelogin).toHaveBeenCalledTimes(1);
      expect(connection.openBrowserRelogin).toHaveBeenCalledWith(LINE, 'bank.example');
      expect(within(window).getByTestId('takeover-origin')).toHaveTextContent(/^https:\/\/www\.bank\.example$/);
      // The settings page stays under the window.
      expect(screen.getByTestId('cloud-settings')).toBeInTheDocument();
      expect(connection.listBrowserLogins).toHaveBeenCalledTimes(1);

      fireEvent.click(within(window).getByRole('button', { name: '完成了' }));
      await waitFor(() => expect(connection.completeBrowserRelogin).toHaveBeenCalledWith(LINE, 'relogin-1'));
      await waitFor(() => expect(connection.listBrowserLogins).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(within(table).queryByText('已失效，需要重新登录')).toBeNull());
      const row = within(table).getByText('bank.example').closest('tr')!;
      expect(within(row).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['bank.example', '刚刚', '清除']);
      expect(within(table).getByText('shop.example')).toBeInTheDocument();
      expect(connection.cancelBrowserTakeover).not.toHaveBeenCalled();
      // 「重新登录」 left the row with the focus on it; the focus stays in the row.
      await waitFor(() => expect(within(row).getByRole('button', { name: '清除' })).toHaveFocus());
    });

    it('shows what the newest reading of the list said when an older reading is answered after it', async () => {
      const stale: BrowserLoginItem[] = [{ site: 'bank.example', updatedAt: T - 1_800_000, invalidAt: T - 60_000 }];
      const connection = createConnection(stale);
      let answerOlder!: () => void;
      const older = new Promise<void>((resolve) => { answerOlder = resolve; });
      connection.listBrowserLogins
        .mockImplementationOnce(async () => stale)
        // Asked when the window was closed without 「完成了」, answered last.
        .mockImplementationOnce(async () => { await older; return stale; });
      const { table } = await openRelogin(connection);
      act(() => closeCloudTakeover());
      await waitFor(() => expect(connection.listBrowserLogins).toHaveBeenCalledTimes(2));

      expect(within(table).getByRole('button', { name: '重新登录' })).toHaveAttribute('aria-disabled', 'true');
      connection.getSnapshot.mockReturnValue({ ...connection.getSnapshot(), revision: 2 });
      await act(async () => { for (const [listener] of connection.subscribe.mock.calls) listener(); });
      expect(within(table).getByRole('button', { name: '重新登录' })).toBeEnabled();
      fireEvent.click(within(table).getByRole('button', { name: '重新登录' }));
      const window = await screen.findByRole('dialog', { name: '重新登录' });
      await waitFor(() => expect(connection.openBrowserRelogin).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(listeners.size).toBe(1));
      act(() => {
        for (const listener of listeners) {
          listener({ type: 'frame', transferId: 'relogin-1', jpeg: new Uint8Array([0xff, 1]),
            header: { frameId: 1, size: 2, width: 800, height: 600, url: 'https://www.bank.example/login', focusOrigin: null } });
        }
      });
      fireEvent.load(await within(window).findByRole('img', { name: '云端浏览器画面' }));
      fireEvent.click(within(window).getByRole('button', { name: '完成了' }));
      await waitFor(() => expect(connection.listBrowserLogins).toHaveBeenCalledTimes(4));
      await waitFor(() => expect(within(table).queryByText('已失效，需要重新登录')).toBeNull());

      await act(async () => { answerOlder(); });
      await act(async () => { await Promise.resolve(); });
      expect(within(table).queryByText('已失效，需要重新登录')).toBeNull();
      expect(within(table).queryByRole('button', { name: '重新登录' })).toBeNull();
    });

    it('keeps the row as it was when the window is closed without 「完成了」', async () => {
      const connection = createConnection([{ site: 'bank.example', updatedAt: T - 1_800_000, invalidAt: T - 60_000 }]);
      const { table } = await openRelogin(connection);

      act(() => closeCloudTakeover());
      await waitFor(() => expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'relogin-1'));
      await waitFor(() => expect(connection.listBrowserLogins).toHaveBeenCalledTimes(2));
      expect(connection.completeBrowserRelogin).not.toHaveBeenCalled();
      const row = within(table).getByText('bank.example').closest('tr')!;
      expect(within(row).getByText('已失效，需要重新登录')).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: '重新登录' })).toBeInTheDocument();
    });
  });

  it('explains the empty list and focuses the heading after the last sign-in is cleared', async () => {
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
    expect(section).toHaveTextContent('还没有保存的网站登录。云端任务需要你接管浏览器登录网站后，保存的登录状态会显示在这里。');
    await waitFor(() => expect(within(section).getByRole('heading', { name: '云端浏览器保存的登录' })).toHaveFocus());
  });
});
