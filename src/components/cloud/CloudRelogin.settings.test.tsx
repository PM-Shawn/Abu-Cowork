// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import SystemSettingsDialog from '@/components/settings/SystemSettingsDialog';
import type { BrowserLoginItem, CloudConnection, CloudSnapshot } from '@/core/cloud/connection';
import { closeCloudTakeover, getCloudTakeoverState } from '@/core/cloud/takeover';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { setLanguage } from '@/i18n';
import { useSettingsStore } from '@/stores/settingsStore';
import { boundRequests } from '@/test/cloudRequests';
import { closingWindow,finishClosing, keepClosingLayersOnScreen } from '@/test/dsWindows';
import storage from '../../../protocol/fixtures/v1/storage.usage.response.json';
import settings from '../../../protocol/fixtures/v1/settings.get.response.json';

// 「重新登录」 inside the real settings window: the two windows, their closing and where the focus goes. The window
// opens on another of its pages and reaches the cloud page through its own navigation.

const T = 1_796_860_800_000;
const LINE = { serverId: 'server-1', deviceId: 'office', dataEpoch: 'epoch-1' };
type TakeoverEvent = { type: 'frame'; transferId: string; header: Record<string, unknown>; jpeg: Uint8Array };
type ShellGlobal = typeof globalThis & { __ABU_SHELL__?: Record<string, unknown> };

let listeners: Set<(event: TakeoverEvent) => void>;
/** While set, the list of saved logins is not answered until the test resolves it. */
let listing: { promise: Promise<void>; resolve: () => void } | undefined;

function held() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function createConnection() {
  let logins: BrowserLoginItem[] = [
    { site: 'bank.example', updatedAt: T - 1_800_000, invalidAt: T - 60_000 },
    { site: 'shop.example', updatedAt: T - 300_000 },
  ];
  const snapshot: CloudSnapshot = {
    status: 'connected', revision: 1, dataEpoch: LINE.dataEpoch,
    server: { deviceId: 'office', serverId: 'server-1', serverName: '公司服务器', serverEndpointId: 'ep-1' },
  };
  return {
    subscribe: vi.fn(() => () => {}),
    getSnapshot: vi.fn(() => snapshot),
    start: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    listDevices: vi.fn(async () => []),
    onEvent: vi.fn(() => () => {}),
    ...boundRequests(() => snapshot, async (method: string) => {
      const replies: Record<string, unknown> = {
        'settings.get': settings.result, 'storage.usage': storage.result,
        'update.status': { state: 'idle' }, 'cloudFolders.list': { items: [] },
      };
      if (!(method in replies)) throw new Error(method);
      return replies[method];
    }),
    listBrowserLogins: vi.fn(async () => {
      await listing?.promise;
      return logins;
    }),
    openBrowserRelogin: vi.fn(async () => ({ transferId: 'relogin-1', kind: 'screencast' as const, offset: 0 })),
    sendBrowserReloginInput: vi.fn(async () => {}),
    completeBrowserRelogin: vi.fn(async () => {
      logins = logins.map((item) => (item.site === 'bank.example' ? { site: item.site, updatedAt: T } : item));
    }),
    cancelBrowserTakeover: vi.fn(async () => {}),
  };
}

const settingsWindow = () => document.querySelector<HTMLElement>('[data-abu-settings-dialog]');
const bankRow = () => within(screen.getByRole('table', { name: '云端浏览器保存的登录' })).getByText('bank.example').closest('tr')!;

/** Opens the settings window and, from the row of the site, the window of 「重新登录」 with a frame on screen. */
async function openRelogin(connection: ReturnType<typeof createConnection>) {
  render(
    <DesignSystemProvider>
      <CloudConnectionContext.Provider value={connection as unknown as CloudConnection}>
        <SystemSettingsDialog />
      </CloudConnectionContext.Provider>
    </DesignSystemProvider>,
  );
  act(() => useSettingsStore.getState().openSystemSettings('about'));
  expect(document.querySelector('[data-testid="cloud-browser-logins"]')).toBeNull();
  fireEvent.click(within(screen.getByRole('navigation', { name: '设置' })).getByRole('button', { name: '云端' }));
  await waitFor(() => expect(document.querySelector('[data-testid="cloud-browser-logins"] table')).not.toBeNull());
  const relogin = within(bankRow()).getByRole('button', { name: '重新登录' });
  relogin.focus();
  fireEvent.click(relogin);
  const window = await screen.findByRole('dialog', { name: '重新登录' });
  await waitFor(() => expect(listeners.size).toBe(1));
  act(() => {
    for (const listener of listeners) {
      listener({ type: 'frame', transferId: 'relogin-1', jpeg: new Uint8Array([0xff, 1]),
        header: { frameId: 1, size: 2, width: 800, height: 600, url: 'https://www.bank.example/login', focusOrigin: null } });
    }
  });
  fireEvent.load(await within(window).findByRole('img', { name: '云端浏览器画面' }));
  return window;
}

describe('「重新登录」 in the settings window', () => {
  // The page of the settings window is loaded before the first test opens the window.
  beforeAll(async () => { await import('./CloudSettings'); });

  beforeEach(() => {
    setLanguage('zh-CN');
    listeners = new Set();
    listing = undefined;
    (globalThis as ShellGlobal).__ABU_SHELL__ = {
      cloud: vi.fn(async (action: string) => (action === 'takeover.open'
        ? { ok: true, value: { transferId: 'relogin-1' } } : { ok: true, value: null })),
      subscribeCloudTakeoverEvents: (listener: (event: TakeoverEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:relogin-frame');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    keepClosingLayersOnScreen();
  });

  afterEach(() => {
    act(() => {
      closeCloudTakeover();
      useSettingsStore.getState().closeSystemSettings();
    });
    cleanup();
    vi.restoreAllMocks();
    delete (globalThis as ShellGlobal).__ABU_SHELL__;
    setLanguage('system');
  });

  it('keeps the settings window open under it, and leaves the focus on the site\'s row when the list was read before the window had gone', async () => {
    const connection = createConnection();
    const window = await openRelogin(connection);
    expect(settingsWindow()).toHaveAttribute('data-state', 'open');

    fireEvent.click(within(window).getByRole('button', { name: '完成了' }));
    await waitFor(() => expect(connection.completeBrowserRelogin).toHaveBeenCalledWith(LINE, 'relogin-1'));
    // The list is read again and 「重新登录」 leaves the row while the window is still fading out. Until the window
    // has gone the page under it is out of the accessibility tree, so the row is read from the page itself.
    await waitFor(() => expect(connection.listBrowserLogins).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelector('[data-cloud-browser-login-relogin="bank.example"]')).toBeNull());
    expect(document.querySelector('[data-cloud-browser-login-clear="bank.example"]')).not.toBeNull();
    expect(closingWindow()).toBe(window);

    finishClosing();
    expect(within(bankRow()).getByRole('button', { name: '清除' })).toHaveFocus();
    expect(settingsWindow()).toHaveAttribute('data-state', 'open');
    expect(screen.queryByRole('dialog', { name: '重新登录' })).toBeNull();
  });

  it('leaves the focus on the site\'s row when the window had gone before the list was read', async () => {
    const connection = createConnection();
    const window = await openRelogin(connection);
    listing = held();

    fireEvent.click(within(window).getByRole('button', { name: '完成了' }));
    await waitFor(() => expect(connection.completeBrowserRelogin).toHaveBeenCalledWith(LINE, 'relogin-1'));
    await waitFor(() => expect(closingWindow()).toBe(window));
    finishClosing();
    // The row is as it was: the focus is back on the button that opened the window.
    expect(within(bankRow()).getByRole('button', { name: '重新登录' })).toHaveFocus();

    await act(async () => { listing!.resolve(); });
    await waitFor(() => expect(within(bankRow()).queryByRole('button', { name: '重新登录' })).toBeNull());
    expect(within(bankRow()).getByRole('button', { name: '清除' })).toHaveFocus();
    expect(settingsWindow()).toHaveAttribute('data-state', 'open');
  });

  it('returns the focus to 「重新登录」 when the window is closed without 「完成了」', async () => {
    const connection = createConnection();
    const window = await openRelogin(connection);
    act(() => closeCloudTakeover());
    await waitFor(() => expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'relogin-1'));
    await waitFor(() => expect(connection.listBrowserLogins).toHaveBeenCalledTimes(2));
    expect(closingWindow()).toBe(window);
    finishClosing();
    expect(within(bankRow()).getByRole('button', { name: '重新登录' })).toHaveFocus();
    expect(settingsWindow()).toHaveAttribute('data-state', 'open');
  });

  it('closes with the settings window, and the browser on the server is closed', async () => {
    const connection = createConnection();
    await openRelogin(connection);
    act(() => useSettingsStore.getState().closeSystemSettings());
    await waitFor(() => expect(getCloudTakeoverState().open).toBe(false));
    await waitFor(() => expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'relogin-1'));
    expect(connection.completeBrowserRelogin).not.toHaveBeenCalled();
    expect(settingsWindow()).toHaveAttribute('data-state', 'closed');
  });
});
