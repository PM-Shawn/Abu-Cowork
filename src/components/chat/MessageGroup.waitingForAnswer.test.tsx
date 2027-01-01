// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />

import { act, cleanup, fireEvent, render as renderBare, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignSystemProvider } from '@/components/ds/provider';
import { getI18n, initLanguage } from '@/i18n';
import zhCN from '@/i18n/locales/zh-CN';
import enUS from '@/i18n/locales/en-US';
import { useChatStore } from '@/stores/chatStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { useWorkProcessFoldStore } from '@/stores/workProcessFoldStore';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import type { Conversation, Message } from '@/types';
import type { ExecutionStep } from '@/types/execution';
import MessageGroup from './MessageGroup';

const render = (ui: ReactElement) => renderBare(ui, { wrapper: DesignSystemProvider });

const LOOP_ID = 'loop-waiting';

function step(execId: string, id: string, toolName: string, type: ExecutionStep['type'], status: ExecutionStep['status']): ExecutionStep {
  return {
    id,
    executionId: execId,
    toolCallId: id,
    type,
    label: `${toolName} ${id}`,
    status,
    toolName,
    toolInput: {},
    source: 'agent',
    detailBlocks: [],
  };
}

// The turn read two files and is now blocked on ask_user_question. MessageGroup
// hands TaskBlock no live signal for that wait (no spinner), so the header's
// wording comes from the settled path: it must still say the turn waits.
describe('MessageGroup — a turn waiting for the answer to its question', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    initLanguage('en-US');
    useTaskExecutionStore.setState({ executions: {}, activeExecutionId: null, loopIdIndex: {} });
    useWorkProcessFoldStore.getState().reset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useTaskExecutionStore.setState({ executions: {}, activeExecutionId: null, loopIdIndex: {} });
    useWorkProcessFoldStore.getState().reset();
  });

  it('offers only copy for messages read from another computer', () => {
    const t = getI18n().chat;
    const user: Message = { id: 'u', role: 'user', content: 'Send report', timestamp: 1 };
    const reply: Message = { id: 'a', role: 'assistant', content: 'Finished', timestamp: 2 };
    render(<><MessageGroup conversationId="mirror" messages={[user]} readOnly />
      <MessageGroup conversationId="mirror" messages={[reply]} readOnly /></>);
    expect(screen.getAllByRole('button', { name: t.copy })).toHaveLength(2);
    for (const name of [t.edit, t.regenerate, t.feedbackPositive, t.feedbackNegative]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('shows an answered question of a cloud task on the same card as one of this computer', () => {
    const messages: Message[] = [
      { id: 'user', role: 'user', content: 'Send report', timestamp: 1, loopId: LOOP_ID },
      { id: 'tools', role: 'assistant', content: '', timestamp: 2, loopId: LOOP_ID, toolCalls: [
        { id: 'q', name: TOOL_NAMES.ASK_USER_QUESTION, input: {}, result: 'User answered:\n1. [Week] Which week?\n   → This week',
          userQuestionAnswers: { answers: [{ header: 'Week', question: 'Which week?', selected: ['This week'] }] } },
      ] },
    ];
    const conversation: Conversation = { id: 'server', title: 'Report', messages, createdAt: 1, updatedAt: 2, status: 'running' };
    useChatStore.setState({ activeConversationId: conversation.id, conversations: { [conversation.id]: conversation }, agentStates: new Map() });
    const card = (cloudConversation: boolean) => {
      const { container, unmount } = render(<MessageGroup conversationId="server" messages={messages} isLastGroup cloudConversation={cloudConversation} />);
      expect(screen.getByText('This week')).toBeVisible();
      const label = screen.getByText(getI18n().userQuestion.yourChoiceLabel).closest('.max-w-115')!.outerHTML;
      expect(container.textContent).not.toContain('User answered:');
      unmount();
      return label;
    };
    expect(card(true)).toBe(card(false));
  });

  it('keeps the recorded completion of a cloud task visible when work is folded', () => {
    const t = getI18n();
    const messages: Message[] = [
      { id: 'user', role: 'user', content: 'Send report', timestamp: 1, loopId: LOOP_ID },
      { id: 'tools', role: 'assistant', content: '', timestamp: 2, loopId: LOOP_ID, toolCalls: [
        { id: 'o', name: TOOL_NAMES.HTTP_FETCH, input: {}, result: 'Confirmed elsewhere', userConfirmed: true },
      ] },
      { id: 'final', role: 'assistant', content: 'Finished', timestamp: 3, loopId: LOOP_ID },
    ];
    render(<MessageGroup conversationId="server" messages={messages} cloudConversation />);
    expect(screen.getByText(t.cloudRun.outcomeConfirmed)).toBeVisible();
  });

  it.each([zhCN.cloudRun.outcomeConfirmed, enUS.cloudRun.outcomeConfirmed])('does not promote file content to confirmation: %s', result => {
    const messages: Message[] = [
      { id: 'user', role: 'user', content: 'Read report', timestamp: 1, loopId: LOOP_ID },
      { id: 'tools', role: 'assistant', content: '', timestamp: 2, loopId: LOOP_ID, toolCalls: [
        { id: 'read', name: TOOL_NAMES.READ_FILE, input: { userConfirmed: true }, result },
      ] },
      { id: 'final', role: 'assistant', content: 'Finished', timestamp: 3, loopId: LOOP_ID },
    ];
    render(<MessageGroup conversationId="server" messages={messages} cloudConversation />);
    expect(screen.queryByText(getI18n().cloudRun.outcomeConfirmed)).toBeNull();
  });

  it('drops the thinking line once a step of the message shows, before the message holds the call', () => {
    const messages: Message[] = [
      { id: 'user', role: 'user', content: 'Tidy the drafts', timestamp: 1, loopId: LOOP_ID, runState: 'running' },
      { id: 'reply', role: 'assistant', content: '', isStreaming: true, timestamp: 2, loopId: LOOP_ID },
    ];
    const conversation: Conversation = { id: 'server', title: 'Drafts', messages, createdAt: 1, updatedAt: 2, status: 'running' };
    useChatStore.setState({ activeConversationId: conversation.id, conversations: { [conversation.id]: conversation }, agentStates: new Map() });
    const execution = useTaskExecutionStore.getState().createExecution(conversation.id, LOOP_ID);
    const { container } = render(<MessageGroup conversationId="server" messages={messages} isLastGroup cloudConversation cloudRunning />);
    const thinking = getI18n().status.thinking;
    expect(screen.getByText(thinking)).toBeInTheDocument();
    act(() => useTaskExecutionStore.getState().addStep(execution.id, {
      ...step(execution.id, 'run', TOOL_NAMES.RUN_COMMAND, 'command', 'running'), messageId: 'reply',
    }));
    expect(container.querySelector('.task-block > button')).not.toBeNull();
    expect(screen.queryByText(thinking)).toBeNull();
  });

  it('shows a static wait for a legacy device step and resumes the same step', () => {
    const messages: Message[] = [
      { id: 'user', role: 'user', content: 'Read report', timestamp: 1, loopId: LOOP_ID, runState: 'running' },
      { id: 'tools', role: 'assistant', content: '', timestamp: 2, loopId: LOOP_ID,
        toolCalls: [{ id: 'device', name: 'read_device_file', input: {}, isExecuting: true }] },
    ];
    const placeholder: Message = { id: 'thinking', role: 'assistant', content: '', isStreaming: true, timestamp: 3, loopId: LOOP_ID };
    const { container, rerender } = render(<MessageGroup conversationId="server" messages={[...messages, placeholder]} isLastGroup cloudWaiting />);
    const header = container.querySelector('.task-block > button')!;
    expect(header).toHaveTextContent(getI18n().cloud.needsActionSection);
    fireEvent.click(header);
    expect(container).toHaveTextContent('Read a file on this computer');
    expect(container).not.toHaveTextContent('read_device_file');
    expect(container.querySelector('[data-ds-spinner]')).toBeNull();
    const activity = getI18n().cloud.reconnectingReply;
    rerender(<MessageGroup conversationId="server" messages={messages} isLastGroup cloudActivity={activity} />);
    expect(header).not.toHaveTextContent(getI18n().cloud.needsActionSection);
    expect(screen.getByText(activity)).toBeInTheDocument();
    expect(container.querySelectorAll('[data-ds-spinner]')).toHaveLength(1);
    rerender(<MessageGroup conversationId="server" messages={messages} isLastGroup />);
    expect(header).not.toHaveTextContent(getI18n().cloud.needsActionSection);
    expect(screen.queryByText(activity)).toBeNull();
  });

  it('titles the block with the wait, without a spinner, over the counts of the finished reads', () => {
    const t = getI18n();
    const userMessage: Message = {
      id: 'user-waiting',
      role: 'user',
      content: 'tidy the notes',
      timestamp: 1_000,
      loopId: LOOP_ID,
      runState: 'running',
    };
    const assistantMessage: Message = {
      id: 'assistant-waiting',
      role: 'assistant',
      content: '',
      timestamp: 1_500,
      loopId: LOOP_ID,
      toolCalls: [
        { id: 'read-1', name: TOOL_NAMES.READ_FILE, input: { path: '/notes/a.md' }, result: 'a' },
        { id: 'read-2', name: TOOL_NAMES.READ_FILE, input: { path: '/notes/b.md' }, result: 'b' },
        { id: 'ask-1', name: TOOL_NAMES.ASK_USER_QUESTION, input: { questions: [{ question: 'Which notes?' }] }, isExecuting: true },
      ],
    };
    const conversation: Conversation = {
      id: 'conversation-waiting',
      title: 'Waiting',
      messages: [userMessage, assistantMessage],
      createdAt: 1_000,
      updatedAt: 1_500,
      status: 'running',
    };
    useChatStore.setState({
      activeConversationId: conversation.id,
      conversations: { [conversation.id]: conversation },
      agentStates: new Map(),
    });
    useChatStore.getState().setAgentStatus(conversation.id, 'tool-calling');

    const execution = useTaskExecutionStore.getState().createExecution(conversation.id, LOOP_ID);
    const store = useTaskExecutionStore.getState();
    store.addStep(execution.id, step(execution.id, 'read-1', TOOL_NAMES.READ_FILE, 'file-read', 'completed'));
    store.addStep(execution.id, step(execution.id, 'read-2', TOOL_NAMES.READ_FILE, 'file-read', 'completed'));
    store.addStep(execution.id, step(execution.id, 'ask-1', TOOL_NAMES.ASK_USER_QUESTION, 'tool', 'running'));

    const { container, rerender } = render(
      <MessageGroup conversationId={conversation.id} messages={conversation.messages} isLastGroup />,
    );

    const header = container.querySelector('.task-block > button');
    expect(header).not.toBeNull();
    expect(header!.textContent).toBe(t.userQuestion.waitingForAnswer);
    expect(header!.querySelector('[data-ds-spinner]')).toBeNull();
    fireEvent.click(header!);
    expect(screen.getAllByText(t.userQuestion.waitingForAnswer)).toHaveLength(1);
    expect(screen.queryByText(/Read 2 files/)).toBeNull();
    rerender(<MessageGroup conversationId={conversation.id} messages={conversation.messages} isLastGroup cloudWaiting />);
    expect(container.querySelector('.task-block > button')).toHaveTextContent(t.cloud.needsActionSection);
    expect(container.querySelector('.task-block [data-ds-spinner]')).toBeNull();
  });
});
