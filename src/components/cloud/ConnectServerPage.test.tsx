// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import type { CloudConnection, CloudSnapshot, PairOutcome } from '@/core/cloud/connection';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { useSettingsStore } from '@/stores/settingsStore';
import ConnectServerPage from './ConnectServerPage';

const ROUTE_NOTE = '服务器装好后会通过阿布的线路和你的电脑连接，不需要设置网络。对话和文件经过加密，阿布看不到。想让这台电脑只通过自己的线路连接服务器，打开「使用自己的地址」。';
const WINDOWS_NOTE = 'Windows 10 和 Windows Server 2022 上的服务器只能通过阿布的线路连接。';

/** The page's view of the connection: pairing answers with the given outcome. */
function connectionAnswering(outcome: PairOutcome) {
  let snapshot: CloudSnapshot = { status: 'unpaired', server: null, revision: 0 };
  const listeners = new Set<() => void>();
  const pair = vi.fn(async (code: string, ownAddress: string | null) => {
    void code;
    void ownAddress;
    if (outcome.kind === 'paired') {
      snapshot = {
        status: 'connected',
        revision: 1,
        server: { deviceId: 'd1', serverId: 's1', serverName: '办公室服务器', serverEndpointId: 'e1' },
      };
      for (const listener of listeners) listener();
    }
    return outcome;
  });
  const connection = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    start: async () => {},
    pair,
  } as unknown as CloudConnection;
  return { connection, pair };
}

function renderPage(connection: CloudConnection) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <DesignSystemProvider>
      <CloudConnectionContext.Provider value={connection}>{children}</CloudConnectionContext.Provider>
    </DesignSystemProvider>
  );
  return render(<ConnectServerPage open onOpenChange={() => {}} />, { wrapper });
}

async function submitCode(code: string) {
  fireEvent.change(screen.getByLabelText('配对码'), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: '连接' }));
}

describe('ConnectServerPage', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
  });

  afterEach(() => {
    cleanup();
    setLanguage('system');
  });

  it('shows the route note of the first step word for word, and the Windows note beside 「使用自己的地址」', () => {
    renderPage(connectionAnswering({ kind: 'paired' }).connection);
    expect(screen.getByText(ROUTE_NOTE)).toBeInTheDocument();
    const ownAddress = screen.getByRole('switch', { name: '使用自己的地址' });
    const note = screen.getByText(WINDOWS_NOTE);
    expect(ownAddress.closest('div')).toBe(note.parentElement);
    expect(screen.getByLabelText('配对码')).toBeInTheDocument();
  });

  it('pairs through Abu\'s route by default and through the typed address once 「使用自己的地址」 is on', async () => {
    const { connection, pair } = connectionAnswering({ kind: 'expired' });
    renderPage(connection);
    await submitCode('K7M2-9QXA-P4TB');
    await waitFor(() => expect(pair).toHaveBeenCalledWith('K7M2-9QXA-P4TB', null));
    // The switch is disabled while the pairing is in flight; the outcome shows once it ends.
    expect(await screen.findByText('配对码已过期')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '使用自己的地址' })).toBeEnabled();

    fireEvent.click(screen.getByRole('switch', { name: '使用自己的地址' }));
    fireEvent.change(screen.getByLabelText('地址'), { target: { value: '100.64.0.5' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(pair).toHaveBeenLastCalledWith('K7M2-9QXA-P4TB', '100.64.0.5'));
  });

  it('shows 「云端需要更新」 when the server is too old', async () => {
    renderPage(connectionAnswering({ kind: 'serverTooOld' }).connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('云端需要更新')).toBeInTheDocument();
    expect(screen.queryByText('已连接服务器「办公室服务器」')).toBeNull();
  });

  it('explains how to connect when the official route is unavailable', async () => {
    renderPage(connectionAnswering({ kind: 'routeUnavailable' }).connection);
    expect(screen.getByText('暂时无法通过阿布的线路连接。请打开「使用自己的地址」。')).toBeInTheDocument();
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('暂时无法通过阿布的线路连接。请打开「使用自己的地址」。')).toBeInTheDocument();
  });

  it('shows the system keychain error reported during pairing', async () => {
    const { connection, pair } = connectionAnswering({ kind: 'offline' });
    pair.mockRejectedValueOnce(new Error('System keychain is locked'));
    renderPage(connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('System keychain is locked')).toBeInTheDocument();
  });

  it('asks to update the desktop app when the server is too new for it, and opens the update check', async () => {
    useSettingsStore.setState({ systemSettingsOpen: false });
    renderPage(connectionAnswering({ kind: 'clientTooOld' }).connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('服务器上的阿布比这台电脑上的新，请更新电脑应用。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
    expect(useSettingsStore.getState()).toMatchObject({ systemSettingsOpen: true, activeSystemTab: 'about' });
  });

  it('says the server is connected when the versions agree', async () => {
    renderPage(connectionAnswering({ kind: 'paired' }).connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('已连接服务器「办公室服务器」')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '完成' })).toBeInTheDocument();
    expect(screen.queryByText('云端需要更新')).toBeNull();
  });

  it('opens again on an empty code, without the last opening\'s result, and keeps the address', async () => {
    const { connection } = connectionAnswering({ kind: 'paired' });
    const view = renderPage(connection);
    fireEvent.click(screen.getByRole('switch', { name: '使用自己的地址' }));
    fireEvent.change(screen.getByLabelText('地址'), { target: { value: '100.64.0.5' } });
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('已连接服务器「办公室服务器」')).toBeInTheDocument();

    view.rerender(<ConnectServerPage open={false} onOpenChange={() => {}} />);
    view.rerender(<ConnectServerPage open onOpenChange={() => {}} />);
    expect(await screen.findByRole('button', { name: '连接' })).toBeInTheDocument();
    expect(screen.queryByText('已连接服务器「办公室服务器」')).toBeNull();
    expect(screen.getByLabelText('配对码')).toHaveValue('');
    expect(screen.getByLabelText('配对码')).toBeEnabled();
    expect(screen.getByLabelText('地址')).toHaveValue('100.64.0.5');
  });

  it('says the code expired and gives the command that makes a new one', async () => {
    renderPage(connectionAnswering({ kind: 'expired' }).connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('配对码已过期')).toBeInTheDocument();
    expect(screen.getByText('abu pair')).toBeInTheDocument();
  });

  it('says the server is not online', async () => {
    renderPage(connectionAnswering({ kind: 'offline' }).connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('服务器没有在线')).toBeInTheDocument();
    expect(screen.getByText('请检查服务器是否开着。')).toBeInTheDocument();
  });

  it('marks a code that cannot be a pairing code', async () => {
    renderPage(connectionAnswering({ kind: 'invalidCode' }).connection);
    await submitCode('K7M2');
    const field = screen.getByLabelText('配对码');
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByText('配对码有 12 个字符，请对照服务器上显示的配对码重新填写')).toBeInTheDocument();
  });
});
