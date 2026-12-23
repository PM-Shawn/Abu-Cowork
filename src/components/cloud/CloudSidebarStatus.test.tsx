// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useHandoffStore } from '@/core/cloud/handoffStore';
import { useIsCloudConversation } from '@/hooks/useConversationMove';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';
import CloudNeedsActionSection from './CloudNeedsActionSection';
import ConversationRow from './ConversationRow';

function StatusRow({ id }: { id: string }) {
  const conv = useChatStore(s => s.conversationIndex[id]);
  return <ConversationRow id={id} conv={conv} selected={false} onSelect={vi.fn()} />;
}

const WAITING_CASES: Array<{
  waitingFor: NonNullable<CloudConversationState['waitingFor']>;
  pendingDetail?: Record<string, unknown>;
  expectedText: string;
}> = [
  { waitingFor: 'approval', expectedText: '等你确认' },
  { waitingFor: 'question', expectedText: '等你回答' },
  { waitingFor: 'localStep', expectedText: '下一步需要这台电脑' },
  { waitingFor: 'login', expectedText: '需要登录' },
  { waitingFor: 'verification', expectedText: '需要你完成验证' },
  { waitingFor: 'payment', expectedText: '需要你完成支付' },
  { waitingFor: 'outcome', expectedText: '不确定这一步有没有完成' },
];

function emptyStores() {
  useCloudTaskStore.setState({
    links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [], goals: {}, runHistory: {},
  });
  useChatStore.setState({ conversations: {}, conversationIndex: {}, activeConversationId: null });
}

function withLocalConversation(localId: string, cloudId: string, title: string) {
  useChatStore.setState((state) => ({
    conversationIndex: {
      ...state.conversationIndex,
      [localId]: { id: localId, title, createdAt: 1, updatedAt: 1, messageCount: 1 },
    },
  }));
  useCloudTaskStore.getState().link(localId, cloudId, PAIRED.server!.serverId);
}

/** This computer is paired with the server its cloud tasks are on. */
const PAIRED: CloudSnapshot = { status: 'connected', server: { deviceId: 'office', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' }, revision: 1 };

describe('Cloud sidebar waiting and queued states', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    emptyStores();
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(PAIRED);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    emptyStores();
    vi.restoreAllMocks();
    setLanguage('system');
  });

  for (const item of WAITING_CASES) {
    it(`shows the words for waitingFor=${item.waitingFor} on the row of its local conversation`, () => {
      withLocalConversation('local-1', 'cloud-1', '生成周报');
      useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: item.waitingFor, pendingDetail: item.pendingDetail });
      render(
        <DesignSystemProvider>
          <StatusRow id="local-1" />
        </DesignSystemProvider>,
      );
      expect(screen.getByText(item.expectedText)).toBeInTheDocument();
    });
  }

  it('counts blocked goals and missing folders once and expands beyond four rows', () => {
    const store = useCloudTaskStore.getState();
    for (let i = 1; i <= 5; i++) {
      withLocalConversation('l' + i, 'c' + i, '周报' + i);
      store.applyRunState({ conversationId: 'c' + i, state: i > 2 ? 'waiting' : 'finished', waitingFor: i > 2 ? 'outcome' : undefined });
    }
    store.applyGoal('c1', { state: {
      id: 'goal', revision: 1, objective: '整理周报', phase: 'blocked', maxRounds: 10, roundsStarted: 10,
      consecutiveIdleRounds: 0, elapsedMs: 100, createdAt: 1, updatedAt: 2,
    }, activation: null });
    store.setNeedsFolder('l2', true);
    store.setNeedsFolder('l3', true);
    render(<CloudNeedsActionSection activeConversationId="l1" onSelect={vi.fn()} />, { wrapper: DesignSystemProvider });
    expect(screen.getByText('等你处理（5）')).toBeVisible();
    expect(screen.getAllByTitle(/^周报\d$/)).toHaveLength(4);
    fireEvent.click(screen.getByText('展开其余 1 项'));
    expect(screen.getAllByTitle(/^周报\d$/)).toHaveLength(5);
    expect(screen.getByTitle('周报3 · 不确定这一步有没有完成')).toBeVisible();
    expect(screen.getByText('目标已停下，等你处理')).toBeVisible();
    expect(screen.getByText('目标已停下，等你处理').closest('.bg-surface')?.closest('[aria-current]')).toHaveClass('bg-fill-selected');
    expect(screen.getByText('请选择存放位置')).toBeVisible();
    expect(screen.getAllByText('不确定这一步有没有完成')).toHaveLength(3);
    fireEvent.click(screen.getByText('收起'));
    expect(screen.getAllByTitle(/^周报\d$/)).toHaveLength(4);
    act(() => store.applyGoal('c1', null));
    expect(screen.queryByText('目标已停下，等你处理')).toBeNull();
    expect(screen.queryByText(/展开其余/)).toBeNull();
  });

  it.each(['toggle', 'row', 'window'])('preserves focus when the toggle leaves with focus on %s', focus => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const store = useCloudTaskStore.getState();
    for (let i = 1; i <= 5; i++) {
      withLocalConversation('l' + i, 'c' + i, '报告' + i);
      store.applyRunState({ conversationId: 'c' + i, state: 'waiting', waitingFor: 'localStep' });
    }
    render(<CloudNeedsActionSection activeConversationId={null} onSelect={vi.fn()} />, { wrapper: DesignSystemProvider });
    const toggle = screen.getByRole('button', { name: '展开其余 1 项' });
    const first = screen.getByTitle('报告1 · 下一步需要这台电脑');
    if (focus === 'toggle') toggle.focus();
    if (focus === 'row') first.focus();
    act(() => store.applyRunState({ conversationId: 'c2', state: 'finished' }));
    expect(toggle).not.toBeInTheDocument();
    const last = screen.getByTitle('报告5 · 下一步需要这台电脑');
    expect(focus === 'toggle' ? last : focus === 'row' ? first : document.body).toHaveFocus();
  });

  it('reveals a search result beyond the fourth waiting conversation', () => {
    for (let i = 1; i <= 5; i++) {
      withLocalConversation('l' + i, 'c' + i, '报告' + i);
      useCloudTaskStore.getState().applyRunState({ conversationId: 'c' + i, state: 'waiting', waitingFor: 'localStep' });
    }
    render(<CloudNeedsActionSection activeConversationId="l5" revealId="l5" onSelect={vi.fn()} />, { wrapper: DesignSystemProvider });
    expect(screen.getByTitle('报告5 · 下一步需要这台电脑')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('收起')).toBeVisible();
  });

  it('shows only the highest priority state and follows the shared unread record', () => {
    withLocalConversation('l', 'c', '周报');
    const store = useCloudTaskStore.getState();
    store.applyRunState({ conversationId: 'c', state: 'running' });
    render(<StatusRow id="l" />, { wrapper: DesignSystemProvider });
    expect(screen.getByText('运行中')).toBeVisible();
    act(() => store.applyRunState({ conversationId: 'c', state: 'failed' }));
    expect(screen.getByText('出错了')).toBeVisible();
    act(() => store.setNeedsFolder('l', true));
    expect(screen.queryByText('出错了')).toBeNull();
    expect(screen.getByText('请选择存放位置')).toBeVisible();
    act(() => {
      store.setNeedsFolder('l', false);
      store.applyRunState({ conversationId: 'c', state: 'running' });
      store.applyRunState({ conversationId: 'c', state: 'finished' });
    });
    expect(screen.getByLabelText('已完成')).toHaveClass('bg-success');
    act(() => store.markRunRead('c'));
    expect(screen.queryByLabelText('已完成')).toBeNull();
  });

  it('names the site that needs a sign-in', () => {
    withLocalConversation('local-1', 'cloud-1', '订机票');
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'login', pendingDetail: { site: 'example.com' } });
    render(
      <DesignSystemProvider>
        <StatusRow id="local-1" />
      </DesignSystemProvider>,
    );
    expect(screen.getByText(/example\.com/)).toBeInTheDocument();
  });

  it('shows 排队中 for a queued task and nothing for a conversation of this computer', () => {
    withLocalConversation('local-1', 'cloud-1', '生成周报');
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'queued', queuePosition: 2 });
    useChatStore.setState(s => ({ conversationIndex: { ...s.conversationIndex,
      'local-2': { id: 'local-2', title: '本机任务', createdAt: 1, updatedAt: 1, messageCount: 1 },
    } }));
    render(
      <DesignSystemProvider>
        <ConversationRow id="local-1" conv={useChatStore.getState().conversationIndex['local-1']} selected onSelect={vi.fn()} />
        <StatusRow id="local-2" />
      </DesignSystemProvider>,
    );
    expect(screen.getByText('排队中')).toBeInTheDocument();
    expect(screen.getByText('排队中').closest('.bg-surface')?.closest('[aria-current]')).toHaveClass('bg-fill-selected');
    expect(screen.getByRole('button', { name: '本机任务' })).toHaveTextContent(/^本机任务$/);
    for (const state of ['queued', 'running'] as const) {
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', runId: 'c', state, compaction: { runId: 'c', state: 'running' } }));
      expect(screen.getByRole('button', { name: '生成周报' })).toHaveTextContent(/^生成周报$/);
    }
  });

  it('lists waiting conversations under 等你处理 by their own titles, and drops the group once none waits', () => {
    const onSelect = vi.fn();
    withLocalConversation('local-1', 'cloud-1', '生成周报');
    withLocalConversation('local-2', 'cloud-2', '整理照片');
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' });
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-2', state: 'running' });

    render(
      <DesignSystemProvider>
        <CloudNeedsActionSection activeConversationId={null} onSelect={onSelect} />
      </DesignSystemProvider>,
    );

    const section = screen.getByRole('region', { name: '等你处理' });
    expect(within(section).getByText('生成周报')).toBeInTheDocument();
    expect(within(section).getByText('等你确认')).toBeInTheDocument();
    expect(within(section).queryByText('整理照片')).toBeNull();

    fireEvent.click(within(section).getByRole('button', { name: /生成周报/ }));
    expect(onSelect).toHaveBeenCalledWith('local-1');

    act(() => {
      useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' });
    });
    expect(screen.queryByRole('region', { name: '等你处理' })).toBeNull();
  });

  it('lists a conversation handed to the cloud from this computer under 等你处理 while it waits, with the words of its wait', () => {
    const snapshot: CloudSnapshot = { status: 'connected', server: { deviceId: 'office', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' }, revision: 1 };
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
    vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
    useChatStore.setState({ conversationIndex: { notes: { id: 'notes', title: '周报', createdAt: 1, updatedAt: 1, messageCount: 2, readOnly: true } } } as never);
    useHandoffStore.setState({
      conversations: { notes: 'cloud' },
      sent: { notes: { serverId: 'server', deviceId: 'office', requestId: 'r1', queuedInputs: [], messageCount: 2 } },
    });
    useCloudTaskStore.getState().applyRunState({ conversationId: 'notes', state: 'waiting', waitingFor: 'question' });

    render(
      <DesignSystemProvider>
        <CloudNeedsActionSection activeConversationId={null} onSelect={vi.fn()} />
      </DesignSystemProvider>,
    );
    const section = screen.getByRole('region', { name: '等你处理' });
    expect(within(section).getByRole('button', { name: /周报/ })).toHaveTextContent('等你回答');

    act(() => useHandoffStore.setState({ conversations: { notes: 'device' }, sent: {} }));
    expect(screen.queryByRole('region', { name: '等你处理' })).toBeNull();
    useHandoffStore.setState({ conversations: {} });
    vi.restoreAllMocks();
  });

  it('treats a conversation handed to the cloud from this computer as a cloud conversation', () => {
    const snapshot: CloudSnapshot = { status: 'connected', server: { deviceId: 'office', serverId: 'server', serverName: '我的服务器', serverEndpointId: 'e1' }, revision: 1 };
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
    vi.spyOn(cloudConnection, 'subscribe').mockReturnValue(() => {});
    useHandoffStore.setState({
      conversations: { notes: 'cloud' },
      sent: { notes: { serverId: 'server', deviceId: 'office', requestId: 'r1', queuedInputs: [], messageCount: 2 } },
    });
    function Probe({ id }: { id: string }) {
      return <span data-testid={id}>{String(useIsCloudConversation(id))}</span>;
    }
    render(<><Probe id="notes" /><Probe id="other" /></>);
    expect(screen.getByTestId('notes')).toHaveTextContent('true');
    expect(screen.getByTestId('other')).toHaveTextContent('false');
    useHandoffStore.setState({ conversations: {}, sent: {} });
    vi.restoreAllMocks();
  });
});
