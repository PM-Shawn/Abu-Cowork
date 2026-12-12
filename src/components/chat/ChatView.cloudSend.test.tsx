// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import ChatView from './ChatView';
import { CloudDisconnectedError } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudGoal } from '@/stores/cloudTaskStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { DEFAULT_RUN_LOCATION, useRunLocationStore } from '@/stores/runLocationStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { format, getI18n, getLanguageSetting, setLanguage } from '@/i18n';
import {
  clearAllComposerDrafts,
  getComposerDraftKey,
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
    useCloudTaskStore.setState({ links: {}, sends: {}, uploadRequests: {}, cloudFolders: [] });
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
    useCloudTaskStore.setState({ links: {}, sends: {}, uploadRequests: {}, cloudFolders: [] });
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
        throw new Error(method);
      });
      render(<ChatView />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /发送/ })); });
      expect(call).toHaveBeenCalledWith('tasks.create', expect.objectContaining({ message, goal: { objective } }));
      const { conversations, activeConversationId } = useChatStore.getState();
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
      throw new Error(`unexpected ${method}`);
    });
    render(<ChatView />);
    const g = getI18n().chat.goal;

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.create', expect.objectContaining({
      message: '把合同整理成汇总表',
      goal: { objective: '把合同整理成汇总表' },
    })));
    expect(order.filter((method) => method !== 'cloudFolders.list')).toEqual(['tasks.create']);
    const convId = useChatStore.getState().activeConversationId!;
    expect(useCloudTaskStore.getState().links[convId]).toBe('cloud-9');
    expect(useChatStore.getState().conversations[convId]!.messages.map((message) => message.content)).toEqual(['把合同整理成汇总表']);
    await waitFor(() => expect(screen.getByTestId('goal-bar').textContent).toContain('把合同整理成汇总表'));
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ type: 'success', title: format(g.created, { objective: '把合同整理成汇总表' }) })]);
    // The goal is the cloud's: this computer keeps none and drives none.
    expect(useChatStore.getState().conversations[convId]!.goal).toBeUndefined();
  });

  it('sets a desktop goal and starts the local run when switching a failed /goal cloud upload to this computer', async () => {
    const { runAgentLoopDispatched } = await import('@/core/agent/agentLoopRunner');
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

  it('keeps a follow-up with an image or a file in the composer and says they go only with a new cloud task', async () => {
    const convId = useChatStore.getState().createConversation();
    const first = { id: 'm1', role: 'user' as const, content: '整理周报', timestamp: 1_796_860_800_000 };
    useChatStore.getState().addMessage(convId, first);
    useCloudTaskStore.getState().link(convId, 'cloud-1');
    installHost();
    writeComposerDraft(getComposerDraftKey(convId), {
      text: '再看这个', images: [IMAGE], files: [], references: [], selectedSkill: null, selectedAgent: null,
    });
    render(<ChatView />);

    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ title: getI18n().cloud.attachmentsWithNewTaskOnly }),
    ]));
    expect(call).not.toHaveBeenCalledWith('tasks.send', expect.anything());
    expect(useChatStore.getState().conversations[convId]!.messages).toEqual([first]);
    expect(screen.getByRole('textbox')).toHaveProperty('value', '再看这个');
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
      useCloudTaskStore.getState().link(convId, 'cloud-1');
      useCloudTaskStore.getState().setConversations([{
        id: 'cloud-1', title: '合同', location: 'cloud', status: 'running', updatedAt: 1_796_860_800_000, ...(goal ? { goal } : {}),
      }]);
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
