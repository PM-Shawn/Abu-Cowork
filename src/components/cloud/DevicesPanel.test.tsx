// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import type { CloudConnection, DeviceItem } from '@/core/cloud/connection';
import type { DataLine } from '@/core/cloud/dataLine';
import { passSettleInterval } from '@/test/dsWindows';
import DevicesPanel from './DevicesPanel';

const T = 1_796_860_800_000;
const server = { deviceId: 'office', serverId: 's', serverName: 'Server', serverEndpointId: 'e' };
const LINE: DataLine = { serverId: 's', deviceId: 'office', dataEpoch: 'epoch-1' };

function deviceList(initial: DeviceItem[]) {
  let devices = initial;
  const connection = {
    getSnapshot: vi.fn(() => ({ status: 'connected' as const, server, revision: 1, dataEpoch: LINE.dataEpoch })),
    listDevices: vi.fn(async () => devices),
    renameDevice: vi.fn(async (_line: DataLine, deviceId: string, name: string) => {
      devices = devices.map((device) => (device.deviceId === deviceId ? { ...device, name } : device));
    }),
    removeDevice: vi.fn(async (_line: DataLine, deviceId: string) => {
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
      <DevicesPanel connection={connection as unknown as CloudConnection} thisDeviceId="office" server={server} revision={1} />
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
    useToastStore.setState({ toasts: [] });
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
    await waitFor(() => expect(connection.removeDevice).toHaveBeenCalledWith(LINE, 'phone'));
    await waitFor(() => expect(screen.queryByText('我的手机')).toBeNull());
  });

  it.each(['remove', 'others', 'rename'])('locks the old list while refreshing after %s', async kind => {
    vi.useFakeTimers({ now: T });
    const devices = [OFFICE, PHONE];
    const connection = deviceList(devices);
    await act(async () => { renderPanel(connection); });
    let finish!: (items: DeviceItem[]) => void;
    connection.listDevices.mockResolvedValueOnce(devices).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    if (kind === 'rename') {
      fireEvent.click(screen.getAllByRole('button', { name: '修改名称' })[1]);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '新名称' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
    } else {
      const name = kind === 'remove' ? '移除' : '移除其他全部设备';
      fireEvent.click(screen.getAllByRole('button', { name }).at(-1)!);
      passSettleInterval();
      await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name })); });
    }
    for (const action of screen.getAllByRole('button', { name: /^(修改名称|保存|移除|移除其他全部设备)$/ })) {
      if (action.hasAttribute('aria-disabled')) expect(action).toHaveAttribute('aria-disabled', 'true');
      else expect(action).toBeDisabled();
    }
    await act(async () => { finish([OFFICE]); });
    expect(screen.getByRole('button', { name: '移除' })).toBeEnabled();
  });

  it.each(['移除', '移除其他全部设备'])('does not send %s after a refresh fails with the question open', async name => {
    vi.useFakeTimers({ now: T });
    const connection = deviceList([OFFICE, PHONE]);
    const view = renderPanel(connection);
    await act(async () => {});
    fireEvent.click(screen.getAllByRole('button', { name }).at(-1)!);
    passSettleInterval();
    connection.listDevices.mockRejectedValueOnce(new Error('read failed'));
    await act(async () => { view.rerender(<DesignSystemProvider>
      <DevicesPanel connection={connection as unknown as CloudConnection} thisDeviceId="office" server={{ ...server }} revision={1} />
    </DesignSystemProvider>); });
    expect(screen.getByText(/无法读取设备列表/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name })); });
    expect(connection.removeDevice).not.toHaveBeenCalled();
    expect(connection.removeOtherDevices).not.toHaveBeenCalled();
  });

  it.each(['read', 'target', 'connection', 'refresh'])('keeps only an unsubmitted rename after %s changes', async cause => {
    vi.useFakeTimers({ now: T });
    const connection = deviceList([OFFICE, PHONE]);
    await act(async () => { renderPanel(connection); });
    fireEvent.click(screen.getAllByRole('button', { name: '修改名称' })[1]);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新名称' } });
    if (cause === 'refresh') connection.listDevices.mockResolvedValueOnce([OFFICE, PHONE]);
    if (cause === 'refresh' || cause === 'read') connection.listDevices.mockRejectedValueOnce(new Error('read'));
    if (cause === 'target') connection.listDevices.mockResolvedValueOnce([OFFICE, { ...PHONE, name: '另一个名称' }]);
    if (cause === 'connection') connection.getSnapshot.mockReturnValue({ ...connection.getSnapshot(), revision: 2 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
    if (cause === 'refresh') {
      expect(connection.renameDevice).toHaveBeenCalledOnce();
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(screen.getByText(/显示的是上次读取/)).toBeVisible();
      return;
    }
    expect(connection.renameDevice).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('新名称');
    expect(screen.getByRole('textbox').closest('form')).toHaveTextContent(
      cause === 'read' ? /无法读取设备列表/ : cause === 'target' ? /设备信息已更改/ : /连接已改变/);
    if (cause === 'connection') return;
    if (cause === 'read') await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })); });
    if (cause === 'target') connection.listDevices.mockResolvedValueOnce([OFFICE, { ...PHONE, name: '另一个名称' }]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
    expect(connection.renameDevice).toHaveBeenCalledWith(LINE, 'phone', '新名称');
  });

  it('checks a rename on the new connection after reconnecting', async () => {
    vi.useFakeTimers({ now: T });
    const connection = deviceList([OFFICE, PHONE]);
    const view = renderPanel(connection);
    await act(async () => {});
    fireEvent.click(screen.getAllByRole('button', { name: '修改名称' })[1]);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新名称' } });
    connection.getSnapshot.mockReturnValue({ ...connection.getSnapshot(), revision: 2 });
    await act(async () => { view.rerender(<DesignSystemProvider>
      <DevicesPanel connection={connection as unknown as CloudConnection} thisDeviceId="office" server={server} revision={2} />
    </DesignSystemProvider>); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
    expect(connection.renameDevice).toHaveBeenCalledWith(LINE, 'phone', '新名称');
  });

  it.each(['missing', 'replaced', 'others', 'failed', 'revision', 'device', 'server', 'rename'])(
    'rejects a stale device action after %s', async change => {
      vi.useFakeTimers({ now: T });
      const connection = deviceList([OFFICE, PHONE]);
      await act(async () => { renderPanel(connection); });
      const name = change === 'others' ? '移除其他全部设备' : '移除';
      if (change === 'rename') {
        fireEvent.click(screen.getAllByRole('button', { name: '修改名称' })[1]);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '新名称' } });
      } else {
        fireEvent.click(screen.getAllByRole('button', { name }).at(-1)!);
        passSettleInterval();
      }
      const snapshot = connection.getSnapshot();
      if (change === 'revision') connection.getSnapshot.mockReturnValue({ ...snapshot, revision: 2 });
      if (change === 'device' || change === 'server') {
        connection.getSnapshot.mockReturnValue({ ...snapshot, server: { ...server, [change + 'Id']: 'other' } });
      }
      if (change === 'failed') connection.listDevices.mockRejectedValueOnce(new Error('read failed'));
      if (change === 'missing') connection.listDevices.mockResolvedValueOnce([OFFICE]);
      if (change === 'replaced' || change === 'rename') connection.listDevices.mockResolvedValueOnce([OFFICE, { ...PHONE, pairedAt: T + 1 }]);
      if (change === 'others') connection.listDevices.mockResolvedValueOnce([OFFICE, { ...PHONE, deviceId: 'third' }]);
      await act(async () => {
        fireEvent.click(change === 'rename' ? screen.getByRole('button', { name: '保存' })
          : within(screen.getByRole('alertdialog')).getByRole('button', { name }));
      });
      expect(connection.removeDevice).not.toHaveBeenCalled();
      expect(connection.removeOtherDevices).not.toHaveBeenCalled();
      expect(connection.renameDevice).not.toHaveBeenCalled();
      if (change === 'failed') expect(screen.getByText(/无法读取设备列表/)).toBeVisible();
      if (change === 'missing') expect(screen.queryByText('我的手机')).toBeNull();
      if (['revision', 'device', 'server'].includes(change)) expect(useToastStore.getState().toasts.at(-1)?.type).toBe('error');
    });

  it('keeps stale devices read-only until a successful retry after removal', async () => {
    vi.useFakeTimers({ now: T });
    const connection = deviceList([OFFICE, PHONE]);
    await act(async () => { renderPanel(connection); });
    connection.listDevices.mockResolvedValueOnce([OFFICE, PHONE]).mockRejectedValueOnce(new Error('read failed'));
    fireEvent.click(screen.getAllByRole('button', { name: '移除' })[1]);
    passSettleInterval();
    await act(async () => {
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
    });
    expect(connection.removeDevice).toHaveBeenCalledWith(LINE, 'phone');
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
    const field = screen.getByRole('textbox', { name: '设备名称' });
    fireEvent.change(field, { target: { value: '  ' } });
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(field, { target: { value: '旧手机' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('旧手机')).toBeInTheDocument();
    expect(connection.renameDevice).toHaveBeenCalledWith(LINE, 'phone', '旧手机');
  });
});
