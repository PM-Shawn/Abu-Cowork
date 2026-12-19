// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as renderBare, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { getI18n, setLanguage } from '@/i18n';
import type { CloudConnection, CloudSnapshot } from '@/core/cloud/connection';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { useChatStore } from '@/stores/chatStore';
import { useMCPStore } from '@/stores/mcpStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { usePermissionStore } from '@/stores/permissionStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { DEFAULT_RUN_LOCATION, useRunLocationStore } from '@/stores/runLocationStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { clearAllComposerDrafts, WELCOME_COMPOSER_DRAFT_KEY, writeComposerDraft } from '@/stores/composerDraftStore';
import ChatInput from './ChatInput';

const SERVER = { deviceId: 'd1', serverId: 's1', serverName: '我的服务器', serverEndpointId: 'e1' };

function connectedCloud(callImpl: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
  const snapshot: CloudSnapshot = { status: 'connected', server: SERVER, revision: 1 };
  const connection = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    start: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
    call: vi.fn(callImpl),
    connectionClock: () => ({ hello: { capabilities: [] }, correction: 0 }),
  } as unknown as CloudConnection;
  return connection;
}

describe('ChatInput cloud workspace bar', () => {
  beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => undefined;
    Element.prototype.scrollIntoView ??= () => undefined;
  });

  beforeEach(() => {
    setLanguage('zh-CN');
    clearAllComposerDrafts();
    useChatStore.setState({
      conversations: {},
      conversationIndex: {},
      activeConversationId: null,
      pendingPermissionMode: undefined,
    });
    useWorkspaceStore.setState({ currentPath: null, recentPaths: ['/Users/demo/big-folder'] });
    usePermissionStore.setState({ persistedGrants: {}, sessionGrants: {} });
    usePermissionStore.getState().grantPermission('/Users/demo/big-folder', ['read', 'write', 'execute'], 'always');
    useSettingsStore.setState({ permissionMode: 'smart' });
    useRunLocationStore.setState({ lastRunLocation: DEFAULT_RUN_LOCATION });
    useCloudTaskStore.setState({ sends: {}, links: {}, uploadRequests: {} });
    useCloudTaskStore.getState().setCloudFolders([
      { id: 'cf-1', name: '每周资料', createdAt: 1_796_860_800_000 },
    ]);
  });

  afterEach(() => {
    cleanup();
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    useCloudTaskStore.setState({ sends: {}, links: {}, uploadRequests: {}, cloudFolders: [] });
    setLanguage('system');
  });

  function renderComposer(ui: ReactElement, connection: CloudConnection) {
    return renderBare(
      <DesignSystemProvider>
        <CloudConnectionContext.Provider value={connection}>{ui}</CloudConnectionContext.Provider>
      </DesignSystemProvider>,
    );
  }

  it('places run location before folder selector and switches to 云端 without uploading when a cloud folder is picked', async () => {
    const user = userEvent.setup();
    const hostMock = vi.fn(async () => ({ ok: true, value: null }));
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: hostMock };
    const connection = connectedCloud(async (method) => {
      if (method === 'cloudFolders.list') return { items: [{ id: 'cf-1', name: '每周资料', createdAt: 1_796_860_800_000 }] };
      return { ok: true };
    });

    renderComposer(<ChatInput variant="welcome" onSend={vi.fn()} />, connection);

    const runLoc = screen.getByRole('combobox', { name: '在哪里运行' });
    expect(screen.getByRole('button', { name: '请配置模型' })).toHaveAttribute('title', '请配置模型');
    expect(screen.getByRole('button', { name: /发送/ }).parentElement).toHaveAttribute('title', '请输入消息后再发送');
    const folderBtn = screen.getByRole('button', { name: getI18n().folder.loadFolder });
    expect(runLoc.compareDocumentPosition(folderBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(runLoc).toHaveTextContent('这台电脑');

    await user.click(folderBtn);
    const cloudFolderItem = await screen.findByRole('menuitemradio', { name: /每周资料/ });
    await user.click(cloudFolderItem);

    await waitFor(() => expect(screen.getByRole('combobox', { name: '在哪里运行' })).toHaveTextContent('云端'));
    expect(useRunLocationStore.getState().lastRunLocation).toBe('cloud');
    // Picking a cloud folder does not trigger local folder scanning/upload.
    expect(hostMock).not.toHaveBeenCalledWith('upload.prepare', expect.anything());
  });

  it('keeps the draft local on request and sends directly with Enter despite a local connector', async () => {
    vi.stubGlobal('__ABU_SHELL__', { cloud: vi.fn() });
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    useSettingsStore.setState({ permissionMode: 'standard' });
    useMCPStore.getState().addServer({ name: 'Local', transport: 'stdio', command: 'local', enabled: true });
    localStorage.setItem('abu-cloud-library:s1:d1', JSON.stringify({ ledger: { localOnly: ['Local'] } }));
    try {
      const onSend = vi.fn();
      const connection = connectedCloud(async () => ({ items: [] }));
      renderComposer(<ChatInput variant="welcome" onSend={onSend} />, connection);
      const field = screen.getByRole('textbox');
      fireEvent.change(field, { target: { value: 'draft' } });
      const smart = screen.getByRole('button', { name: '改为替我审批' });
      smart.focus();
      fireEvent.click(smart);
      expect(field).toHaveFocus();
      expect(useChatStore.getState().pendingPermissionMode).toBe('smart');
      expect(useSettingsStore.getState().permissionMode).toBe('standard');
      fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' }));
      expect(onSend).not.toHaveBeenCalled();
      expect(field).toHaveValue('draft');
      fireEvent.click(screen.getByRole('combobox', { name: '在哪里运行' }));
      fireEvent.click(await screen.findByRole('option', { name: '云端' }));
      expect(await screen.findByText(/只能在这台电脑上用/)).toBeVisible();
      expect(screen.getByRole('button', { name: /发送/ })).toBeEnabled();
      fireEvent.keyDown(field, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    } finally {
      vi.unstubAllGlobals();
      localStorage.removeItem('abu-cloud-library:s1:d1');
      useMCPStore.getState().removeServer('Local');
    }
  });

  it('blocks sending and shows both sizes when the chosen local folder exceeds server free space', async () => {
    const user = userEvent.setup();
    const scan = {
      root: '/Users/demo/big-folder',
      totalBytes: 20 * 1024 * 1024,
      files: [
        {
          path: 'large.bin',
          localPath: '/Users/demo/big-folder/large.bin',
          kind: 'file',
          size: 20 * 1024 * 1024,
          sha256: 'a'.repeat(64),
          mtime: 1_796_860_800_000,
          executable: false,
          chunks: ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), 'e'.repeat(64)],
        },
      ],
      excluded: [],
    };
    let finish = () => {};
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const hostMock = vi.fn(async (action: string) => {
      if (action === 'upload.scan') await pending;
      if (action === 'upload.scan') return { ok: true, value: scan };
      if (action === 'upload.speed') return { ok: true, value: 4 * 1024 * 1024 };
      throw new Error(`unexpected host action ${action}`);
    });
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: hostMock };
    const connection = connectedCloud(async (method, params) => {
      if (method === 'uploads.estimate') {
        expect(params).toEqual({ speedTest: false });
        return { freeBytes: 5 * 1024 * 1024, capacityKind: 'disk' };
      }
      if (method === 'cloudFolders.list') return { items: [] };
      throw new Error(`unexpected ${method}`);
    });

    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    const onSend = vi.fn();
    renderComposer(<ChatInput variant="welcome" onSend={onSend} />, connection);

    // Pick local folder.
    await user.click(screen.getByRole('button', { name: getI18n().folder.loadFolder }));
    await user.click(await screen.findByRole('menuitemradio', { name: /big-folder/ }));
    expect(screen.getByRole('button', { name: '正在扫描文件夹，扫完就能发送' }).parentElement).toHaveAttribute('title', '正在扫描文件夹，扫完就能发送');
    finish();

    // Shows both needed and free sizes. The server needs one chunk more while it puts a file of
    // several chunks together, and a little for each entry (`uploadSpaceNeeded`).
    const noSpace = await screen.findByTestId('cloud-no-space-notice');
    expect(noSpace).toHaveTextContent('24.0 MB');
    expect(noSpace).toHaveTextContent('5.0 MB');
    // The estimate uses the speed measured to this server before: 20 MB at 4 MB/s.
    expect(screen.getByText(/预计时间/)).toHaveTextContent('约 5 秒');
    // The preview keeps nothing for the main process to resume.
    expect(hostMock.mock.calls.map(([action]) => action).sort()).toEqual(['upload.scan', 'upload.speed']);

    // Type a message and verify Send is disabled and does not fire onSend.
    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: '请处理这个文件夹' } });
    const sendBtn = screen.getByRole('button', { name: /发送/ });
    expect(sendBtn).toBeDisabled();
    expect(sendBtn).toHaveAccessibleName('服务器剩余空间不足，无法发送');
    fireEvent.click(sendBtn);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('sends the attached image and file with a cloud task, naming the file where the task sees it', async () => {
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: vi.fn(async () => ({ ok: true, value: null })) };
    const connection = connectedCloud(async (method) => {
      if (method === 'cloudFolders.list') return { items: [] };
      throw new Error(`unexpected ${method}`);
    });
    const image = { id: 'img-1', data: 'aGVsbG8=', mediaType: 'image/png' as const };
    writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
      text: '看看这张图和这份表',
      images: [image],
      files: [{ id: 'f-1', path: '/Users/demo/Desktop/sales.xlsx', name: 'sales.xlsx' }],
      references: [],
      selectedSkill: null,
      selectedAgent: null,
    });
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    const onSend = vi.fn(async () => true);
    renderComposer(<ChatInput variant="welcome" onSend={onSend} />, connection);

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const [message, images, folder, , , cloud] = onSend.mock.calls[0] as unknown as [string, unknown, unknown, unknown, unknown, Record<string, unknown>];
    // The conversation shows the file as on this computer; the task gets it with the message.
    expect(message).toBe('[Attachment: `/Users/demo/Desktop/sales.xlsx`]\n\n看看这张图和这份表');
    expect(images).toEqual([image]);
    expect(folder).toBeNull();
    expect(cloud).toEqual({ localFolderPath: null, taskMessage: '看看这张图和这份表', files: ['/Users/demo/Desktop/sales.xlsx'] });
  });
});
