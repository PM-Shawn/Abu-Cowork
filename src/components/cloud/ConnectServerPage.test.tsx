// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import type { CloudConnection, CloudSnapshot, PairOutcome } from '@/core/cloud/connection';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { useMCPStore } from '@/stores/mcpStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { boundRequests } from '@/test/cloudRequests';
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

  it('numbers the steps, shows the requirements in a tooltip and offers another mirror check', async () => {
    renderPage(connectionAnswering({ kind: 'paired' }).connection);
    expect(screen.getByText('1. 在服务器上运行安装命令')).toBeVisible();
    expect(screen.getByText('2. 填入服务器上显示的配对码')).toBeVisible();
    const requirements = screen.getByRole('button', { name: '查看服务器配置要求' });
    expect(screen.getByRole('switch', { name: '使用自己的地址' })).toHaveFocus();
    expect(screen.queryByText(/^服务器要求/)).toBeNull();
    fireEvent.keyDown(requirements, { key: 'Tab', code: 'Tab' });
    act(() => requirements.focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent(/^服务器要求/);
    act(() => requirements.blur());
    expect(screen.getByText('正在获取安装命令…')).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: '重试' }));
    expect(screen.getByText('正在获取安装命令…')).toBeVisible();
    expect(await screen.findByText(/^暂时无法获取安装命令/)).toBeVisible();
    expect(screen.queryByText(ROUTE_NOTE)).toBeNull();
    const ownAddress = screen.getByRole('switch', { name: '使用自己的地址' });
    const note = screen.getByText(WINDOWS_NOTE);
    expect(screen.getByLabelText('地址').parentElement).toBe(note.parentElement);
    fireEvent.click(ownAddress);
    expect(screen.queryByText(WINDOWS_NOTE)).toBeNull();
    expect(screen.getByLabelText('配对码')).toBeInTheDocument();
  });

  it('pairs through the selected route and locks both fields during pairing', async () => {
    const { connection, pair } = connectionAnswering({ kind: 'expired' });
    renderPage(connection);
    fireEvent.click(screen.getByRole('switch'));
    await submitCode('K7M2-9QXA-P4TB');
    await waitFor(() => expect(pair).toHaveBeenCalledWith('K7M2-9QXA-P4TB', null));
    // The switch is disabled while the pairing is in flight; the outcome shows once it ends.
    expect(await screen.findByText('配对码已过期')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '使用自己的地址' })).toBeEnabled();

    fireEvent.click(screen.getByRole('switch', { name: '使用自己的地址' }));
    fireEvent.change(screen.getByLabelText('地址'), { target: { value: '100.64.0.5' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    expect(screen.getByLabelText('地址')).toBeDisabled();
    expect(screen.getByLabelText('配对码')).toBeDisabled();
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
    expect(screen.queryByText(/暂时无法通过/)).toBeNull();
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.getByText('暂时无法通过阿布的线路连接。请打开「使用自己的地址」。')).toBeInTheDocument();
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('暂时无法通过阿布的线路连接。请打开「使用自己的地址」。')).toBeInTheDocument();
  });

  it('gives examples for invalid addresses and safe guidance for failed pairing', async () => {
    const { connection, pair } = connectionAnswering({ kind: 'invalidAddress' });
    renderPage(connection);
    await submitCode('invalid');
    expect(await screen.findByText(/100.64.0.5 或 abu.example.com:7810/)).toBeVisible();
    pair.mockResolvedValueOnce({ kind: 'failed', reason: 'raw failure' });
    await submitCode('invalid');
    expect(await screen.findByText(/连接没有成功/)).toBeVisible();
    expect(screen.queryByText('raw failure')).toBeNull();
  });

  it('keeps keychain diagnostics out of the dialog', async () => {
    const { connection, pair } = connectionAnswering({ kind: 'offline' });
    pair.mockRejectedValueOnce(new Error('System keychain is locked'));
    renderPage(connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('连接没有成功，请检查地址、配对码和网络后再试。')).toBeVisible();
    expect(screen.queryByText('System keychain is locked')).toBeNull();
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
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(write).toHaveBeenCalledWith('abu pair');
    write.mockRestore();
  });

  it('says the server is not online', async () => {
    renderPage(connectionAnswering({ kind: 'offline' }).connection);
    await submitCode('K7M2-9QXA-P4TB');
    expect(await screen.findByText('服务器没有在线')).toBeInTheDocument();
    expect(screen.getByText('请检查服务器是否开着。')).toBeInTheDocument();
  });

  describe('要带到云端的东西', () => {
    type Reply = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };
    const servers = useMCPStore.getState().servers;

    /** A connected server that still waits for this computer's migration, and the desktop host's answers. */
    function connectedWaitingForMigration(answer: (action: string) => Reply) {
      const cloud = vi.fn(async (action: string) => answer(action));
      (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud };
      let snapshot: CloudSnapshot = {
        status: 'connected', revision: 1, dataEpoch: 'epoch-1',
        server: { deviceId: 'd1', serverId: 's1', serverName: '办公室服务器', serverEndpointId: 'e1' },
      };
      const listeners = new Set<() => void>();
      const connection = {
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        getSnapshot: () => snapshot,
        connectionClock: () => (snapshot.status === 'connected' ? { hello: { dataEpoch: 'epoch-1' }, correction: 0 } : null),
        ...boundRequests(() => snapshot, () => { throw new Error('This suite sends no request'); }),
        start: async () => {},
      } as unknown as CloudConnection;
      const move = (status: CloudSnapshot['status']) => {
        snapshot = { ...snapshot, status, revision: snapshot.revision + 1 };
        for (const listener of listeners) listener();
      };
      return { connection, cloud, move };
    }

    const snapshotCalls = (cloud: ReturnType<typeof vi.fn>) => cloud.mock.calls.filter(([action]) => action === 'library.snapshot').length;

    beforeEach(() => {
      useMCPStore.getState().addServer({ name: '天气服务', transport: 'http', url: 'https://example.com/mcp', enabled: false });
      useMCPStore.getState().addServer({ name: '本机笔记', transport: 'http', url: 'http://localhost:3999/mcp', enabled: false });
    });

    afterEach(() => {
      useMCPStore.setState({ servers });
      delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    });

    it.each([
      ['offline', '服务器没有在线'],
      ['connecting', '正在连接…'],
      ['failed', '连不上服务器，请检查服务器是否开着。'],
      ['serverTooOld', '云端需要更新'],
      ['clientTooOld', '服务器上的阿布比这台电脑上的新，请更新电脑应用。'],
    ] as const)('keeps migration choices while %s', async (status, text) => {
      vi.useFakeTimers({ now: 1_800_000_000_000 });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response()));
      try {
        const { connection, move } = connectedWaitingForMigration(action => ({ ok: true, value: action === 'library.snapshot' ? [] : null }));
        await act(async () => { renderPage(connection); });
        fireEvent.click(screen.getByRole('button', { name: /^连接器/ }));
        fireEvent.click(screen.getByRole('checkbox', { name: '天气服务' }));
        await act(async () => move(status));
        expect(screen.queryByText('已连接服务器「办公室服务器」')).toBeNull();
        expect(screen.getByText(text)).toBeVisible();
        expect(screen.getByRole('checkbox', { name: '天气服务' })).not.toBeChecked();
        expect(screen.getByRole('button', { name: '带到云端' })).toBeEnabled();
        await act(async () => move('connected'));
        expect(screen.getByText('已连接服务器「办公室服务器」')).toBeVisible();
        expect(screen.getByRole('checkbox', { name: '天气服务' })).not.toBeChecked();
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it('keeps what was unticked when the connection drops and comes back, and gives the rest the read choices', async () => {
      const { connection, cloud, move } = connectedWaitingForMigration(action => ({ ok: true, value: action === 'library.snapshot' ? [] : null }));
      renderPage(connection);
      fireEvent.click(await screen.findByRole('button', { name: /^连接器/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: '天气服务' }));
      expect(screen.getByRole('checkbox', { name: '天气服务' })).not.toBeChecked();

      await act(async () => move('connecting'));
      await act(async () => move('connected'));
      await waitFor(() => expect(snapshotCalls(cloud)).toBe(2));
      await waitFor(() => expect(screen.getByRole('checkbox', { name: '本机笔记' })).toBeChecked());
      expect(screen.getByRole('checkbox', { name: '天气服务' })).not.toBeChecked();
    });

    it('waits for the connection that is coming back before carrying, so 「重新上传」 pressed meanwhile is not lost', async () => {
      const { connection, cloud } = connectedWaitingForMigration(action => ({ ok: true, value: action === 'library.snapshot' ? [] : null }));
      let connectionBack = () => {};
      const back = new Promise<void>(resolve => { connectionBack = resolve; });
      const whenAttemptEnds = vi.fn(() => back);
      Object.assign(connection, { whenAttemptEnds });
      renderPage(connection);
      expect(screen.getByText('加载中...')).toBeVisible();
      expect(screen.getByText('已连接服务器「办公室服务器」')).toBeVisible();
      expect(screen.getByText(/云端运行任务时会用到这些设置/)).toBeVisible();
      await screen.findByRole('button', { name: /^连接器/ });
      fireEvent.click(screen.getByRole('button', { name: '带到云端' }));
      expect(whenAttemptEnds).toHaveBeenCalledOnce();
      expect(screen.getByText('正在带到云端…')).toBeVisible();
      await act(async () => {});
      expect(cloud.mock.calls.filter(([action]) => action === 'migration.read')).toHaveLength(1);
      await act(async () => connectionBack());
      await waitFor(() => expect(cloud.mock.calls.filter(([action]) => action === 'migration.read')).toHaveLength(2));
      expect(await screen.findByText('没能把设置带到云端，请检查服务器连接后点「重新上传」。')).toBeVisible();
    });

    it.each([
      ['the library folder cannot be read', { code: 'libraryFileError', message: 'EACCES' }, '无法读取或更新本机的库文件。'],
      ['anything else fails', { code: 'ECONNRESET', message: 'socket hang up' }, '读取失败，请重试。'],
    ])('says why the list could not be read when %s, and 「重试」 reads it again', async (_case, error, reason) => {
      let readable = false;
      const { connection, cloud } = connectedWaitingForMigration(action => (
        action === 'library.snapshot' && !readable ? { ok: false, error } : { ok: true, value: action === 'library.snapshot' ? [] : null }
      ));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      renderPage(connection);
      const notice = await screen.findByText(reason, { selector: '[data-testid="cloud-connect-page"] *' });
      expect(notice).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^连接器/ })).toBeNull();

      readable = true;
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      expect(await screen.findByRole('button', { name: /^连接器/ })).toBeInTheDocument();
      expect(snapshotCalls(cloud)).toBe(2);
      expect(screen.queryByText(reason, { selector: '[data-testid="cloud-connect-page"] *' })).toBeNull();
      expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    });
  });

  it('marks a code that cannot be a pairing code', async () => {
    renderPage(connectionAnswering({ kind: 'invalidCode' }).connection);
    await submitCode('K7M2');
    const field = screen.getByLabelText('配对码');
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByText('配对码有 12 个字符，请对照服务器上显示的配对码重新填写')).toBeInTheDocument();
  });
});
