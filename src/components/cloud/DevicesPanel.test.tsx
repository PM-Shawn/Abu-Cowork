// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import type { CloudConnection, DeviceItem } from '@/core/cloud/connection';
import { passSettleInterval } from '@/test/dsWindows';
import DevicesPanel from './DevicesPanel';

const T = 1_796_860_800_000;

function deviceList(initial: DeviceItem[]) {
  let devices = initial;
  const connection = {
    listDevices: vi.fn(async () => devices),
    renameDevice: vi.fn(async (deviceId: string, name: string) => {
      devices = devices.map((device) => (device.deviceId === deviceId ? { ...device, name } : device));
    }),
    removeDevice: vi.fn(async (deviceId: string) => {
      devices = devices.filter((device) => device.deviceId !== deviceId);
    }),
    removeOtherDevices: vi.fn(async () => {
      devices = devices.filter((device) => device.deviceId === 'office');
    }),
  };
  return connection;
}

function renderPanel(connection: ReturnType<typeof deviceList>) {
  return render(
    <DesignSystemProvider>
      <DevicesPanel connection={connection as unknown as CloudConnection} thisDeviceId="office" revision={1} />
    </DesignSystemProvider>,
  );
}

const OFFICE: DeviceItem = { deviceId: 'office', name: '办公室电脑', type: 'desktop', pairedAt: T, lastSeenAt: T, rollbackAtPairing: 0 };
const PHONE: DeviceItem = { deviceId: 'phone', name: '我的手机', type: 'mobile', pairedAt: T, lastSeenAt: null, rollbackAtPairing: 0 };

describe('DevicesPanel', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    setLanguage('system');
  });

  it('lists name, type, last online and paired time, and marks this computer', async () => {
    renderPanel(deviceList([OFFICE, PHONE]));
    const table = await screen.findByRole('table', { name: '设备' });
    const rows = within(table).getAllByRole('row');
    expect(rows[0]).toHaveTextContent(/名称.*类型.*最近在线.*配对时间/);
    expect(rows[1]).toHaveTextContent('办公室电脑');
    expect(within(rows[1]).getByTitle('办公室电脑')).toBeVisible();
    expect(table.compareDocumentPosition(screen.getByRole('button', { name: '移除其他全部设备' }))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(rows[1]).getByText('这台电脑')).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('电脑');
    expect(rows[2]).toHaveTextContent('我的手机');
    expect(rows[2]).toHaveTextContent('手机');
    expect(rows[2]).toHaveTextContent('还没有在线过');
    expect(within(rows[2]).queryByText('这台电脑')).toBeNull();
  });

  it('removes a device after asking, naming it', async () => {
    const connection = deviceList([OFFICE, PHONE]);
    renderPanel(connection);
    await screen.findByText('我的手机');
    fireEvent.click(screen.getAllByRole('button', { name: '移除' })[1]);
    const question = await screen.findByRole('alertdialog', { name: '移除这台设备？' });
    expect(question).toHaveTextContent('「我的手机」会立刻断开，要重新配对才能连接。');
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '移除' }));
    await waitFor(() => expect(connection.removeDevice).toHaveBeenCalledWith('phone'));
    await waitFor(() => expect(screen.queryByText('我的手机')).toBeNull());
  });

  it('keeps stale devices read-only until a successful retry after removal', async () => {
    vi.useFakeTimers({ now: T });
    const connection = deviceList([OFFICE, PHONE]);
    await act(async () => { renderPanel(connection); });
    connection.listDevices.mockRejectedValueOnce(new Error('read failed'));
    fireEvent.click(screen.getAllByRole('button', { name: '移除' })[1]);
    passSettleInterval();
    await act(async () => {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
    });
    expect(connection.removeDevice).toHaveBeenCalledWith('phone');
    expect(screen.getByText('我的手机')).toBeVisible();
    expect(screen.getByText(/显示的是上次读取的内容/)).toBeVisible();
    const actions = screen.getAllByRole('button', { name: /^(修改名称|移除|移除其他全部设备)$/ });
    expect(actions).toHaveLength(5);
    for (const action of actions) expect(action).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    for (const action of actions) expect(action).toBeDisabled();
    await act(async () => {});
    expect(screen.queryByText('我的手机')).toBeNull();
    expect(screen.queryByText(/显示的是上次读取的内容/)).toBeNull();
    expect(screen.getByRole('button', { name: '修改名称' })).toBeEnabled();
  });

  it('removes every other device and keeps this computer', async () => {
    const connection = deviceList([OFFICE, PHONE]);
    renderPanel(connection);
    await screen.findByText('我的手机');
    fireEvent.click(screen.getByRole('button', { name: '移除其他全部设备' }));
    const question = await screen.findByRole('alertdialog', { name: '移除其他全部设备？' });
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '移除其他全部设备' }));
    await waitFor(() => expect(screen.queryByText('我的手机')).toBeNull());
    expect(connection.removeOtherDevices).toHaveBeenCalledTimes(1);
    expect(screen.getByText('办公室电脑')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '移除其他全部设备' })).toBeNull();
  });

  it('renames a device', async () => {
    const connection = deviceList([OFFICE, PHONE]);
    renderPanel(connection);
    await screen.findByText('我的手机');
    fireEvent.click(screen.getAllByRole('button', { name: '修改名称' })[1]);
    fireEvent.change(screen.getByRole('textbox', { name: '设备名称' }), { target: { value: '旧手机' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('旧手机')).toBeInTheDocument();
    expect(connection.renameDevice).toHaveBeenCalledWith('phone', '旧手机');
  });
});
