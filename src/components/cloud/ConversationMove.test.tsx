// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { Menu } from '@/components/ds/menu';
import { Button } from '@/components/ds/button';
import { RpcErrorCode } from '@abu/protocol';
import { setLanguage } from '@/i18n';
import { CloudRpcError } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { MoveNoSpaceError, MoveRefusedError } from '@/core/cloud/moveFailure';
import { useHandoffStore, type HandoffState } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { passSettleInterval } from '@/test/dsWindows';
import ConversationLocationMenu from './ConversationLocationMenu';
import ConversationMoveMenuItems from './ConversationMoveMenuItems';
import HandoffWaitingBar from './HandoffWaitingBar';

const handoff = vi.hoisted(() => ({
  moveToCloud: vi.fn(async (_id: string) => {}),
  cancelMoveToCloud: vi.fn(async (_id: string) => {}),
  getHandoffDeviceConnectors: vi.fn(async (_id: string): Promise<{ id: string; name: string }[]> => []),
}));
vi.mock('@/core/cloud/handoff', () => handoff);
vi.mock('@/core/cloud/moveToCloud', () => handoff);
const moveBack = vi.hoisted(() => ({
  moveBackToThisComputer: vi.fn(async (_id: string) => {}),
  cancelMoveBack: vi.fn(async (_id: string) => {}),
}));
vi.mock('@/core/cloud/moveBack', () => moveBack);

const ID = 'notes';
const SERVER = { deviceId: 'office', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' };
const SENT = { serverId: 'server', deviceId: 'office', requestId: 'r1', queuedInputs: [], messageCount: 2 };

function connect(status: CloudSnapshot['status'], server: CloudSnapshot['server'] = SERVER) {
  const snapshot: CloudSnapshot = { status, server, revision: 1 };
  vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
  vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
}

function phase(value: HandoffState) {
  act(() => useHandoffStore.setState(({ conversations }) => ({ conversations: { ...conversations, [ID]: value } })));
}

function listConversation(readOnly = false) {
  useChatStore.setState({
    conversationIndex: { [ID]: { id: ID, title: 'Weekly report', createdAt: 1, updatedAt: 1, messageCount: 2, readOnly } },
  } as never);
}

/** A Menu that runs what its items choose once it has gone, as the app's menus do. */
function MenuWithMoves() {
  const pending = useRef<(() => void) | null>(null);
  return (
    <Menu
      trigger={<Button>更多操作</Button>}
      onCloseAutoFocus={() => {
        const run = pending.current;
        pending.current = null;
        run?.();
      }}
    >
      <ConversationMoveMenuItems conversationId={ID} onChoose={(run) => { pending.current = run; }} />
    </Menu>
  );
}

function renderInProvider(node: ReactNode) {
  return render(<DesignSystemProvider>{node}</DesignSystemProvider>);
}

async function openMenu(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
  return screen.findByRole('menu');
}

beforeEach(() => {
  setLanguage('zh-CN');
  useHandoffStore.setState({ conversations: {}, moveBacks: {}, handOvers: {}, sent: {}, serverConversations: {} });
  useCloudTaskStore.setState({ links: {}, sends: {}, uploadRequests: {}, conversations: {}, needsFolder: {}, writeBackTurns: {} });
  useToastStore.setState({ toasts: [] });
  listConversation();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const fn of [...Object.values(handoff), ...Object.values(moveBack)]) fn.mockClear();
  handoff.getHandoffDeviceConnectors.mockImplementation(async () => []);
  handoff.moveToCloud.mockImplementation(async () => {});
  setLanguage('system');
});

describe('ConversationLocationMenu', () => {
  it('shows only the location while no server is connected', () => {
    connect('offline');
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('这台电脑');
    expect(screen.queryByTitle('切换运行位置')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows nothing for a conversation of this computer while no server is paired', () => {
    connect('unpaired', null);
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    expect(screen.queryByTestId('conversation-location-badge')).toBeNull();
  });

  it('shows the move in the location tag without a success notice', async () => {
    connect('connected');
    handoff.moveToCloud.mockImplementation(async (id: string) => {
      useHandoffStore.setState(({ conversations }) => ({ conversations: { ...conversations, [id]: 'cloud' } }));
    });
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    const trigger = screen.getByRole('button', { name: '这台电脑' });
    expect(trigger).toHaveAttribute('title', '切换运行位置');
    expect(trigger.querySelectorAll('svg')).toHaveLength(2);
    const menu = await openMenu('这台电脑');
    fireEvent.click(within(menu).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(handoff.moveToCloud).toHaveBeenCalledExactlyOnceWith(ID));
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('云端');
  });

  it('keeps the focus on the tag when its move goes away, and opens no menu from it then', async () => {
    const snapshot = { current: { status: 'connected', server: SERVER, revision: 1 } as CloudSnapshot };
    const listeners = new Set<() => void>();
    vi.spyOn(cloudConnection, 'getSnapshot').mockImplementation(() => snapshot.current);
    vi.spyOn(cloudConnection, 'subscribe').mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    const tag = screen.getByRole('button', { name: '这台电脑' });
    act(() => tag.focus());

    act(() => {
      snapshot.current = { status: 'offline', server: SERVER, revision: 2 };
      for (const listener of listeners) listener();
    });
    expect(document.activeElement).toBe(tag);
    expect(tag).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(tag, { key: 'Enter', code: 'Enter' });
    fireEvent.click(tag);
    expect(screen.queryByRole('menu')).toBeNull();

    act(() => {
      snapshot.current = { status: 'connected', server: SERVER, revision: 3 };
      for (const listener of listeners) listener();
    });
    expect(screen.getByRole('button', { name: '这台电脑' })).toBe(tag);
    expect(tag).not.toHaveAttribute('aria-disabled');
  });

  it('offers 移回这台电脑 from the tag of a conversation in the cloud', async () => {
    connect('connected');
    listConversation(true);
    useHandoffStore.setState({ sent: { [ID]: SENT } });
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    const menu = await openMenu('云端');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['移回这台电脑']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: '移回这台电脑' }));
    await waitFor(() => expect(moveBack.moveBackToThisComputer).toHaveBeenCalledExactlyOnceWith(ID));
  });
});

describe('ConversationMoveMenuItems', () => {
  it('adds nothing to the menu while no server is connected', async () => {
    connect('offline');
    renderInProvider(<MenuWithMoves />);
    const menu = await openMenu('更多操作');
    expect(within(menu).queryAllByRole('menuitem')).toEqual([]);
  });

  it('lists the connectors only this computer has before the conversation leaves, and keeps it here on 取消', async () => {
    connect('connected');
    handoff.getHandoffDeviceConnectors.mockImplementation(async () => [{ id: 'c1', name: 'Figma' }, { id: 'c2', name: '本地数据库' }]);
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    const question = await screen.findByRole('alertdialog', { name: '交给云端继续' });
    expect(question).toHaveTextContent('Weekly report');
    expect(question).toHaveTextContent('以下连接器只能在这台电脑上用，用到时任务会暂停等这台电脑：Figma、本地数据库');
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(handoff.moveToCloud).not.toHaveBeenCalled();

    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    const again = await screen.findByRole('alertdialog', { name: '交给云端继续' });
    passSettleInterval();
    fireEvent.click(within(again).getByRole('button', { name: '交给云端继续' }));
    await waitFor(() => expect(handoff.moveToCloud).toHaveBeenCalledExactlyOnceWith(ID));
  });

  it('asks nothing and moves nothing for a conversation deleted while its connectors were read', async () => {
    connect('connected');
    handoff.getHandoffDeviceConnectors.mockImplementation(async () => {
      useChatStore.setState({ conversationIndex: {} } as never);
      return [{ id: 'c1', name: 'Figma' }];
    });
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(handoff.getHandoffDeviceConnectors).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(handoff.moveToCloud).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('moves nothing when the conversation is deleted while the connector question is open', async () => {
    connect('connected');
    handoff.getHandoffDeviceConnectors.mockImplementation(async () => [{ id: 'c1', name: 'Figma' }]);
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    const question = await screen.findByRole('alertdialog', { name: '交给云端继续' });
    act(() => useChatStore.setState({ conversationIndex: {} } as never));
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '交给云端继续' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await act(async () => {});
    expect(handoff.moveToCloud).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it.each([
    ['too large', new MoveRefusedError('tooLarge', 'The conversation is too large'), '这个对话太大，暂时不能交给云端继续。'],
    ['a queued message that needs this computer', new MoveRefusedError('queuedDeviceInput', 'A queued message needs this computer'),
      '排队中的消息需要使用这台电脑。请处理或移除这条消息后，再将对话交给云端。'],
    ['in the cloud or deleted meanwhile', new MoveRefusedError('unavailable', 'This conversation is unavailable for handoff'), '这个对话现在不能交给云端继续。'],
    ['a move already under way', new MoveRefusedError('moving', 'A location change is already in progress'), '这个对话正在切换运行位置，或刚刚切换过，请稍后再试。'],
    ['moved elsewhere on the server', new CloudRpcError(RpcErrorCode.alreadyHandled, 'The conversation location has already changed'),
      '这个对话正在切换运行位置，或刚刚切换过，请稍后再试。'],
    ['a folder that does not fit', new MoveNoSpaceError(2 * 1024 * 1024, 1024), '文件夹大小 2.0 MB，超过服务器剩余空间 1.0 KB，无法交给云端继续。'],
    ['a full server', new CloudRpcError(RpcErrorCode.diskFull, 'The conversation package exceeds its storage limit'), '服务器剩余空间不足，对话没有移动。'],
    ['file changes the server has not finished', new CloudRpcError(RpcErrorCode.fileChangesUnfinished, 'The conversation has file changes that did not finish'),
      '服务器上这个对话的文件还没有改完，服务器重新启动后再试。'],
    ['anything else', new Error('EACCES: permission denied, open /Users/demo/.abu/secret.json'), '这次没有完成，请稍后再试。'],
  ])('says in its own words why the conversation stayed here: %s', async (_cause, error, words) => {
    connect('connected');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    handoff.moveToCloud.mockImplementation(async () => { throw error; });
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', title: '交给云端继续', message: words }),
    ]));
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    ['no longer on the server', new MoveRefusedError('gone', 'The conversation is no longer on the server'), '这个对话已经不在服务器上了。'],
    ['unknown to the server', new CloudRpcError(RpcErrorCode.notFound, 'Unknown conversation'), '这个对话已经不在服务器上了。'],
    ['a step whose result is unknown', new CloudRpcError(RpcErrorCode.outcomeUnknown, 'The outcome of a step is unknown'),
      '这一步在原电脑上的结果还不确定。请确认结果后再移回对话。'],
  ])('says in its own words why the conversation stayed in the cloud: %s', async (_cause, error, words) => {
    connect('connected');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    listConversation(true);
    useHandoffStore.setState({ sent: { [ID]: SENT } });
    moveBack.moveBackToThisComputer.mockImplementation(async () => { throw error; });
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '移回这台电脑' }));
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', title: '移回这台电脑', message: words }),
    ]));
  });

  it('writes the cause of a failed move to the console without the secrets it holds', async () => {
    connect('connected');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
    handoff.moveToCloud.mockImplementation(async () => { throw new Error(`Request refused. Authorization: Bearer ${token}`); });
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(warn.mock.calls[0].join(' ')).toContain('Request refused');
    expect(warn.mock.calls[0].join(' ')).not.toContain(token);
  });

  it('reports no move when the move was cancelled while it waited', async () => {
    connect('connected');
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(handoff.moveToCloud).toHaveBeenCalledOnce());
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('shows the move that waits for the step in progress, with 取消', async () => {
    connect('connected');
    phase('waitingForCloudBoundary');
    renderInProvider(<MenuWithMoves />);
    const menu = await openMenu('更多操作');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['做完这一步后交给云端', '取消']);
    expect(within(menu).getByRole('menuitem', { name: '做完这一步后交给云端' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(within(menu).getByRole('menuitem', { name: '取消' }));
    await waitFor(() => expect(handoff.cancelMoveToCloud).toHaveBeenCalledExactlyOnceWith(ID));
  });

  it('shows the move back that waits for the step in progress, with 取消', async () => {
    connect('connected');
    listConversation(true);
    useHandoffStore.setState({ moveBacks: { [ID]: { opId: 'move' } } });
    phase('waitingForDeviceBoundary');
    renderInProvider(<MenuWithMoves />);
    const menu = await openMenu('更多操作');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['做完这一步后移回这台电脑', '取消']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: '取消' }));
    await waitFor(() => expect(moveBack.cancelMoveBack).toHaveBeenCalledExactlyOnceWith(ID));
    expect(handoff.cancelMoveToCloud).not.toHaveBeenCalled();
  });

  it('holds the move while the folder uploads, and says so', async () => {
    connect('connected');
    phase('uploading');
    renderInProvider(<MenuWithMoves />);
    const item = within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAttribute('title', '正在上传');
  });

  it('holds the move back while the changed files are written back', async () => {
    connect('connected');
    listConversation(true);
    phase('writingBack');
    renderInProvider(<MenuWithMoves />);
    const item = within(await openMenu('更多操作')).getByRole('menuitem', { name: '移回这台电脑' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAttribute('title', '此对话正在切换运行位置，或只能在云端运行。');
  });
});

describe('HandoffWaitingBar', () => {
  it('shows the move that waits for the step in progress above the message field, with 取消', async () => {
    connect('connected');
    phase('waitingForCloudBoundary');
    renderInProvider(<HandoffWaitingBar conversationId={ID} />);
    expect(screen.getByTestId('handoff-waiting')).toHaveTextContent('做完这一步后交给云端');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(handoff.cancelMoveToCloud).toHaveBeenCalledExactlyOnceWith(ID));

    phase('uploading');
    expect(screen.queryByTestId('handoff-waiting')).toBeNull();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();

    phase('cloud');
    expect(screen.queryByTestId('handoff-waiting')).toBeNull();
  });

  it('shows the move back that waits for the step in progress', () => {
    connect('connected');
    listConversation(true);
    phase('waitingForDeviceBoundary');
    renderInProvider(<HandoffWaitingBar conversationId={ID} />);
    expect(screen.getByTestId('handoff-waiting')).toHaveTextContent('做完这一步后移回这台电脑');
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
  });

  it('says that a move back is being taken back, once', () => {
    connect('connected');
    listConversation(true);
    useHandoffStore.setState({ moveBacks: { [ID]: { opId: 'move', cancelling: true } } });
    phase('waitingForDeviceBoundary');
    renderInProvider(<HandoffWaitingBar conversationId={ID} />);
    expect(screen.getByTestId('handoff-waiting')).toHaveTextContent('正在取消移回…');
    const cancel = screen.getByRole('button', { name: '取消' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(cancel);
    expect(moveBack.cancelMoveBack).not.toHaveBeenCalled();
  });
});
