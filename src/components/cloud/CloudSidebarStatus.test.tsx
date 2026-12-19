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
import CloudNeedsActionSection, { CloudRunStatusText } from './CloudNeedsActionSection';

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
    links: {}, writeBackTurns: {}, uploadRequests: {}, conversations: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [],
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
          <CloudRunStatusText conversationId="local-1" />
        </DesignSystemProvider>,
      );
      expect(screen.getByText(item.expectedText)).toBeInTheDocument();
    });
  }

  it('names the site that needs a sign-in', () => {
    withLocalConversation('local-1', 'cloud-1', '订机票');
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'login', pendingDetail: { site: 'example.com' } });
    render(
      <DesignSystemProvider>
        <CloudRunStatusText conversationId="local-1" />
      </DesignSystemProvider>,
    );
    expect(screen.getByText(/example\.com/)).toBeInTheDocument();
  });

  it('shows 排队中 for a queued task and nothing for a conversation of this computer', () => {
    withLocalConversation('local-1', 'cloud-1', '生成周报');
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'queued', queuePosition: 2 });
    render(
      <DesignSystemProvider>
        <CloudRunStatusText conversationId="local-1" />
        <span data-testid="local-row"><CloudRunStatusText conversationId="local-2" /></span>
      </DesignSystemProvider>,
    );
    expect(screen.getByText('排队中')).toBeInTheDocument();
    expect(screen.getByTestId('local-row')).toBeEmptyDOMElement();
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
