// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import type { BrowserLoginItem, CloudConnection, CloudSnapshot, DeviceItem } from '@/core/cloud/connection';
import { setLanguage } from '@/i18n';
import { passSettleInterval } from '@/test/dsWindows';
import CloudSettings from './CloudSettings';

const T = 1_796_860_800_000;

function createConnection(initialLogins: BrowserLoginItem[]) {
  let logins = initialLogins;
  const devices: DeviceItem[] = [
    { deviceId: 'office', name: '办公室电脑', type: 'desktop', pairedAt: T, lastSeenAt: T },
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
