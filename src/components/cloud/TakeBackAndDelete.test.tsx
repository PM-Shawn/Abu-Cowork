// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConversationNow } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import { Menu } from '@/components/ds/menu';
import { Button } from '@/components/ds/button';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { MoveRefusedError } from '@/core/cloud/moveFailure';
import { setLanguage } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { LINE, nowOf, uuid } from '@/test/cloudOperations';
import ConversationMoveMenuItems from './ConversationMoveMenuItems';
import ConversationRow from './ConversationRow';
import DeleteConversationMenuItem from './DeleteConversationMenuItem';
import DeletingBar from './DeletingBar';
import TakeBackBar from './TakeBackBar';

const moveBack = vi.hoisted(() => ({ takeBackToThisComputer: vi.fn(async (_id: string) => {}) }));
vi.mock('@/core/cloud/moveBack', () => moveBack);
const deletion = vi.hoisted(() => ({ cancelDeletion: vi.fn(async (_cloudId: string) => {}) }));
vi.mock('@/core/cloud/conversationDeletion', () => deletion);

const ID = 'notes';
const SERVER = { serverId: LINE.serverId, deviceId: LINE.deviceId, serverName: 'Office', serverEndpointId: 'endpoint' };

function connect(status: CloudSnapshot['status'], server: CloudSnapshot['server'] = SERVER) {
  const snapshot: CloudSnapshot = { status, server, revision: 1, dataEpoch: LINE.dataEpoch };
  vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
  vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
}

/** The copy here was read when the server had the conversation at `now`. */
function copyAt(now: Partial<ConversationNow>) {
  useCloudTaskStore.setState({ copies: { [ID]: { line: LINE, now: nowOf(now), version: { seq: 9, contentRevision: 23 }, records: [], positions: [] } } } as never);
}
/** A delete of the conversation is on record. */
function deleting(asked: boolean) {
  useCloudTaskStore.setState({ deletions: { [ID]: { opId: uuid(1), asked } } });
}
/** The conversation is in the cloud, where this computer sent it. */
function sentToCloud() {
  useHandoffStore.setState({
    conversations: { [ID]: 'cloud' }, sent: { [ID]: { serverId: LINE.serverId, deviceId: LINE.deviceId, requestId: 'r1', queuedInputs: [], messageCount: 2 } },
  });
}
const show = (node: ReactNode) => render(<DesignSystemProvider>{node}</DesignSystemProvider>);
const inMenu = async (node: ReactNode) => {
  show(<Menu trigger={<Button>更多操作</Button>}>{node}</Menu>);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  await screen.findByRole('menu');
};

beforeEach(() => {
  setLanguage('zh-CN');
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, sent: {}, serverConversations: {} });
  useCloudTaskStore.setState({
    links: {}, sends: {}, uploadRequests: {}, conversations: {}, needsFolder: {}, goals: {}, runHistory: {}, copies: {}, deletions: {}, messages: {},
  });
  useToastStore.setState({ toasts: [] });
  useChatStore.setState({
    conversations: {}, unreadResults: {},
    conversationIndex: { [ID]: { id: ID, title: 'Weekly report', createdAt: 1, updatedAt: 1, messageCount: 2, readOnly: true } },
  } as never);
  connect('connected');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  moveBack.takeBackToThisComputer.mockReset().mockResolvedValue(undefined);
  deletion.cancelDeletion.mockReset().mockResolvedValue(undefined);
  setLanguage('system');
});

describe('TakeBackBar', () => {
  it.each([
    [{ fromBackup: true }, '服务器恢复过备份，这个对话已暂停。之前还没执行的消息可以逐条发送，也可以点「继续队列」一起发送。'],
    [{ writer: 'callerStale' }, '服务器恢复过备份，这个对话已暂停。'],
    [{ writer: 'stale', deviceName: 'Laptop' }, '这个对话原来在「Laptop」上，那台电脑已经不能继续它。'],
    [{ writer: 'stale' }, '这个对话原来在「另一台电脑」上，那台电脑已经不能继续它。'],
  ] as const)('says why nobody writes the conversation, and takes it back (%o)', async (now, words) => {
    copyAt(now);
    show(<TakeBackBar conversationId={ID} />);
    expect(screen.getByText(words)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取回到这台电脑' }));
    await waitFor(() => expect(moveBack.takeBackToThisComputer).toHaveBeenCalledExactlyOnceWith(ID));
  });

  it('shows nothing while somebody writes the conversation, or while the server is offline', () => {
    copyAt({});
    const { rerender } = show(<TakeBackBar conversationId={ID} />);
    expect(screen.queryByTestId('take-back')).toBeNull();
    connect('offline');
    act(() => copyAt({ fromBackup: true }));
    rerender(<DesignSystemProvider><TakeBackBar conversationId={ID} /></DesignSystemProvider>);
    expect(screen.queryByTestId('take-back')).toBeNull();
  });

  it('starts nothing while the conversation is being taken back', () => {
    copyAt({ fromBackup: true });
    useHandoffStore.setState({ moveBacks: { [ID]: { opId: uuid(1) } } });
    show(<TakeBackBar conversationId={ID} />);
    const button = screen.getByRole('button', { name: '取回到这台电脑' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    expect(moveBack.takeBackToThisComputer).not.toHaveBeenCalled();
  });

  it('tells the person when the conversation was not taken back', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    moveBack.takeBackToThisComputer.mockRejectedValue(new MoveRefusedError('gone', 'The conversation has a place on the server'));
    copyAt({ fromBackup: true });
    show(<TakeBackBar conversationId={ID} />);
    fireEvent.click(screen.getByRole('button', { name: '取回到这台电脑' }));
    await waitFor(() => expect(useToastStore.getState().toasts).toMatchObject([{ type: 'error', title: '取回到这台电脑' }]));
  });

  it('has its counterpart in the menus, in the place of the move back', async () => {
    copyAt({ fromBackup: true });
    await inMenu(<ConversationMoveMenuItems conversationId={ID} onChoose={run => run()} />);
    expect(screen.queryByRole('menuitem', { name: '移回这台电脑' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '取回到这台电脑' }));
    await waitFor(() => expect(moveBack.takeBackToThisComputer).toHaveBeenCalledExactlyOnceWith(ID));
  });
});

describe('DeletingBar', () => {
  it('can be cancelled until the request goes out', async () => {
    let answer: () => void = () => undefined;
    deletion.cancelDeletion.mockImplementation(() => new Promise<void>(resolve => { answer = resolve; }));
    deleting(false);
    show(<DeletingBar conversationId={ID} />);
    expect(screen.getByTestId('conversation-deleting')).toHaveTextContent('正在接收消息，确认收到后会删除对话。');
    const cancel = screen.getByRole('button', { name: '取消删除' });
    fireEvent.click(cancel);
    await waitFor(() => expect(deletion.cancelDeletion).toHaveBeenCalledExactlyOnceWith(ID));
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(cancel);
    expect(deletion.cancelDeletion).toHaveBeenCalledOnce();
    await act(async () => { answer(); });

    act(() => deleting(true));
    expect(screen.getByTestId('conversation-deleting')).toHaveTextContent('正在删除…');
    expect(screen.queryByRole('button')).toBeNull();

    act(() => useCloudTaskStore.setState({ deletions: {} }));
    expect(screen.queryByTestId('conversation-deleting')).toBeNull();
  });
});

describe('DeleteConversationMenuItem', () => {
  const item = async (disabledReason?: string) => {
    const onSelect = vi.fn();
    await inMenu(<DeleteConversationMenuItem conversationId={ID} disabledReason={disabledReason} onSelect={onSelect} />);
    const entry = screen.getByRole('menuitem', { name: '删除对话' });
    fireEvent.click(entry);
    return { entry, onSelect };
  };

  it.each([['offline', '服务器没有在线，连上后才能删除云端对话'], ['connecting', '正在连接…']] as const)(
    'needs the connection for a conversation in the cloud (%s)', async (status, reason) => {
      sentToCloud();
      connect(status);
      const { entry, onSelect } = await item();
      expect(entry).toHaveAttribute('title', reason);
      expect(entry).toHaveAttribute('aria-disabled', 'true');
      expect(onSelect).not.toHaveBeenCalled();
    });

  it('needs it as well while the server may have the conversation already', async () => {
    useHandoffStore.setState({ handOvers: { [ID]: { opId: uuid(1), serverId: LINE.serverId, deviceId: LINE.deviceId, conversationId: ID, asked: true } } });
    connect('offline');
    expect((await item()).onSelect).not.toHaveBeenCalled();
  });

  it('is there offline for a conversation of this computer', async () => {
    connect('offline');
    const { entry, onSelect } = await item();
    expect(entry).not.toHaveAttribute('title');
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('is there for a cloud conversation while the server is connected, until its delete is on record', async () => {
    sentToCloud();
    expect((await item()).onSelect).toHaveBeenCalledOnce();
    cleanup();
    deleting(true);
    const { entry, onSelect } = await item();
    expect(entry).toHaveAttribute('title', '正在删除…');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('gives the reason of its menu first', async () => {
    deleting(true);
    expect((await item('正在加载')).entry).toHaveAttribute('title', '正在加载');
  });
});

describe('ConversationRow', () => {
  it('says that the conversation is being deleted before anything else', () => {
    useCloudTaskStore.setState({
      links: { [ID]: { cloudId: 'task', serverId: LINE.serverId } }, deletions: { task: { opId: uuid(1), asked: true } }, needsFolder: { [ID]: true },
    });
    show(<ConversationRow id={ID} conv={useChatStore.getState().conversationIndex[ID]} selected={false} onSelect={() => {}} />);
    expect(screen.getByText('正在删除…')).toBeInTheDocument();
  });

  it('marks a copy of a conversation', () => {
    const conv = useChatStore.getState().conversationIndex[ID];
    show(<><ConversationRow id={ID} conv={conv} selected={false} onSelect={() => {}} />
      <ConversationRow id="copy" conv={{ ...conv, id: 'copy', readOnly: false, savedCopy: true }} selected={false} onSelect={() => {}} /></>);
    expect(screen.getAllByText('副本')).toHaveLength(1);
  });
});
