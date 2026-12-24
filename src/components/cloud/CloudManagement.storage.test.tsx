// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ToasterMount from '@/components/common/ToasterMount';
import { DesignSystemProvider } from '@/components/ds/provider';
import { CloudDisconnectedError, CloudRpcError, type CloudEvent, type PairedServer } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { fakeRequests } from '@/test/cloudRequests';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import CloudManagement from './CloudManagement';

const SERVER = { serverId: 'server', deviceId: 'office' } as PairedServer;
const listed = (id: string, location: 'cloud' | 'device'): CloudConversationState =>
  ({ id, title: id, location, status: 'finished', updatedAt: 1, serverId: 'server', ...(location === 'device' ? { deviceId: 'laptop' } : {}) });

describe('占用空间 in 设置 → 云端', () => {
  // The server as the computer sees it: the conversations it measures, and its free space.
  let stored: Array<{ conversationId: string; title: string; bytes: number }>;
  let status: CloudSnapshot['status'];
  let answerDelete: (id: string) => Promise<unknown>;
  let call: ReturnType<typeof vi.fn>;
  let emit: (event: CloudEvent) => void;
  // Running background commands of this computer per conversation, and what happened in which order.
  let running: Map<string, number>;
  let order: string[];
  const sent = (method: string) => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params as { id?: string });
  const notice = (text: string) => within(screen.getByRole('region', { name: '通知' })).queryByText(text);

  beforeEach(() => {
    initLanguage('zh-CN');
    status = 'connected';
    order = [];
    running = new Map();
    stored = [
      { conversationId: 'report', title: '季度报告', bytes: 4_000_000 },
      { conversationId: 'draft', title: '草稿', bytes: 2_000_000 },
      { conversationId: 'laptop-notes', title: '笔记', bytes: 1_000 },
    ];
    answerDelete = async (id) => {
      stored = stored.filter((item) => item.conversationId !== id);
      return { ok: true };
    };
    call = vi.fn(async (method: string, params?: { id?: string }) => {
      switch (method) {
        case 'settings.get': return { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: false };
        case 'storage.usage': return {
          conversations: stored.map((item) => ({ ...item })), cloudFolders: 0, backups: 0,
          totalBytes: 100_000_000, freeBytes: 100_000_000 - stored.reduce((sum, item) => sum + item.bytes, 0), capacityKind: 'disk',
        };
        case 'update.status': return { state: 'idle' };
        case 'conversations.list': return { items: stored.map((item) => ({ id: item.conversationId })), deletedIds: [], deletedCursor: 0 };
        case 'conversations.delete':
          order.push('server delete');
          return answerDelete(params!.id!);
        default: throw new Error(method);
      }
    });
    emit = () => { throw new Error('No event listener'); };
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => ({ status, server: SERVER, revision: 1, dataEpoch: 'epoch-1' }));
    fakeRequests().call.mockImplementation(call as never);
    vi.spyOn(cloudConnection, 'onEvent').mockImplementation((listener) => {
      emit = listener;
      return () => {};
    });
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      const conversationId = (args as { conversationId?: string } | undefined)?.conversationId ?? '';
      if (cmd === 'background_command_running_count') return running.get(conversationId) ?? 0;
      if (cmd === 'background_command_stop_conversation') {
        order.push('stop commands');
        running.delete(conversationId);
      }
      return null;
    });
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null, loadFailures: {} });
    useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, epochs: {}, sent: {}, serverConversations: {} });
    useCloudTaskStore.setState({
      links: {}, goals: {}, sends: {}, uploadRequests: {}, writeBackTurns: {},
      conversations: { report: listed('report', 'cloud'), draft: listed('draft', 'cloud'), 'laptop-notes': listed('laptop-notes', 'device') },
    });
  });

  afterEach(() => {
    act(() => { for (const toast of useToastStore.getState().toasts) useToastStore.getState().removeToast(toast.id); });
    cleanup();
    vi.mocked(invoke).mockReset();
    vi.restoreAllMocks();
    initLanguage('system');
  });

  const management = (connected = true) => (<DesignSystemProvider>
    <CloudManagement connection={cloudConnection} server={SERVER} revision={1} connected={connected} />
    <ToasterMount />
  </DesignSystemProvider>);
  async function open() {
    const view = render(management());
    await screen.findByText('季度报告');
    return view;
  }
  const deleteButton = (name: string) => screen.queryByRole('button', { name: `删除「${name}」` });
  /** The conversation of this computer that shows the server's conversation `report`. */
  function localReport() {
    const local = useChatStore.getState().createConversation();
    useCloudTaskStore.setState({ links: { [local]: { cloudId: 'report', serverId: 'server' } } });
    return local;
  }
  /** The conversation of this computer that showed `report` and has moved back to this computer. */
  function movedBack() {
    const local = localReport();
    useCloudTaskStore.getState().unlink(local);
    useHandoffStore.setState({
      conversations: { [local]: 'device' },
      serverConversations: { [local]: { serverId: 'server', conversationId: 'report' } },
    });
    return local;
  }
  async function confirmDelete(name: string, title = '删除这个对话？') {
    fireEvent.click(deleteButton(name)!);
    const question = await screen.findByRole('alertdialog', { name: title });
    fireEvent.click(within(question).getByRole('button', { name: '删除' }));
  }

  it('offers to delete each conversation that is in the cloud, and none that is on a computer', async () => {
    await open();
    expect(useCloudTaskStore.getState().concurrency).toEqual({ serverId: SERVER.serverId, revision: 1, limit: 2 });
    expect(deleteButton('季度报告')).toHaveTextContent('删除');
    expect(deleteButton('草稿')).not.toBeNull();
    expect(screen.getByText('笔记')).toBeInTheDocument();
    expect(deleteButton('笔记')).toBeNull();
  });

  it('offers no delete for a conversation this computer has moved back, while the list read before still shows it in the cloud', async () => {
    const local = movedBack();
    await open();
    expect(useCloudTaskStore.getState().conversations.report.location).toBe('cloud');
    expect(screen.getByText('季度报告')).toBeInTheDocument();
    expect(deleteButton('季度报告')).toBeNull();
    expect(deleteButton('草稿')).not.toBeNull();
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
  });

  it('sends no delete for a conversation that moved back to this computer while its question was open', async () => {
    const local = localReport();
    await open();
    fireEvent.click(deleteButton('季度报告')!);
    const question = await screen.findByRole('alertdialog', { name: '删除这个对话？' });
    act(() => {
      useCloudTaskStore.getState().unlink(local);
      useHandoffStore.setState({
        conversations: { [local]: 'device' },
        serverConversations: { [local]: { serverId: 'server', conversationId: 'report' } },
      });
    });
    fireEvent.click(within(question).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await act(async () => {});
    expect(sent('conversations.delete')).toEqual([]);
    expect(order).toEqual([]);
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
    expect(deleteButton('季度报告')).toBeNull();
  });

  it('asks once, by the conversation name, and deletes nothing when the answer is no', async () => {
    await open();
    fireEvent.click(deleteButton('季度报告')!);

    const question = await screen.findByRole('alertdialog', { name: '删除这个对话？' });
    expect(within(question).getByText('「季度报告」的结果和文件夹副本一起删除。')).toBeInTheDocument();
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    expect(sent('conversations.delete')).toEqual([]);
    fireEvent.click(within(question).getByRole('button', { name: '取消' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent('conversations.delete')).toEqual([]);
    expect(deleteButton('季度报告')).not.toBeNull();
  });

  it('deletes the conversation on the server, with the conversation here that shows it, and reads the list and the free space again', async () => {
    const local = localReport();
    await open();
    expect(screen.getByText('94 MB')).toBeInTheDocument();
    await confirmDelete('季度报告');

    await waitFor(() => expect(screen.queryByText('季度报告')).toBeNull());
    expect(sent('conversations.delete')).toEqual([{ id: 'report', clientRequestId: expect.any(String) }]);
    await waitFor(() => expect(screen.getByText('98 MB')).toBeInTheDocument());
    expect(sent('storage.usage')).toHaveLength(2);
    expect(useChatStore.getState().conversationIndex[local]).toBeUndefined();
    expect(deleteButton('草稿')).not.toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('keeps showing a deleted conversation whose files the server has not removed, and reads the space again when the server says it changed', async () => {
    await open();
    // The server has deleted the conversation and still holds its files.
    answerDelete = async () => ({ ok: true });
    await confirmDelete('草稿');
    await waitFor(() => expect(sent('storage.usage')).toHaveLength(2));
    await waitFor(() => expect(screen.getByText('草稿')).toBeInTheDocument());
    expect(deleteButton('草稿')).toBeNull();
    expect(screen.getByText('94 MB')).toBeInTheDocument();

    // A later try removed them.
    stored = stored.filter((item) => item.conversationId !== 'draft');
    act(() => { emit({ seq: 7, type: 'storage.changed', payload: {} }); });

    await waitFor(() => expect(screen.queryByText('草稿')).toBeNull());
    expect(screen.getByText('96 MB')).toBeInTheDocument();
    expect(sent('storage.usage')).toHaveLength(3);
  });

  it('shows the newest measurement when an older one answers after it', async () => {
    await open();
    // Two reads asked for in a row; the first answers last, with what the server held before.
    const answers: Array<(usage: unknown) => void> = [];
    const serve = call.getMockImplementation() as (method: string, params?: { id?: string }) => Promise<unknown>;
    call.mockImplementation(async (method: string, params?: { id?: string }) => (method === 'storage.usage'
      ? new Promise((resolve) => { answers.push(resolve); })
      : serve(method, params)));
    const measured = (names: string[], freeBytes: number) => ({
      conversations: names.map((title) => ({ conversationId: title, title, bytes: 1_000_000 })), cloudFolders: 0, backups: 0,
      totalBytes: 100_000_000, freeBytes, capacityKind: 'disk',
    });
    act(() => { emit({ seq: 7, type: 'storage.changed', payload: {} }); });
    act(() => { emit({ seq: 8, type: 'storage.changed', payload: {} }); });
    await waitFor(() => expect(answers).toHaveLength(2));

    await act(async () => { answers[1](measured(['后来'], 99_000_000)); });
    await waitFor(() => expect(screen.getByText('后来')).toBeInTheDocument());
    await act(async () => { answers[0](measured(['先前', '后来'], 98_000_000)); });

    await act(async () => {});
    expect(screen.queryByText('先前')).toBeNull();
    expect(screen.getByText('99 MB')).toBeInTheDocument();
  });

  it('states the running background commands of the conversation in its question, and stops them only once the server has deleted it', async () => {
    const local = localReport();
    running.set(local, 2);
    await open();
    fireEvent.click(deleteButton('季度报告')!);

    const question = await screen.findByRole('alertdialog', { name: '这段对话还有 2 个后台命令在运行' });
    expect(within(question).getByText('「季度报告」的结果和文件夹副本一起删除。')).toBeInTheDocument();
    expect(order).toEqual([]);
    fireEvent.click(within(question).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(useChatStore.getState().conversationIndex[local]).toBeUndefined());
    expect(order).toEqual(['server delete', 'stop commands']);
  });

  it('leaves the background commands running when the server refuses the delete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const local = localReport();
    running.set(local, 1);
    answerDelete = async () => { throw new CloudRpcError(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request'); };
    await open();
    await confirmDelete('季度报告', '这段对话还有 1 个后台命令在运行');

    await waitFor(() => expect(notice('没能删除这段对话，请再试一次')).not.toBeNull());
    expect(order).toEqual(['server delete']);
    expect(running.get(local)).toBe(1);
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
    expect(deleteButton('季度报告')).not.toBeNull();
  });

  it('offers no delete while the server is not connected', async () => {
    const view = await open();
    call.mockClear();
    status = 'offline';
    view.rerender(management(false));
    await act(async () => {});
    expect(screen.getByText('季度报告')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^删除/ })).toBeNull();
    expect(sent('storage.usage')).toEqual([]);
  });

  it('keeps the conversation and says so when the connection drops under the delete and the server still lists it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const local = localReport();
    // The request leaves and no answer comes; the connection is back at once.
    answerDelete = async () => { throw new CloudDisconnectedError(); };
    await open();
    await confirmDelete('季度报告');

    await waitFor(() => expect(notice('连不上服务器，这个对话没有删除，稍后再试')).not.toBeNull());
    expect(sent('conversations.list')).toHaveLength(1);
    expect(deleteButton('季度报告')).not.toBeNull();
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
    expect(sent('storage.usage')).toHaveLength(1);
  });

  it('words the button and the question in English', async () => {
    initLanguage('en-US');
    render(management());
    fireEvent.click(await screen.findByRole('button', { name: 'Delete "草稿"' }));
    const question = await screen.findByRole('alertdialog', { name: 'Delete this conversation?' });
    expect(within(question).getByText('The results and the folder copy of "草稿" are deleted with it.')).toBeInTheDocument();
  });

  it('orders measured conversations by the latest server update', async () => {
    useCloudTaskStore.setState({ conversations: {
      draft: { ...listed('draft', 'cloud'), updatedAt: 3 }, report: listed('report', 'cloud'),
    } });
    await open();
    expect(screen.getAllByText(/^(季度报告|草稿|笔记)$/).map(row => row.textContent)).toEqual(['草稿', '季度报告', '笔记']);
  });
});
