// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { closeCloudTakeover, getCloudTakeoverState } from '@/core/cloud/takeover';
import { getI18n, setLanguage } from '@/i18n';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import TaskProgressPanel from '@/components/panel/TaskProgressPanel';
import { useCloudTaskStore, type CloudSendState } from '@/stores/cloudTaskStore';
import { runFailureReason } from '@abu/protocol';
import { runFailureText } from '@/core/cloud/runFailure';
import CloudTaskStatus, { CloudTaskFailure } from './CloudTaskStatusCard';
import ConversationLocationBadge from './ConversationLocationBadge';

const LOCAL_ID = 'local-1';
const TASK = { message: '整理这个文件夹', permissionMode: 'smart' as const, model: { providerId: 'p', modelId: 'm' } };

function emptyStore() {
  useCloudTaskStore.setState({
    runHistory: {}, concurrency: undefined,
    links: {}, writeBackTurns: {}, conversations: {}, sends: {}, needsFolder: {}, resultFiles: {}, cloudFolders: [],
  });
}

function send(patch: Partial<CloudSendState>): CloudSendState {
  return {
    phase: 'uploading',
    sentBytes: 0,
    totalBytes: 0,
    request: { task: TASK, localFolderPath: '/Users/demo/reports', attachments: [], messageId: 'm1' },
    ...patch,
  };
}

function renderStatus() {
  render(
    <DesignSystemProvider>
      <CloudTaskFailure conversationId={LOCAL_ID} onRetry={vi.fn()} />
      <CloudTaskStatus conversationId={LOCAL_ID} />
    </DesignSystemProvider>,
  );
}

describe('ConversationLocationBadge', () => {
  beforeEach(() => setLanguage('zh-CN'));
  afterEach(() => {
    cleanup();
    setLanguage('system');
  });

  it('shows 云端 for cloud conversations and 这台电脑 for local conversations', () => {
    const { rerender } = render(
      <DesignSystemProvider>
        <ConversationLocationBadge location="cloud" />
      </DesignSystemProvider>,
    );
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('云端');

    rerender(
      <DesignSystemProvider>
        <ConversationLocationBadge location="local" />
      </DesignSystemProvider>,
    );
    expect(screen.getByTestId('conversation-location-badge')).toHaveTextContent('这台电脑');
  });
});

/** This computer is paired with the server its cloud task is on. */
const PAIRED: CloudSnapshot = { status: 'connected', revision: 1, dataEpoch: 'epoch-1', server: { serverId: 's', deviceId: 'd', serverName: 'S', serverEndpointId: 'ep' } };

describe('CloudTaskStatus', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
    emptyStore();
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(PAIRED);
  });
  afterEach(() => {
    cleanup();
    emptyStore();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useScheduleStore.setState({ cloudTasks: {} });
    useChatStore.setState({ activeConversationId: null, conversations: {} });
    useSettingsStore.setState({ systemSettingsOpen: false });
    setLanguage('system');
  });

  it('keeps upload progress out of the composer', () => {
    useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'preparing' }));
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => {
      useCloudTaskStore.getState().setSend(LOCAL_ID, send({ phase: 'uploading', sentBytes: 4 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 }));
    });
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
  });

  it('follows the linked cloud task: queue place, hand-off, a wait for the person, its end and a failure', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'queued', queuePosition: 3 });
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' }));
    expect(screen.getByText('等你确认')).toBeInTheDocument();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'finished' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'stopped' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'failed' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.getByText('发送失败')).toBeInTheDocument();
  });

  it('keeps capacity and cloud settings out of the composer', () => {
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    store.applyRunState({ conversationId: 'task', state: 'queued', queuePosition: 0 });
    renderStatus();
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    act(() => useCloudTaskStore.setState({ concurrency: { serverId: 's', revision: 1, limit: 2 } }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
  });

  it('shows current cloud tools and plans in progress without a composer timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(85000);
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    store.applyRunState({ conversationId: 'task', state: 'running', runId: 'run' });
    const showTool = (name: string) => useChatStore.setState({
      activeConversationId: LOCAL_ID,
      conversations: { [LOCAL_ID]: {
        id: LOCAL_ID, createdAt: 1, updatedAt: 2, title: '报告', status: 'running',
        messages: [
          { id: 'u', role: 'user', timestamp: 1, content: '报告' },
          { id: 'a', role: 'assistant', timestamp: 2, content: '', toolCalls: [
            { id: 'plan', name: 'report_plan', input: { steps: [{ content: '整理数据', status: 'completed' }, { content: '汇总' }] }, result: '已记录执行计划：2个步骤', hidden: true },
            { id: 'tool', name, input: {} },
          ] },
        ],
      } },
    });
    showTool('read_file');
    renderStatus();
    render(<DesignSystemProvider><TaskProgressPanel /></DesignSystemProvider>);
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.getByText('读取文件')).toBeInTheDocument();
    expect(screen.getByText('整理数据')).toBeInTheDocument();
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(screen.queryByText(/^\d+:\d+$/)).toBeNull();
    act(() => {
      showTool('internal__tool');
      useScheduleStore.setState({ cloudTasks: { report: {
        id: 'report', name: 'Report', prompt: 'Summarize', status: 'active', location: 'cloud', timezone: 'Asia/Shanghai',
        schedule: { frequency: 'daily', time: { hour: 9, minute: 0 } }, createdAt: 1, updatedAt: 2, totalRuns: 1,
        runs: [{ id: 'run', scheduledTaskId: 'report', conversationId: 'task', startedAt: 1000, status: 'running' }],
      } } });
    });
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.queryByText(/internal/)).toBeNull();
    expect(screen.queryByText('01:24')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByText('01:25')).toBeNull();
    act(() => store.applyRunState({ conversationId: 'task', state: 'retrying' }));
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.queryByText('01:25')).toBeNull();
  });

  it('keeps an accepted snapshot when a later cloud plan is rejected and a previous tool has no result', () => {
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    store.applyRunState({ conversationId: 'task', state: 'running' });
    useChatStore.setState({
      activeConversationId: LOCAL_ID,
      conversations: { [LOCAL_ID]: {
        id: LOCAL_ID, createdAt: 1, updatedAt: 2, title: '报告', status: 'running',
        messages: [
          { id: 'a', role: 'assistant', content: '', timestamp: 1,
            plannedSteps: [{ index: 1, description: '整理数据', status: 'in_progress' }],
            toolCalls: [{ id: 'tool', name: 'read_file', input: {} }] },
          { id: 'u', role: 'user', content: '继续', timestamp: 2 },
          { id: 'b', role: 'assistant', content: '', timestamp: 3, toolCalls: [
            { id: 'plan', name: 'report_plan', input: { steps: [{ content: '删除文件' }] },
              hidden: true, result: getI18n().toolResult.memory.planRejected },
          ] },
        ],
      } },
    });
    renderStatus();
    render(<DesignSystemProvider><TaskProgressPanel /></DesignSystemProvider>);
    expect(screen.getByTestId('cloud-task-status')).toBeEmptyDOMElement();
    expect(screen.queryByText('删除文件')).toBeNull();
    expect(screen.getByText('整理数据')).toBeInTheDocument();
  });

  it('keeps unread until display, keeps results after dismissal and hides completion on return', () => {
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'task', 's');
    const finish = () => {
      store.applyRunState({ conversationId: 'task', state: 'running' });
      store.applyRunState({ conversationId: 'task', state: 'finished' });
    };
    finish();
    store.setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.queryByText('已完成')).toBeNull();
    expect(useCloudTaskStore.getState().runHistory.task?.unread).toBe(true);
    act(() => store.markRunRead('task'));
    expect(screen.queryByText('已完成')).toBeNull();
    expect(screen.getByText('选择存放位置')).toBeInTheDocument();
    cleanup();
    finish();
    renderStatus();
    expect(screen.queryByText('已完成')).toBeNull();
    act(() => store.markRunRead('task'));
    cleanup();
    renderStatus();
    expect(screen.queryByText('已完成')).toBeNull();
    expect(screen.getByText('选择存放位置')).toBeInTheDocument();
  });

  it.each([
    ['zh-CN', '下一步需要这台电脑', '需要读取任务文件夹以外的周报文件'],
    ['en-US', 'Next step needs this computer', 'Read the report outside the task folder'],
  ] as const)('shows the reason only while waiting for a local step in %s', (locale, label, reason) => {
    setLanguage(locale);
    const store = useCloudTaskStore.getState();
    store.link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    const wait = { conversationId: 'cloud-1', state: 'waiting', waitingFor: 'localStep' } as const;
    store.applyRunState({ ...wait, pendingDetail: { reason: `  ${reason}  ` } });
    renderStatus();
    expect(screen.getByRole('status')).toContainElement(screen.getByText(label));
    expect(screen.getByRole('status')).toContainElement(screen.getByText(reason));
    expect(screen.getByRole('status')).toHaveTextContent(locale === 'zh-CN' ? '允许远程控制这台电脑' : 'remote control');
    act(() => store.applyRunState({ ...wait, pendingDetail: { reason: 'Run read_device_file on the computer', toolName: 'read_device_file' } }));
    expect(screen.getByRole('status')).toHaveTextContent(locale === 'zh-CN' ? '读取电脑上的文件' : 'Read a file on this computer');

    for (const value of [undefined, '   ', 42]) {
      act(() => store.applyRunState({ ...wait, pendingDetail: { reason: value, summary: 'read_device_file' } }));
      expect(screen.getByRole('status')).toHaveTextContent(label);
      expect(screen.getByRole('status')).not.toHaveTextContent(/read_device_file|42/);
    }
    act(() => store.applyRunState({ ...wait, waitingFor: 'login', pendingDetail: { site: 'example.org', reason } }));
    expect(screen.getByRole('status')).toHaveTextContent('example.org');
    expect(screen.queryByText(reason)).toBeNull();
  });

  it('shows the failure reason under the message when supplied', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' });
    renderStatus();
    const status = () => screen.getByText('发送失败').parentElement!;
    for (const reason of runFailureReason.options) {
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', runId: 'r1', state: 'failed', reason }));
      expect(status()).toHaveTextContent(`发送失败${runFailureText(reason)}`);
    }

    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'running' }));
    act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', runId: 'r2', state: 'failed' }));
    expect(status().textContent).toBe('发送失败');
  });

  it('shows the reason of a failed run the conversation list reports', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setConversations([{
      id: 'cloud-1', title: '整理', location: 'cloud', locationCurrent: true, status: 'failed', updatedAt: 1, contentRevision: 1, reason: 'environmentLost',
    }]);
    renderStatus();
    expect(screen.getByText(runFailureText('environmentLost'))).toBeInTheDocument();
  });

  it('offers 在云端浏览器里接管 beside a wait for a sign-in, a verification or a payment, and opens it for the cloud conversation', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor: 'approval' });
    renderStatus();
    expect(screen.queryByRole('button', { name: '在云端浏览器里接管' })).toBeNull();

    for (const waitingFor of ['login', 'verification', 'payment'] as const) {
      act(() => useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'waiting', waitingFor }));
      expect(screen.getByRole('button', { name: '在云端浏览器里接管' })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('button', { name: '在云端浏览器里接管' }));
    expect(getCloudTakeoverState()).toEqual({ open: true, conversationId: 'cloud-1' });
    act(() => closeCloudTakeover());
  });

  it('shows what the model service answered for a failed run', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'failed' }, PAIRED.server!.serverId);
    render(
      <DesignSystemProvider>
        <CloudTaskFailure conversationId={LOCAL_ID} details={{ status: 400, summary: 'Rejected' }} onRetry={vi.fn()} />
      </DesignSystemProvider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('发送失败HTTP 400Rejected');
  });

  it('names the missing workspace when its path is known', () => {
    useCloudTaskStore.setState({ conversations: {
      'cloud-1': { id: 'cloud-1', location: 'cloud', title: '周报', status: 'finished', origin: { deviceId: 'office', path: '/work/reports' }, updatedAt: 1 },
    } });
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.getByText('原来的文件夹「/work/reports」不在了，请选择结果存放的位置。')).toBeVisible();
  });

  it('names the folder the task was sent from before a list of the server gives it', () => {
    const { conversationIndex } = useChatStore.getState();
    useChatStore.setState({ conversationIndex: {
      [LOCAL_ID]: { id: LOCAL_ID, title: '周报', createdAt: 1, updatedAt: 1, messageCount: 1, workspacePath: '/work/reports' },
    } });
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().applyRunState({ conversationId: 'cloud-1', state: 'finished' }, PAIRED.server!.serverId);
    useCloudTaskStore.getState().setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.getByText('原来的文件夹「/work/reports」不在了，请选择结果存放的位置。')).toBeVisible();
    useChatStore.setState({ conversationIndex });
  });

  it('asks where to put the results when the original folder is gone', () => {
    useCloudTaskStore.getState().link(LOCAL_ID, 'cloud-1', PAIRED.server!.serverId);
    useCloudTaskStore.getState().setNeedsFolder(LOCAL_ID, true);
    renderStatus();
    expect(screen.getByText('原文件夹已移走或改名，请选择存放位置。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择存放位置' })).toBeInTheDocument();
  });
});
