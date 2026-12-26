// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ToasterMount from '@/components/common/ToasterMount';
import { DesignSystemProvider } from '@/components/ds/provider';
import type { CloudEvent, PairedServer } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { fakeRequests } from '@/test/cloudRequests';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { initLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import CloudManagement from './CloudManagement';

// The delete of a cloud conversation is a record of its own (`conversationDeletion.contract.test.ts`).
// Here it is a boundary: what the page asks for, and what it shows after each outcome.
const cloud = vi.hoisted(() => ({ delete: vi.fn() }));
vi.mock('@/core/cloud/conversationDeletion', async (original) => ({
  ...await original<typeof import('@/core/cloud/conversationDeletion')>(),
  deleteCloudConversation: (cloudId: string, line: unknown) => cloud.delete(cloudId, line),
}));

const SERVER = { serverId: 'server', deviceId: 'office' } as PairedServer;
const LINE = { serverId: 'server', deviceId: 'office', dataEpoch: 'epoch-1' };
const listed = (id: string, location: 'cloud' | 'device'): CloudConversationState =>
  ({ id, title: id, location, status: 'finished', updatedAt: 1, serverId: 'server', ...(location === 'device' ? { deviceId: 'laptop' } : {}) });

describe('占用空间 in 设置 → 云端', () => {
  // The server as the computer sees it: the conversations it measures, and its free space.
  let stored: Array<{ conversationId: string; title: string; bytes: number }>;
  let status: CloudSnapshot['status'];
  let call: ReturnType<typeof vi.fn>;
  let emit: (event: CloudEvent) => void;
  // Running background commands of this computer per conversation.
  let running: Map<string, number>;
  const sent = (method: string) => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params as { id?: string });
  /** What a completed delete leaves on this computer. */
  function leaves(id: string) {
    const { links, forgetConversation } = useCloudTaskStore.getState();
    const local = Object.keys(links).find((key) => links[key]!.cloudId === id);
    if (local) useChatStore.setState((state) => { delete state.conversationIndex[local]; });
    forgetConversation(id, { deletedHere: true });
    return 'deleted';
  }

  beforeEach(() => {
    initLanguage('zh-CN');
    status = 'connected';
    running = new Map();
    stored = [
      { conversationId: 'report', title: '季度报告', bytes: 4_000_000 },
      { conversationId: 'draft', title: '草稿', bytes: 2_000_000 },
      { conversationId: 'laptop-notes', title: '笔记', bytes: 1_000 },
    ];
    cloud.delete.mockReset().mockImplementation(async (id: string) => {
      stored = stored.filter((item) => item.conversationId !== id);
      return leaves(id);
    });
    call = vi.fn(async (method: string) => {
      switch (method) {
        case 'settings.get': return { concurrency: 2, autoUpdate: false, autoBackup: false, backupKeySet: false };
        case 'storage.usage': return {
          conversations: stored.map((item) => ({ ...item })), cloudFolders: 0, backups: 0,
          totalBytes: 100_000_000, freeBytes: 100_000_000 - stored.reduce((sum, item) => sum + item.bytes, 0), capacityKind: 'disk',
        };
        case 'update.status': return { state: 'idle' };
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
      return cmd === 'background_command_running_count' ? running.get(conversationId) ?? 0 : null;
    });
    useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null, loadFailures: {} });
    useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, epochs: {}, sent: {}, serverConversations: {} });
    useCloudTaskStore.setState({
      links: {}, goals: {}, sends: {}, uploadRequests: {}, writeBackTurns: {}, deletions: {}, deletedHere: {},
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
    expect(cloud.delete).not.toHaveBeenCalled();
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
    expect(deleteButton('季度报告')).toBeNull();
  });

  it('asks once, by the conversation name, and deletes nothing when the answer is no', async () => {
    await open();
    fireEvent.click(deleteButton('季度报告')!);

    const question = await screen.findByRole('alertdialog', { name: '删除这个对话？' });
    expect(within(question).getByText('「季度报告」的结果和文件夹副本一起删除。')).toBeInTheDocument();
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    expect(cloud.delete).not.toHaveBeenCalled();
    fireEvent.click(within(question).getByRole('button', { name: '取消' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(cloud.delete).not.toHaveBeenCalled();
    expect(deleteButton('季度报告')).not.toBeNull();
  });

  it('deletes the conversation that shows here as well, and reads the free space again', async () => {
    const local = localReport();
    await open();
    expect(screen.getByText('94 MB')).toBeInTheDocument();
    await confirmDelete('季度报告');

    await waitFor(() => expect(screen.queryByText('季度报告')).toBeNull());
    expect(cloud.delete).toHaveBeenCalledExactlyOnceWith('report', LINE);
    await waitFor(() => expect(screen.getByText('98 MB')).toBeInTheDocument());
    expect(sent('storage.usage')).toHaveLength(2);
    expect(useChatStore.getState().conversationIndex[local]).toBeUndefined();
    expect(deleteButton('草稿')).not.toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('keeps showing a deleted conversation whose files the server has not removed, and reads the space again when the server says it changed', async () => {
    await open();
    // The server has deleted the conversation and still holds its files.
    cloud.delete.mockImplementation(async (id: string) => leaves(id));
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
    const serve = call.getMockImplementation() as (method: string) => Promise<unknown>;
    call.mockImplementation(async (method: string) => (method === 'storage.usage'
      ? new Promise((resolve) => { answers.push(resolve); })
      : serve(method)));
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

  it('states the running background commands of the conversation in its question', async () => {
    const local = localReport();
    running.set(local, 2);
    await open();
    fireEvent.click(deleteButton('季度报告')!);

    const question = await screen.findByRole('alertdialog', { name: '这段对话还有 2 个后台命令在运行' });
    expect(within(question).getByText('「季度报告」的结果和文件夹副本一起删除。')).toBeInTheDocument();
    expect(cloud.delete).not.toHaveBeenCalled();
    fireEvent.click(within(question).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(useChatStore.getState().conversationIndex[local]).toBeUndefined());
    expect(cloud.delete).toHaveBeenCalledExactlyOnceWith('report', LINE);
  });

  it.each(['refused', 'unreachable', 'kept'])('keeps the conversation, and offers its delete again, when it was not deleted (%s)', async (outcome) => {
    const local = localReport();
    cloud.delete.mockResolvedValue(outcome);
    await open();
    await confirmDelete('季度报告');

    await waitFor(() => expect(cloud.delete).toHaveBeenCalledOnce());
    await waitFor(() => expect(deleteButton('季度报告')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(useChatStore.getState().conversationIndex[local]).toBeDefined();
    expect(sent('storage.usage')).toHaveLength(1);
  });

  it('shows a delete that is on record as under way, and starts no other', async () => {
    useCloudTaskStore.setState({ deletions: { report: { opId: 'delete-1', asked: true } } });
    await open();
    expect(deleteButton('季度报告')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(deleteButton('季度报告')!);
    await act(async () => {});
    expect(screen.queryByRole('alertdialog')).toBeNull();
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
