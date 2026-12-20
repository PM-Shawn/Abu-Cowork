// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import type { CloudConnection, CloudSnapshot } from '@/core/cloud/connection';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { DEFAULT_RUN_LOCATION, useRunLocationStore } from '@/stores/runLocationStore';
import RunLocationSelect from './RunLocationSelect';

function fakeConnection(status: CloudSnapshot['status'], server: CloudSnapshot['server'] = null) {
  let snapshot: CloudSnapshot = { status, server, revision: 1 };
  const listeners = new Set<() => void>();
  const connection = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    start: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
    call: vi.fn(async () => ({ items: [] })),
    pair: vi.fn(async () => ({ kind: 'expired' as const })),
  } as unknown as CloudConnection;
  return {
    connection,
    setSnapshot(next: CloudSnapshot) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

const SERVER = { deviceId: 'd1', serverId: 's1', serverName: '我的服务器', serverEndpointId: 'e1' };

function renderSelect(connection: CloudConnection) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <DesignSystemProvider>
      <CloudConnectionContext.Provider value={connection}>{children}</CloudConnectionContext.Provider>
    </DesignSystemProvider>
  );
  return render(<RunLocationSelect />, { wrapper });
}

describe('RunLocationSelect', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    useRunLocationStore.setState({ lastRunLocation: DEFAULT_RUN_LOCATION });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    setLanguage('system');
  });

  it('defaults to this computer on first new conversation and remembers cloud after selection', async () => {
    const { connection } = fakeConnection('connected', SERVER);
    const first = renderSelect(connection);

    const trigger = screen.getByRole('combobox', { name: '在哪里运行' });
    expect(trigger).toHaveTextContent('这台电脑');

    fireEvent.click(trigger);
    const cloudOption = await screen.findByRole('option', { name: '云端' });
    expect(cloudOption).toHaveAccessibleDescription('我的服务器');
    fireEvent.click(cloudOption);

    await waitFor(() => expect(trigger).toHaveTextContent('云端'));
    expect(useRunLocationStore.getState().lastRunLocation).toBe('cloud');

    // Remounting for a subsequent new conversation remembers the last selection.
    first.unmount();
    renderSelect(connection);
    expect(screen.getByRole('combobox', { name: '在哪里运行' })).toHaveTextContent('云端');
  });

  it.each([
    ['connecting', '正在连接…'],
    ['failed', '连不上服务器，请检查服务器是否开着。'],
    ['serverTooOld', '云端需要更新'],
    ['clientTooOld', '服务器上的阿布比这台电脑上的新，请更新电脑应用。'],
  ] as const)('describes the cloud location while %s', async (status, text) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    renderSelect(fakeConnection(status, SERVER).connection);
    await act(async () => { fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' }); });
    expect(screen.getByRole('option', { name: /云端/ })).toHaveAccessibleDescription('我的服务器 · ' + text);
    expect(screen.queryByText(/服务器没有在线/)).toBeNull();
  });

  it('identifies the offline server and marks the selected location', async () => {
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    renderSelect(fakeConnection('offline', SERVER).connection);
    const trigger = screen.getByRole('combobox');
    expect(trigger).toHaveTextContent('云端 · 未连接');
    fireEvent.click(trigger);
    expect(await screen.findByRole('option', { name: /云端/ })).toHaveAccessibleDescription('我的服务器 · 服务器没有在线');
  });

  it('opens ConnectServerPage when unpaired and returns to this computer when closed', async () => {
    const { connection } = fakeConnection('unpaired', null);
    renderSelect(connection);

    const trigger = screen.getByRole('combobox', { name: '在哪里运行' });
    fireEvent.click(trigger);
    const option = await screen.findByRole('option', { name: '云端' });
    expect(option).toHaveAccessibleDescription('连接你的阿布服务器…');
    fireEvent.click(option);

    const dialog = await screen.findByRole('dialog', { name: '连接服务器' });
    expect(dialog).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '连接服务器' })).toBeNull());
    expect(screen.getByRole('combobox', { name: '在哪里运行' })).toHaveTextContent('这台电脑');
    expect(useRunLocationStore.getState().lastRunLocation).toBe('local');
  });
});
