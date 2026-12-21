// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { Button } from '@/components/ds/button';
import { DesignSystemProvider } from '@/components/ds/provider';
import ChatView from './ChatView';
import ProjectsSection from '@/components/sidebar/ProjectsSection';
import { useProjectStore } from '@/stores/projectStore';
import { PROMPT_GRID_CLASS, PROMPT_ITEM_CLASS } from './promptGrid';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useToastStore } from '@/stores/toastStore';
import { useTeamStore } from '@/stores/teamStore';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { agentRegistry } from '@/core/agent/registry';
import { getI18n, getLanguageSetting, setLanguage } from '@/i18n';
import type { SubagentDefinition } from '@/types';
import { AgentLoopDispatchError } from '@/core/agent/agentLoopDispatchError';
import { installDesktopGoalPorts } from '@/core/goal/desktopPorts';
import { passSettleInterval } from '@/test/dsWindows';
import { teamIdentity, expertIdentity } from '@/core/team/expertContact';
import {
  clearAllComposerDrafts,
  readComposerDraft,
  WELCOME_COMPOSER_DRAFT_KEY,
} from '@/stores/composerDraftStore';

// Message action rows carry ds tooltips, which need the provider the app mounts at its root.
const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

const { dispatchMock } = vi.hoisted(() => ({
  dispatchMock: vi.fn(),
}));

vi.mock('@/core/agent/agentLoopRunner', () => ({
  runAgentLoopDispatched: (...args: unknown[]) => dispatchMock(...args),
}));

vi.mock('@/utils/electronHost', () => ({
  authorizeElectronUserAttachment: vi.fn(),
  hasElectronCommandHost: vi.fn(() => false),
  // #549: conversationStorage's debounced flushIndex reaches rawBodyInvoke,
  // which probes this — without it the timer rejects after the suite ends.
  hasElectronRawBodyInvoke: vi.fn(() => false),
  hasElectronUserAttachmentAuthorizeHost: vi.fn(() => false),
  hasElectronUserAttachmentReadHost: vi.fn(() => false),
  hasElectronUserAttachmentReleaseHost: vi.fn(() => false),
  hasElectronUserAttachmentSelectHost: vi.fn(() => false),
  readElectronUserAttachment: vi.fn(),
  releaseElectronUserAttachment: vi.fn(),
  selectElectronUserAttachments: vi.fn(),
  // #549: the conversation writer resolves the conversations root through this
  // one; null is what a tier without the Electron bridge answers.
  canonicalizeElectronPathForPolicy: vi.fn(async () => null),
}));

vi.mock('./ChatMessageList', async () => {
  const { createElement } = await import('react');
  type MockMessageListProps = {
    data?: unknown[];
    itemContent?: (index: number, item: unknown) => ReturnType<typeof createElement>;
  };
  return {
    default: function MockMessageList({ data = [], itemContent }: MockMessageListProps) {
      return createElement(
        'div',
        { 'data-testid': 'mock-message-list' },
        data.map((item, index) => createElement(
          'div',
          { key: index },
          itemContent?.(index, item),
        )),
      );
    },
  };
});

// The guide is unrelated to dispatch ownership. Keep the real ChatInput so
// these tests cross the actual ChatView -> composer restoration boundary.
vi.mock('./ScenarioGuide', () => ({
  default: () => null,
}));

function configureApiKey(): void {
  useSettingsStore.setState((state) => ({
    providers: state.providers.map((provider) =>
      provider.id === 'anthropic'
        ? { ...provider, enabled: true, apiKey: 'test-key' }
        : provider,
    ),
  }));
}

async function submitWelcome(text: string): Promise<HTMLTextAreaElement> {
  const user = userEvent.setup();
  const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
  await user.type(textarea, text);
  await user.keyboard('{Enter}');
  return textarea;
}

describe('ChatView welcome composer dispatch ownership', () => {
  beforeEach(() => {
    installDesktopGoalPorts();
    useWorkspaceStore.setState({ currentPath: null });
    clearAllComposerDrafts();
    dispatchMock.mockReset();
    useChatStore.setState(useChatStore.getInitialState(), true);
    useSettingsStore.setState(useSettingsStore.getInitialState(), true);
    useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
    useToastStore.setState(useToastStore.getInitialState(), true);
  });

  afterEach(() => {
    cleanup();
    clearAllComposerDrafts();
    useToastStore.setState(useToastStore.getInitialState(), true);
  });

  it('dispatches an immediate send to the conversation created by the project new task button', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_700_000_000_000);
    const previous = useProjectStore.getState();
    const previousWorkspace = useWorkspaceStore.getState();
    const project = { id: 'p1', name: 'Contracts', workspacePath: '/work/contracts', pinned: false,
      archived: false, createdAt: 1, updatedAt: 1, lastActiveAt: 1 };
    try {
      configureApiKey();
      useProjectStore.setState({ projects: { p1: project }, expandedProjectIds: [] });
      dispatchMock.mockResolvedValueOnce({ reason: 'completed' });
      render(<><ProjectsSection onCreateProject={() => undefined} /><ChatView /></>);
      const row = screen.getByRole('group', { name: project.name });
      fireEvent.click(within(row).getByRole('button', { name: getI18n().project.newTask }));
      const id = useChatStore.getState().activeConversationId!;
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: 'Review the contract' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
      expect(dispatchMock.mock.calls[0].slice(0, 2)).toEqual([id, 'Review the contract']);
      expect(useChatStore.getState().conversations[id]).toMatchObject({ projectId: project.id, workspacePath: project.workspacePath });
      expect(Object.keys(useChatStore.getState().conversations)).toEqual([id]);
    } finally {
      cleanup();
      useProjectStore.setState(previous, true);
      useWorkspaceStore.setState(previousWorkspace, true);
      vi.useRealTimers();
    }
  });

  it('pins a new conversation to the team named by a typed @团队 and dispatches the plain text', async () => {
    configureApiKey();
    const { useTeamStore } = await import('@/stores/teamStore');
    useTeamStore.setState({
      teams: [{ id: 'tm1', name: 'zz数据小队', leaderRoleId: 'r1', memberRoleIds: ['r1'], createdAt: 1 }]
    });
    dispatchMock.mockResolvedValueOnce({ reason: 'completed' });
    try {
      render(<ChatView />);
      await submitWelcome('@zz数据小队 出周报');

      await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
      const [convId, text] = dispatchMock.mock.calls[0] as [string, string];
      expect(text).toBe('出周报');
      expect(useChatStore.getState().conversations[convId].teamId).toBe('tm1');
      expect(useChatStore.getState().pendingTeamId).toBeUndefined();
    } finally {
      useTeamStore.setState({ teams: []});
    }
  });

  it('/goal <objective> sets an armed goal on the new conversation and sends only the objective', async () => {
    configureApiKey();
    dispatchMock.mockResolvedValueOnce({ reason: 'completed' });
    render(<ChatView />);
    await submitWelcome('/goal 把合同全部提取成表格');

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    const [convId, text] = dispatchMock.mock.calls[0] as [string, string];
    expect(text).toBe('把合同全部提取成表格');
    const goal = useChatStore.getState().conversations[convId].goal;
    expect(goal).toMatchObject({ objective: '把合同全部提取成表格', phase: 'active', roundsStarted: 0 });
    const { isGoalArmed } = await import('@/core/goal/goalActivation');
    expect(isGoalArmed(convId, goal?.id)).toBe(true);
  });

  it('/goal pause without a goal never dispatches and says so', async () => {
    configureApiKey();
    render(<ChatView />);
    await submitWelcome('/goal pause');

    await waitFor(() => expect(useToastStore.getState().toasts.length).toBeGreaterThan(0));
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts[0].title).toBe(getI18n().chat.goal.noGoal);
  });

  it('/goal <new> over an unfinished goal asks first: cancel keeps the goal and the text, confirm replaces it', async () => {
    configureApiKey();
    dispatchMock.mockResolvedValue({ reason: 'completed' });
    const goalText = getI18n().chat.goal;
    const convId = useChatStore.getState().createConversation();
    const { createGoalFromCommand } = await import('@/core/goal/goalCommand');
    expect(createGoalFromCommand(convId, 'first objective').ok).toBe(true);
    const firstGoalId = useChatStore.getState().conversations[convId].goal?.id;
    useChatStore.setState({ activeConversationId: convId });
    render(<ChatView />);

    const textarea = await submitWelcome('/goal second objective');
    expect(await screen.findByText(goalText.replaceConfirmTitle)).toBeInTheDocument();
    expect(screen.getByText(/first objective.*is not finished/)).toBeInTheDocument();
    // A question takes no pointer press for a moment after it appears: it has been read.
    passSettleInterval();
    await userEvent.click(screen.getByRole('button', { name: getI18n().common.cancel }));
    await waitFor(() => expect(textarea).toHaveValue('/goal second objective'));
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(useChatStore.getState().conversations[convId].goal).toMatchObject({ id: firstGoalId, objective: 'first objective' });

    await userEvent.type(textarea, '{Enter}');
    const replace = await screen.findByRole('button', { name: goalText.actionReplace });
    passSettleInterval();
    await userEvent.click(replace);
    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    expect((dispatchMock.mock.calls[0] as [string, string])[1]).toBe('second objective');
    const goal = useChatStore.getState().conversations[convId].goal;
    expect(goal).toMatchObject({ objective: 'second objective', phase: 'active', roundsStarted: 0 });
    expect(goal?.id).not.toBe(firstGoalId);
  });

  it('/goal without a usable model still answers and leaves settings closed', async () => {
    render(<ChatView />);
    await submitWelcome('/goal');

    await waitFor(() => expect(useToastStore.getState().toasts.length).toBeGreaterThan(0));
    expect(useToastStore.getState().toasts[0].title).toBe(getI18n().chat.goal.noGoal);
    expect(useSettingsStore.getState().systemSettingsOpen).toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  describe('a goal bar per conversation', () => {
    // Two conversations in the chat view, each with its own unfinished goal.
    async function twoConversationsWithGoals(): Promise<{ a: string; b: string }> {
      const { createGoalFromCommand } = await import('@/core/goal/goalCommand');
      const store = useChatStore.getState();
      const a = store.createConversation();
      const b = store.createConversation();
      store.addMessage(a, { id: 'message-a', role: 'user', content: 'work in A', loopId: 'loop-a', timestamp: 1 });
      store.addMessage(b, { id: 'message-b', role: 'user', content: 'work in B', loopId: 'loop-b', timestamp: 2 });
      expect(createGoalFromCommand(a, 'Objective of A').ok).toBe(true);
      expect(createGoalFromCommand(b, 'Objective of B').ok).toBe(true);
      useChatStore.setState({ activeConversationId: a });
      return { a, b };
    }
    const goalOf = (id: string) => useChatStore.getState().conversations[id].goal;

    it('closes an inline edit with the conversation it was opened in, and writes none of its text into the next goal', async () => {
      const goalText = getI18n().chat.goal;
      const { a, b } = await twoConversationsWithGoals();
      render(<ChatView />);
      await userEvent.click(within(screen.getByTestId('goal-bar')).getByRole('button', { name: goalText.actionEdit }));
      expect(within(screen.getByTestId('goal-bar')).getByRole('textbox', { name: goalText.actionEdit })).toHaveValue('Objective of A');

      act(() => useChatStore.setState({ activeConversationId: b }));

      const bar = screen.getByTestId('goal-bar');
      expect(bar).toHaveTextContent('Objective of B');
      expect(within(bar).queryByRole('textbox')).toBeNull();
      expect(within(bar).queryByRole('button', { name: goalText.actionSave })).toBeNull();
      expect(goalOf(b)).toMatchObject({ objective: 'Objective of B' });
      expect(goalOf(a)).toMatchObject({ objective: 'Objective of A' });
    });

    it('clears no goal when the clearing question is answered after the conversation changed under it', async () => {
      const goalText = getI18n().chat.goal;
      const { a, b } = await twoConversationsWithGoals();
      render(<ChatView />);
      await userEvent.click(within(screen.getByTestId('goal-bar')).getByRole('button', { name: goalText.actionClear }));
      const question = screen.getByRole('alertdialog', { name: goalText.clearConfirmTitle });
      expect(question).toHaveTextContent('Objective of A');

      // The question is modal, so only code can change the conversation in view while it is open.
      act(() => useChatStore.setState({ activeConversationId: b }));
      passSettleInterval();
      await userEvent.click(within(question).getByRole('button', { name: goalText.actionClear }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

      expect(goalOf(a)).toMatchObject({ objective: 'Objective of A' });
      expect(goalOf(b)).toMatchObject({ objective: 'Objective of B' });
    });
  });

  describe('focus when the first message replaces the new-task page with the chat page', () => {
    // The runner appends the user row while the dispatch is still running; the page changes then.
    function takeFirstMessage(): { finish: () => void } {
      const run: { finish: () => void } = { finish: () => undefined };
      dispatchMock.mockImplementationOnce((conversationId: string, text: string) => {
        useChatStore.getState().addMessage(conversationId, { id: 'first-message', role: 'user', content: text, timestamp: 1, loopId: 'first-run' });
        return new Promise((resolve) => { run.finish = () => resolve({ reason: 'completed' }); });
      });
      return run;
    }

    it('keeps the focus in the message field after Enter sent the message', async () => {
      configureApiKey();
      const run = takeFirstMessage();
      render(<ChatView />);
      const welcomeField = await submitWelcome('hello');
      await waitFor(() => expect(screen.getByTestId('mock-message-list')).toHaveTextContent('hello'));

      expect(welcomeField.isConnected).toBe(false);
      const field = screen.getByRole('textbox');
      expect(field).toHaveAttribute('data-chat-composer');
      await waitFor(() => expect(field).toHaveFocus());
      await act(async () => { run.finish(); });
      expect(field).toHaveFocus();
    });

    it('takes the focus from no control: one that got it while the message was on its way keeps it', async () => {
      configureApiKey();
      const run = takeFirstMessage();
      render(
        <>
          <Button>Elsewhere</Button>
          <ChatView />
        </>,
      );
      const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
      const focused = vi.spyOn(HTMLTextAreaElement.prototype, 'focus');
      try {
        const user = userEvent.setup();
        await user.type(screen.getByRole('textbox'), 'hello');
        // The key goes down in the field; another control has the focus before the chat page is drawn.
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
        act(() => { elsewhere.focus(); });
        focused.mockClear();
        await waitFor(() => expect(screen.getByTestId('mock-message-list')).toHaveTextContent('hello'));
        await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });

        expect(elsewhere).toHaveFocus();
        expect(focused).not.toHaveBeenCalled();
      } finally {
        focused.mockRestore();
        await act(async () => { run.finish(); });
      }
    });

    it('moves no focus when a message arrives in the conversation in view by another way', async () => {
      configureApiKey();
      const id = useChatStore.getState().createConversation();
      render(<ChatView />);
      expect(document.body).toHaveFocus();
      act(() => {
        useChatStore.getState().addMessage(id, { id: 'arrived', role: 'user', content: 'from elsewhere', timestamp: 1, loopId: 'other-run' });
      });
      await waitFor(() => expect(screen.getByTestId('mock-message-list')).toHaveTextContent('from elsewhere'));
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });

      expect(document.body).toHaveFocus();
    });
  });

  it('keeps the composer empty after a post-commit dispatch failure', async () => {
    configureApiKey();
    dispatchMock.mockResolvedValueOnce({
      reason: 'error',
      error: 'provider unavailable',
      messageTaken: true,
    });

    render(<ChatView />);
    const textarea = await submitWelcome('hello');

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    expect(dispatchMock).toHaveBeenCalledWith(
      expect.any(String),
      'hello',
      { images: undefined, onMessageTaken: expect.any(Function), initiatedBy: 'user' },
    );
    await waitFor(() => expect(textarea).toHaveValue(''));
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('');
    expect(useToastStore.getState().toasts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'error', title: 'provider unavailable' }),
      ]),
    );
  });

  it('#549: a failure the row already explains raises no toast', async () => {
    configureApiKey();
    dispatchMock.mockImplementationOnce(async (conversationId: string, text: string) => {
      useChatStore.getState().addMessage(conversationId, {
        id: 'oversize-user-message',
        role: 'user',
        content: text,
        timestamp: 1,
        loopId: 'oversize-run',
        runState: 'failed',
        runError: 'This conversation is too long to continue.',
        runErrorKind: 'payload_too_large',
      });
      return {
        reason: 'error',
        error: 'This conversation is too long to continue.',
        messageTaken: true,
        runErrorKind: 'payload_too_large',
      };
    });

    render(<ChatView />);
    await submitWelcome('way too much text');

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'New conversation' })).toBeInTheDocument(),
    );
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('#549: a rethrown failure the row already explains raises no toast either', async () => {
    configureApiKey();
    dispatchMock.mockImplementationOnce(async (conversationId: string, text: string) => {
      useChatStore.getState().addMessage(conversationId, {
        id: 'unavailable-user-message',
        role: 'user',
        content: text,
        timestamp: 1,
        loopId: 'unavailable-run',
        runState: 'failed',
        runError: '后台服务没有启动成功，这条消息还没有发出。可点重试。',
        runErrorKind: 'sidecar_unavailable',
      });
      throw new AgentLoopDispatchError(new Error('sidecar unavailable'), true);
    });

    render(<ChatView />);
    await submitWelcome('anything');

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument());
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('#549: 「新建对话」 puts the oversize turn’s text back in the composer', async () => {
    configureApiKey();
    dispatchMock.mockImplementationOnce(async (conversationId: string, text: string) => {
      useChatStore.getState().addMessage(conversationId, {
        id: 'oversize-carry-message',
        role: 'user',
        content: text,
        timestamp: 1,
        loopId: 'oversize-carry-run',
        runState: 'failed',
        runError: 'This conversation is too long to continue.',
        runErrorKind: 'payload_too_large',
      });
      return {
        reason: 'error',
        error: 'This conversation is too long to continue.',
        messageTaken: true,
        runErrorKind: 'payload_too_large',
      };
    });

    render(<ChatView />);
    await submitWelcome('carry me back');

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'New conversation' })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));

    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('carry me back'));
  });

  it('keeps the composer empty after a post-commit dispatch rejection', async () => {
    configureApiKey();
    dispatchMock.mockImplementationOnce(async (conversationId: string, text: string) => {
      useChatStore.getState().addMessage(conversationId, {
        id: 'failed-user-message',
        role: 'user',
        content: text,
        timestamp: 1,
        loopId: 'failed-run',
        runState: 'failed',
        runError: 'disk unavailable',
      });
      throw new AgentLoopDispatchError(new Error('disk unavailable'), true);
    });

    render(<ChatView />);
    await submitWelcome('persist once');

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('');
    expect(screen.getByTestId('mock-message-list')).toHaveTextContent('persist once');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(useToastStore.getState().toasts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'error', title: 'disk unavailable' }),
      ]),
    );
  });

  it('keeps the created conversation when the dispatcher rejects ownership', async () => {
    configureApiKey();
    dispatchMock.mockResolvedValueOnce({
      reason: 'error',
      error: 'conversation busy',
      messageTaken: false,
    });

    render(<ChatView />);
    const textarea = await submitWelcome('retry me');

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useChatStore.getState().activeConversationId).not.toBeNull());
    expect(textarea).toHaveValue('');
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('retry me');
  });

  it('keeps the created conversation after a pre-accept dispatch rejection', async () => {
    configureApiKey();
    dispatchMock.mockRejectedValueOnce(new Error('failed before ownership'));

    render(<ChatView />);
    const textarea = await submitWelcome('still mine');

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useChatStore.getState().activeConversationId).not.toBeNull());
    expect(textarea).toHaveValue('');
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('still mine');
  });

  it('restores the draft before dispatch when the API key is missing', async () => {
    render(<ChatView />);
    const textarea = await submitWelcome('keep this');

    await waitFor(() => expect(textarea).toHaveValue('keep this'));
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(readComposerDraft(WELCOME_COMPOSER_DRAFT_KEY).text).toBe('keep this');
    expect(useSettingsStore.getState()).toMatchObject({
      systemSettingsOpen: true,
      activeSystemTab: 'ai-services',
    });
  });

  it('blocks sending in a conversation whose pinned provider was removed, keeps the text, and names the model', async () => {
    configureApiKey();
    const previousLanguage = getLanguageSetting();
    setLanguage('zh-CN');
    try {
      const convId = useChatStore.getState().createConversation();
      useChatStore.getState().setConversationModel(convId, { providerId: 'gone-provider', modelId: 'model-a' });
      useChatStore.setState({ activeConversationId: convId });

      render(<ChatView />);
      const user = userEvent.setup();
      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
      await user.type(textarea, 'hello');
      await user.keyboard('{Enter}');

      expect(dispatchMock).not.toHaveBeenCalled();
      expect(textarea.value).toBe('hello');
      expect(useToastStore.getState().toasts.at(-1)?.title).toBe('模型「model-a」所属服务已删除，请换一个模型再发送');
      expect(screen.getByText('model-a（不可用）')).toBeInTheDocument();
      expect(useSettingsStore.getState().systemSettingsOpen).toBe(false);
    } finally {
      setLanguage(previousLanguage);
    }
  });

  it('keeps the model picker open, with the focus in it, when the organization withdrew the pinned model', async () => {
    configureApiKey();
    const previousLanguage = getLanguageSetting();
    setLanguage('zh-CN');
    try {
      const template = useSettingsStore.getInitialState().providers.find((p) => p.id === 'anthropic')!;
      useSettingsStore.setState((state) => ({
        providers: [...state.providers, {
          ...template,
          id: 'org-models',
          name: 'MAZG',
          source: 'managed',
          enabled: true,
          apiKey: 'sk-virtual',
          userAdded: false,
          status: 'verified',
          models: [{ ...template.models[0], id: 'kept', label: 'kept' }],
        }],
      }));
      const convId = useChatStore.getState().createConversation();
      useChatStore.getState().setConversationModel(convId, { providerId: 'org-models', modelId: 'revoked' });
      useChatStore.setState({ activeConversationId: convId });

      render(<ChatView />);
      const user = userEvent.setup();
      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
      await user.type(textarea, 'hello');
      await user.keyboard('{Enter}');

      expect(dispatchMock).not.toHaveBeenCalled();
      await waitFor(() => expect(textarea.value).toBe('hello'));
      expect(useToastStore.getState().toasts.at(-1)?.title).toBe('模型「revoked」已不可用，请重新选择');
      const search = screen.getByRole('textbox', { name: '搜索...' });
      expect(search).toHaveFocus();
      // The picker is still there once every pending focus move has run.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(screen.getByRole('textbox', { name: '搜索...' })).toHaveFocus();
    } finally {
      setLanguage(previousLanguage);
    }
  });

  it('still opens settings when no provider is usable at all', async () => {
    const convId = useChatStore.getState().createConversation();
    useChatStore.getState().setConversationModel(convId, { providerId: 'gone-provider', modelId: 'model-a' });
    useChatStore.setState({ activeConversationId: convId });
    render(<ChatView />);
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox'), 'hello');
    await user.keyboard('{Enter}');
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().systemSettingsOpen).toBe(true);
  });

  describe('team welcome identity', () => {
    const leader: SubagentDefinition = { name: '分析师', description: '分析数据', intro: '队员开场白', avatar: 'icon:code/purple', roleId: 'role-lead', filePath: '/agents/analyst/AGENT.md', systemPrompt: '' };
    const member: SubagentDefinition = { name: '取数员', description: '负责取数', roleId: 'role-fetch', filePath: '/agents/fetch/AGENT.md', systemPrompt: '' };
    let restoreRegistry: () => void;

    beforeEach(() => {
      const original = agentRegistry.getAgent.bind(agentRegistry);
      const spy = vi.spyOn(agentRegistry, 'getAgent').mockImplementation((name) => [leader, member].find((agent) => agent.name === name) ?? original(name));
      restoreRegistry = () => spy.mockRestore();
      useDiscoveryStore.setState({ agents: [leader, member] });
      useTeamStore.setState({ teams: [{ id: 'tm-welcome', name: '数据小队', leaderRoleId: 'role-lead', memberRoleIds: ['role-lead', 'role-fetch', 'missing'], createdAt: 1, avatar: 'icon:chart-bar/blue', description: '看数据的小队', intro: '我们负责取数和出图' }] });
    });

    afterEach(() => {
      restoreRegistry();
      useTeamStore.setState({ teams: [] });
      useDiscoveryStore.setState({ agents: [] });
    });

    it('renders a pending team, its members and a fallback for a missing member', () => {
      useChatStore.setState({ pendingTeamId: 'tm-welcome' });
      render(<ChatView />);
      const welcome = within(screen.getByTestId('team-welcome'));
      expect(welcome.getByRole('heading', { name: '数据小队' })).toBeTruthy();
      expect(welcome.getByText('看数据的小队')).toBeTruthy();
      expect(welcome.queryByText('我们负责取数和出图')).toBeNull();
      expect(welcome.getByText('分析师')).toBeTruthy();
      expect(welcome.getByText('取数员')).toBeTruthy();
      expect(welcome.getByText(getI18n().team.unknownMember)).toBeTruthy();
      expect(welcome.getByTestId('team-avatar')).toHaveAttribute('data-avatar-kind', 'icon');
      expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('prefers an explicitly pending agent and renders its icon reference as an avatar', () => {
      useChatStore.setState({ pendingTeamId: 'tm-welcome', pendingAgentName: leader.name });
      render(<ChatView />);
      expect(screen.getByRole('heading', { name: leader.name })).toBeTruthy();
      expect(screen.queryByTestId('team-welcome')).toBeNull();
      expect(screen.queryByText('icon:code/purple')).toBeNull();
      expect(screen.getByTestId('welcome-avatar')).toHaveAttribute('data-avatar-kind', 'icon');
    });

    it('keeps the team welcome before sending even when a first greeting is pending', () => {
      const team = useTeamStore.getState().teams[0];
      useChatStore.setState({ pendingTeamId: team.id, pendingExpertContact: { identity: teamIdentity(team), introduction: team.intro } });
      render(<ChatView />);
      expect(screen.queryByTestId('expert-introduction')).toBeNull();
      expect(within(screen.getByTestId('team-welcome')).getByRole('heading', { name: team.name })).toBeTruthy();
      expect(useChatStore.getState().conversationIndex).toEqual({});
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: getI18n().panel.selectWorkspace })).toBeInTheDocument();
    });

    it('keeps the expert welcome and pending greeting when its mention becomes a composer chip', async () => {
      useChatStore.setState({ pendingAgentName: leader.name, pendingInput: `@${leader.name} `, pendingExpertContact: { identity: expertIdentity(leader, 'zh-CN'), introduction: leader.intro } });
      render(<ChatView />);
      await waitFor(() => expect(screen.getByRole('heading', { name: leader.name })).toBeTruthy());
      expect(screen.queryByTestId('expert-introduction')).toBeNull();
      expect(useChatStore.getState().pendingExpertContact?.introduction).toBe(leader.intro);
      expect(screen.getByRole('button', { name: `@${leader.name}` })).toBeTruthy();
      expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('prefills this team’s own prompts without sending or creating history', async () => {
      const team = useTeamStore.getState().teams[0];
      useTeamStore.getState().updateTeam(team.id, { samplePrompts: ['Review sales'] });
      useChatStore.setState({ pendingTeamId: team.id });
      render(<ChatView />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Review sales' }));
      await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Review sales'));
      expect(useChatStore.getState().conversationIndex).toEqual({});
      expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('lays this team’s prompts out on the same two-column grid as the default guide', async () => {
      const team = useTeamStore.getState().teams[0];
      useTeamStore.getState().updateTeam(team.id, { samplePrompts: ['Review sales', 'Draft a much longer suggestion that would otherwise stretch its chip', 'Plan'] });
      useChatStore.setState({ pendingTeamId: team.id });
      render(<ChatView />);
      const grid = await screen.findByTestId('expert-prompts');
      expect(grid.className.split(' ')).toEqual(expect.arrayContaining(PROMPT_GRID_CLASS.split(' ')));
      for (const chip of within(grid).getAllByRole('button')) {
        for (const name of PROMPT_ITEM_CLASS.split(' ')) expect(chip).toHaveClass(name);
      }
    });

    it('stages the greeting with the actual first user message on the team route', async () => {
      configureApiKey();
      const team = useTeamStore.getState().teams[0];
      useChatStore.setState({ pendingTeamId: team.id, pendingExpertContact: { identity: teamIdentity(team), introduction: team.intro } });
      dispatchMock.mockImplementation(async (id: string, text: string) => {
        useChatStore.getState().addMessage(id, { id: 'first-answer', role: 'user', content: text, timestamp: 101 });
        return { reason: 'completed' };
      });
      render(<ChatView />);
      act(() => useWorkspaceStore.setState({ currentPath: '/workspace/first-contact' }));
      await submitWelcome('For colleagues');
      await waitFor(() => expect(dispatchMock).toHaveBeenCalledOnce());
      const id = useChatStore.getState().activeConversationId!;
      expect(useChatStore.getState().conversations[id].workspacePath).toBe('/workspace/first-contact');
      expect(useChatStore.getState().conversations[id].messages).toMatchObject([
        { introduction: { key: `team:${team.id}` }, content: team.intro },
        { content: 'For colleagues', expertContactKey: `team:${team.id}` },
      ]);
    });

    it('uses the active empty conversation pin and hides the team when the pin is removed', () => {
      const id = useChatStore.getState().createConversation(null, { teamId: 'tm-welcome' });
      useChatStore.setState({ pendingTeamId: 'stale-team' });
      render(<ChatView />);
      expect(within(screen.getByTestId('team-welcome')).getByRole('heading', { name: '数据小队' })).toBeTruthy();
      act(() => useChatStore.getState().setConversationTeamId(id, undefined));
      expect(screen.queryByTestId('team-welcome')).toBeNull();
      expect(screen.getByRole('heading', { name: getI18n().chat.welcomeTitle })).toBeTruthy();
    });
  });
});
