// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { Menu } from '@/components/ds/menu';
import { Button } from '@/components/ds/button';
import { setLanguage } from '@/i18n';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useHandoffStore, type HandoffState } from '@/core/cloud/handoffStore';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { passSettleInterval } from '@/test/dsWindows';
import ConversationLocationMenu from './ConversationLocationMenu';
import ConversationMoveMenuItems from './ConversationMoveMenuItems';
import HandoffWaitingBar from './HandoffWaitingBar';

const handoff = vi.hoisted(() => ({
  handoffToCloud: vi.fn(async (_id: string) => {}),
  moveBackToThisComputer: vi.fn(async (_id: string) => {}),
  cancelHandoff: vi.fn(async (_id: string) => {}),
  getHandoffDeviceConnectors: vi.fn(async (_id: string): Promise<{ id: string; name: string }[]> => []),
}));
vi.mock('@/core/cloud/handoff', () => handoff);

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
  useHandoffStore.setState({ conversations: {}, outgoing: {}, incoming: {}, installed: {}, sent: {}, serverConversations: {} });
  useCloudTaskStore.setState({ links: {}, sends: {}, uploadRequests: {}, conversations: {}, needsFolder: {}, writeBackTurns: {} });
  useToastStore.setState({ toasts: [] });
  listConversation();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const fn of Object.values(handoff)) fn.mockClear();
  handoff.getHandoffDeviceConnectors.mockImplementation(async () => []);
  handoff.handoffToCloud.mockImplementation(async () => {});
  setLanguage('system');
});

describe('ConversationLocationMenu', () => {
  it('shows only the location while no server is connected', () => {
    connect('offline');
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('这台电脑');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows nothing for a conversation of this computer while no server is paired', () => {
    connect('unpaired', null);
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    expect(screen.queryByTestId('conversation-location-badge')).toBeNull();
  });

  it('offers 交给云端继续 from the tag of a conversation on this computer and reports the move', async () => {
    connect('connected');
    handoff.handoffToCloud.mockImplementation(async (id: string) => {
      useHandoffStore.setState(({ conversations }) => ({ conversations: { ...conversations, [id]: 'cloud' } }));
    });
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    const menu = await openMenu('这台电脑');
    fireEvent.click(within(menu).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(handoff.handoffToCloud).toHaveBeenCalledExactlyOnceWith(ID));
    await waitFor(() => expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(['已将对话交给云端继续。']));
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('云端');
  });

  it('offers 移回这台电脑 from the tag of a conversation in the cloud', async () => {
    connect('connected');
    listConversation(true);
    useHandoffStore.setState({ sent: { [ID]: SENT } });
    renderInProvider(<ConversationLocationMenu conversationId={ID} />);
    const menu = await openMenu('云端');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['移回这台电脑']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: '移回这台电脑' }));
    await waitFor(() => expect(handoff.moveBackToThisComputer).toHaveBeenCalledExactlyOnceWith(ID));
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
    expect(question).toHaveTextContent('以下连接器只能在这台电脑上用，用到时任务会暂停等这台电脑：Figma、本地数据库');
    passSettleInterval();
    fireEvent.click(within(question).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(handoff.handoffToCloud).not.toHaveBeenCalled();

    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    const again = await screen.findByRole('alertdialog', { name: '交给云端继续' });
    passSettleInterval();
    fireEvent.click(within(again).getByRole('button', { name: '交给云端继续' }));
    await waitFor(() => expect(handoff.handoffToCloud).toHaveBeenCalledExactlyOnceWith(ID));
  });

  it('says why the conversation stayed here when it cannot move', async () => {
    connect('connected');
    handoff.handoffToCloud.mockImplementation(async () => { throw new Error('这个对话太大，暂时不能交给云端继续。'); });
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', title: '交给云端继续', message: '这个对话太大，暂时不能交给云端继续。' }),
    ]));
  });

  it('reports no move when the move was cancelled while it waited', async () => {
    connect('connected');
    renderInProvider(<MenuWithMoves />);
    fireEvent.click(within(await openMenu('更多操作')).getByRole('menuitem', { name: '交给云端继续' }));
    await waitFor(() => expect(handoff.handoffToCloud).toHaveBeenCalledOnce());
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
    await waitFor(() => expect(handoff.cancelHandoff).toHaveBeenCalledExactlyOnceWith(ID));
  });

  it('shows the move back that waits for the step in progress, with 取消', async () => {
    connect('connected');
    listConversation(true);
    useHandoffStore.setState({ incoming: { [ID]: { serverId: 'server', deviceId: 'office', requestId: 'r2' } } });
    phase('waitingForDeviceBoundary');
    renderInProvider(<MenuWithMoves />);
    const menu = await openMenu('更多操作');
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['做完这一步后移回这台电脑', '取消']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: '取消' }));
    await waitFor(() => expect(handoff.cancelHandoff).toHaveBeenCalledExactlyOnceWith(ID));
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
    await waitFor(() => expect(handoff.cancelHandoff).toHaveBeenCalledExactlyOnceWith(ID));

    phase('uploading');
    expect(screen.getByTestId('handoff-waiting')).toHaveTextContent('正在上传');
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
});
