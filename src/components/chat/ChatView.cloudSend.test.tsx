// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { TeamDefinition } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import ChatView from './ChatView';
import MessageGroup from './MessageGroup';
import RightPanel from '@/components/panel/RightPanel';
import { useRightPanelVisibility } from '@/components/panel/useRightPanelVisibility';
import WindowTitleBar from '@/components/window/WindowTitleBar';
import CloudNeedsActionSection from '@/components/cloud/CloudNeedsActionSection';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { clearInputQueue, getQueuedInputs } from '@/core/agent/userInputQueue';
import { scriptedConnection, scriptedServer } from '@/test/cloudLink';
import { fakeRequests } from '@/test/cloudRequests';
import * as managed from '@/core/llm/managedProviderRefresh';
import { CloudDisconnectedError, CloudRpcError } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { transcriptForExport } from '@/core/cloud/serverTranscript';
import * as handoff from '@/core/cloud/handoff';
import { runFailureText } from '@/core/cloud/runFailure';
import { setWritableOn, useHandoffStore } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudGoal } from '@/stores/cloudTaskStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { useImageEditStore } from '@/stores/imageEditStore';
import { usePreviewStore } from '@/stores/previewStore';
import { DEFAULT_RUN_LOCATION, useRunLocationStore } from '@/stores/runLocationStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useTeamStore, type Team } from '@/stores/teamStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { publishPluginActivation } from '@/core/plugin/activationPolicy';
import { expert, hireExperts } from '@/test/teamExperts';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { format, getI18n, getLanguageSetting, setLanguage } from '@/i18n';
import { formatCloudBytes } from '@/core/cloud/cloudTaskRuntime';
import { uploadRecordAnswers } from '@/test/uploadRecordAnswers';
import { pendingDatabase } from '@/test/pendingDatabase';
import type { ImageEditDraft, ImageEditRequest } from '@/types/media';
import { invokeElectronMedia } from '@/utils/electronHost';
import {
  clearAllComposerDrafts,
  getComposerDraftKey,
  readComposerDraft,
  WELCOME_COMPOSER_DRAFT_KEY,
  writeComposerDraft,
} from '@/stores/composerDraftStore';

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

function PanelTitleBar() {
  const { rightPanelBeside, showRightPanelToggle, openRightPanel } = useRightPanelVisibility();
  const { panel } = getI18n();
  return <WindowTitleBar platform="macos" windowsTitleBarOverlay={false} sidebarCollapsed={false}
    showSearch={false} showNewTask={false} showRightPanelToggle={showRightPanelToggle} rightPanelCollapsed={!rightPanelBeside}
    onToggleRightPanel={openRightPanel} onToggleSidebar={vi.fn()} onOpenSearch={vi.fn()} onNewTask={vi.fn()} onOpenWindowMenu={vi.fn()}
    labels={{ appName: 'Abu', editMenu: 'Edit', windowMenu: 'Window', helpMenu: 'Help', showSidebar: 'Show', hideSidebar: 'Hide',
      search: 'Search', newTask: 'New', showPanel: panel.showPanel, hidePanel: panel.hidePanel }} />;
}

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
  invokeElectronMedia: vi.fn(),
}));

// The conversation's output folder on disk, where the images of a message are saved (the file
// writes go to the global plugin-fs mock).
vi.mock('@/core/session/sessionDir', () => ({
  getSessionOutputDir: vi.fn(async (conversationId: string) => `/Users/demo/.abu/conversations/${conversationId}/outputs`),
}));

vi.mock('@/core/session/conversationStorage', async original => ({
  ...await original<typeof import('@/core/session/conversationStorage')>(),
  loadIndex: async () => ({ version: 1, entries: { ...useChatStore.getState().conversationIndex } }),
  updateIndexEntry: async () => {}, flushIndex: async () => {}, releaseConversationWriter: async () => {},
}));

vi.mock('@/core/session/conversationFsRenderer', async original => ({
  rendererConversationFs: {
    ...(await original<typeof import('@/core/session/conversationFsRenderer')>()).rendererConversationFs,
    mkdir: async () => {}, atomicWriteText: async () => {}, exists: async () => false,
  },
}));

vi.mock('./ScenarioGuide', () => ({ default: () => null }));

const SERVER = { deviceId: 'd1', serverId: 's1', serverName: '我的服务器', serverEndpointId: 'e1' };
const LINE = { serverId: SERVER.serverId, deviceId: SERVER.deviceId, dataEpoch: 'epoch-1' };
const IMAGE = { id: 'img-1', data: 'aGVsbG8=', mediaType: 'image/png' as const };
const FILE = { id: 'f-1', path: '/Users/demo/Desktop/sales.xlsx', name: 'sales.xlsx' };
const REPORT_TEAM: Team = { id: 'reports', name: '周报团', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-reader'], createdAt: 1 };
const SERVED_TEAM: TeamDefinition = { id: 'reports', name: '周报团', leader: 'lead', members: ['reader'], missingMembers: 0, requirePlanApproval: false };

function sizeTranscript() {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(720);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(80);
}

function cloudCopy(message: string) {
  const files = {
    'index.json': { version: 1, entries: { 'cloud-9': { id: 'cloud-9', title: 'Reports', createdAt: 1, updatedAt: 2 } } },
    'messages.jsonl': JSON.stringify({ id: 'first', role: 'user', content: message, timestamp: 1 }) + '\n',
    'stream-snapshot.json': null, 'checkpoint.json': null,
  };
  return { data: Buffer.from(JSON.stringify(files)).toString('base64'), nextOffset: null, snapshotId: 'copy' };
}

/**
 * The main process's side of `abu:cloud`; an upload stops at prepare, which the test reads. A task
 * that sends nothing is kept as the main process keeps it (`uploadRecordAnswers`).
 */
function installHost(database?: ReturnType<typeof pendingDatabase>) {
  const records = uploadRecordAnswers();
  const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
    if (/^(ops|inputs)\./.test(action)) return { ok: true, value: (database ??= pendingDatabase()).dispatch(action, request) };
    if (action === 'upload.prepare' && request.workspace === undefined) return { ok: false, error: { code: 'stopped', message: 'stopped by the test' } };
    const answer = records[action];
    if (answer) return { ok: true, value: await answer(request) };
    return { ok: true, value: action === 'writeBack.list' ? [] : null };
  });
  (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
  return host;
}

describe('ChatView cloud sends', () => {
  const language = getLanguageSetting();
  let call: ReturnType<typeof vi.fn>;
  let requests: ReturnType<typeof fakeRequests>;

  beforeEach(() => {
    vi.mocked(runAgentLoopDispatched).mockReset();
    useHandoffStore.setState({ conversations: {}, sent: {}, serverConversations: {} });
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
    useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, followUps: {}, uploadRequests: {}, cloudFolders: [], runHistory: {} });
    useRunLocationStore.setState({ lastRunLocation: 'cloud' });
    const snapshot: CloudSnapshot = { status: 'connected', server: SERVER, revision: 1, dataEpoch: 'epoch-1' };
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
    // The greeting the snapshot comes from names the same data.
    vi.spyOn(cloudConnection, 'connectionClock').mockImplementation(() => {
      const { status, dataEpoch } = cloudConnection.getSnapshot();
      return status === 'connected' ? { hello: { capabilities: [], dataEpoch }, correction: 0 } as never : null;
    });
    vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(cloudConnection, 'start').mockResolvedValue(undefined);
    call = vi.fn(async (method: string) => {
      if (method === 'cloudFolders.list') return { items: [] };
      if (method === 'teams.sync') return { lastPlans: [] };
      throw new Error(`unexpected ${method}`);
    });
    requests = fakeRequests();
    requests.call.mockImplementation(call as never);
  });

  afterEach(() => {
    cleanup();
    for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id);
    vi.useRealTimers();
    useCloudTaskStore.setState({ conversations: {} });
    vi.restoreAllMocks();
    clearAllComposerDrafts();
    delete (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__;
    useCloudTaskStore.setState({ links: {}, conversations: {}, goals: {}, sends: {}, uploadRequests: {}, cloudFolders: [] });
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

  it('keeps the full first message when the new cloud goal reaches its code point limit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_796_860_800_000);
    try {
      installHost();
      const objective = 'a'.repeat(1999) + '🚀';
      const message = objective + ' Keep this instruction';
      writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
        text: '/goal ' + message, images: [], files: [], references: [], selectedSkill: null, selectedAgent: null,
      });
      call.mockImplementation(async (method: string) => {
        if (method === 'cloudFolders.list') return { items: [] };
        if (method === 'tasks.create') return { conversationId: 'cloud-9', queuePosition: 0 };
        if (method === 'handoff.readCopy') return cloudCopy(message);
        throw new Error(method);
      });
      render(<ChatView />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      expect(call).toHaveBeenCalledWith('tasks.create', expect.objectContaining({ message, goal: { objective } }));
      const { conversations, activeConversationId } = useChatStore.getState();
      expect(conversations[activeConversationId!]!.readOnly).toBe(true);
      expect(conversations[activeConversationId!]!.messages[0].content).toBe(message);
    } finally { vi.useRealTimers(); }
  });

  it('starts a cloud task from /goal <objective> on the new-task page in one tasks.create call with goal', async () => {
    installHost();
    writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
      text: '/goal 把合同整理成汇总表', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null,
    });
    const goal = {
      state: {
        id: 'goal-9', revision: 1, objective: '把合同整理成汇总表', phase: 'active' as const, maxRounds: 256, roundsStarted: 0,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1_796_860_800_000, updatedAt: 1_796_860_800_000,
      },
      activation: { goalId: 'goal-9', armed: true, armedAt: 1_796_860_800_000, armedRevision: 1 },
    };
    const order: string[] = [];
    call.mockImplementation(async (method: string) => {
      order.push(method);
      if (method === 'cloudFolders.list') return { items: [] };
      if (method === 'tasks.create') return { conversationId: 'cloud-9', queuePosition: 0, goal };
      if (method === 'handoff.readCopy') return cloudCopy('把合同整理成汇总表');
      throw new Error(`unexpected ${method}`);
    });
    render(<ChatView />);
    const g = getI18n().chat.goal;

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.create', expect.objectContaining({
      message: '把合同整理成汇总表',
      goal: { objective: '把合同整理成汇总表' },
    })));
    await waitFor(() => expect(order.filter((method) => method !== 'cloudFolders.list')).toEqual(['tasks.create', 'handoff.readCopy']));
    const convId = useChatStore.getState().activeConversationId!;
    expect(useCloudTaskStore.getState().links[convId]).toEqual({ cloudId: 'cloud-9', serverId: SERVER.serverId });
    expect(useChatStore.getState().conversations[convId]!.messages.map((message) => message.content)).toEqual(['把合同整理成汇总表']);
    await waitFor(() => expect(screen.getByTestId('goal-bar').textContent).toContain('把合同整理成汇总表'));
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ type: 'success', title: format(g.created, { objective: '把合同整理成汇总表' }) })]);
    // The goal is the cloud's: this computer keeps none and drives none.
    expect(useChatStore.getState().conversations[convId]!.goal).toBeUndefined();
  });

  it('puts file preparation in the same reply status as thinking', async () => {
    installHost();
    const id = useChatStore.getState().createConversation();
    useChatStore.getState().addMessage(id, { id: 'm1', role: 'user', content: '整理报表', timestamp: 1 });
    const request = { messageId: 'm1', task: { message: '整理报表', permissionMode: 'smart' as const,
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4' } }, attachments: [], localFolderPath: null };
    render(<ChatView />);
    for (const phase of ['preparing', 'uploading'] as const) {
      act(() => useCloudTaskStore.getState().setSend(id, { request, phase, sentBytes: 0, totalBytes: 5 }));
      const status = screen.getByText('正在准备文件').closest('[role="status"]');
      expect(status?.closest('[data-chat-scroll-content]')).toBeTruthy();
      expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
      expect(screen.getByRole('button', { name: getI18n().chat.stop })).toBeEnabled();
      expect(screen.queryByRole('button', { name: '重新生成' })).toBeNull();
    }
    await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().chat.stop })));
    expect(useCloudTaskStore.getState().sends[id]).toBeUndefined();
    expect(useChatStore.getState().conversations[id].messages[0].content).toBe('整理报表');
  });

  it('sets a desktop goal and starts the local run when switching a failed /goal cloud upload to this computer', async () => {
    sizeTranscript();
    installHost();
    const convId = useChatStore.getState().createConversation('/Users/demo/reports');
    useChatStore.getState().addMessage(convId, { id: 'm1', role: 'user', content: '整理报表', timestamp: 1_796_860_800_000 });
    useCloudTaskStore.getState().setSend(convId, {
      phase: 'failed',
      sentBytes: 0,
      totalBytes: 10,
      request: {
        task: {
          message: '整理报表',
          permissionMode: 'smart',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4' },
          goal: { objective: '整理报表' },
        } as never,
        localFolderPath: '/Users/demo/reports',
        attachments: [],
        messageId: 'm1',
      },
      failure: { kind: 'offline' },
    });
    render(<ChatView />);

    fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' }));

    await waitFor(() => expect(runAgentLoopDispatched).toHaveBeenCalledWith(convId, '整理报表', { initiatedBy: 'user' }));
    expect(useChatStore.getState().conversations[convId]!.goal).toMatchObject({
      objective: '整理报表',
      phase: 'active',
    });
    expect(screen.getByTestId('goal-bar').textContent).toContain('整理报表');
  });

  it('uploads follow-up image and file attachments into .abu-attachments/<messageId>/ and calls tasks.send', async () => {
    const convId = useChatStore.getState().createConversation();
    const first = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };
    useChatStore.getState().addMessage(convId, first);
    useCloudTaskStore.getState().link(convId, 'cloud-1', SERVER.serverId);
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理周报', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1, contentRevision: 1,
      workspaceKind: 'upload', origin: { deviceId: SERVER.deviceId },
    }], cloudConnection.getSnapshot(), [], 'epoch-1');

    let preparedRecord: Record<string, unknown> | null = null;
    const database = pendingDatabase();
    const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
      if (action.startsWith('ops.')) return { ok: true, value: database.dispatch(action, request) };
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

  describe('an image edit', () => {
    const PATH = '/Users/demo/.abu/conversations/local/outputs/kept/chart.png';
    const digest = 'b'.repeat(64);
    const source = {
      kind: 'source' as const, mimeType: 'image/png' as const, width: 80, height: 60, byteLength: 3,
      fileRef: { originalPath: PATH, captureId: 'capture-1', contentDigest: digest },
    };
    const media = vi.mocked(invokeElectronMedia);
    const mediaCalls = (action: string) => media.mock.calls.filter(([name]) => name === action).map(([, request]) => request as Record<string, unknown>);

    /** A finished cloud conversation whose composer holds an edit of a picture of it. */
    function drawnOn(patch: Partial<ImageEditDraft>, capabilities = ['images']) {
      const convId = useChatStore.getState().createConversation();
      useChatStore.getState().addMessage(convId, { id: 'm1', role: 'user', content: '画一张图', timestamp: 1_796_860_800_000 });
      useCloudTaskStore.getState().link(convId, 'cloud-1', SERVER.serverId);
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '画一张图', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1, contentRevision: 1,
        workspaceKind: 'upload', origin: { deviceId: SERVER.deviceId },
      }], cloudConnection.getSnapshot(), [], 'epoch-1');
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities, dataEpoch: 'epoch-1' } } as never);
      useSettingsStore.setState({ imageGeneration: { watermark: true, defaultId: 'images', backends: [
        { id: 'images', name: 'Images', vendor: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.5-sunburst', apiKey: 'test-key' },
      ] } as never });
      const composerKey = getComposerDraftKey(convId);
      const draft: ImageEditDraft = {
        scope: 'local', conversationId: convId, sourceArtifactId: 'image', sourceCaptureId: 'capture-1', sourceDigest: digest,
        source, activeTool: 'prompt', prompt: '', comments: [], markup: [], region: [], ...patch,
      };
      useImageEditStore.getState().activate({ key: 'edit', composerKey, originalPath: PATH, draft, history: { past: [], future: [] } });
      writeComposerDraft(composerKey, { text: draft.prompt, images: [], files: [], references: [], selectedSkill: null, selectedAgent: null });
      return convId;
    }

    async function answer(method: string) {
      if (method === 'cloudFolders.list') return { items: [] };
      if (method === 'uploads.begin') return { uploadId: 'u-edit', missing: [], freeBytes: 4096, capacityKind: 'disk' };
      if (method === 'uploads.commit') return { workspaceId: 'ws-1' };
      if (method === 'tasks.send') return { runId: 'run-2' };
      throw new Error(`unexpected ${method}`);
    }

    /** The main process, which uploads what `prepare-cloud-edit` wrote. */
    function serve() {
      const database = pendingDatabase();
      let kept: Record<string, unknown> | null = null;
      const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
        if (/^(ops|inputs)\./.test(action)) return { ok: true, value: database.dispatch(action, request) };
        if (action === 'upload.prepare') {
          const group = String(request.attachmentGroup);
          kept = {
            kind: 'upload', clientRequestId: '00000000-0000-4000-8000-000000000611', serverId: SERVER.serverId, scan: null,
            attachments: { root: '/app/cloud-attachments/req', totalBytes: 3, excluded: [],
              files: (request.attachments as Array<{ name: string }>).map(({ name }) => ({
                kind: 'file', path: `.abu-attachments/${group}/${name}`, localPath: `.abu-attachments/${group}/${name}`,
                size: 3, sha256: digest, mtime: 1, executable: false, chunks: [digest],
              })) },
            attachmentConversationId: request.attachmentConversationId, task: request.task,
            commitRequestId: '00000000-0000-4000-8000-000000000612', createRequestId: '00000000-0000-4000-8000-000000000613',
            putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
          };
          return { ok: true, value: kept };
        }
        if (action === 'upload.update') return { ok: true, value: (kept = { ...kept, ...(request.patch as object) }) };
        if (action === 'file.describe') return { ok: true, value: { path: request.path, size: 3, sha256: digest } };
        return { ok: true, value: action === 'upload.list' || action === 'writeBack.list' ? [] : null };
      });
      (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };
      return host;
    }

    beforeEach(() => {
      media.mockReset().mockImplementation(async (action, request) => {
        if (action !== 'prepare-cloud-edit') return undefined as never;
        const { draft, backend } = request as { draft: ImageEditDraft & { id: string; messageId: string }; backend: { id: string } };
        const file = `/Users/demo/.abu/conversations/${draft.conversationId}/outputs/cloud-edits/${draft.id}/image-edit-source.png`;
        const { activeTool: _, source: picture, ...rest } = draft;
        const edit = { ...rest, schemaVersion: 1, backendId: backend.id, capabilityVersion: '1',
          attachmentRefs: [{ ...picture, fileRef: { ...picture.fileRef, originalPath: file } }] } as ImageEditRequest;
        return { request: edit, files: [file] } as never;
      });
      call.mockImplementation(answer);
    });

    afterEach(() => { useImageEditStore.setState({ entries: {}, active: {}, pending: {} }); });

    const send = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
    const sends = () => call.mock.calls.filter(([method]) => method === 'tasks.send').map(([, params]) => params as Record<string, unknown>);

    it('goes to the server with its pictures under the id of its message, and leaves the composer', async () => {
      const convId = drawnOn({ prompt: '把背景换成绿色' });
      serve();
      render(<ChatView />);
      await send();
      await waitFor(() => expect(sends()).toHaveLength(1));
      await waitFor(() => expect(useChatStore.getState().conversations[convId].messages).toHaveLength(2));
      const message = useChatStore.getState().conversations[convId].messages[1];
      expect(sends()[0]).toEqual({
        conversationId: 'cloud-1', message: '把背景换成绿色', clientRequestId: message.id,
        attachments: [`.abu-attachments/${message.id}/image-edit-source.png`], imageEdit: message.imageEditRequest,
      });
      expect(message).toMatchObject({ content: '把背景换成绿色', imageEditRequest: { id: message.id, messageId: message.id } });
      expect(JSON.stringify(sends()[0])).not.toContain('test-key');
      expect(mediaCalls('discard-cloud-edit')).toEqual([{ conversationId: convId, requestId: message.id }]);
      expect(mediaCalls('prepare-edit')).toEqual([]);
      expect(useImageEditStore.getState().active[getComposerDraftKey(convId)]).toBeUndefined();
      expect(screen.getByRole('textbox')).toHaveProperty('value', '');
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('described by its comments alone is a message of their words', async () => {
      drawnOn({ comments: [
        { id: 'c1', point: { x: 0.2, y: 0.2 }, text: ' 这里加一只鸟 ' }, { id: 'c2', point: { x: 0.4, y: 0.2 }, text: ' ' },
        { id: 'c3', point: { x: 0.6, y: 0.2 }, text: '去掉水印' },
      ] });
      serve();
      render(<ChatView />);
      await send();
      await waitFor(() => expect(sends()).toMatchObject([{ message: '这里加一只鸟\n去掉水印', imageEdit: { prompt: '', comments: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] } }]));
    });

    it.each([
      ['a server that does not know image edits', [], undefined, '云端需要更新'],
      ['no image service', ['images'], { watermark: true, backends: [] }, undefined],
    ])('stays in the composer with %s', async (_, capabilities, imageGeneration, title) => {
      const convId = drawnOn({ prompt: '把背景换成绿色' }, capabilities);
      if (imageGeneration) useSettingsStore.setState({ imageGeneration: imageGeneration as never });
      serve();
      render(<ChatView />);
      await send();
      expect(useToastStore.getState().toasts.map(toast => toast.title)).toEqual([title ?? getI18n().media.serviceUnavailable]);
      expect(sends()).toEqual([]);
      expect(mediaCalls('prepare-cloud-edit')).toEqual([]);
      expect(useImageEditStore.getState().active[getComposerDraftKey(convId)]).toBe('edit');
      expect(screen.getByRole('textbox')).toHaveProperty('value', '把背景换成绿色');
    });

    it('keeps its pictures after a lost answer, and retries the same request', async () => {
      sizeTranscript();
      const convId = drawnOn({ prompt: '把背景换成绿色' });
      serve();
      let lost = true;
      call.mockImplementation(async (method: string) => {
        if (method === 'tasks.send' && lost) throw new CloudDisconnectedError();
        return answer(method);
      });
      render(<ChatView />);
      await send();
      const retry = await screen.findByRole('button', { name: '重试' });
      expect(mediaCalls('discard-cloud-edit')).toEqual([]);
      lost = false;
      await act(async () => fireEvent.click(retry));
      await waitFor(() => expect(sends()).toHaveLength(2));
      expect(sends()[1]).toEqual(sends()[0]);
      expect(sends()[1].imageEdit).toMatchObject({ id: sends()[1].clientRequestId });
      expect(mediaCalls('prepare-cloud-edit')).toHaveLength(1);
      await waitFor(() => expect(mediaCalls('discard-cloud-edit')).toEqual([{ conversationId: convId, requestId: sends()[1].clientRequestId }]));
    });
  });

  it('does not call tasks.send and shows the existing notEnoughSpace message when uploads.begin answers noSpace', async () => {
    const database = pendingDatabase();
    const convId = useChatStore.getState().createConversation();
    const first = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };
    useChatStore.getState().addMessage(convId, first);
    useCloudTaskStore.getState().link(convId, 'cloud-1', SERVER.serverId);
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理周报', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1, contentRevision: 1,
      workspaceKind: 'upload', origin: { deviceId: SERVER.deviceId },
    }], cloudConnection.getSnapshot(), [], 'epoch-1');

    const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
      if (action.startsWith('ops.')) return { ok: true, value: database.dispatch(action, request) };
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
    expect((await screen.findByText(expected)).closest('[data-chat-input-area]')).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    expect(useChatStore.getState().conversations[convId]!.messages).toEqual([first]);
    // The words, the image and the file are all back in the composer for the next try.
    expect(screen.getByRole('textbox')).toHaveProperty('value', '再看这个');
    await waitFor(() => expect(readComposerDraft(getComposerDraftKey(convId))).toMatchObject({
      text: '再看这个', images: [expect.objectContaining({ id: IMAGE.id, data: IMAGE.data })], files: [FILE],
    }));
    expect(host).toHaveBeenCalledWith('upload.forget', expect.objectContaining({ clientRequestId: '00000000-0000-4000-8000-000000000604' }));
  });

  it('shows a failed attachment under the follow-up and offers retry without sending a task', async () => {
    sizeTranscript();
    const convId = useChatStore.getState().createConversation();
    const first = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };
    useChatStore.getState().addMessage(convId, first);
    useCloudTaskStore.getState().link(convId, 'cloud-1', SERVER.serverId);
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理周报', location: 'cloud', locationCurrent: true, status: 'finished', updatedAt: 1, contentRevision: 1,
      workspaceKind: 'upload', origin: { deviceId: SERVER.deviceId },
    }], cloudConnection.getSnapshot(), [], 'epoch-1');

    const database = pendingDatabase();
    const host = vi.fn(async (action: string, request: Record<string, unknown> = {}) => {
      if (action.startsWith('ops.')) return { ok: true, value: database.dispatch(action, request) };
      if (action === 'upload.prepare') return { ok: false, error: { code: 'excluded', message: 'sensitive' } };
      return { ok: true, value: action === 'upload.list' || action === 'writeBack.list' ? [] : null };
    });
    (globalThis as { __ABU_SHELL__?: unknown }).__ABU_SHELL__ = { cloud: host };

    writeComposerDraft(getComposerDraftKey(convId), {
      text: '发个密钥', images: [], files: [FILE], references: [], selectedSkill: null, selectedAgent: null,
    });
    render(<ChatView />);

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    expect((await screen.findByText(getI18n().cloud.cloudFileExcluded)).closest('[data-chat-scroll-content]')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '改用这台电脑' })).toBeEnabled();
    expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    expect(useChatStore.getState().conversations[convId]!.messages).toEqual([first]);
    expect(screen.getByRole('textbox')).toHaveProperty('value', '');
  });

  describe('a new task for an expert team', () => {
    const draft = (text: string) => writeComposerDraft(WELCOME_COMPOSER_DRAFT_KEY, {
      text, images: [], files: [FILE], references: [], selectedSkill: null, selectedAgent: null,
    });
    const prepared = (host: ReturnType<typeof installHost>) => host.mock.calls.filter(([action]) => action === 'upload.prepare')
      .map(([, request]) => (request as { task: { message: string; teamId?: string } }).task);
    const press = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });

    beforeEach(() => {
      publishPluginActivation({}, [], true);
      hireExperts(expert('lead'), expert('reader'));
      useTeamStore.setState({ teams: [REPORT_TEAM], managedTeamSources: {} });
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: ['teams'] }, correction: 0 } as never);
    });
    afterEach(() => {
      useTeamStore.setState({ teams: [] });
      useDiscoveryStore.setState({ agents: [] });
    });

    it.each([
      ['picked for it', '看看这份表', 'reports'],
      ['named in its text', '@周报团，看看这份表', undefined],
    ])('starts with the team %s', async (_how, text, pendingTeamId) => {
      const host = installHost();
      useChatStore.setState({ pendingTeamId });
      draft(text);
      render(<ChatView />);
      await press();
      await waitFor(() => expect(prepared(host)).toEqual([expect.objectContaining({
        teamId: 'reports', message: '看看这份表\n\n[Attachment: `/workspace/.abu-attachments/sales.xlsx`]',
      })]));
      const { conversations, activeConversationId } = useChatStore.getState();
      expect(conversations[activeConversationId!]!.teamId).toBe('reports');
    });

    it('keeps a message for a team that works on this computer only, with its file, in the composer', async () => {
      const host = installHost();
      hireExperts(expert('lead', { managed: { source: 'organization' } as never }), expert('reader'));
      useChatStore.setState({ pendingTeamId: 'reports' });
      draft('看看这份表');
      render(<ChatView />);
      await press();
      await waitFor(() => expect(useToastStore.getState().toasts.at(-1)?.title).toBe(getI18n().cloud.teamOfOrganization));
      expect(prepared(host)).toEqual([]);
      expect(useChatStore.getState().conversationIndex).toEqual({});
      expect(screen.getByRole('textbox')).toHaveValue('看看这份表');
      expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY)).toMatchObject({ text: '看看这份表', files: [FILE] });
    });

    it('leaves the task to Abu when the picked team was deleted', async () => {
      const host = installHost();
      useChatStore.setState({ pendingTeamId: 'gone' });
      draft('看看这份表');
      render(<ChatView />);
      await press();
      await waitFor(() => expect(prepared(host)).toHaveLength(1));
      expect(prepared(host)[0]).not.toHaveProperty('teamId');
    });
  });

  describe('a conversation handed to the cloud with 交给云端继续', () => {
    const FIRST ={ id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };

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
      const snapshot = cloudConnection.getSnapshot();
      if (snapshot.status === 'connected') useCloudTaskStore.getState().setConversations([
        { ...remote, id: named ?? convId, status: 'finished' },
      ], snapshot, [], 'epoch-1');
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

    async function serveConversation(method: string) {
      if (method === 'cloudFolders.list') return { items: [] };
      if (method === 'teams.sync') return { lastPlans: [] };
      if (method === 'conversations.read') return { lines: [FIRST], firstLine: 0, lastLine: 0, totalLines: 1 };
      if (method === 'tasks.send' || method === 'questions.answer') return { ok: true };
      throw new Error(`unexpected ${method}`);
    }

    beforeEach(() => {
      call.mockImplementation(serveConversation);
      installHost();
    });

    afterEach(() => {
      useHandoffStore.setState({ conversations: {}, sent: {}, serverConversations: {} });
    });

    const question = { header: 'Format', question: 'Format?', multiSelect: false, options: [{ label: 'PDF' }, { label: 'Word' }] };

    const remote = { id: 'remote', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1, status: 'running' } as const;

    type Listed = Parameters<ReturnType<typeof useCloudTaskStore.getState>['setConversations']>[0];
    const approval = { ...remote, status: 'waiting', waitingFor: 'approval',
      pending: { id: 'a', revision: 1, detail: { command: 'ls' } } } as const;

    async function openRemote(item: Listed[number] = remote, dataEpoch?: string) {
      vi.useFakeTimers({ now: 1000 });
      useCloudTaskStore.getState().setConversations([item], cloudConnection.getSnapshot(), [], dataEpoch);
      await useChatStore.getState().switchConversation(remote.id);
      await act(async () => { render(<ChatView />); });
    }

    it('does not refresh local managed models when a cloud attempt ends', async () => {
      const refresh = vi.spyOn(managed, 'refreshManagedProvider').mockResolvedValue(undefined);
      useSettingsStore.setState(state => ({
        providers: state.providers.map(provider => ({ ...provider, source: 'managed' as const })),
      }));
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: ['liveOutput'], dataEpoch: 'epoch-1' } } as never);
      const output = { conversationId: remote.id, runId: 'r', attemptId: 'a', number: 0, frames: [] };
      call.mockImplementation(async method => method === 'conversations.watch' ? { output }
        : method === 'conversations.unwatch' ? { ok: true } : serveConversation(method));
      await openRemote(remote, 'epoch-1');
      expect(useChatStore.getState().conversations.remote.status).toBe('running');
      refresh.mockClear();
      await act(async () => {
        useCloudTaskStore.getState().applyRunState({ conversationId: remote.id, state: 'finished' }, SERVER.serverId);
      });
      expect(useChatStore.getState().conversations.remote.status).toBe('idle');
      expect(refresh).not.toHaveBeenCalled();
    });

    it('leaves the turns of a conversation ended while the server compacts it', async () => {
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: ['liveOutput'], dataEpoch: 'epoch-1' } } as never);
      const output = { conversationId: remote.id, runId: 'r', attemptId: 'a', number: 0, frames: [] };
      call.mockImplementation(async method => method === 'conversations.watch' ? { output }
        : method === 'conversations.unwatch' ? { ok: true } : serveConversation(method));
      await openRemote({ ...remote, runId: 'r', compaction: { runId: 'r', state: 'running' } }, 'epoch-1');
      expect(screen.getAllByText(getI18n().chat.compressingContext).length).toBeGreaterThan(0);
      expect(call).toHaveBeenCalledWith('conversations.read', expect.anything());
      expect(call).not.toHaveBeenCalledWith('conversations.watch', expect.anything());
      expect(useChatStore.getState().conversations.remote.status).toBe('idle');
    });

    it.each(['local copy', 'server only'])('resumes only the remaining stopped inputs (%s)', async kind => {
      vi.useFakeTimers({ now: 1000 });
      const server = scriptedServer(SERVER);
      const connection = scriptedConnection(SERVER, server.transport);
      const queuedInputs = [{ id: 'a', text: '核查数据', timestamp: 2 }, { id: 'b', text: '撰写周报', timestamp: 3 }];
      installHost();
      const local = kind === 'local copy';
      const item = local ? { ...remote, id: 'cloud-9' } : remote;
      const output = { conversationId: item.id, runId: 'r', attemptId: 'a', number: 0, frames: [] };
      server.answerWith(async method => {
        if (method === 'tasks.stop') return { result: { ok: true, queuedInputs } };
        if (method === 'tasks.queue') return { result: { ok: true } };
        if (method === 'conversations.watch') return { result: { output } };
        if (method === 'conversations.unwatch') return { result: { ok: true } };
        if (method === 'handoff.readCopy') return { result: { ...cloudCopy('整理周报'), snapshotId: '00000000-0000-4000-8000-000000000001' } };
        return { result: await serveConversation(method) };
      });
      await connection.start();
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: ['liveOutput'], dataEpoch: 'epoch-1' } } as never);
      requests.on.mockImplementation(line => connection.on(line));
      vi.spyOn(cloudConnection, 'stopViewedTask').mockImplementation(connection.stopViewedTask.bind(connection));
      const id = local ? handedOffConversation(item.id) : item.id;
      try {
        if (local) {
          useCloudTaskStore.getState().link(id, item.id, SERVER.serverId);
          useCloudTaskStore.getState().setConversations([item], cloudConnection.getSnapshot(), [], 'epoch-1');
          await act(async () => { render(<ChatView />); });
        } else await openRemote(remote, 'epoch-1');
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().chat.stop })); });
        expect(server.sent('tasks.stop')).toMatchObject([{ conversationId: item.id }]);
        expect(getQueuedInputs(id)).toMatchObject(queuedInputs);
        for (const item of queuedInputs) expect(screen.getByText(item.text)).toBeVisible();
        await act(async () => useCloudTaskStore.getState().applyRunState({ conversationId: item.id, state: 'stopped' }, SERVER.serverId));
        expect(screen.getByRole('button', { name: getI18n().queueStrip.resume })).toBeVisible();
        await act(async () => fireEvent.click(screen.getAllByRole('button', { name: getI18n().queueStrip.cancel })[0]));
        expect(getQueuedInputs(id)).toMatchObject(queuedInputs.slice(1));
        if (local) {
          setWritableOn(id, { serverId: SERVER.serverId, deviceId: SERVER.deviceId, conversationId: item.id, dataEpoch: 'epoch-1' });
          await act(async () => { useCloudTaskStore.getState().unlink(id); movedBack(id); });
          expect(screen.getByRole('button', { name: getI18n().queueStrip.resume })).toBeVisible();
        } else {
          await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().queueStrip.resume })));
          expect(server.sent('tasks.queue')).toMatchObject([{ conversationId: item.id, change: { action: 'restore', inputs: queuedInputs.slice(1) } }]);
          expect(getQueuedInputs(id)).toEqual([]);
        }
      } finally {
        cleanup();
        clearInputQueue(id);
        connection.stop();
      }
    });

    it('streams into the displayed server conversation, exports it and stops only the cloud task', async () => {
      const listeners = new Set<Parameters<typeof cloudConnection.onEvent>[0]>();
      vi.spyOn(cloudConnection, 'onOutput').mockImplementation(listener => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      });
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: ['liveOutput'], dataEpoch: 'epoch-1' } } as never);
      const stop = vi.spyOn(cloudConnection, 'stopViewedTask').mockResolvedValue({ ok: true });
      const cancel = vi.spyOn(useChatStore.getState(), 'cancelStreaming');
      const output = { conversationId: remote.id, runId: 'r', attemptId: 'a', number: 0, frames: [] };
      call.mockImplementation(async method => method === 'conversations.watch' ? { output }
        : method === 'conversations.unwatch' ? { ok: true } : serveConversation(method));
      await openRemote(remote, 'epoch-1');
      expect(call.mock.calls.map(([method]) => method).filter(method => method.startsWith('conversations.')))
        .toEqual(['conversations.read', 'conversations.watch']);
      const message = { id: 'a', loopId: 'r', timestamp: 2, content: 'Partial reply', isStreaming: true };
      await act(async () => {
        for (const receive of listeners) receive({ type: 'conversation.output', seq: 0, conversationId: remote.id,
          payload: { ...output, number: 1, frames: [{ p: 'chat', m: 'message', a: [remote.id, { ...message, content: { at: 0, text: message.content } }] }] } });
      });
      expect(useChatStore.getState().conversations.remote.messages).toEqual([FIRST, { ...message, role: 'assistant' }]);
      const exported = await transcriptForExport(useCloudTaskStore.getState().conversations.remote, new AbortController().signal);
      expect(exported?.messages).toBe(useChatStore.getState().conversations.remote.messages);
      fireEvent.click(screen.getByRole('button', { name: getI18n().chat.stop }));
      expect(stop).toHaveBeenCalledWith(LINE, remote.id, expect.any(String));
      expect(cancel).not.toHaveBeenCalled();
    });

    it('shows the experts of a batch at work on the server and stops the cloud task from its card', async () => {
      const stop = vi.spyOn(cloudConnection, 'stopViewedTask').mockResolvedValue({ ok: true });
      const cancel = vi.spyOn(useChatStore.getState(), 'cancelStreaming');
      const batch = { id: 'batch', name: 'run_agent_batch', input: { concurrency: 1, tasks: [{ task: 'Check the north' }, { task: 'Check the south' }] } };
      useCloudTaskStore.getState().setConversations([remote], cloudConnection.getSnapshot(), []);
      // The transcript is virtualized and has no height here, so the turn is rendered by itself.
      render(<MessageGroup conversationId={remote.id} cloudConversation cloudRunning isLastGroup
        messages={[{ id: 'a', role: 'assistant', content: '', loopId: 'r', timestamp: 2, toolCalls: [batch] }]} />);
      const t = getI18n();
      const row = (label: string, status: string) => screen.getByRole('button', { name: format(t.batch.openTaskLabel, { label, status }) });
      expect(row('Check the north', t.workspace.agentStatusRunning)).toBeVisible();
      expect(row('Check the south', t.workspace.agentStatusQueued)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: t.batch.stopButton }));
      expect(stop).toHaveBeenCalledWith(LINE, remote.id, expect.any(String));
      expect(cancel).not.toHaveBeenCalled();
    });

    it('reuses the stop request after eight seconds and keeps the reply on disconnect', async () => {
      const change = watchConnection();
      const stop = vi.spyOn(cloudConnection, 'stopViewedTask').mockImplementation(() => new Promise(() => {}));
      call.mockImplementation(serveConversation);
      await openRemote();
      fireEvent.click(screen.getByRole('button', { name: getI18n().chat.stop }));
      expect(screen.getByRole('button', { name: '正在停止…' })).toHaveAttribute('aria-disabled', 'true');
      await act(async () => vi.advanceTimersByTimeAsync(8000));
      fireEvent.click(screen.getByRole('button', { name: '再次发送停止' }));
      expect(stop).toHaveBeenCalledTimes(2);
      expect(stop.mock.calls[0]).toEqual(stop.mock.calls[1]);
      await change('offline', 2);
      expect(screen.getByText('正在重新连接')).toBeVisible();
      expect(screen.getByRole('button', { name: '正在停止…' })).toHaveAttribute('aria-disabled', 'true');
      await act(async () => vi.advanceTimersByTimeAsync(8000));
      expect(screen.getByRole('button', { name: getI18n().chat.stop })).toHaveAttribute('aria-disabled', 'true');
      expect(useChatStore.getState().conversations.remote.messages[0]).toEqual(FIRST);
      await change('connected', 3);
      expect(screen.queryByText('正在重新连接')).toBeNull();
      expect(screen.getByRole('button', { name: getI18n().chat.stop })).toHaveAttribute('aria-disabled', 'true');
      act(() => useCloudTaskStore.getState().setConversations([remote], cloudConnection.getSnapshot(), [], 'epoch-1'));
      expect(screen.getByRole('button', { name: '再次发送停止' })).not.toHaveAttribute('aria-disabled', 'true');
    });

    function watchConnection() {
      const listeners = new Set<() => void>();
      vi.mocked(cloudConnection.subscribe).mockImplementation((listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      });
      // `null`: this computer has not been greeted since it started.
      return async (status: 'offline' | 'connected', revision: number, dataEpoch: string | null = 'epoch-1') => {
        vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ status, server: SERVER, revision, dataEpoch: dataEpoch ?? undefined });
        await act(async () => { listeners.forEach((listener) => listener()); });
      };
    }

    it.each([
      ['running', '', 1], ['running', '写好了一半', 1], ['finished', '写好了', 0],
    ] as const)('shows reconnecting in the one row of a reply under way: %s, 「%s」', async (status, content, lines) => {
      const change = watchConnection();
      sizeTranscript();
      vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ status: 'connected', server: SERVER, revision: 1, dataEpoch: 'epoch-1' });
      const messages = [{ ...FIRST, loopId: 'r' },
        { id: 'a', role: 'assistant' as const, content, timestamp: FIRST.timestamp + 1, loopId: 'r', isStreaming: status === 'running' }];
      call.mockImplementation(async method => method === 'conversations.read'
        ? { lines: messages, firstLine: 0, lastLine: 1, totalLines: 2 } : serveConversation(method));
      await openRemote({ ...remote, status, runId: 'r' });
      expect(screen.getAllByRole('img', { name: 'Abu' })).toHaveLength(1);
      await change('offline', 2);
      expect(screen.queryAllByText('正在重新连接')).toHaveLength(lines);
      expect(screen.getAllByRole('img', { name: 'Abu' })).toHaveLength(1);
      expect(screen.queryByText('思考中')).toBeNull();
    });

    it.each([
      ['running', '', false, 1], ['running', '写到一半', false, 0], ['running', '', true, 0], ['finished', '', false, 0],
    ] as const)('shows thinking for a saved reply that has just begun, before its live output: %s, 「%s」, ended %s', async (status, content, ended, lines) => {
      sizeTranscript();
      vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ status: 'connected', server: SERVER, revision: 1, dataEpoch: 'epoch-1' });
      const messages = [{ ...FIRST, loopId: 'r' },
        { id: 'a', role: 'assistant' as const, content, timestamp: FIRST.timestamp + 1, loopId: 'r', isStreaming: false, ...(ended && { streamEnded: true as const }) }];
      call.mockImplementation(async method => method === 'conversations.read'
        ? { lines: messages, firstLine: 0, lastLine: 1, totalLines: 2 } : serveConversation(method));
      await openRemote({ ...remote, status, runId: 'r' });
      expect(screen.getAllByRole('img', { name: 'Abu' })).toHaveLength(1);
      expect(screen.queryAllByText('思考中')).toHaveLength(lines);
    });

    it('keeps the composer answer until the question is read again', async () => {
      const change = watchConnection();
      const item: Listed[number] = { ...remote, status: 'waiting', waitingFor: 'question',
        pending: { id: 'q', revision: 1, detail: { payload: { questions: [question] } } } };
      await openRemote(item);
      const field = document.querySelector('[data-chat-composer]')!;
      fireEvent.change(field, { target: { value: 'HTML' } });
      const send = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      for (const status of ['offline', 'connected'] as const) {
        await change(status, 2);
        await send();
        expect(call).not.toHaveBeenCalledWith('questions.answer', expect.anything());
        expect(field).toHaveValue('HTML');
      }
      await act(async () => { useCloudTaskStore.getState().setConversations([item], cloudConnection.getSnapshot()); });
      await send();
      expect(call).toHaveBeenCalledWith('questions.answer', expect.objectContaining({ questionId: 'q', answer: 'HTML' }));
    });

    it('refreshes a newly linked copy when the run finishes before its first listing', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost();
      const localId = handedOffConversation('cloud-9');
      const state = useCloudTaskStore.getState;
      state().link(localId, 'cloud-9', SERVER.serverId);
      state().applyRunState({ conversationId: 'cloud-9', state: 'running' }, SERVER.serverId);
      call.mockImplementation(async method => method === 'handoff.readCopy' ? cloudCopy('完成报告') : serveConversation(method));
      await act(async () => { render(<ChatView />); });
      await act(async () => { state().applyRunState({ conversationId: 'cloud-9', state: 'finished' }, SERVER.serverId); });
      expect(useChatStore.getState().conversations[localId].messages[0].content).toBe('完成报告');
      expect(state().runHistory['cloud-9']).toBeUndefined();
    });

    it.each(['read failed', 'moving'])('keeps the copy on this computer in view and unread when its refresh ends with %s', async (outcome) => {
      vi.useFakeTimers({ now: 1000 });
      installHost();
      const localId = handedOffConversation('cloud-9');
      const state = useCloudTaskStore.getState;
      state().link(localId, 'cloud-9', SERVER.serverId);
      state().applyRunState({ conversationId: 'cloud-9', state: 'running' }, SERVER.serverId);
      const refresh = vi.spyOn(handoff, 'refreshCloudCopy');
      if (outcome === 'moving') refresh.mockResolvedValue('moving');
      else refresh.mockRejectedValue(new Error('Unreadable copy'));
      await act(async () => { render(<ChatView />); });
      await act(async () => { state().applyRunState({ conversationId: 'cloud-9', state: 'finished' }, SERVER.serverId); });
      expect(refresh).toHaveBeenCalledWith(localId);
      expect(screen.queryByText(getI18n().chat.recordUnreadable)).toBeNull();
      expect(document.querySelector('[data-chat-composer]')).not.toBeNull();
      expect(state().runHistory['cloud-9']?.unread).toBe(true);
      refresh.mockRestore();
    });

    it('marks a run read when newer lines arrive with the refresh of the copy', async () => {
      vi.useFakeTimers({ now: 1000 });
      installHost();
      const localId = handedOffConversation('cloud-9');
      const state = useCloudTaskStore.getState;
      state().link(localId, 'cloud-9', SERVER.serverId);
      state().applyRunState({ conversationId: 'cloud-9', state: 'running' }, SERVER.serverId);
      const refresh = vi.spyOn(handoff, 'refreshCloudCopy').mockImplementation(async (id) => {
        queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => useChatStore.setState((s) => {
          s.conversations[id].messages = [{ ...FIRST, content: '更新的内容' }];
        }))));
        return undefined;
      });
      await act(async () => { render(<ChatView />); });
      await act(async () => { state().applyRunState({ conversationId: 'cloud-9', state: 'finished' }, SERVER.serverId); });
      expect(useChatStore.getState().conversations[localId].messages[0].content).toBe('更新的内容');
      expect(state().runHistory['cloud-9']).toBeUndefined();
      refresh.mockRestore();
    });

    it.each(['switch', 'retry', 'online', 'local'])('waits for the post-run messages before marking read on %s', async mode => {
      vi.useFakeTimers({ now: 1000 });
      const change = watchConnection();
      const state = useCloudTaskStore.getState;
      const local = mode === 'local';
      const item = local ? { ...remote, id: 'cloud-9' } : remote;
      if (local) {
        installHost();
        const id = handedOffConversation(item.id);
        state().link(id, item.id, SERVER.serverId);
        state().setConversations([item], cloudConnection.getSnapshot());
        await act(async () => { render(<ChatView />); });
      } else await openRemote();
      if (mode !== 'online') {
        await change('offline', 2);
        if (!local) {
          expect(useChatStore.getState().conversations[item.id]).toMatchObject({ readOnly: true, messages: [{ content: FIRST.content }] });
          expect(useChatStore.getState().conversationIndex[item.id]).toBeUndefined();
        }
        await change('connected', 3);
      }
      let finish!: () => void;
      let fail!: (error: Error) => void;
      const pending = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
      const read = local ? 'handoff.readCopy' : 'conversations.read';
      call.mockClear();
      call.mockImplementation(async method => {
        if (method === read) {
          await pending;
          if (local) return cloudCopy('完成报告');
          return { lines: [{ ...FIRST, content: '完成报告' }], firstLine: 0, lastLine: 0, totalLines: 1 };
        }
        return serveConversation(method);
      });
      await act(async () => {
        if (mode === 'online') state().applyRunState({ conversationId: item.id, state: 'finished' }, SERVER.serverId);
        else state().setConversations([{ ...item, status: mode === 'retry' ? 'failed' : 'finished' }], cloudConnection.getSnapshot());
      });
      expect(state().runHistory[item.id]?.unread).toBe(true);
      expect(call.mock.calls.map(([method]) => method)).toContain(read);
      if (mode === 'switch') await act(async () => { useChatStore.getState().createConversation(); });
      if (mode === 'retry') {
        await act(async () => { fail(new CloudDisconnectedError()); });
        expect(state().runHistory[item.id]?.unread).toBe(true);
        call.mockImplementation(serveConversation);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().common.retry })); });
      } else await act(async () => { finish(); });
      if (mode === 'switch') expect(state().runHistory[item.id]?.unread).toBe(true);
      else {
        const chat = useChatStore.getState();
        const messages = chat.conversations[chat.activeConversationId!].messages;
        expect(messages?.[0].content).toBe(mode === 'retry' ? FIRST.content : '完成报告');
        expect(state().runHistory[item.id]).toBeUndefined();
      }
    });

    it('keeps cloud completion unread through a pending read and failure until retry succeeds', async () => {
      let fail!: (error: Error) => void;
      const pending = new Promise<void>((_, reject) => { fail = reject; });
      let first = true;
      call.mockImplementation(async method => {
        if (method === 'conversations.read' && first) {
          first = false;
          await pending;
        }
        return serveConversation(method);
      });
      const state = useCloudTaskStore.getState;
      state().setConversations([remote], cloudConnection.getSnapshot());
      await openRemote({ ...remote, status: 'finished' });
      expect.soft(state().runHistory.remote?.unread).toBe(true);
      await act(async () => { fail(new CloudDisconnectedError()); });
      expect.soft(state().runHistory.remote?.unread).toBe(true);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().common.retry })); });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(state().runHistory.remote).toBeUndefined();
      await act(async () => {
        state().setConversations([remote], cloudConnection.getSnapshot());
        state().setConversations([{ ...remote, status: 'finished' }], cloudConnection.getSnapshot());
      });
      expect(state().runHistory.remote).toBeUndefined();
    });

    it('shares a single server transcript with the running step and plan only while open', async () => {
      call.mockImplementation(async method => method === 'conversations.read' ? {
        lines: [FIRST, { id: 'm2', role: 'assistant', content: '', timestamp: FIRST.timestamp + 1,
          plannedSteps: [{ index: 1, description: 'Prepare report', status: 'in_progress' }],
          toolCalls: [{ id: 'read', name: 'read_file', input: {} }] }],
        firstLine: 0, lastLine: 1, totalLines: 2,
      } : serveConversation(method));
      await openRemote();
      const panel = render(<><PanelTitleBar /><RightPanel /></>);
      const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
      press('显示面板');
      expect(useChatStore.getState().conversations.remote?.readOnly).toBe(true);
      expect(useChatStore.getState().conversationIndex.remote).toBeUndefined();
      expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
      expect(panel.container).toHaveTextContent('Prepare report');
      expect(usePreviewStore.getState().currentConversationId).toBe(remote.id);
      expect(within(panel.container).getByText('Prepare report')).toBeVisible();
      expect(call.mock.calls.filter(([method]) => method === 'conversations.read')).toHaveLength(1);
      press('关闭 任务摘要');
      expect(usePreviewStore.getState().tabs).toHaveLength(0);
      press('隐藏面板');
      press('显示面板');
      expect(screen.getByRole('button', { name: '隐藏面板' })).toBeVisible();
      press('隐藏面板');
      await act(async () => { useChatStore.getState().createConversation(); });
      expect(panel.container).not.toHaveTextContent('Prepare report');
      expect(useChatStore.getState().conversations.remote).toBeUndefined();
      expect(screen.queryByRole('button', { name: '显示面板' })).toBeNull();
      await act(async () => { await useChatStore.getState().switchConversation(remote.id); });
      press('显示面板');
      expect(screen.getByRole('button', { name: '隐藏面板' })).toBeVisible();
      press(/任务摘要/);
      expect(within(panel.container).getByText('Prepare report')).toBeVisible();
    });

    async function openOfflineWait(kind: 'approval' | 'question') {
      const change = watchConnection();
      await openRemote(kind === 'approval' ? approval : {
        ...remote, status: 'waiting', waitingFor: 'question',
        pending: { id: 'q', revision: 1, detail: { payload: { questions: [question] } } },
      });
      if (kind === 'approval') expect(screen.getByRole('group', { name: '等你确认' })).toBeInTheDocument();
      else expect(screen.getByText(question.question)).toBeInTheDocument();
      await change('offline', 1);
      await act(() => vi.advanceTimersByTimeAsync(150));
      const composer = document.querySelector<HTMLElement>('[data-chat-composer]')!;
      composer.focus();
      expect(composer).toHaveFocus();
      return async (revision: number, items: Listed) => {
        if (revision > 2) await change('offline', revision - 1);
        await change('connected', revision);
        await act(async () => { useCloudTaskStore.getState().setConversations(items, cloudConnection.getSnapshot()); });
        await act(() => vi.advanceTimersByTimeAsync(150));
      };
    }

    /** The notices added while `change` removes the server conversation in view from the store. */
    async function noticesWhenRemoved(change: () => void) {
      await openRemote();
      expect(useChatStore.getState().activeConversationId).toBe(remote.id);
      const notices: string[] = [];
      const unsubscribe = useToastStore.subscribe(({ toasts }, previous) => {
        if (toasts !== previous.toasts) notices.push(...toasts.map(toast => toast.title));
      });
      try {
        await act(async () => { change(); });
        await act(() => vi.advanceTimersByTimeAsync(150));
      } finally {
        unsubscribe();
      }
      expect(useChatStore.getState().activeConversationId).toBeNull();
      return notices;
    }

    it('leaves a server conversation this computer deleted without saying another device deleted it', async () => {
      expect(await noticesWhenRemoved(() => useCloudTaskStore.getState().forgetConversation(remote.id, { deletedHere: true }))).toEqual([]);
    });

    it('leaves it without that notice when a list read takes it away while the answer to the delete of this computer has not come', async () => {
      const { deleteCloudConversation } = await import('@/core/cloud/conversationDeletion');
      // The delete was sent before the connection dropped; the list read after the reconnect comes first.
      let answer: (value: { ok: true }) => void = () => {};
      call.mockImplementation(async (method: string) => {
        if (method === 'conversations.delete') return new Promise((resolve) => { answer = resolve; });
        throw new Error(`unexpected ${method}`);
      });
      let outcome!: Promise<unknown>;
      const notices = await noticesWhenRemoved(() => {
        outcome = deleteCloudConversation(remote.id, { serverId: SERVER.serverId, deviceId: SERVER.deviceId, dataEpoch: 'epoch-1' });
        useCloudTaskStore.getState().setConversations([], cloudConnection.getSnapshot());
      });
      answer({ ok: true });
      await expect(outcome).resolves.toBe('deleted');
      expect(notices).toEqual([]);
    });

    it('says so when another device deleted the server conversation in view', async () => {
      expect(await noticesWhenRemoved(() => useCloudTaskStore.getState().setConversations([], cloudConnection.getSnapshot())))
        .toEqual([getI18n().cloud.conversationDeletedElsewhere]);
    });

    it.each(['approval', 'question'] as const)('focuses the new composer and notifies once when a pending %s is deleted offline', async (kind) => {
      const reconnect = await openOfflineWait(kind);
      const notices: string[] = [];
      const unsubscribe = useToastStore.subscribe(({ toasts }, previous) => {
        if (toasts !== previous.toasts) notices.push(...toasts.map(toast => toast.title));
      });
      try {
        for (const revision of [2, 3]) {
          await reconnect(revision, []);
          expect(useChatStore.getState().activeConversationId).toBeNull();
          expect(notices).toEqual([getI18n().cloud.conversationDeletedElsewhere]);
          expect(document.querySelector('[data-chat-composer]')).toHaveFocus();
        }
      } finally {
        unsubscribe();
      }
    });

    it.each(['offline', 'disabled', 'unknown', 'allowed'] as const)('shows the mirror after an offline handoff with remote control %s', async (remoteControl) => {
      const reconnect = await openOfflineWait('approval');
      const device = { ...remote, location: 'device', status: 'stopped', deviceId: 'd2', deviceName: 'Office',
        ...(remoteControl === 'unknown' ? {} : { remoteControl }) } as const;
      call.mockImplementation(async (method: string) => {
        if (method === 'conversations.read') return { lines: [], firstLine: 0, lastLine: -1, totalLines: 0 };
        if (method === 'remote.task.send') return { ok: true };
        return serveConversation(method);
      });
      for (const revision of [2, 3]) {
        await reconnect(revision, [device]);
        expect(useChatStore.getState().activeConversationId).toBe(remote.id);
        expect(screen.queryByText(getI18n().common.loading)).toBeNull();
        expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent(device.deviceName);
        fireEvent.doubleClick(screen.getByTitle(remote.title));
        expect(screen.queryByDisplayValue(remote.title)).toBeNull();
        expect(screen.queryByRole('group', { name: '等你确认' })).toBeNull();
        expect(useToastStore.getState().toasts).toHaveLength(0);
        expect(call.mock.calls.filter(([method]) => method === 'conversations.read')).toHaveLength(revision);
        const badge = screen.getByTestId('conversation-location-badge').parentElement!;
        fireEvent.pointerMove(badge, { pointerType: 'mouse' });
        await act(() => vi.advanceTimersByTimeAsync(550));
        expect(screen.getByRole('tooltip')).toHaveTextContent('保存在「Office」上');
        fireEvent.pointerLeave(badge, { pointerType: 'mouse' });
        if (remoteControl === 'allowed') {
          expect(screen.getByRole('textbox')).toBeEnabled();
        } else {
          expect(screen.queryByRole('textbox')).toBeNull();
          expect(screen.queryByRole('button', { name: '更多' })).toBeNull();
          const reasons = {
            disabled: '这个对话保存在「Office」上。去那台电脑的「设置 → 云端」开启「允许远程控制这台电脑」后，才能在这里接着发消息。',
            unknown: '暂时不知道「Office」能否继续这个对话。请在那台电脑上打开阿布，检查「设置 → 云端」的「允许远程控制这台电脑」是否已开启。',
            offline: '「Office」当前没有在线，开机并连上服务器后才能在这里接着发消息。',
          };
          expect(screen.getByText(reasons[remoteControl])).toBeVisible();
          if (remoteControl === 'unknown') expect(screen.queryByText(/权限/)).toBeNull();
        }
      }
      if (remoteControl === 'allowed') {
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Continue' } });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
        expect(call).toHaveBeenCalledWith('remote.task.send', {
          conversationId: remote.id, message: 'Continue', clientRequestId: expect.any(String),
        });
      }
      expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
      expect(runAgentLoopDispatched).not.toHaveBeenCalled();
    });

    it('exports the open mirror while offline without rereading it or creating a local chat', async () => {
      const change = watchConnection();
      const message = { id: 'reply', role: 'assistant', content: 'From the office', timestamp: 1 };
      call.mockImplementation(async (method: string) => method === 'conversations.read'
        ? { lines: [message], firstLine: 0, lastLine: 0, totalLines: 1 } : serveConversation(method));
      await openRemote({ ...remote, location: 'device', status: 'stopped', deviceId: 'd2', deviceName: 'Office', remoteControl: 'offline' });
      await change('offline', 1);
      const item = useCloudTaskStore.getState().conversations[remote.id];
      const before = call.mock.calls.length;
      const conversation = await transcriptForExport(item, new AbortController().signal);
      expect(conversation?.messages).toEqual([message]);
      expect(call.mock.calls).toHaveLength(before);
      expect(useChatStore.getState().conversations[remote.id]).toBe(conversation);
      expect(useChatStore.getState().conversationIndex[remote.id]).toBeUndefined();
    });

    it('shows the remote control reason over a draft and restores the draft when allowed', async () => {
      const reconnect = await openOfflineWait('approval');
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Continue' } });
      const device = { ...remote, location: 'device', status: 'stopped', deviceId: 'd2', deviceName: 'Office' } as const;
      await reconnect(2, [{ ...device, remoteControl: 'disabled' }]);
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(screen.getByText(/去那台电脑的「设置 → 云端」/)).toBeVisible();
      await reconnect(3, [{ ...device, remoteControl: 'allowed' }]);
      expect(screen.getByRole('textbox')).toBeEnabled();
      expect(screen.getByRole('textbox')).toHaveValue('Continue');
    });

    it.each([true, false])('checks the new list before reading after reconnect (deleted: %s)', async (deleted) => {
      const change = watchConnection();
      await openRemote();
      const reads = () => call.mock.calls.filter(([method]) => method === 'conversations.read');
      expect(reads()).toHaveLength(1);
      await change('offline', 1);
      await change('connected', 2);
      expect(reads()).toHaveLength(1);
      await act(async () => { useCloudTaskStore.getState().setConversations(deleted ? [] : [remote], cloudConnection.getSnapshot()); });
      expect(reads()).toHaveLength(deleted ? 1 : 2);
      expect(useChatStore.getState().activeConversationId).toBe(deleted ? null : remote.id);
      if (deleted) {
        expect(useToastStore.getState().toasts.at(-1)?.title).toBe('这个对话已在另一台设备上删除。');
        expect(document.querySelector('[data-chat-composer]')).toBeInTheDocument();
      }
    });

    it('shows a retryable load error when the server transcript cannot be read', async () => {
      let failed = false;
      call.mockImplementation(async (method: string) => {
        if (method === 'conversations.read' && !failed) {
          failed = true;
          throw new Error('Unreadable transcript');
        }
        return serveConversation(method);
      });
      await openRemote();
      expect(screen.getByRole('alert')).toHaveTextContent(getI18n().chat.recordUnreadable);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().common.retry })); });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByTitle('Report')).toBeInTheDocument();
      expect(call.mock.calls.filter(([method]) => method === 'conversations.read')).toHaveLength(2);
    });

    it('keeps the title of a server-only conversation read-only', async () => {
      await openRemote();
      fireEvent.doubleClick(screen.getByTitle('Report'));
      expect(screen.queryByDisplayValue('Report')).toBeNull();
      expect(screen.getByTitle('Report')).toBeInTheDocument();
    });

    it('opens a server-only wait from the sidebar and follows its next wait', async () => {
      vi.useFakeTimers();
      const state = useCloudTaskStore.getState;
      state().setConversations([{ id: 'remote', title: 'Report', location: 'cloud', locationCurrent: true, updatedAt: 1, contentRevision: 1,
        status: 'waiting', waitingFor: 'question', pending: { id: 'q', revision: 1, detail: { payload: { questions: [question] } } } }]);
      render(<>
        <CloudNeedsActionSection activeConversationId={null} onSelect={useChatStore.getState().switchConversation} />
        <ChatView />
      </>);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Report/ })); });
      expect(screen.getByText('Format?')).toBeInTheDocument();
      expect(call).toHaveBeenCalledWith('conversations.read', expect.objectContaining({ id: 'remote' }));
      fireEvent.change(document.querySelector('[data-chat-composer]')!, { target: { value: 'HTML' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      expect(call).toHaveBeenCalledWith('questions.answer', expect.objectContaining({ questionId: 'q', answer: 'HTML' }));
      act(() => state().applyRunState({ conversationId: 'remote', state: 'waiting', waitingFor: 'outcome',
        pendingId: 'op', pendingRevision: 1, pendingDetail: { userText: 'Upload report' } }));
      expect(screen.getByText('Upload report')).toBeInTheDocument();
    });

    it('keeps a multiple selection with the typed answer until explicit confirmation', async () => {
      vi.useFakeTimers();
      handedOffConversation('cloud-7');
      useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-7', state: 'waiting', waitingFor: 'question',
        pendingId: 'q', pendingRevision: 3, pendingDetail: { payload: { confirm: true, questions: [{ ...question, multiSelect: true }] } } });
      render(<ChatView />);
      fireEvent.click(screen.getByRole('button', { name: /PDF/ }));
      fireEvent.change(document.querySelector('[data-chat-composer]')!, { target: { value: 'CSV' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      expect(call).not.toHaveBeenCalledWith('questions.answer', expect.anything());
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: getI18n().userQuestion.confirmButton })); });
      expect(call).toHaveBeenCalledWith('questions.answer', expect.objectContaining({ answer: 'PDF、CSV' }));
    });

    it('answers the cloud question while the local copy still shows a running task', async () => {
      vi.useFakeTimers();
      const id = handedOffConversation('cloud-7');
      useChatStore.setState((state) => { state.conversations[id].status = 'running'; });
      useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-7', state: 'waiting', waitingFor: 'question',
        pendingId: 'q', pendingRevision: 3, pendingDetail: { payload: { questions: [question] } } });
      render(<ChatView />);
      expect(screen.queryByText(getI18n().status.thinking)).toBeNull();
      fireEvent.change(document.querySelector('[data-chat-composer]')!, { target: { value: 'CSV' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      expect(call).toHaveBeenCalledWith('questions.answer', expect.objectContaining({ answer: 'CSV' }));
    });

    it.each([1, 2])('answers a %i-page cloud question through the composer without sending a task', async (pages) => {
      vi.useFakeTimers();
      const id = handedOffConversation('cloud-7');
      const questions = [question, { ...question, question: 'Second?' }].slice(0, pages);
      useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-7', state: 'waiting', waitingFor: 'question',
        pendingId: 'q', pendingRevision: 3, pendingDetail: { payload: { questions } } });
      render(<ChatView />);
      for (const text of ['CSV', 'HTML'].slice(0, pages)) {
        fireEvent.change(document.querySelector('[data-chat-composer]')!, { target: { value: text } });
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
        expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
        if (pages === 2 && text === 'CSV') {
          expect(screen.getByText('Second?')).toBeInTheDocument();
          expect(call).not.toHaveBeenCalledWith('questions.answer', expect.anything());
        }
      }
      expect(call).toHaveBeenCalledWith('questions.answer', {
        questionId: 'q', revision: 3, answer: pages === 1 ? 'CSV' : '[["CSV"],["HTML"]]', clientRequestId: expect.any(String),
      });
      expect(useChatStore.getState().conversations[id]!.messages).toEqual([FIRST]);
    });

    it('keeps an answer with an image in the composer and says an answer carries words only', async () => {
      vi.useFakeTimers();
      const id = handedOffConversation('cloud-7');
      useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-7', state: 'waiting', waitingFor: 'question',
        pendingId: 'q', pendingRevision: 3, pendingDetail: { payload: { questions: [question] } } });
      writeComposerDraft(getComposerDraftKey(id), {
        text: 'CSV', images: [IMAGE], files: [], references: [], selectedSkill: null, selectedAgent: null,
      });
      render(<ChatView />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ title: getI18n().cloud.wordsOnlyMessage })]);
      expect(call).not.toHaveBeenCalledWith('questions.answer', expect.anything());
      expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
      expect(screen.getByRole('textbox')).toHaveProperty('value', 'CSV');
      expect(useChatStore.getState().conversations[id]!.messages).toEqual([FIRST]);
    });

    it.each([
      ['an image', [IMAGE], []],
      ['a file', [], [FILE]],
    ])('keeps a message with %s to a conversation on another computer in the composer', async (_, images, files) => {
      const device = { ...remote, location: 'device', status: 'stopped', deviceId: 'd2', deviceName: 'Office', remoteControl: 'allowed' } as const;
      writeComposerDraft(getComposerDraftKey(remote.id), {
        text: 'Continue', images, files, references: [], selectedSkill: null, selectedAgent: null,
      });
      await openRemote(device);
      expect(screen.getByRole('textbox')).toBeEnabled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ title: getI18n().cloud.wordsOnlyMessage })]);
      expect(call).not.toHaveBeenCalledWith('remote.task.send', expect.anything());
      expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
      expect(screen.getByRole('textbox')).toHaveProperty('value', 'Continue');
    });

    it('shows a message whose run could not start once, above the composer, and resumes that message', async () => {
      sizeTranscript();
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: [], dataEpoch: 'line' } } as never);
      const input = { id: FIRST.id, text: FIRST.content, timestamp: 1, paused: true as const };
      const item = { ...remote, status: 'failed' as const, reason: 'settingsNotSynced' as const, runId: 'r1', inputId: FIRST.id, queuedInputs: [input] };
      call.mockImplementation(async method => method === 'tasks.queue' ? { ok: true } : serveConversation(method));
      await openRemote(item, 'line');
      expect(screen.getAllByText(FIRST.content)).toHaveLength(1);
      expect(screen.getByText(getI18n().queueStrip.notStarted)).toBeVisible();
      expect(screen.getByText(runFailureText('settingsNotSynced'))).toBeVisible();
      expect(screen.queryByRole('button', { name: getI18n().chat.runRetry })).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().queueStrip.resume })));
      expect(call.mock.calls.filter(([method]) => method === 'tasks.queue')).toEqual([['tasks.queue', {
        conversationId: item.id, clientRequestId: expect.any(String), change: { action: 'resume', inputIds: [FIRST.id] },
      }]]);
      act(() => useCloudTaskStore.getState().setConversations([{ ...remote, status: 'queued', queuePosition: 0 }], cloudConnection.getSnapshot(), [], 'line'));
      expect(screen.queryByText(getI18n().queueStrip.notStarted)).toBeNull();
      expect(screen.getAllByText(FIRST.content)).toHaveLength(1);
    });

    it('locks a cached queue until this connection reads what the other desktop finished', async () => {
      const change = watchConnection();
      const clock = vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: [], dataEpoch: 'line' } } as never);
      const input = { id: 'B', text: 'Queued B', timestamp: 1, paused: true as const };
      const item = { ...remote, status: 'failed' as const, queuedInputs: [input] };
      call.mockImplementation(async method => method === 'tasks.queue' ? { ok: true } : serveConversation(method));
      await openRemote(item, 'line');
      const resume = () => screen.getByRole('button', { name: getI18n().queueStrip.resume });
      expect(resume()).not.toHaveAttribute('aria-disabled', 'true');
      await change('offline', 2);
      await change('connected', 3);
      expect.soft(resume()).toHaveAttribute('aria-disabled', 'true');
      await act(async () => fireEvent.click(resume()));
      const cancel = screen.getByRole('button', { name: getI18n().queueStrip.cancel });
      expect.soft(cancel).toBeDisabled();
      fireEvent.click(cancel);
      expect.soft(call.mock.calls.filter(([method]) => method === 'tasks.queue')).toEqual([]);
      act(() => useCloudTaskStore.getState().setConversations([{ ...remote, status: 'finished' }], cloudConnection.getSnapshot(), [], 'line'));
      expect(screen.queryByText(input.text)).toBeNull();
      act(() => useCloudTaskStore.getState().setConversations([item], cloudConnection.getSnapshot(), [], 'line'));
      await change('offline', 4);
      clock.mockReturnValue({ hello: { capabilities: [], dataEpoch: 'new' } } as never);
      await change('connected', 5, 'new');
      expect(screen.queryByText(input.text)).toBeNull();
      act(() => useCloudTaskStore.getState().setConversations([item], cloudConnection.getSnapshot(), [], 'new'));
      await act(async () => fireEvent.click(resume()));
      expect(call.mock.calls.filter(([method]) => method === 'tasks.queue')).toEqual([['tasks.queue', {
        conversationId: item.id, clientRequestId: expect.any(String), change: { action: 'resume', inputIds: ['B'] },
      }]]);
      expect(requests.on).toHaveBeenLastCalledWith(expect.objectContaining({ serverId: SERVER.serverId, deviceId: SERVER.deviceId, dataEpoch: 'new' }));
    });

    it.each(['text', 'file'])('keeps a %s follow-up local until the restored conversation is listed', async mode => {
      sizeTranscript();
      const db = pendingDatabase();
      const host = installHost(db);
      const change = watchConnection();
      const id = handedOffConversation('cloud-7');
      const clock = vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: [], dataEpoch: 'epoch-1' } } as never);
      const item = { ...remote, id: 'cloud-7', status: 'finished' as const, workspaceKind: 'cloudFolder' as const, cloudFolderId: 'old-folder' };
      useCloudTaskStore.getState().setConversations([item], cloudConnection.getSnapshot(), [], 'epoch-1');
      writeComposerDraft(getComposerDraftKey(id), { text: 'Private follow-up', files: mode === 'file' ? [FILE] : [],
        images: [], references: [], selectedSkill: null, selectedAgent: null });
      render(<ChatView />);
      await change('offline', 2);
      clock.mockReturnValue({ hello: { capabilities: [], dataEpoch: 'epoch-2' } } as never);
      await change('connected', 3, 'epoch-2');
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
      expect.soft(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
      expect.soft(host).not.toHaveBeenCalledWith('file.describe', expect.anything());
      expect.soft(host).not.toHaveBeenCalledWith('upload.prepare', expect.anything());
      expect(db.dispatch('ops.list', {})).toMatchObject([{ mayHaveRun: false, attachmentPaths: mode === 'file' ? [FILE.path] : [] }]);
      expect(screen.getByRole('button', { name: '重试' })).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByRole('button', { name: '改用这台电脑' })).toHaveAttribute('aria-disabled', 'true');
      await act(async () => useCloudTaskStore.getState().setConversations([{ ...item, cloudFolderId: 'new-folder' }], cloudConnection.getSnapshot(), [], 'epoch-2'));
      expect(screen.getByRole('button', { name: '重试' })).not.toHaveAttribute('aria-disabled', 'true');
    });

    it('does not bind offline P when Q is saved after the handshake but before the list', async () => {
      sizeTranscript();
      const db = pendingDatabase();
      installHost(db);
      const change = watchConnection();
      await change('offline', 1, null);
      useCloudTaskStore.setState({ listedUnder: undefined });
      const id = handedOffConversation('cloud-7');
      useCloudTaskStore.getState().link(id, 'cloud-7', SERVER.serverId);
      render(<ChatView />);
      const send = async (value: string) => {
        fireEvent.change(screen.getByRole('textbox'), { target: { value } });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
      };
      await send('P');
      await change('connected', 2, 'line');
      await send('Q');
      db.restart();
      expect.soft(db.dispatch('ops.list', {})[0]).toMatchObject({ text: 'P', dataEpoch: undefined });
      expect.soft(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
      await act(async () => useCloudTaskStore.getState().setConversations([{ ...remote, id: 'cloud-7', status: 'finished' }], cloudConnection.getSnapshot(), [], 'line'));
      expect(db.dispatch('ops.list', {})).toMatchObject([{ text: 'P', dataEpoch: 'line' }, { text: 'Q', dataEpoch: 'line' }]);
      expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(2);
    });

    it('stops the attachment upload when the connection changes during a file offer', async () => {
      sizeTranscript();
      const db = pendingDatabase();
      const host = installHost(db);
      const base = host.getMockImplementation()!;
      host.mockImplementation(async (action, args) => action === 'file.describe'
        ? { ok: true, value: { token: 'token', name: 'sales.xlsx', size: 4, sha256: 'a'.repeat(64), mtime: 1, executable: false } }
        : base(action, args));
      const change = watchConnection();
      const id = handedOffConversation('cloud-7');
      const item = { ...remote, id: 'cloud-7', status: 'finished' as const, workspaceKind: 'cloudFolder' as const, cloudFolderId: 'old-folder' };
      useCloudTaskStore.getState().setConversations([item], cloudConnection.getSnapshot(), [], 'epoch-1');
      writeComposerDraft(getComposerDraftKey(id), { text: 'With file', files: [FILE], images: [], references: [], selectedSkill: null, selectedAgent: null });
      let finishOffer!: (answer: object) => void;
      const offer = new Promise<object>(resolve => { finishOffer = resolve; });
      call.mockImplementation(async method => method === 'cloudFolders.files.put' ? offer : serveConversation(method));
      render(<ChatView />);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
      expect(call).toHaveBeenCalledWith('cloudFolders.files.put', expect.objectContaining({ folderId: 'old-folder' }));
      await change('offline', 2);
      await change('connected', 3);
      await act(async () => finishOffer({ id: 'offer' }));
      expect(host).not.toHaveBeenCalledWith('file.send', expect.anything());
      expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
      expect(db.dispatch('ops.list', {})).toMatchObject([{ mayHaveRun: false, dataEpoch: 'epoch-1' }]);
    });

    it('binds an unsent offline startup message on reconnect and retries it after reopening', async () => {
      sizeTranscript();
      const change = watchConnection();
      await change('offline', 1, null);
      useCloudTaskStore.setState({ listedUnder: undefined });
      const id = handedOffConversation('cloud-7');
      useCloudTaskStore.getState().link(id, 'cloud-7', SERVER.serverId);
      call.mockImplementation(async method => {
        if (method === 'tasks.send' && cloudConnection.getSnapshot().status === 'offline') throw new CloudDisconnectedError();
        return serveConversation(method);
      });
      const page = render(<ChatView />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Offline B' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
      expect(screen.getByRole('textbox')).toHaveProperty('value', '');
      expect(screen.getByRole('button', { name: '重试' })).toBeVisible();
      const [messageId] = Object.keys(useCloudTaskStore.getState().followUps[id]);
      page.unmount();
      await change('connected', 2, 'line');
      useCloudTaskStore.getState().setConversations([{ ...remote, id: 'cloud-7', status: 'finished' }], cloudConnection.getSnapshot(), [], 'line');
      await act(async () => { render(<ChatView />); });
      expect(screen.getByRole('button', { name: '重试' }).closest('[data-message-id]')).toHaveTextContent('Offline B');
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '重试' })));
      expect(call).toHaveBeenCalledWith('tasks.send', { conversationId: 'cloud-7', clientRequestId: messageId, message: 'Offline B' });
      expect(useCloudTaskStore.getState().followUps[id]).toBeUndefined();
    });

    it('displays the running server queue and routes cancellation and deferral to its owner', async () => {
      const id = handedOffConversation();
      useCloudTaskStore.getState().setConversations([{ ...remote, id }], cloudConnection.getSnapshot(), [], 'epoch-1');
      useCloudTaskStore.getState().applyRunState({ conversationId: id, state: 'running',
        queuedInputs: [{ id: 'input', text: '补充说明', timestamp: 1, delivery: 'steer' }] });
      call.mockImplementation(async method => method === 'tasks.queue' ? { ok: true } : serveConversation(method));
      render(<ChatView />);
      expect(screen.getByText('下一步加入')).toBeVisible();
      for (const [label, action] of [['任务结束后再发', 'defer'], ['取消排队', 'cancel']]) {
        await act(async () => fireEvent.click(screen.getByRole('button', { name: label })));
        expect(call).toHaveBeenCalledWith('tasks.queue', { conversationId: id, clientRequestId: expect.any(String), change: { action, inputId: 'input' } });
      }
      expect(getQueuedInputs(id)).toEqual([]);
    });

    it('keeps an unconfirmed follow-up under its message and retries with the original request id', async () => {
      sizeTranscript();
      const id = handedOffConversation('cloud-7');
      writeComposerDraft(getComposerDraftKey(id), {
        text: '接着整理', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null,
      });
      let lost = true;
      call.mockImplementation(async method => {
        if (method === 'tasks.send' && lost) throw new CloudDisconnectedError();
        return serveConversation(method);
      });
      render(<ChatView />);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
      expect(screen.getByText('这条可能已经执行过，结果没有写进对话。')).toBeVisible();
      expect(screen.getByRole('button', { name: '重试' }).closest('[data-message-id]')).toHaveTextContent('接着整理');
      expect(screen.getByRole('button', { name: '改用这台电脑' })).toBeEnabled();
      lost = false;
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '重试' })));
      const sent = call.mock.calls.filter(([method]) => method === 'tasks.send');
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual(sent[1]);
      expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
      expect(useChatStore.getState().conversations[id].messages.map(message => message.content)).toEqual(['整理周报', '接着整理']);
    });

    it('keeps separate failure actions for two follow-ups and retries only the selected one', async () => {
      sizeTranscript();
      const id = handedOffConversation('cloud-7');
      let lost = true;
      call.mockImplementation(async method => {
        if (method === 'tasks.send' && lost) throw new CloudDisconnectedError();
        return serveConversation(method);
      });
      render(<ChatView />);
      for (const text of ['first', 'second']) {
        fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
        expect(screen.getByRole('textbox')).toHaveProperty('value', '');
      }
      const buttons = screen.getAllByRole('button', { name: '重试' });
      expect(buttons.map(button => button.closest('[data-message-id]')?.textContent)).toEqual([expect.stringContaining('first'), expect.stringContaining('second')]);
      lost = false;
      await act(async () => fireEvent.click(buttons[0]));
      const sent = call.mock.calls.filter(([method]) => method === 'tasks.send');
      expect(sent[2]).toEqual(sent[0]);
      expect(screen.getByRole('button', { name: '重试' }).closest('[data-message-id]')).toHaveTextContent('second');
      expect(useChatStore.getState().conversations[id].messages.at(-1)?.content).toBe('first');
    });

    it('transfers the failed message to a durable local queue before dispatch and keeps it on refusal', async () => {
      sizeTranscript();
      vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: [], dataEpoch: 'epoch-1' } } as never);
      const id = handedOffConversation('cloud-7');
      call.mockImplementation(async method => {
        if (method === 'tasks.send') throw new CloudRpcError(-32602, 'Refused');
        return serveConversation(method);
      });
      vi.mocked(runAgentLoopDispatched).mockResolvedValue({ reason: 'error', messageTaken: false, error: 'busy' });
      render(<ChatView />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep B' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '改用这台电脑' })));
      const local = useChatStore.getState().activeConversationId!;
      expect(local).not.toBe(id);
      expect(getQueuedInputs(local)).toMatchObject([{ text: 'Keep B' }]);
      expect(useCloudTaskStore.getState().followUps[id]).toBeUndefined();
      expect(screen.queryByText(getI18n().cloud.mayHaveRun)).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: getI18n().queueStrip.cancel })));
      expect(getQueuedInputs(local)).toEqual([]);
    });

    it('retains a refused message without reporting possible execution', async () => {
      sizeTranscript();
      const id = handedOffConversation('cloud-7');
      call.mockImplementation(async method => {
        if (method === 'tasks.send') throw new CloudRpcError(-32602, 'Refused');
        return serveConversation(method);
      });
      render(<ChatView />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'refused' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /发送/ })));
      expect(screen.getByRole('button', { name: '重试' }).closest('[data-message-id]')).toHaveTextContent('refused');
      expect(screen.queryByText(getI18n().cloud.mayHaveRun)).toBeNull();
      expect(Object.values(useCloudTaskStore.getState().followUps[id])[0].phase).toBe('failed');
    });

    it('keeps the retry busy across a remount until the request is answered', async () => {
      sizeTranscript();
      const id = handedOffConversation();
      let release!: () => void;
      const receipt = new Promise<{ ok: true }>(resolve => { release = () => resolve({ ok: true }); });
      call.mockImplementation(method => method === 'tasks.send' ? receipt : serveConversation(method));
      const first = render(<ChatView />);
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: id, state: 'failed', inputId: FIRST.id, runId: 'r' }));
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      first.unmount();
      render(<ChatView />);
      const button = screen.getByRole('button', { name: '重试' });
      await act(async () => fireEvent.click(button));
      expect(call.mock.calls.filter(([method]) => method === 'tasks.send')).toHaveLength(1);
      expect(button).toHaveAttribute('aria-disabled', 'true');
      await act(async () => release());
    });

    it('waits for the failed run input instead of borrowing a previous message', async () => {
      sizeTranscript();
      const id = handedOffConversation();
      render(<ChatView />);
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: id, state: 'failed', runId: 'run', inputId: 'missing' }));
      expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
      await act(async () => useChatStore.setState(state => {
        state.conversations[id].messages.push({ ...FIRST, id: 'missing', content: 'failed input', loopId: 'run' }, { ...FIRST, id: 'later', content: 'later' });
      }));
      expect(screen.getByRole('button', { name: '重试' }).closest('[data-message-id]')).toHaveTextContent('failed input');
    });

    it('submits one retry while the run failure is awaiting a receipt', async () => {
      sizeTranscript();
      const id = handedOffConversation();
      let release!: () => void;
      const receipt = new Promise<{ ok: true }>(resolve => { release = () => resolve({ ok: true }); });
      call.mockImplementation(method => method === 'tasks.send' ? receipt : serveConversation(method));
      render(<ChatView />);
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: id, state: 'failed', inputId: FIRST.id, runId: 'r' }));
      const retry = screen.getByRole('button', { name: '重试' });
      await act(async () => { retry.click(); retry.click(); });
      expect(call.mock.calls.filter(([method]) => method === 'tasks.send')).toHaveLength(1);
      expect(retry).toHaveAttribute('aria-disabled', 'true');
      await act(async () => release());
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

    describe('with an expert team', () => {
      const withTeam = (id: string, teamId: string | undefined) => useChatStore.setState((state) => { state.conversations[id]!.teamId = teamId; });
      const draft = (id: string, text: string) => writeComposerDraft(getComposerDraftKey(id), {
        text, images: [], files: [], references: [], selectedSkill: null, selectedAgent: null,
      });

      beforeEach(() => {
        publishPluginActivation({}, [], true);
        hireExperts(expert('lead'), expert('reader'));
        useTeamStore.setState({ teams: [REPORT_TEAM], managedTeamSources: {} });
        useCloudTaskStore.setState({ settings: {}, savingSettings: {}, teams: {} });
        vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: ['teams'] }, correction: 0 } as never);
      });
      afterEach(() => {
        useTeamStore.setState({ teams: [] });
        useDiscoveryStore.setState({ agents: [] });
        useCloudTaskStore.setState({ settings: {}, savingSettings: {}, teams: {} });
      });

      it('gives the conversation the team its message names before the message goes', async () => {
        const id = handedOffConversation();
        call.mockImplementation(async (method: string) => method === 'tasks.configure' ? { ok: true } : serveConversation(method));
        draft(id, '@周报团，接着整理');
        render(<ChatView />);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
        await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.send', expect.objectContaining({ conversationId: id, message: '接着整理' })));
        const methods = call.mock.calls.map(([method]) => method);
        expect(call).toHaveBeenCalledWith('tasks.configure', { conversationId: id,clientRequestId: expect.any(String), teamId: 'reports' });
        expect(methods.indexOf('tasks.configure')).toBeLessThan(methods.indexOf('tasks.send'));
      });

      it('keeps a message for another team, or for a team the server refuses, in the composer', async () => {
        const id = handedOffConversation();
        withTeam(id, 'other');
        useCloudTaskStore.setState({ teams: { other: { ...SERVED_TEAM, id: 'other', name: '合同团' } } });
        draft(id, '@周报团，接着整理');
        render(<ChatView />);
        const press = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
        await press();
        expect(useToastStore.getState().toasts.at(-1)?.title).toBe(format(getI18n().team.chatReceiptOtherTeam, { current: '合同团', other: '周报团' }));
        act(() => withTeam(id, undefined));
        call.mockImplementation(async (method: string) => {
          if (method === 'tasks.configure') throw new CloudRpcError(-32602, 'No such team');
          return serveConversation(method);
        });
        await press();
        expect(call).toHaveBeenCalledWith('tasks.configure', expect.objectContaining({ teamId: 'reports' }));
        expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
        expect(screen.getByRole('textbox')).toHaveValue('@周报团，接着整理');
      });

      it('shows a team of another computer and takes it off through the server', async () => {
        const id = handedOffConversation();
        withTeam(id, 'elsewhere');
        useCloudTaskStore.setState({ teams: { elsewhere: { ...SERVED_TEAM, id: 'elsewhere', name: '合同团' } } });
        let answer!: (saved: { ok: true }) => void;
        const saved = new Promise<{ ok: true }>(resolve => { answer = resolve; });
        call.mockImplementation((method: string) => method === 'tasks.configure' ? saved : serveConversation(method));
        render(<ChatView />);
        const chip = screen.getByTestId('composer-team-chip');
        expect(chip).toHaveTextContent('合同团');
        await act(async () => { fireEvent.click(chip); });
        expect(chip).toHaveAttribute('aria-disabled', 'true');
        await act(async () => { fireEvent.click(chip); });
        expect(call.mock.calls.filter(([method]) => method === 'tasks.configure')).toEqual([
          ['tasks.configure', { conversationId: id,clientRequestId: expect.any(String), teamId: null }],
        ]);
        await act(async () => { answer({ ok: true }); });
        expect(chip).not.toHaveAttribute('aria-disabled');
        // The server's word decides; `followConversationTeams` brings it to the copy here.
        expect(useChatStore.getState().conversations[id]!.teamId).toBe('elsewhere');
      });

      it('leaves the team alone, with the reason, while the server is offline', async () => {
        const id = handedOffConversation();
        withTeam(id, 'reports');
        vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ status: 'offline', server: SERVER, revision: 2 });
        render(<ChatView />);
        const chip = screen.getByTestId('composer-team-chip');
        expect(chip).toHaveAttribute('title', getI18n().cloud.serverOffline);
        await act(async () => { fireEvent.click(chip); });
        expect(call).not.toHaveBeenCalledWith('tasks.configure', expect.anything());
      });
    });

    it('keeps cloud activity and failures in the transcript and only waits above the composer', () => {
      sizeTranscript();
      const convId = handedOffConversation();
      render(<ChatView />);
      const status = screen.getByTestId('cloud-task-status');

      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'running' }));
      expect(status).toBeEmptyDOMElement();
      expect(screen.getByText('思考中')).toBeInTheDocument();
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'queued' }));
      expect(screen.getByText('等待开始')).toBeInTheDocument();
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'retrying' }));
      expect(screen.getByText(/模型响应慢，正在重试/)).toBeInTheDocument();
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'waiting', waitingFor: 'approval' }));
      expect(status).toHaveTextContent('等你确认');
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'finished' }));
      expect(status).toBeEmptyDOMElement();
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'failed', inputId: FIRST.id, runId: 'r' }));
      expect(status).toBeEmptyDOMElement();
      expect(screen.getByRole('button', { name: '重试' }).closest('[data-message-id]')).toHaveTextContent('整理周报');
    });

    it('runs a message on this computer again, with no cloud state, once 移回这台电脑 has finished', async () => {
      vi.mocked(runAgentLoopDispatched).mockResolvedValue({ reason: 'completed', messageTaken: true } as never);
      const convId = handedOffConversation();
      useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'running' });
      useCloudTaskStore.getState().applyRunState({ conversationId: convId, state: 'finished' });
      render(<ChatView />);
      expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

      act(() => movedBack(convId));
      expect(screen.queryByTestId('cloud-task-status')).toBeNull();
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '再改一下标题' } });
      fireEvent.click(screen.getByRole('button', { name: /发送/ }));

      await waitFor(() => expect(vi.mocked(runAgentLoopDispatched)).toHaveBeenCalledWith(convId, '再改一下标题', expect.anything()));
      expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    });
  });

  describe('/compact in a cloud conversation', () => {
    const texts = () => getI18n().chat.compactCommand;
    const toasts = () => useToastStore.getState().toasts.map(({ type, title }) => ({ type, title }));
    const compaction = (state: 'running' | 'done' | 'tooFew' | 'failed' | 'stopped', runId = 'compact-1') => act(() =>
      useCloudTaskStore.getState().applyRunState({
        conversationId: 'cloud-1', runId, compaction: { runId, state },
        state: state === 'running' ? 'running' : state === 'stopped' ? 'stopped' : 'finished',
      }, SERVER.serverId));

    function restingConversation(text = '/compact', status: 'finished' | 'running' = 'finished') {
      sizeTranscript();
      const snapshot: CloudSnapshot = { status: 'connected', server: SERVER, revision: 1, dataEpoch: 'epoch-1' };
      vi.mocked(cloudConnection.getSnapshot).mockReturnValue(snapshot);
      const convId = useChatStore.getState().createConversation();
      useChatStore.getState().addMessage(convId, { id: 'm1', role: 'user', content: '整理合同', timestamp: 1_796_860_800_000 });
      useCloudTaskStore.getState().link(convId, 'cloud-1', SERVER.serverId);
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '合同', location: 'cloud', locationCurrent: true, status, updatedAt: 1_796_860_800_000, contentRevision: 1,
      }], snapshot, [], 'epoch-1');
      writeComposerDraft(getComposerDraftKey(convId), { text, images: [], files: [], references: [], selectedSkill: null, selectedAgent: null });
      return convId;
    }
    const pressSend = () => fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    it.each([
      ['done', 'success', 'done'], ['tooFew', 'info', 'tooFew'], ['failed', 'error', 'failed'],
    ] as const)('asks the server, shows the compaction while it runs and tells how it ended: %s', async (state, type, text) => {
      const convId = restingConversation();
      call.mockImplementation(async (method: string) => {
        if (method === 'tasks.compact') return { runId: 'compact-1' };
        throw new Error(`unexpected ${method}`);
      });
      render(<ChatView />);
      pressSend();
      await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.compact', {
        conversationId: 'cloud-1', clientRequestId: expect.any(String),
      }));
      compaction('running');
      expect(screen.getAllByText(getI18n().chat.compressingContext).length).toBeGreaterThan(0);
      expect(screen.queryByText('思考中')).toBeNull();
      expect(screen.getByRole('button', { name: '复制' })).toBeTruthy();
      expect(toasts()).toEqual([]);
      compaction(state);
      expect(screen.queryByText(getI18n().chat.compressingContext)).toBeNull();
      expect(toasts()).toEqual([{ type, title: texts()[text] }]);
      expect(useChatStore.getState().conversations[convId]!.messages).toHaveLength(1);
      await waitFor(() => expect(screen.getByRole('textbox')).toHaveProperty('value', ''));
    });

    it('gives no notice for one the person stopped, nor for one another computer asked for', async () => {
      restingConversation();
      call.mockResolvedValue({ runId: 'compact-1' });
      render(<ChatView />);
      pressSend();
      await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.compact', expect.anything()));
      compaction('running');
      compaction('stopped');
      compaction('running', 'compact-2');
      compaction('done', 'compact-2');
      expect(toasts()).toEqual([]);
    });

    it('tells the end that came before the answer to the request', async () => {
      restingConversation();
      let answer!: (value: { runId: string }) => void;
      call.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
      render(<ChatView />);
      pressSend();
      await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.compact', expect.anything()));
      compaction('tooFew');
      await act(async () => answer({ runId: 'compact-1' }));
      expect(toasts()).toEqual([{ type: 'info', title: texts().tooFew }]);
    });

    it('keeps the command in the composer when the connection is gone', async () => {
      restingConversation();
      call.mockRejectedValue(new CloudDisconnectedError());
      render(<ChatView />);
      pressSend();
      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: getI18n().cloud.serverOffline }]));
      expect(screen.getByRole('textbox')).toHaveProperty('value', '/compact');
    });
  });

  describe('/goal in a cloud conversation', () => {
    const ACTIVE = {
      state: {
        id: 'goal-1', revision: 2, objective: '把合同整理成汇总表', phase: 'active' as const, maxRounds: 256, roundsStarted: 1,
        consecutiveIdleRounds: 0, elapsedMs: 0, createdAt: 1_796_860_800_000, updatedAt: 1_796_860_800_000,
      },
      activation: { goalId: 'goal-1', armed: true, armedAt: 1_796_860_800_000 },
    };
    const PAUSED = {
      state: { ...ACTIVE.state, revision: 3, phase: 'paused' as const },
      activation: { goalId: 'goal-1', armed: false, disarmReason: 'inactive' as const },
    };

    /** A conversation of this computer joined to the server's `cloud-1`, with the cloud's goal. */
    function cloudConversation(goal?: CloudGoal, draft?: string) {
      const convId = useChatStore.getState().createConversation();
      useChatStore.getState().addMessage(convId, { id: 'm1', role: 'user', content: '整理合同', timestamp: 1_796_860_800_000 });
      useCloudTaskStore.getState().link(convId, 'cloud-1', SERVER.serverId);
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '合同', location: 'cloud', locationCurrent: true, status: 'running', updatedAt: 1_796_860_800_000, contentRevision: 1, ...(goal ? { goal } : {}),
      }], cloudConnection.getSnapshot(), [], LINE.dataEpoch);
      if (draft) writeComposerDraft(getComposerDraftKey(convId), { text: draft, images: [], files: [], references: [], selectedSkill: null, selectedAgent: null });
      return convId;
    }

    afterEach(() => {
      useCloudTaskStore.setState({ conversations: {}, goals: {} });
    });

    it('sends /goal pause to the server, and the goal bar shows the cloud goal it answers', async () => {
      const convId = cloudConversation(ACTIVE, '/goal pause');
      call.mockImplementation(async (method: string) => {
        if (method === 'goals.pause') return { ok: true, goal: PAUSED };
        throw new Error(`unexpected ${method}`);
      });
      render(<ChatView />);
      const g = getI18n().chat.goal;
      expect(screen.getByTestId('goal-bar-status').textContent).toContain(g.barActive);
      expect(screen.getByTestId('goal-bar').textContent).toContain(ACTIVE.state.objective);

      fireEvent.click(screen.getByRole('button', { name: /发送/ }));

      await waitFor(() => expect(call).toHaveBeenCalledWith('goals.pause', { conversationId: 'cloud-1', goalId: 'goal-1', clientRequestId: expect.any(String) }));
      await waitFor(() => expect(screen.getByTestId('goal-bar-status').textContent).toContain(g.barPaused));
      expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ type: 'success', title: g.paused })]);
      // The goal is the cloud's: this computer keeps none and drives none.
      expect(useChatStore.getState().conversations[convId]!.goal).toBeUndefined();
      expect(useChatStore.getState().conversations[convId]!.messages).toHaveLength(1);
      expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    });

    it('sends /goal <objective> to the server, asks before replacing the unfinished goal, and shows the objective as sent', async () => {
      const convId = cloudConversation(ACTIVE, '/goal 每份合同都标出到期日');
      const replaced = { state: { ...ACTIVE.state, id: 'goal-2', revision: 1, objective: '每份合同都标出到期日', roundsStarted: 0 }, activation: { goalId: 'goal-2', armed: true } };
      call.mockImplementation(async (method: string) => {
        if (method === 'goals.set') return { ok: true, goal: replaced, objectiveSent: true };
        throw new Error(`unexpected ${method}`);
      });
      render(<ChatView />);
      const g = getI18n().chat.goal;

      fireEvent.click(screen.getByRole('button', { name: /发送/ }));
      fireEvent.click(await screen.findByRole('button', { name: g.actionReplace }));

      await waitFor(() => expect(call).toHaveBeenCalledWith('goals.set', {
        conversationId: 'cloud-1', objective: '每份合同都标出到期日', replacesGoalId: 'goal-1', clientRequestId: expect.any(String),
      }));
      await waitFor(() => expect(useChatStore.getState().conversations[convId]!.messages.map((message) => message.content))
        .toEqual(['整理合同', '每份合同都标出到期日']));
      expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ type: 'success', title: format(g.created, { objective: '每份合同都标出到期日' }) })]);
      expect(screen.getByTestId('goal-bar').textContent).toContain('每份合同都标出到期日');
      expect(useChatStore.getState().conversations[convId]!.goal).toBeUndefined();
    });

    it('sends /goal edit <objective> to the server, and the goal bar shows the objective it answers', async () => {
      const convId = cloudConversation(ACTIVE, '/goal edit 每份合同都标出到期日和金额');
      const edited = { state: { ...ACTIVE.state, revision: 3, objective: '每份合同都标出到期日和金额' }, activation: ACTIVE.activation };
      call.mockImplementation(async (method: string) => {
        if (method === 'goals.edit') return { ok: true, goal: edited };
        throw new Error(`unexpected ${method}`);
      });
      render(<ChatView />);
      const g = getI18n().chat.goal;

      fireEvent.click(screen.getByRole('button', { name: /发送/ }));

      await waitFor(() => expect(call).toHaveBeenCalledWith('goals.edit', {
        conversationId: 'cloud-1', goalId: 'goal-1', objective: '每份合同都标出到期日和金额', clientRequestId: expect.any(String),
      }));
      await waitFor(() => expect(screen.getByTestId('goal-bar').textContent).toContain('每份合同都标出到期日和金额'));
      expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ type: 'success', title: g.edited })]);
      expect(useChatStore.getState().conversations[convId]!.goal).toBeUndefined();
      expect(useChatStore.getState().conversations[convId]!.messages).toHaveLength(1);
    });

    it('edits the cloud goal from the goal bar through the server', async () => {
      cloudConversation(ACTIVE);
      const edited = { state: { ...ACTIVE.state, revision: 3, objective: '只整理今年的合同' }, activation: ACTIVE.activation };
      call.mockImplementation(async (method: string) => {
        if (method === 'goals.edit') return { ok: true, goal: edited };
        throw new Error(`unexpected ${method}`);
      });
      render(<ChatView />);
      const g = getI18n().chat.goal;

      fireEvent.click(screen.getByRole('button', { name: g.actionEdit }));
      const field = screen.getByRole('textbox', { name: g.actionEdit });
      fireEvent.change(field, { target: { value: '只整理今年的合同' } });
      fireEvent.click(screen.getByRole('button', { name: g.actionSave }));

      await waitFor(() => expect(call).toHaveBeenCalledWith('goals.edit', {
        conversationId: 'cloud-1', goalId: 'goal-1', objective: '只整理今年的合同', clientRequestId: expect.any(String),
      }));
      await waitFor(() => expect(screen.getByTestId('goal-bar').textContent).toContain('只整理今年的合同'));
      // As on the computer, the bar's buttons say nothing when they work.
      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('clears the cloud goal from the goal bar through the server', async () => {
      cloudConversation(PAUSED);
      call.mockImplementation(async (method: string) => {
        if (method === 'goals.clear') return { ok: true, goal: null };
        throw new Error(`unexpected ${method}`);
      });
      render(<ChatView />);
      const g = getI18n().chat.goal;

      fireEvent.click(screen.getByRole('button', { name: g.actionClear }));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: g.actionClear }));

      await waitFor(() => expect(call).toHaveBeenCalledWith('goals.clear', { conversationId: 'cloud-1', goalId: 'goal-1', clientRequestId: expect.any(String) }));
      await waitFor(() => expect(screen.queryByTestId('goal-bar')).toBeNull());
      // As on the computer, the bar's buttons say nothing when they work.
      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('keeps /goal resume in the composer and says the server is offline when the connection is gone', async () => {
      cloudConversation(PAUSED, '/goal resume');
      call.mockImplementation(async (method: string) => {
        if (method === 'goals.resume') throw new CloudDisconnectedError();
        throw new Error(`unexpected ${method}`);
      });
      render(<ChatView />);

      fireEvent.click(screen.getByRole('button', { name: /发送/ }));

      await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ type: 'error', title: getI18n().cloud.serverOffline, message: getI18n().cloud.serverOfflineHint }),
      ]));
      expect(call).toHaveBeenCalledWith('goals.resume', { conversationId: 'cloud-1', goalId: 'goal-1', clientRequestId: expect.any(String) });
      expect(screen.getByRole('textbox')).toHaveProperty('value', '/goal resume');
    });
  });
});
