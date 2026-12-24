// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement, Fragment, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { exists, readDir, readTextFile, remove } from '@tauri-apps/plugin-fs';
import { DesignSystemProvider } from '@/components/ds/provider';
import ToasterMount from '@/components/common/ToasterMount';
import ChangedFilesCard from '@/components/chat/ChangedFilesCard';
import { passSettleInterval } from '@/test/dsWindows';
import { getLanguageSetting, initLanguage, type LanguageSetting } from '@/i18n';
import { RpcErrorCode } from '@abu/protocol';
import { CloudDisconnectedError, CloudRpcError, type PairedServer } from '@/core/cloud/client';
import type { CloudSnapshot } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useBackgroundCommandStore } from '@/stores/backgroundCommandStore';
import { useToastStore } from '@/stores/toastStore';
import { NO_CONVERSATION_ROW_FOCUS, useConversationRowFocus } from './conversationRowFocus';
import { useDeleteConversation } from './useDeleteConversation';
import * as conversationStorage from '@/core/session/conversationStorage';

// The disk read is the boundary: a test makes one record unreadable.
vi.mock('@/core/session/conversationStorage', async () => {
  const actual = await vi.importActual<typeof import('@/core/session/conversationStorage')>('@/core/session/conversationStorage');
  return { ...actual, loadMessages: vi.fn(actual.loadMessages) };
});

// The main process as the renderer sees it: running background commands per conversation.
const running = new Map<string, number>();
// Commands the main process answers with an error.
const failing = new Set<string>();

function fakeMainProcess() {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const conversationId = (args as { conversationId?: string } | undefined)?.conversationId ?? '';
    if (failing.has(cmd)) throw new Error(`${cmd}: the main process did not answer`);
    switch (cmd) {
      case 'background_command_running_count':
        return running.get(conversationId) ?? 0;
      case 'background_command_stop_conversation':
        running.delete(conversationId);
        return null;
      case 'background_command_list':
        return Array.from({ length: running.get(conversationId) ?? 0 }, (_, index) => ({
          id: `cmd-${index}`,
          command: 'npm run dev',
          cwd: '/work',
          status: 'running',
          exitCode: null,
          startedAt: 1,
          finishedAt: null,
        }));
      default:
        return undefined;
    }
  });
}

function wrapper({ children }: { children: ReactNode }) {
  return createElement(DesignSystemProvider, null, createElement(Fragment, null, children, createElement(ToasterMount)));
}

function renderDeletion() {
  return renderHook(() => useDeleteConversation(useConversationRowFocus(), true), { wrapper });
}

/** Chooses 删除会话 in the row menu, and the menu goes. */
async function deleteFromMenu(deletion: ReturnType<typeof useDeleteConversation>, convId: string) {
  await act(async () => {
    deletion.fromMenu(convId);
    deletion.menuClosed();
  });
}

const offer = () => within(screen.getByRole('region', { name: '通知' })).queryByText('对话已删除')?.closest('li') ?? null;
const failureNotice = () => within(screen.getByRole('region', { name: '通知' })).queryByText('没能删除这段对话，请再试一次');
const stopCalls = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'background_command_stop_conversation');

function clearNotices() {
  for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id);
}

describe('useDeleteConversation and background commands', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    running.clear();
    failing.clear();
    fakeMainProcess();
    clearNotices();
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null, loadFailures: {} });
    useBackgroundCommandStore.setState({ rows: {} });
  });

  afterEach(() => {
    act(() => clearNotices());
    cleanup();
    vi.mocked(invoke).mockReset();
    vi.restoreAllMocks();
  });

  it('asks before deleting a conversation with running background commands', async () => {
    const user = userEvent.setup();
    const id = useChatStore.getState().createConversation();
    running.set(id, 1);
    const { result } = renderDeletion();

    await deleteFromMenu(result.current, id);

    const question = await screen.findByRole('alertdialog');
    expect(within(question).getByText('这段对话还有 1 个后台命令在运行')).toBeInTheDocument();
    expect(within(question).getByText('删除后会停止它们。撤销删除只能恢复对话。')).toBeInTheDocument();
    expect(within(question).getByRole('button', { name: '删除' })).toHaveClass('text-danger');
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);

    passSettleInterval();
    await user.click(within(question).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    expect(useChatStore.getState().conversations[id]).toBeDefined();
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'background_command_stop_conversation')).toEqual([]);
    expect(running.get(id)).toBe(1);
    expect(offer()).toBeNull();
  });

  it('deletes at once without running background commands', async () => {
    const id = useChatStore.getState().createConversation();
    const { result } = renderDeletion();

    await deleteFromMenu(result.current, id);

    await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(useToastStore.getState().toasts.map((toast) => [toast.title, toast.actions?.map((action) => action.label)]))
      .toEqual([['对话已删除', ['撤销']]]);
    expect(stopCalls()).toEqual([['background_command_stop_conversation', { conversationId: id }]]);
  });

  it('deletes only once the stop has answered', async () => {
    const user = userEvent.setup();
    const id = useChatStore.getState().createConversation();
    running.set(id, 1);
    let answerStop: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => { answerStop = resolve; });
    const mainProcess = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'background_command_stop_conversation') await answered;
      return mainProcess(cmd, args as never);
    });
    const { result } = renderDeletion();

    await deleteFromMenu(result.current, id);
    const question = await screen.findByRole('alertdialog');
    passSettleInterval();
    await user.click(within(question).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(stopCalls()).toHaveLength(1));
    expect(useChatStore.getState().conversations[id]).toBeDefined();

    await act(async () => { answerStop(); });
    await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
    expect(offer()).not.toBeNull();
  });

  it('keeps the conversation and asks to try again when the stop fails', async () => {
    const user = userEvent.setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const id = useChatStore.getState().createConversation();
    running.set(id, 2);
    failing.add('background_command_stop_conversation');
    const { result } = renderDeletion();

    await deleteFromMenu(result.current, id);
    const question = await screen.findByRole('alertdialog');
    passSettleInterval();
    await user.click(within(question).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(failureNotice()).not.toBeNull());
    expect(useChatStore.getState().conversations[id]).toBeDefined();
    expect(useChatStore.getState().conversationIndex[id]).toBeDefined();
    expect(running.get(id)).toBe(2);
    expect(offer()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);

    // The next try goes through once the main process answers.
    failing.clear();
    await deleteFromMenu(result.current, id);
    const again = await screen.findByRole('alertdialog');
    passSettleInterval();
    await user.click(within(again).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
    expect(running.has(id)).toBe(false);
  });

  it('keeps the conversation and asks to try again when the count cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const id = useChatStore.getState().createConversation();
    failing.add('background_command_running_count');
    const { result } = renderDeletion();

    await deleteFromMenu(result.current, id);

    await waitFor(() => expect(failureNotice()).not.toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(useChatStore.getState().conversations[id]).toBeDefined();
    expect(stopCalls()).toEqual([]);
    expect(offer()).toBeNull();
  });

  it('words the failure notice in English', async () => {
    const previousLanguage = getLanguageSetting();
    initLanguage('en-US');
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const id = useChatStore.getState().createConversation();
      failing.add('background_command_stop_conversation');
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);

      await waitFor(() => expect(useToastStore.getState().toasts.map((toast) => [toast.type, toast.title]))
        .toEqual([['error', 'Couldn\'t delete this conversation. Try again.']]));
      expect(useChatStore.getState().conversations[id]).toBeDefined();
    } finally {
      initLanguage(previousLanguage);
    }
  });

  it('asks once, naming the stop, for an unreadable conversation with running background commands', async () => {
    const user = userEvent.setup();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(conversationStorage.loadMessages).mockRejectedValueOnce(new Error('disk unavailable'));
    const id = 'c-unreadable';
    useChatStore.setState({
      conversationIndex: { [id]: { id, title: 'Quarterly summary', createdAt: 1, updatedAt: 1, messageCount: 2 } },
    });
    running.set(id, 1);
    const { result } = renderDeletion();

    await deleteFromMenu(result.current, id);

    const question = await screen.findByRole('alertdialog');
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    expect(within(question).getByText('这段对话还有 1 个后台命令在运行')).toBeInTheDocument();
    expect(within(question).getByText('「Quarterly summary」的记录目前读不出来，删除后无法恢复，也会停止这些命令。')).toBeInTheDocument();

    passSettleInterval();
    await user.click(within(question).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'background_command_stop_conversation'))
      .toEqual([['background_command_stop_conversation', { conversationId: id }]]);
    expect(offer()).toBeNull();
  });

  describe('in English', () => {
    let previousLanguage: LanguageSetting;
    beforeEach(() => {
      previousLanguage = getLanguageSetting();
      initLanguage('en-US');
    });
    afterEach(() => { initLanguage(previousLanguage); });

    it('words one running command in the singular', async () => {
      const id = useChatStore.getState().createConversation();
      running.set(id, 1);
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);

      const question = await screen.findByRole('alertdialog');
      expect(within(question).getByText('1 background command is still running in this conversation')).toBeInTheDocument();
      expect(within(question).getByText('Deleting stops it. Undo brings back only the conversation.')).toBeInTheDocument();
    });

    it('words one running command of an unreadable conversation in the singular', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.mocked(conversationStorage.loadMessages).mockRejectedValueOnce(new Error('disk unavailable'));
      const id = 'c-unreadable';
      useChatStore.setState({
        conversationIndex: { [id]: { id, title: 'Quarterly summary', createdAt: 1, updatedAt: 1, messageCount: 2 } },
      });
      running.set(id, 1);
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);

      const question = await screen.findByRole('alertdialog');
      expect(within(question).getByText('1 background command is still running in this conversation')).toBeInTheDocument();
      expect(within(question).getByText(
        'The record of "Quarterly summary" can\'t be read right now. Deleting it can\'t be undone, and it also stops this command.',
      )).toBeInTheDocument();
    });

    it('words two running commands in the plural', async () => {
      const id = useChatStore.getState().createConversation();
      running.set(id, 2);
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);

      const question = await screen.findByRole('alertdialog');
      expect(within(question).getByText('2 background commands are still running in this conversation')).toBeInTheDocument();
      expect(within(question).getByText('Deleting stops them. Undo brings back only the conversation.')).toBeInTheDocument();
    });
  });

  it('reads the count again when the question waited for the menu', async () => {
    const id = useChatStore.getState().createConversation();
    running.set(id, 1);
    const { result } = renderDeletion();
    const counts = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'background_command_running_count').length;

    // The menu is still closing when the count arrives: the question waits for its close hook.
    await act(async () => { result.current.fromMenu(id); });
    expect(counts()).toBe(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(useChatStore.getState().conversations[id]).toBeDefined();

    // The commands ended meanwhile.
    running.delete(id);
    await act(async () => { result.current.menuClosed(); });

    await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
    expect(counts()).toBe(2);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(offer()).not.toBeNull();
  });

  describe('a conversation that is in the cloud', () => {
    const SERVER = { serverId: 'server', deviceId: 'office' } as PairedServer;
    const unreachableNotice = () => within(screen.getByRole('region', { name: '通知' })).queryByText('连不上服务器，这个对话没有删除，稍后再试');
    let status: CloudSnapshot['status'];
    // What the server answers to `conversations.delete`, and the conversations it lists.
    let answerDelete: () => Promise<unknown>;
    let serverList: string[];
    let call: ReturnType<typeof vi.fn>;

    /** A cloud task of this computer: the conversation `id` shows the server's conversation `task`. */
    function cloudTask() {
      const id = useChatStore.getState().createConversation();
      useCloudTaskStore.setState({
        links: { [id]: { cloudId: 'task', serverId: 'server' } },
        conversations: { task: { id: 'task', title: 'Report', location: 'cloud', status: 'running', updatedAt: 1, serverId: 'server' } },
      });
      return id;
    }
    const sent = () => call.mock.calls.map(([method, params]) => [method, (params as { id?: string }).id]);
    const question = (title = '删除这个对话？') => screen.findByRole('alertdialog', { name: title });
    /** Chooses 删除会话 for a cloud conversation and answers the question with 删除. */
    async function deleteAndConfirm(deletion: ReturnType<typeof useDeleteConversation>, convId: string, words = { title: '删除这个对话？', yes: '删除' }) {
      await deleteFromMenu(deletion, convId);
      const asked = await question(words.title);
      await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: words.yes })); });
    }

    it('is asked about first, by name, once the menu has gone', async () => {
      const id = cloudTask();
      const name = useChatStore.getState().conversationIndex[id].title;
      const { result } = renderDeletion();

      // The menu is still closing: the question waits for its close hook.
      await act(async () => { result.current.fromMenu(id); });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(sent()).toEqual([]);

      await act(async () => { result.current.menuClosed(); });
      const asked = await question();
      expect(within(asked).getByText(`「${name}」的结果和文件夹副本一起删除。`)).toBeInTheDocument();
      expect(within(asked).getByRole('button', { name: '删除' })).toHaveClass('text-danger');
      expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
      expect(sent()).toEqual([]);

      await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '取消' })); });
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(sent()).toEqual([]);
      expect(stopCalls()).toEqual([]);
      expect(useChatStore.getState().conversations[id]).toBeDefined();
      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('is asked about once when its record cannot be read', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.mocked(conversationStorage.loadMessages).mockRejectedValueOnce(new Error('disk unavailable'));
      const id = 'c-unreadable-cloud';
      useChatStore.setState({
        conversationIndex: { [id]: { id, title: 'Quarterly summary', createdAt: 1, updatedAt: 1, messageCount: 2 } },
      });
      useCloudTaskStore.setState({
        links: { [id]: { cloudId: 'task', serverId: 'server' } },
        conversations: { task: { id: 'task', title: 'Report', location: 'cloud', status: 'finished', updatedAt: 1, serverId: 'server' } },
      });
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);
      const asked = await question();
      expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
      expect(within(asked).getByText('「Quarterly summary」的结果和文件夹副本一起删除。')).toBeInTheDocument();
      await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '删除' })); });

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(sent()).toEqual([['conversations.delete', 'task']]);
    });

    it('is left alone when it has gone by the time the question is answered', async () => {
      const id = cloudTask();
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);
      const asked = await question();
      act(() => { useChatStore.getState().deleteConversation(id); });
      await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '删除' })); });

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(sent()).toEqual([]);
      expect(stopCalls()).toEqual([]);
    });

    it('is deleted like any conversation of this computer when it has left the cloud by the time the question is answered', async () => {
      const id = cloudTask();
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);
      const asked = await question();
      // It moved back to this computer meanwhile.
      act(() => { useCloudTaskStore.setState({ links: {}, conversations: {} }); });
      await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '删除' })); });

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(sent()).toEqual([]);
      expect(offer()).not.toBeNull();
    });

    it('words the question in English', async () => {
      const previousLanguage = getLanguageSetting();
      initLanguage('en-US');
      try {
        const id = cloudTask();
        const name = useChatStore.getState().conversationIndex[id].title;
        const { result } = renderDeletion();

        await deleteFromMenu(result.current, id);

        const asked = await question('Delete this conversation?');
        expect(within(asked).getByText(`The results and the folder copy of "${name}" are deleted with it.`)).toBeInTheDocument();
      } finally {
        initLanguage(previousLanguage);
      }
    });

    beforeEach(async () => {
      status = 'connected';
      answerDelete = async () => ({ ok: true });
      serverList = [];
      call = vi.fn(async (method: string) => (method === 'conversations.delete'
        ? answerDelete()
        : { items: serverList.map((id) => ({ id })), deletedIds: [], deletedCursor: 0 }));
      // Loaded here, as the hook loads it with the first delete.
      const { cloudConnection } = await import('@/core/cloud/connection');
      const { fakeRequests } = await import('@/test/cloudRequests');
      vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => ({ status, server: SERVER, revision: 1, dataEpoch: 'epoch-1' }));
      fakeRequests().call.mockImplementation(call as never);
      useCloudTaskStore.setState({
        links: {}, conversations: {}, goals: {}, sends: {}, uploadRequests: {}, writeBackTurns: {}, needsFolder: {}, resultFiles: {},
      });
      useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {} });
    });

    it('is deleted here only once the server has confirmed, and offers no undo', async () => {
      const id = cloudTask();
      let confirm: (value: unknown) => void = () => undefined;
      answerDelete = () => new Promise((resolve) => { confirm = resolve; });
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);

      await waitFor(() => expect(sent()).toEqual([['conversations.delete', 'task']]));
      expect(useChatStore.getState().conversations[id]).toBeDefined();
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();

      await act(async () => { confirm({ ok: true }); });

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(useCloudTaskStore.getState().conversations.task).toBeUndefined();
      expect(useCloudTaskStore.getState().links[id]).toBeUndefined();
      expect(useToastStore.getState().toasts).toEqual([]);
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    it('stays, with a notice, while the server cannot be reached', async () => {
      const id = cloudTask();
      status = 'offline';
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);

      await waitFor(() => expect(unreachableNotice()).not.toBeNull());
      expect(sent()).toEqual([]);
      expect(useChatStore.getState().conversations[id]).toBeDefined();
      expect(useCloudTaskStore.getState().links[id]).toEqual({ cloudId: 'task', serverId: 'server' });
      expect(offer()).toBeNull();
    });

    it('stays, with the same notice, when the request got no answer and the server still lists it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const id = cloudTask();
      answerDelete = async () => { throw new CloudDisconnectedError(); };
      serverList = ['task'];
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);

      await waitFor(() => expect(unreachableNotice()).not.toBeNull());
      expect(sent()).toEqual([['conversations.delete', 'task'], ['conversations.list', undefined]]);
      expect(useChatStore.getState().conversations[id]).toBeDefined();
    });

    it('is deleted when the request got no answer and the server no longer lists it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const id = cloudTask();
      answerDelete = async () => { throw new CloudDisconnectedError(); };
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(sent()).toEqual([['conversations.delete', 'task'], ['conversations.list', undefined]]);
      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('stays, with a notice to try again, when the server refuses', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const id = cloudTask();
      answerDelete = async () => { throw new CloudRpcError(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request'); };
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);

      await waitFor(() => expect(failureNotice()).not.toBeNull());
      expect(unreachableNotice()).toBeNull();
      expect(useChatStore.getState().conversations[id]).toBeDefined();
    });

    it('sends one request for a delete chosen twice', async () => {
      const id = cloudTask();
      let confirm: (value: unknown) => void = () => undefined;
      answerDelete = () => new Promise((resolve) => { confirm = resolve; });
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);
      await waitFor(() => expect(sent()).toHaveLength(1));
      await deleteFromMenu(result.current, id);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await act(async () => { confirm({ ok: true }); });

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(sent()).toEqual([['conversations.delete', 'task']]);
    });

    it('words the notice in English', async () => {
      const previousLanguage = getLanguageSetting();
      initLanguage('en-US');
      try {
        const id = cloudTask();
        status = 'offline';
        const { result } = renderDeletion();

        await deleteAndConfirm(result.current, id, { title: 'Delete this conversation?', yes: 'Delete' });

        await waitFor(() => expect(useToastStore.getState().toasts.map((toast) => [toast.type, toast.title]))
          .toEqual([['error', "Can't reach the server. This conversation was not deleted. Try again later."]]));
      } finally {
        initLanguage(previousLanguage);
      }
    });

    it('sends nothing to the server for a conversation of this computer', async () => {
      const id = useChatStore.getState().createConversation();
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);

      await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
      expect(sent()).toEqual([]);
      expect(offer()).not.toBeNull();
    });

    it('deletes the cloud task of a server this computer is no longer paired with here only, with the undo offer', async () => {
      const id = useChatStore.getState().createConversation();
      // The task was sent to a former server; the paired server has a conversation of the same id.
      useCloudTaskStore.setState({
        links: { [id]: { cloudId: 'task', serverId: 'former' } },
        conversations: { task: { id: 'task', title: 'Another report', location: 'cloud', status: 'running', updatedAt: 1, serverId: 'server' } },
      });
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);

      await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(sent()).toEqual([]);
      expect(offer()).not.toBeNull();
      expect(useCloudTaskStore.getState().conversations.task).toBeDefined();
    });

    it('asks about a conversation whose move to the cloud has been sent, and deletes it here only once the server has confirmed', async () => {
      const id = useChatStore.getState().createConversation();
      const name = useChatStore.getState().conversationIndex[id].title;
      // The move was sent and its answer has not come: the server may hold the conversation already.
      useHandoffStore.setState({
        conversations: { [id]: 'uploading' },
        outgoing: { [id]: { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], locationRevision: 0 } },
      });
      let confirm: (value: unknown) => void = () => undefined;
      answerDelete = () => new Promise((resolve) => { confirm = resolve; });
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);
      const asked = await question();
      expect(within(asked).getByText(`「${name}」的结果和文件夹副本一起删除。`)).toBeInTheDocument();
      expect(useChatStore.getState().conversations[id]).toBeDefined();
      await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '删除' })); });

      await waitFor(() => expect(sent()).toEqual([['conversations.delete', id]]));
      expect(useChatStore.getState().conversations[id]).toBeDefined();
      await act(async () => { confirm({ ok: true }); });
      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(offer()).toBeNull();
    });

    it('keeps a conversation whose move to the cloud has been sent while the server cannot be reached', async () => {
      const id = useChatStore.getState().createConversation();
      useHandoffStore.setState({
        conversations: { [id]: 'uploading' },
        outgoing: { [id]: { serverId: 'server', deviceId: 'office', requestId: 'request', queuedInputs: [], locationRevision: 0 } },
      });
      status = 'offline';
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);

      await waitFor(() => expect(unreachableNotice()).not.toBeNull());
      expect(sent()).toEqual([]);
      expect(useChatStore.getState().conversations[id]).toBeDefined();
      expect(offer()).toBeNull();
    });

    it('is deleted on the server before its background commands are stopped, under a question that states their count', async () => {
      const id = cloudTask();
      const name = useChatStore.getState().conversationIndex[id].title;
      running.set(id, 2);
      const order: string[] = [];
      const mainProcess = vi.mocked(invoke).getMockImplementation()!;
      vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === 'background_command_stop_conversation') order.push('stop commands');
        return mainProcess(cmd, args as never);
      });
      answerDelete = async () => { order.push('server delete'); return { ok: true }; };
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);
      const asked = await question('这段对话还有 2 个后台命令在运行');
      expect(within(asked).getByText(`「${name}」的结果和文件夹副本一起删除。`)).toBeInTheDocument();
      expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
      await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '删除' })); });

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(order).toEqual(['server delete', 'stop commands']);
    });

    it('deletes on the server the cloud task a send created while the background commands of the conversation stopped', async () => {
      const id = useChatStore.getState().createConversation();
      let answerStop: () => void = () => undefined;
      const answered = new Promise<void>((resolve) => { answerStop = resolve; });
      const mainProcess = vi.mocked(invoke).getMockImplementation()!;
      vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === 'background_command_stop_conversation') await answered;
        return mainProcess(cmd, args as never);
      });
      const { result } = renderDeletion();

      // No cloud task yet: the conversation is deleted here, with no question.
      await deleteFromMenu(result.current, id);
      await waitFor(() => expect(stopCalls()).toHaveLength(1));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      // The task the send asked for is created meanwhile and joins the conversation.
      act(() => { useCloudTaskStore.getState().link(id, 'task', 'server'); });
      await act(async () => { answerStop(); });

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      expect(sent()).toEqual([['conversations.delete', 'task']]);
      expect(useCloudTaskStore.getState().links[id]).toBeUndefined();
      expect(offer()).toBeNull();
    });

    it('keeps its background commands running when the server refuses', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const id = cloudTask();
      running.set(id, 1);
      answerDelete = async () => { throw new CloudRpcError(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request'); };
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id, { title: '这段对话还有 1 个后台命令在运行', yes: '删除' });

      await waitFor(() => expect(failureNotice()).not.toBeNull());
      expect(stopCalls()).toEqual([]);
      expect(running.get(id)).toBe(1);
      expect(useChatStore.getState().conversations[id]).toBeDefined();
    });

    it('leaves no record of the cloud task on this computer', async () => {
      const id = cloudTask();
      useCloudTaskStore.setState({
        writeBackTurns: { [id]: [{ loopId: 'turn', asideNames: {}, keptFiles: [] }], other: [{ loopId: null, asideNames: {}, keptFiles: ['kept.md'] }] },
        needsFolder: { [id]: true },
        resultFiles: { [id]: [] },
      });
      useHandoffStore.setState({ serverConversations: {
        [id]: { serverId: 'server', conversationId: 'task' }, other: { serverId: 'server', conversationId: 'elsewhere' },
      } });
      const { result } = renderDeletion();

      await deleteAndConfirm(result.current, id);

      await waitFor(() => expect(useChatStore.getState().conversationIndex[id]).toBeUndefined());
      const tasks = useCloudTaskStore.getState();
      expect(tasks.links).toEqual({});
      expect(Object.keys(tasks.writeBackTurns)).toEqual(['other']);
      expect(tasks.needsFolder).toEqual({});
      expect(tasks.resultFiles).toEqual({});
      expect(Object.keys(useHandoffStore.getState().serverConversations)).toEqual(['other']);
    });

    describe('deleted from 占用空间', () => {
      /** Starts the delete of the server conversation and answers its question with 删除. */
      async function deleteFromStorage(deletion: ReturnType<typeof useDeleteConversation>, cloudId: string, title = '删除这个对话？') {
        let outcome!: Promise<boolean>;
        await act(async () => {
          outcome = deletion.ofCloud(cloudId, 'Report', () => true);
          // The caller reads the outcome after the answer; a failure waits for it there.
          outcome.catch(() => undefined);
        });
        const asked = await question(title);
        expect(within(asked).getByText('「Report」的结果和文件夹副本一起删除。')).toBeInTheDocument();
        await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '删除' })); });
        return outcome;
      }

      it('asks first, then deletes the server conversation and the conversation here that shows it', async () => {
        const id = cloudTask();
        const { result } = renderDeletion();

        let outcome!: Promise<boolean>;
        await act(async () => { outcome = result.current.ofCloud('task', 'Report', () => true); });
        const asked = await question();
        expect(sent()).toEqual([]);
        await act(async () => { fireEvent.click(within(asked).getByRole('button', { name: '删除' })); });

        await expect(outcome).resolves.toBe(true);
        expect(sent()).toEqual([['conversations.delete', 'task']]);
        expect(stopCalls()).toEqual([['background_command_stop_conversation', { conversationId: id }]]);
        expect(useChatStore.getState().conversationIndex[id]).toBeUndefined();
        expect(useToastStore.getState().toasts).toEqual([]);
      });

      it('deletes nothing when the answer is no, or when its owner no longer shows the conversation at the answer', async () => {
        const id = cloudTask();
        const { result } = renderDeletion();

        let outcome!: Promise<boolean>;
        await act(async () => { outcome = result.current.ofCloud('task', 'Report', () => true); });
        await act(async () => { fireEvent.click(within(await question()).getByRole('button', { name: '取消' })); });
        await expect(outcome).resolves.toBe(false);

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        await act(async () => { outcome = result.current.ofCloud('task', 'Report', () => false); });
        await act(async () => { fireEvent.click(within(await question()).getByRole('button', { name: '删除' })); });
        await expect(outcome).resolves.toBe(false);

        expect(sent()).toEqual([]);
        expect(useChatStore.getState().conversations[id]).toBeDefined();
      });

      it('states the running background commands of the conversation here, and leaves them running when the server refuses', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const id = cloudTask();
        running.set(id, 2);
        answerDelete = async () => { throw new CloudRpcError(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request'); };
        const { result } = renderDeletion();

        await expect(deleteFromStorage(result.current, 'task', '这段对话还有 2 个后台命令在运行')).resolves.toBe(false);

        expect(failureNotice()).not.toBeNull();
        expect(stopCalls()).toEqual([]);
        expect(running.get(id)).toBe(2);
        expect(useChatStore.getState().conversations[id]).toBeDefined();
      });

      it('lets a failure that is no answer and no loss of the connection through, keeps the conversation, and can be tried again', async () => {
        const id = cloudTask();
        answerDelete = async () => { throw new TypeError('The answer does not match its schema'); };
        const { result } = renderDeletion();

        await expect(deleteFromStorage(result.current, 'task')).rejects.toThrow('The answer does not match its schema');
        expect(stopCalls()).toEqual([]);
        expect(useChatStore.getState().conversations[id]).toBeDefined();
        expect(useToastStore.getState().toasts).toEqual([]);

        answerDelete = async () => ({ ok: true });
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        await expect(deleteFromStorage(result.current, 'task')).resolves.toBe(true);
        expect(useChatStore.getState().conversationIndex[id]).toBeUndefined();
      });

      it('deletes a server conversation that no conversation here shows', async () => {
        const kept = useChatStore.getState().createConversation();
        useCloudTaskStore.setState({
          conversations: { remote: { id: 'remote', title: 'Remote', location: 'cloud', status: 'finished', updatedAt: 1, serverId: 'server' } },
        });
        const { result } = renderDeletion();

        await expect(deleteFromStorage(result.current, 'remote')).resolves.toBe(true);

        expect(sent()).toEqual([['conversations.delete', 'remote']]);
        expect(stopCalls()).toEqual([]);
        expect(useChatStore.getState().conversations[kept]).toBeDefined();
        expect(useCloudTaskStore.getState().conversations.remote).toBeUndefined();
      });

      /** The delete of 占用空间, which lives in another part of the page than the sidebar's. */
      function renderStorageDeletion() {
        return renderHook(() => useDeleteConversation(NO_CONVERSATION_ROW_FOCUS, false), {
          wrapper: ({ children }: { children: ReactNode }) => createElement(DesignSystemProvider, null, children),
        });
      }

      it('waits for the delete the sidebar has under way of the same conversation: it asks nothing and sends nothing', async () => {
        const id = cloudTask();
        let confirm: (value: unknown) => void = () => undefined;
        answerDelete = () => new Promise((resolve) => { confirm = resolve; });
        const { result } = renderDeletion();
        const storage = renderStorageDeletion();
        await deleteAndConfirm(result.current, id);
        await waitFor(() => expect(sent()).toHaveLength(1));

        let outcome!: Promise<boolean>;
        let settled = false;
        await act(async () => {
          outcome = storage.result.current.ofCloud('task', 'Report', () => true);
          void outcome.then(() => { settled = true; });
        });
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(settled).toBe(false);
        await act(async () => { confirm({ ok: true }); });

        await expect(outcome).resolves.toBe(true);
        expect(sent()).toEqual([['conversations.delete', 'task']]);
        expect(stopCalls()).toEqual([['background_command_stop_conversation', { conversationId: id }]]);
        expect(useChatStore.getState().conversationIndex[id]).toBeUndefined();
      });

      it('leaves the sidebar nothing to start while its own delete of the conversation is under way', async () => {
        const id = cloudTask();
        let confirm: (value: unknown) => void = () => undefined;
        answerDelete = () => new Promise((resolve) => { confirm = resolve; });
        const { result } = renderDeletion();
        const storage = renderStorageDeletion();
        let outcome!: Promise<boolean>;
        await act(async () => { outcome = storage.result.current.ofCloud('task', 'Report', () => true); });
        await act(async () => { fireEvent.click(within(await question()).getByRole('button', { name: '删除' })); });
        await waitFor(() => expect(sent()).toHaveLength(1));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

        await deleteFromMenu(result.current, id);
        await act(async () => {});
        expect(screen.queryByRole('alertdialog')).toBeNull();
        await act(async () => { confirm({ ok: true }); });

        await expect(outcome).resolves.toBe(true);
        expect(sent()).toEqual([['conversations.delete', 'task']]);
        expect(stopCalls()).toHaveLength(1);
        expect(offer()).toBeNull();
      });

      it('keeps both and says so while the server cannot be reached', async () => {
        const id = cloudTask();
        status = 'offline';
        const { result } = renderDeletion();

        await expect(deleteFromStorage(result.current, 'task')).resolves.toBe(false);

        expect(unreachableNotice()).not.toBeNull();
        expect(useChatStore.getState().conversations[id]).toBeDefined();
      });
    });
  });

  it('undo brings back the write-backs the conversation showed, with the conversation', async () => {
    const user = userEvent.setup();
    const id = useChatStore.getState().createConversation();
    const turns = [{ loopId: 'turn', asideNames: { 'a.md': 'a（云端）.md' }, keptFiles: ['kept.md'] }];
    const other = [{ loopId: null, asideNames: {}, keptFiles: ['other.md'] }];
    useCloudTaskStore.setState({ links: {}, conversations: {}, writeBackTurns: { [id]: turns, other } });
    try {
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);
      await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
      expect(useCloudTaskStore.getState().writeBackTurns).toEqual({ other });
      passSettleInterval();
      await user.click(within(offer()!).getByRole('button', { name: '撤销' }));

      // The undo brings the conversation back under a new id, and its write-backs with it.
      const [restored] = Object.keys(useChatStore.getState().conversations);
      expect(restored).toBeDefined();
      expect(useCloudTaskStore.getState().writeBackTurns).toEqual({ other, [restored]: turns });
    } finally {
      useCloudTaskStore.setState({ writeBackTurns: {} });
    }
  });

  it('the conversation the undo brings back offers no undo of its write-back: what its turns changed went with the delete', async () => {
    const user = userEvent.setup();
    const id = useChatStore.getState().createConversation();
    useCloudTaskStore.setState({ links: {}, conversations: {}, writeBackTurns: { [id]: [{ loopId: 'turn', asideNames: {}, keptFiles: [] }] } });
    // The disk: the conversation's changes index names the write-back turn, with a file to restore.
    const disk = new Map<string, string>([[`/Users/testuser/.abu/conversations/${id}/changes/index.json`, JSON.stringify({
      version: 1,
      turns: {
        turn: {
          total: 1, added: 0, deleted: 0, firstFile: 'a.md', restorable: 1, writeBack: true,
          files: [{ path: '/work/a.md', display: 'a.md', status: 'modified' }],
        },
      },
    })]]);
    const held = [exists, readTextFile, readDir, remove].map((fn) => [fn, vi.mocked(fn).getMockImplementation()] as const);
    vi.mocked(exists).mockImplementation(async (target) => [...disk.keys()].some((name) => name === target || name.startsWith(`${String(target)}/`)));
    vi.mocked(readTextFile).mockImplementation(async (target) => disk.get(String(target)) ?? '');
    vi.mocked(readDir).mockImplementation(async (target) => [...disk.keys()]
      .filter((name) => name.startsWith(`${String(target)}/`) && !name.slice(String(target).length + 1).includes('/'))
      .map((name) => ({ name: name.slice(String(target).length + 1), isDirectory: false, isFile: true, isSymlink: false })));
    vi.mocked(remove).mockImplementation(async (target) => {
      for (const name of [...disk.keys()]) if (name === target || name.startsWith(`${String(target)}/`)) disk.delete(name);
    });
    const undoOnCard = () => {
      const shown = screen.queryByTestId('changed-files-card');
      return shown === null ? null : within(shown).queryByRole('button', { name: '撤销' });
    };
    try {
      const before = render(createElement(ChangedFilesCard, { conversationId: id, loopId: 'turn' }), { wrapper: DesignSystemProvider });
      await waitFor(() => expect(undoOnCard()).not.toBeNull());
      before.unmount();
      const { result } = renderDeletion();

      await deleteFromMenu(result.current, id);
      await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
      passSettleInterval();
      await user.click(within(offer()!).getByRole('button', { name: '撤销' }));
      const [restored] = Object.keys(useChatStore.getState().conversations);
      expect(useCloudTaskStore.getState().writeBackTurns[restored]).toEqual([{ loopId: 'turn', asideNames: {}, keptFiles: [] }]);

      render(createElement(ChangedFilesCard, { conversationId: restored, loopId: 'turn' }), { wrapper: DesignSystemProvider });
      // The card has read the restored conversation's index: it holds no turn.
      await waitFor(() => expect(vi.mocked(exists)).toHaveBeenCalledWith(`/Users/testuser/.abu/conversations/${restored}/changes/index.json`));
      await act(async () => {});
      expect(screen.queryByTestId('changed-files-card')).toBeNull();
      expect(undoOnCard()).toBeNull();
    } finally {
      for (const [fn, implementation] of held) vi.mocked(fn).mockImplementation(implementation as never);
      useCloudTaskStore.setState({ writeBackTurns: {} });
    }
  });

  it('undo restores the conversation without its background commands', async () => {
    const user = userEvent.setup();
    const id = useChatStore.getState().createConversation();
    running.set(id, 2);
    const { result } = renderDeletion();

    await deleteFromMenu(result.current, id);
    const question = await screen.findByRole('alertdialog');
    expect(within(question).getByText('这段对话还有 2 个后台命令在运行')).toBeInTheDocument();
    passSettleInterval();
    await user.click(within(question).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(useChatStore.getState().conversations[id]).toBeUndefined());
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'background_command_stop_conversation'))
      .toEqual([['background_command_stop_conversation', { conversationId: id }]]);
    expect(offer()).not.toBeNull();

    passSettleInterval();
    await user.click(within(offer()!).getByRole('button', { name: '撤销' }));

    // The undo brings the conversation back under a new id.
    const restored = Object.keys(useChatStore.getState().conversations);
    expect(restored).toHaveLength(1);
    for (const conversationId of [id, restored[0]]) {
      await useBackgroundCommandStore.getState().refresh(conversationId);
      expect(useBackgroundCommandStore.getState().rows[conversationId]).toEqual([]);
    }
  });
});
