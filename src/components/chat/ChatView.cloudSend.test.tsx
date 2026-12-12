// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import ChatView from './ChatView';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { DEFAULT_RUN_LOCATION, useRunLocationStore } from '@/stores/runLocationStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { format, getI18n, getLanguageSetting, setLanguage } from '@/i18n';
import { formatCloudBytes } from '@/core/cloud/cloudTaskRuntime';
import {
  clearAllComposerDrafts,
  getComposerDraftKey,
  readComposerDraft,
  WELCOME_COMPOSER_DRAFT_KEY,
  writeComposerDraft,
} from '@/stores/composerDraftStore';

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

vi.mock('@/core/agent/agentLoopRunner', () => ({
  runAgentLoopDispatched: vi.fn(),
}));

vi.mock('@/utils/electronHost', () => ({
  authorizeElectronUserAttachment: vi.fn(),
  hasElectronCommandHost: vi.fn(() => false),
  hasElectronRawBodyInvoke: vi.fn(() => false),
  hasElectronUserAttachmentAuthorizeHost: vi.fn(() => false),
  hasElectronUserAttachmentReadHost: vi.fn(() => false),
  hasElectronUserAttachmentReleaseHost: vi.fn(() => false),
  hasElectronUserAttachmentSelectHost: vi.fn(() => false),
  readElectronUserAttachment: vi.fn(),
  releaseElectronUserAttachment: vi.fn(),
  selectElectronUserAttachments: vi.fn(),
  canonicalizeElectronPathForPolicy: vi.fn(async () => null),
}));

// The conversation's output folder on disk, where the images of a message are saved (the file
// writes go to the global plugin-fs mock).
vi.mock('@/core/session/sessionDir', () => ({
  getSessionOutputDir: vi.fn(async (conversationId: string) => `/Users/demo/.abu/conversations/${conversationId}/outputs`),
}));

vi.mock('./ChatMessageList', () => ({ default: () => null }));
vi.mock('./ScenarioGuide', () => ({ default: () => null }));

const SERVER = { deviceId: 'd1', serverId: 's1', serverName: '我的服务器', serverEndpointId: 'e1' };
const IMAGE = { id: 'img-1', data: 'aGVsbG8=', mediaType: 'image/png' as const };
const FILE = { id: 'f-1', path: '/Users/demo/Desktop/sales.xlsx', name: 'sales.xlsx' };

/** The main process's side of `abu:cloud`; the upload stops at prepare, which the test reads. */
function installHost() {
  const host = vi.fn(async (action: string, _request?: Record<string, unknown>) => {
    if (action === 'upload.prepare') return { ok: false, error: { code: 'stopped', message: 'stopped by the test' } };
    return { ok: true, value: action === 'upload.list' || action === 'writeBack.list' ? [] : null };
  });
  (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
  return host;
}

describe('ChatView cloud sends', () => {
  const language = getLanguageSetting();
  let call: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setLanguage('zh-CN');
    installDesktopGoalPorts();
    clearAllComposerDrafts();
    useWorkspaceStore.setState({ currentPath: null });
    useChatStore.setState(useChatStore.getInitialState(), true);
    useSettingsStore.setState(useSettingsStore.getInitialState(), true);
    useSettingsStore.setState((state) => ({
      providers: state.providers.map((provider) => (provider.id === 'anthropic' ? { ...provider, enabled: true, apiKey: 'test-key' } : provider)),
    }));
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useToastStore.setState(useToastStore.getInitialState(), true);
    useCloudTaskStore.setState({ links: {}, conversations: {}, sends: {}, uploadRequests: {}, cloudFolders: [] });
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    const snapshot: CloudSnapshot = { status: 'connected', server: SERVER, revision: 1 };
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
    vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(cloudConnection, 'start').mockResolvedValue(undefined);
    call = vi.fn(async (method: string) => {
      if (method === 'cloudFolders.list') return { items: [] };
      throw new Error(`unexpected ${method}`);
    });
    vi.spyOn(cloudConnection, 'call').mockImplementation(call as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearAllComposerDrafts();
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    useCloudTaskStore.setState({ links: {}, conversations: {}, sends: {}, uploadRequests: {}, cloudFolders: [] });
    useRunLocationStore.setState({ lastRunLocation: DEFAULT_RUN_LOCATION });
    setLanguage(language);
  });

  it('shows the image in the new conversation and sends its saved file with the attached file to the cloud task', async () => {
    const host = installHost();
    writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
      text: '看看这张图和这份表', images: [IMAGE], files: [FILE], references: [], selectedSkill: null, selectedAgent: null,
    });
    render(<ChatView />);

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    await waitFor(() => expect(host).toHaveBeenCalledWith('upload.prepare', expect.anything()));
    const request = host.mock.calls.find(([action]) => action === 'upload.prepare')![1] as {
      root: null; attachments: Array<{ source: string; name: string }>; task: { message: string };
    };
    const convId = useChatStore.getState().activeConversationId!;
    const [message] = useChatStore.getState().conversations[convId]!.messages;
    expect(message!.content).toEqual([
      expect.objectContaining({ type: 'image', filePath: expect.stringMatching(/\/images\/.+_0\.png$/u) }),
      { type: 'text', text: '[Attachment: `/Users/demo/Desktop/sales.xlsx`]\n\n看看这张图和这份表' },
    ]);
    const imagePath = (message!.content as Array<{ filePath?: string }>)[0]!.filePath!;
    const imageName = imagePath.split('/').pop()!;
    expect(request.root).toBeNull();
    expect(request.attachments).toEqual([
      { source: FILE.path, name: 'sales.xlsx' },
      { source: imagePath, name: imageName },
    ]);
    expect(request.task.message).toBe([
      '看看这张图和这份表',
      '',
      '[Attachment: `/workspace/.abu-attachments/sales.xlsx`]',
      `[Attachment: \`/workspace/.abu-attachments/${imageName}\`]`,
    ].join('\n'));
  });

  it('uploads follow-up image and file attachments into .abu-attachments/<messageId>/ and calls tasks.send', async () => {
    const convId = useChatStore.getState().createConversation();
    const first = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };
    useChatStore.getState().addMessage(convId, first);
    useCloudTaskStore.getState().link(convId, 'cloud-1');
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理周报', location: 'cloud', status: 'finished', updatedAt: 1,
      workspaceKind: 'upload', origin: { deviceId: SERVER.deviceId },
    }]);

    let preparedRecord: Record<string, unknown> | null = null;
    const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
      if (action === 'upload.prepare') {
        const group = String(request.attachmentGroup);
        const list = request.attachments as Array<{ source: string; name: string }>;
        preparedRecord = {
          kind: 'upload',
          clientRequestId: '00000000-0000-4000-8000-000000000601',
          serverId: SERVER.serverId,
          scan: null,
          attachments: {
            root: '/app/cloud-attachments/req',
            totalBytes: 6,
            excluded: [],
            files: list.map((item) => ({
              kind: 'file', path: `.abu-attachments/${group}/${item.name}`, localPath: `.abu-attachments/${group}/${item.name}`,
              size: 3, sha256: 'a'.repeat(64), mtime: 1, executable: false, chunks: ['a'.repeat(64)],
            })),
          },
          attachmentConversationId: request.attachmentConversationId,
          task: request.task,
          commitRequestId: '00000000-0000-4000-8000-000000000602',
          createRequestId: '00000000-0000-4000-8000-000000000603',
          putRequestIds: {},
          uploadId: null,
          confirmed: [],
          state: 'uploading',
        };
        return { ok: true, value: preparedRecord };
      }
      if (action === 'upload.update') {
        preparedRecord = { ...preparedRecord, ...(request.patch as object) };
        return { ok: true, value: preparedRecord };
      }
      if (action === 'upload.forget') return { ok: true, value: null };
      return { ok: true, value: action === 'upload.list' || action === 'writeBack.list' ? [] : null };
    });
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };

    call.mockImplementation(async (method: string) => {
      if (method === 'cloudFolders.list') return { items: [] };
      if (method === 'uploads.begin') return { uploadId: 'u-follow', missing: [], freeBytes: 4096, capacityKind: 'disk' };
      if (method === 'uploads.commit') return { workspaceId: 'ws-1' };
      if (method === 'tasks.send') return { runId: 'run-2' };
      throw new Error(`unexpected ${method}`);
    });

    writeComposerDraft(getComposerDraftKey(convId), {
      text: '再看这张图和这份表', images: [IMAGE], files: [FILE], references: [], selectedSkill: null, selectedAgent: null,
    });
    render(<ChatView />);

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.send', expect.anything()));
    const messages = useChatStore.getState().conversations[convId]!.messages;
    expect(messages).toHaveLength(2);
    const followUp = messages[1]!;
    expect(followUp.content).toEqual([
      expect.objectContaining({ type: 'image', filePath: expect.stringMatching(/\/images\/.+_0\.png$/u) }),
      { type: 'text', text: '[Attachment: `/Users/demo/Desktop/sales.xlsx`]\n\n再看这张图和这份表' },
    ]);
    const imagePath = (followUp.content as Array<{ filePath?: string }>)[0]!.filePath!;
    const imageName = imagePath.split('/').pop()!;
    const sendParams = call.mock.calls.find(([method]) => method === 'tasks.send')![1] as Record<string, unknown>;
    expect(sendParams).toEqual({
      conversationId: 'cloud-1',
      message: '再看这张图和这份表',
      attachments: [
        `.abu-attachments/${followUp.id}/sales.xlsx`,
        `.abu-attachments/${followUp.id}/${imageName}`,
      ],
      clientRequestId: followUp.id,
    });
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('does not call tasks.send and shows the existing notEnoughSpace message when uploads.begin answers noSpace', async () => {
    const convId = useChatStore.getState().createConversation();
    const first = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };
    useChatStore.getState().addMessage(convId, first);
    useCloudTaskStore.getState().link(convId, 'cloud-1');
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理周报', location: 'cloud', status: 'finished', updatedAt: 1,
      workspaceKind: 'upload', origin: { deviceId: SERVER.deviceId },
    }]);

    const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
      if (action === 'upload.prepare') {
        const group = String(request.attachmentGroup);
        return {
          ok: true,
          value: {
            kind: 'upload',
            clientRequestId: '00000000-0000-4000-8000-000000000604',
            serverId: SERVER.serverId,
            scan: null,
            attachments: {
              root: '/app/cloud-attachments/req',
              totalBytes: 2048,
              excluded: [],
              files: [{
                kind: 'file', path: `.abu-attachments/${group}/sales.xlsx`, localPath: `.abu-attachments/${group}/sales.xlsx`,
                size: 2048, sha256: 'a'.repeat(64), mtime: 1, executable: false, chunks: ['a'.repeat(64)],
              }],
            },
            attachmentConversationId: 'cloud-1',
            task: request.task,
            commitRequestId: '00000000-0000-4000-8000-000000000605',
            createRequestId: '00000000-0000-4000-8000-000000000606',
            putRequestIds: {},
            uploadId: null,
            confirmed: [],
            state: 'uploading',
          },
        };
      }
      if (action === 'upload.forget') return { ok: true, value: null };
      return { ok: true, value: action === 'upload.list' || action === 'writeBack.list' ? [] : null };
    });
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };

    call.mockImplementation(async (method: string) => {
      if (method === 'cloudFolders.list') return { items: [] };
      if (method === 'uploads.begin') return { noSpace: true, neededBytes: 4096, freeBytes: 512, capacityKind: 'disk' };
      throw new Error(`unexpected ${method}`);
    });

    writeComposerDraft(getComposerDraftKey(convId), {
      text: '再看这个', images: [IMAGE], files: [FILE], references: [], selectedSkill: null, selectedAgent: null,
    });
    render(<ChatView />);

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    const expected = format(getI18n().cloud.notEnoughSpace, { needed: formatCloudBytes(4096), free: formatCloudBytes(512) });
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ title: expected }),
    ]));
    expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    expect(useChatStore.getState().conversations[convId]!.messages).toEqual([first]);
    // The words, the image and the file are all back in the composer for the next try.
    expect(screen.getByRole('textbox')).toHaveProperty('value', '再看这个');
    await waitFor(() => expect(readComposerDraft(getComposerDraftKey(convId))).toMatchObject({
      text: '再看这个', images: [expect.objectContaining({ id: IMAGE.id, data: IMAGE.data })], files: [FILE],
    }));
    expect(host).toHaveBeenCalledWith('upload.forget', expect.objectContaining({ clientRequestId: '00000000-0000-4000-8000-000000000604' }));
  });

  it('does not call tasks.send and shows the existing uploadFailed message when preparing a follow-up attachment fails', async () => {
    const convId = useChatStore.getState().createConversation();
    const first = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };
    useChatStore.getState().addMessage(convId, first);
    useCloudTaskStore.getState().link(convId, 'cloud-1');
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理周报', location: 'cloud', status: 'finished', updatedAt: 1,
      workspaceKind: 'upload', origin: { deviceId: SERVER.deviceId },
    }]);

    const host = vi.fn(async (action: string) => {
      if (action === 'upload.prepare') return { ok: false, error: { code: 'excluded', message: 'sensitive' } };
      return { ok: true, value: action === 'upload.list' || action === 'writeBack.list' ? [] : null };
    });
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };

    writeComposerDraft(getComposerDraftKey(convId), {
      text: '发个密钥', images: [], files: [FILE], references: [], selectedSkill: null, selectedAgent: null,
    });
    render(<ChatView />);

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    const expected = format(getI18n().cloud.uploadFailed, { reason: getI18n().cloud.cloudFileExcluded });
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ title: expected }),
    ]));
    expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    expect(useChatStore.getState().conversations[convId]!.messages).toEqual([first]);
    expect(screen.getByRole('textbox')).toHaveProperty('value', '发个密钥');
  });

  describe('a conversation handed to the cloud with 交给云端继续', () => {
    const FIRST = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };

    /** The conversation as `handoffToCloud` leaves it: a read-only copy of the server's, sent there and in the cloud. */
    function handedOffConversation(named?: string) {
      const convId = useChatStore.getState().createConversation();
      useChatStore.getState().addMessage(convId, FIRST);
      useChatStore.setState((state) => {
        state.conversationIndex[convId]!.readOnly = true;
        state.conversations[convId]!.readOnly = true;
      });
      useHandoffStore.setState({
        conversations: { [convId]: 'cloud' },
        sent: { [convId]: { serverId: SERVER.serverId, deviceId: SERVER.deviceId, requestId: 'r1', queuedInputs: [], messageCount: 1 } },
        serverConversations: named ? { [convId]: { serverId: SERVER.serverId, conversationId: named } } : {},
      });
      return convId;
    }

    /** What `completeInstalled` leaves once the conversation is back on this computer. */
    function movedBack(convId: string) {
      useHandoffStore.setState({ conversations: { [convId]: 'device' }, sent: {} });
      useChatStore.setState((state) => {
        state.conversationIndex[convId]!.readOnly = false;
        state.conversations[convId]!.readOnly = false;
      });
    }

    beforeEach(() => {
      call.mockImplementation(async (method: string) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'tasks.send') return { ok: true };
        throw new Error(`unexpected ${method}`);
      });
    });

    afterEach(() => {
      useHandoffStore.setState({ conversations: {}, sent: {}, serverConversations: {} });
    });

    it('sends a message typed into it to the server, under the id the server knows the conversation by', async () => {
      const convId = handedOffConversation('cloud-7');
      writeComposerDraft(getComposerDraftKey(convId), {
        text: '接着整理', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null,
      });
      render(<ChatView />);

      fireEvent.click(screen.getByRole('button', { name: /发送/ }));

      await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.send', {
        conversationId: 'cloud-7', message: '接着整理', clientRequestId: expect.any(String),
      }));
      await waitFor(() => expect(useChatStore.getState().conversations[convId]!.messages.map((message) => message.content))
        .toEqual(['整理周报', '接着整理']));
      expect(vi.mocked(runAgentLoopDispatched)).not.toHaveBeenCalled();
    });

    it('shows the cloud run state above the composer: running, waiting for the person, ended and failed', () => {
      const convId = handedOffConversation();
      render(<ChatView />);
      const status = screen.getByTestId('cloud-task-status');

      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'running' }));
      expect(status).toHaveTextContent('已交给云端，可以合上电脑了');
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'waiting', waitingFor: 'approval' }));
      expect(status).toHaveTextContent('等你确认');
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'finished' }));
      expect(status).toHaveTextContent('已结束');
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'failed' }));
      expect(status).toHaveTextContent('出错了');
    });

    it('runs a message on this computer again, with no cloud state, once 移回这台电脑 has finished', async () => {
      vi.mocked(runAgentLoopDispatched).mockResolvedValue({ reason: 'completed', messageTaken: true } as never);
      const convId = handedOffConversation();
      useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'finished' });
      render(<ChatView />);
      expect(screen.getByTestId('cloud-task-status')).toHaveTextContent('已结束');

      act(() => movedBack(convId));
      expect(screen.queryByTestId('cloud-task-status')).toBeNull();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '再改一下标题' } });
      fireEvent.click(screen.getByRole('button', { name: /发送/ }));

      await waitFor(() => expect(vi.mocked(runAgentLoopDispatched)).toHaveBeenCalledWith(convId, '再改一下标题', expect.anything()));
      expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    });
  });
});
